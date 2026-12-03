//! The macOS half: AX for seeing and acting, ScreenCaptureKit for recording. Nothing here moves
//! the pointer, posts HID events, activates an app or raises a window.

mod act;
mod ax;
mod capture;
mod cua;
mod ffi;
mod menu;
mod screen;

use crate::protocol::*;
use crate::{Backend, Out};
use ax::{Info, Walked};
use ffi::{AXIsProcessTrusted, AXUIElement, CGPreflightScreenCaptureAccess};
use serde_json::{json, Value};

pub struct Mac {
    out: Out,
    /// Elements the last inventory handed out, by index; `generation` names which inventory.
    refs: Vec<AXUIElement>,
    refs_window: u64,
    generation: u32,
    capture: Option<capture::Running>,
    cua: Option<cua::Client>,
}

/// A window the caller named, found in WindowServer and in the app's AX tree.
pub struct Win {
    pub id: u32,
    pub pid: i32,
    pub app: AXUIElement,
    pub el: AXUIElement,
    pub bounds: Rect,
}

impl Win {
    pub fn stage(&self, r: Rect) -> Rect {
        Rect { x: r.x - self.bounds.x, y: r.y - self.bounds.y, width: r.width, height: r.height }
    }
}

fn no_window(id: u64) -> ProtoError {
    ProtoError::new(
        "window_not_found",
        format!("No window {id}: call windows again, the app may have closed it."),
    )
}

pub fn no_safe_route(what: &str) -> ProtoError {
    ProtoError::new(
        "no_safe_route",
        format!("{what}, and there is no fallback to real input in your session: record this step in isolated mode (a VM) instead."),
    )
}

impl Mac {
    pub fn new(out: Out) -> Self {
        // ScreenCaptureKit needs the process's WindowServer connection set up, which NSApplication
        // does. The helper stays a background process: no Dock icon, no menu bar, never active.
        let _ = objc2_app_kit::NSApplication::sharedApplication(objc2::MainThreadMarker::new().expect("main thread"));
        Mac { out, refs: vec![], refs_window: 0, generation: 0, capture: None, cua: None }
    }

    fn require_ax() -> Result<(), ProtoError> {
        if unsafe { AXIsProcessTrusted() } {
            Ok(())
        } else {
            Err(ProtoError::new(
                "permission_denied",
                "Accessibility is off for the app that started screenplay: turn it on in System Settings > Privacy & Security > Accessibility.",
            ))
        }
    }

    pub fn find_window(&self, id: u64) -> Result<Win, ProtoError> {
        Self::require_ax()?;
        if screen::locked() {
            return Err(ProtoError::new(
                "screen_locked",
                "The screen is locked, and macOS hides every app's windows from accessibility until it's unlocked: unlock the Mac, or record in isolated mode.",
            ));
        }
        let cg = screen::window(id as u32).ok_or_else(|| no_window(id))?;
        let app = ax::app_element(cg.pid);
        let wins = ax::app_windows(&app);
        let el = wins
            .iter()
            .find(|(_, wid)| *wid == Some(cg.id))
            .or_else(|| {
                // No window number from AX: the window whose frame matches.
                wins.iter().find(|(w, _)| {
                    ax::rect_of(w).is_some_and(|r| {
                        (r.x - cg.bounds.x).abs() < 1.0
                            && (r.y - cg.bounds.y).abs() < 1.0
                            && (r.width - cg.bounds.width).abs() < 1.0
                            && (r.height - cg.bounds.height).abs() < 1.0
                    })
                })
            })
            .map(|(w, _)| w.clone())
            .ok_or_else(|| {
                ProtoError::new(
                    "window_not_accessible",
                    format!("Window {id} has no accessibility element: it may be minimized, on another Space or not a document window."),
                )
            })?;
        Ok(Win { id: cg.id, pid: cg.pid, app, el, bounds: cg.bounds })
    }

    fn hello(&self) -> Reply {
        Ok(json!({
            "os": "macos",
            "arch": std::env::consts::ARCH,
            "version": env!("CARGO_PKG_VERSION"),
            // The preflight calls only read the grants. The request variants would show a prompt.
            "permissions": {
                "accessibility": unsafe { AXIsProcessTrusted() },
                "screenRecording": unsafe { CGPreflightScreenCaptureAccess() },
            },
            "screenLocked": screen::locked(),
        }))
    }

    fn windows(&self, sel: &AppSelector) -> Reply {
        let apps: Vec<screen::App> = screen::running().into_iter().filter(|a| screen::matches(a, sel)).collect();
        if apps.is_empty() {
            return Err(ProtoError::new("app_not_found", "No running app matches: launch it first, or check the bundle id, name or pid."));
        }
        let pids: Vec<i32> = apps.iter().map(|a| a.pid).collect();
        let trusted = unsafe { AXIsProcessTrusted() };
        let mut out = vec![];
        for w in screen::list(screen::LIST_ALL) {
            if !pids.contains(&w.pid) || w.layer != 0 || w.bounds.width < 2.0 || w.bounds.height < 2.0 {
                continue;
            }
            let mut title = screen::title_of(w.id);
            let mut minimized = false;
            if trusted {
                let app = ax::app_element(w.pid);
                if let Some((el, _)) = ax::app_windows(&app).into_iter().find(|(_, id)| *id == Some(w.id)) {
                    let v = ax::attrs(&el, &["AXTitle", "AXMinimized"]);
                    if title.is_empty() {
                        title = v[0].text();
                    }
                    minimized = v[1].bool().unwrap_or(false);
                }
            }
            let (cx, cy) = w.bounds.center();
            out.push(json!({
                "windowId": w.id,
                "pid": w.pid,
                "title": title,
                "bounds": w.bounds,
                "scale": screen::scale_at(cx, cy),
                "onScreen": w.on_screen,
                "minimized": minimized,
            }));
        }
        Ok(Value::Array(out))
    }

    fn launch(&self, sel: &AppSelector, args: &[String], urls: &[String]) -> Reply {
        // The one candidate, NSWorkspace with activates off, is behind a switch until the spike
        // harness's monitor says it keeps the app's window under the user's
        // (SCREENPLAY_NATIVE_LAUNCH=nsworkspace).
        if std::env::var("SCREENPLAY_NATIVE_LAUNCH").as_deref() != Ok("nsworkspace") {
            return Err(ProtoError::new(
                "no_background_launch",
                "macOS has no launch route that keeps a new app's window under yours: start the app yourself, or with Cua Driver's launch_app, then call windows.",
            ));
        }
        let pid = screen::launch_inactive(sel, args, urls)?;
        Ok(json!({ "pid": pid, "route": "NSWorkspace.openApplication(activates: false)" }))
    }

    fn verbs_for(w: &Walked, el: &AXUIElement) -> Vec<&'static str> {
        let acts = ax::actions(el);
        let mut v = vec![];
        let has = |a: &str| acts.iter().any(|x| x == a);
        if has("AXPress") {
            v.push("press");
        }
        let role = w.info.role.as_str();
        if matches!(role, "AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField") {
            if ax::settable(el, "AXSelectedText") || ax::settable(el, "AXValue") {
                v.push("type");
            }
            if ax::settable(el, "AXSelectedTextRange") {
                v.push("selectAll");
            }
            if ax::settable(el, "AXValue") {
                v.push("setValue");
            }
        }
        if role == "AXSlider" || role == "AXIncrementor" {
            if has("AXIncrement") {
                v.push("increment");
            }
            if has("AXDecrement") {
                v.push("decrement");
            }
            if ax::settable(el, "AXValue") {
                v.push("setRange");
            }
        } else if matches!(role, "AXCheckBox" | "AXRadioButton" | "AXPopUpButton") && ax::settable(el, "AXValue") {
            v.push("setValue");
        }
        if role == "AXScrollArea" {
            v.push("scroll");
        } else if has("AXScrollToVisible") {
            v.push("scroll");
        }
        v
    }

    fn node_json(&self, win: &Win, i: usize, w: &Walked, with_verbs: bool) -> Value {
        let info: &Info = &w.info;
        let mut n = json!({
            "ref": format!("{}.{}", self.generation, i),
            "role": info.role(),
            "nativeRole": if info.subrole.is_empty() { info.role.clone() } else { format!("{}/{}", info.role, info.subrole) },
            "name": info.name(),
            "rect": info.rect.map(|r| win.stage(r)),
            "enabled": info.enabled,
            "focused": info.focused,
            "actions": if with_verbs { Self::verbs_for(w, &w.el) } else { vec![] },
        });
        if !info.id.is_empty() {
            n["id"] = json!(info.id);
        }
        if matches!(info.role.as_str(), "AXTextField" | "AXTextArea" | "AXComboBox") {
            if let ffi::Val::Range(r) = ax::attr_or(&w.el, "AXSelectedTextRange") {
                n["selection"] = json!({ "start": r.location, "length": r.length });
            }
        }
        match &info.value {
            ffi::Val::Str(s) => n["value"] = json!(s),
            ffi::Val::Num(x) => n["value"] = json!(x),
            ffi::Val::Bool(b) => n["value"] = json!(b),
            _ => {}
        }
        n
    }

    fn inventory(&mut self, window_id: u64, max: usize) -> Reply {
        let win = self.find_window(window_id)?;
        let (walked, complete) = ax::walk(&win.el, max);
        self.generation += 1;
        self.refs = walked.iter().map(|w| w.el.clone()).collect();
        self.refs_window = window_id;
        let nodes: Vec<Value> = walked.iter().enumerate().map(|(i, w)| self.node_json(&win, i, w, true)).collect();
        Ok(json!({ "nodes": nodes, "complete": complete }))
    }

    /// The one element a target names, or a typed error.
    pub fn resolve(&self, win: &Win, target: &Target) -> Result<AXUIElement, ProtoError> {
        match target {
            Target::Ref(r) => {
                let (g, i) = r
                    .split_once('.')
                    .and_then(|(g, i)| Some((g.parse::<u32>().ok()?, i.parse::<usize>().ok()?)))
                    .ok_or_else(|| ProtoError::new("bad_params", format!("ref \"{r}\" is not one an inventory gave")))?;
                if g != self.generation || self.refs_window != win.id as u64 {
                    return Err(ProtoError::new("stale_ref", format!("ref {r} is from an earlier inventory: call inventory again and use its refs.")));
                }
                self.refs.get(i).cloned().ok_or_else(|| ProtoError::new("stale_ref", format!("ref {r} is not in the last inventory.")))
            }
            Target::Id(id) => {
                let (walked, _) = ax::walk(&win.el, 5000);
                let found: Vec<&Walked> = walked.iter().filter(|w| &w.info.id == id).collect();
                match found.len() {
                    0 => Err(ProtoError::new("target_not_found", format!("No element has id \"{id}\" in window {}: check the inventory.", win.id))),
                    1 => Ok(found[0].el.clone()),
                    n => Err(ProtoError::new("target_ambiguous", format!("{n} elements have id \"{id}\": name it by role and name with nth instead."))),
                }
            }
            Target::Role { role, name, nth } => {
                let (walked, _) = ax::walk(&win.el, 5000);
                let found: Vec<&Walked> = walked
                    .iter()
                    .filter(|w| {
                        let r = &w.info.role;
                        (w.info.role() == role || r == role || r.trim_start_matches("AX").eq_ignore_ascii_case(role))
                            && name.as_ref().is_none_or(|n| &w.info.name() == n)
                    })
                    .collect();
                let what = format!("{role}{}", name.as_ref().map(|n| format!(" \"{n}\"")).unwrap_or_default());
                match (found.len(), nth) {
                    (0, _) => Err(ProtoError::new("target_not_found", format!("No {what} in window {}: check the inventory.", win.id))),
                    (_, Some(k)) => found.get(*k).map(|w| w.el.clone()).ok_or_else(|| {
                        ProtoError::new("target_not_found", format!("Only {} of {what}: nth {k} is past the end.", found.len()))
                    }),
                    (1, None) => Ok(found[0].el.clone()),
                    (n, None) => Err(ProtoError::new("target_ambiguous", format!("{n} elements match {what}: add nth, or name it by id."))),
                }
            }
        }
    }

    fn rects(&self, window_id: u64, targets: &[Target]) -> Reply {
        let win = self.find_window(window_id)?;
        let t = now_ms();
        let rects: Vec<Value> = targets
            .iter()
            .map(|tg| match self.resolve(&win, tg) {
                Ok(el) => ax::rect_of(&el).map(|r| json!(win.stage(r))).unwrap_or(Value::Null),
                Err(_) => Value::Null,
            })
            .collect();
        Ok(json!({ "t": t, "rects": rects }))
    }
}

impl Backend for Mac {
    fn handle(&mut self, command: Command) -> Reply {
        match command {
            Command::Hello => self.hello(),
            Command::Windows { app } => self.windows(&app),
            Command::Launch { app, args, urls } => self.launch(&app, &args, &urls),
            Command::Inventory { window_id, max } => self.inventory(window_id, max),
            Command::Act(p) => act::act(self, p),
            Command::Rects { window_id, targets } => self.rects(window_id, &targets),
            Command::CaptureStart(p) => {
                if self.capture.is_some() {
                    return Err(ProtoError::new("capture_running", "A capture is already running: stop it first."));
                }
                let (running, result) = capture::start(&p, self.out.clone())?;
                self.capture = Some(running);
                Ok(result)
            }
            Command::CaptureStop => match self.capture.take() {
                Some(c) => c.stop(),
                None => Err(ProtoError::new("capture_not_running", "No capture is running: call captureStart first.")),
            },
            Command::Quit => Ok(json!({})),
        }
    }
}

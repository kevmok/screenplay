//! The Windows half: UI Automation for seeing and acting, Win32 Edit and menu messages where UIA
//! has no measured background route, Windows.Graphics.Capture for recording. Nothing here moves
//! the pointer, sends real input, activates an app or raises a window; WINDOWS-RESULTS.md has the
//! measurements behind each route.

mod capture;
mod win32;

use crate::protocol::*;
use crate::Backend;
use ::windows::Win32::{System::Com::*, UI::Accessibility::*};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use win32::*;

pub struct Win {
    automation: Option<IUIAutomation6>,
    init_error: Option<String>,
    /// Elements the last inventory handed out.
    refs: Refs<IUIAutomationElement>,
    capture: Option<capture::Capture>,
}

pub(crate) fn os_error(e: ::windows::core::Error) -> ProtoError {
    eprintln!("Windows API: {e}");
    ProtoError::new(
        "os_error",
        format!("A Windows call failed ({e}): check that the target window is responsive and accessible at the same integrity level."),
    )
}

trait Api<T> {
    fn api(self) -> Result<T, ProtoError>;
}
impl<T> Api<T> for ::windows::core::Result<T> {
    fn api(self) -> Result<T, ProtoError> {
        self.map_err(os_error)
    }
}

fn screen_locked_error() -> ProtoError {
    ProtoError::new(
        "screen_locked",
        "The workstation is locked, and Windows shows the lock screen instead of the desktop: unlock it, or record in isolated mode.",
    )
}

impl Win {
    pub fn new() -> Self {
        unsafe {
            set_dpi_awareness();
        }
        let automation = unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED)
                .ok()
                .and_then(|_| CoCreateInstance::<_, IUIAutomation6>(&CUIAutomation8, None, CLSCTX_INPROC_SERVER))
                .and_then(|a| {
                    a.SetAutoSetFocus(false)?;
                    a.SetConnectionTimeout(2000)?;
                    a.SetTransactionTimeout(3000)?;
                    Ok(a)
                })
        };
        let (automation, init_error) = match automation {
            Ok(a) => (Some(a), None),
            Err(e) => (None, Some(e.to_string())),
        };
        Win { automation, init_error, refs: Refs::new(), capture: None }
    }

    fn uia(&self) -> Result<&IUIAutomation6, ProtoError> {
        self.automation.as_ref().ok_or_else(|| {
            ProtoError::new(
                "accessibility_unavailable",
                format!(
                    "Restart the helper after resolving UI Automation initialization: {}.",
                    self.init_error.as_deref().unwrap_or("unknown error")
                ),
            )
        })
    }

    /// The window a command that needs the desktop names, or `screen_locked`.
    fn window(&self, id: &str) -> Result<isize, ProtoError> {
        let h = hwnd(id)?;
        if screen_locked() {
            return Err(screen_locked_error());
        }
        Ok(h)
    }

    fn root(&self, h: isize) -> Result<IUIAutomationElement, ProtoError> {
        unsafe { self.uia()?.ElementFromHandle(::windows::Win32::Foundation::HWND(h as *mut _)).api() }
    }

    fn hello(&self) -> Reply {
        Ok(json!({
            "os": "windows",
            "arch": std::env::consts::ARCH,
            "version": env!("CARGO_PKG_VERSION"),
            // Windows asks for neither: UIA and window capture need no grant.
            "permissions": { "accessibility": true, "screenRecording": true },
            "screenLocked": screen_locked(),
        }))
    }

    fn inventory(&mut self, window: &str, max: usize) -> Reply {
        // Every inventory call retires the refs before it, even one that fails.
        self.refs.begin(window);
        let h = self.window(window)?;
        let root = self.root(h)?;
        let a = self.uia()?;
        let mut found = Vec::new();
        let complete;
        unsafe {
            let cache = value_cache(a)?;
            for p in [
                UIA_ControlTypePropertyId,
                UIA_BoundingRectanglePropertyId,
                UIA_IsEnabledPropertyId,
                UIA_HasKeyboardFocusPropertyId,
            ] {
                cache.AddProperty(p).api()?;
            }
            for p in [
                UIA_InvokePatternId,
                UIA_ScrollPatternId,
                UIA_ScrollItemPatternId,
            ] {
                cache.AddPattern(p).api()?;
            }
            cache.SetTreeScope(TreeScope_Element).api()?;
            let walker = a.ControlViewWalker().api()?;
            let root = root.BuildUpdatedCache(&cache).api()?;
            let mut stack = vec![root];
            while let Some(e) = stack.pop() {
                if found.len() == max {
                    stack.push(e);
                    break;
                }
                // The initial root's siblings belong to the desktop, not the target.
                if !found.is_empty() {
                    if let Ok(sibling) = walker.GetNextSiblingElementBuildCache(&e, &cache) {
                        stack.push(sibling);
                    }
                }
                if let Ok(child) = walker.GetFirstChildElementBuildCache(&e, &cache) {
                    stack.push(child);
                }
                found.push(e);
            }
            complete = stack.is_empty();
        }
        let mut nodes = Vec::new();
        for e in found {
            let mut node = unsafe {
                let control = e.CachedControlType().api()?.0;
                let mut n = json!({
                    "role": role(control),
                    "nativeRole": native_role(control),
                    "name": e.CachedName().api()?.to_string(),
                    "rect": stage_rect(h, e.CachedBoundingRectangle().api()?),
                    "enabled": e.CachedIsEnabled().api()?.as_bool(),
                    "focused": e.CachedHasKeyboardFocus().api()?.as_bool(),
                    "actions": actions(&e),
                });
                let id = e.CachedAutomationId().api()?.to_string();
                if !id.is_empty() {
                    n["id"] = json!(id);
                }
                if let Some(v) = cached_value(&e) {
                    n["value"] = v;
                }
                let native = e.CachedNativeWindowHandle().map(|v| v.0 as isize).unwrap_or(0);
                if native != 0 && edit_class(native) {
                    if let Ok((start, end)) = selection(native) {
                        n["selection"] = json!({ "start": start, "length": end.saturating_sub(start) });
                    }
                }
                n
            };
            node["ref"] = json!(self.refs.push(e));
            nodes.push(node);
        }
        Ok(json!({ "nodes": nodes, "complete": complete }))
    }

    /// The one element a target names, or a typed error.
    fn resolve(&self, window: &str, h: isize, target: &Target) -> Result<IUIAutomationElement, ProtoError> {
        if let Target::Ref(r) = target {
            return self.refs.get(window, r);
        }
        let root = self.root(h)?;
        let mut found = vec![];
        unsafe {
            let a = self.uia()?;
            let cache = a.CreateCacheRequest().api()?;
            match target {
                Target::Id(_) => cache.AddProperty(UIA_AutomationIdPropertyId).api()?,
                Target::Role { name, .. } => {
                    cache.AddProperty(UIA_ControlTypePropertyId).api()?;
                    if name.is_some() {
                        cache.AddProperty(UIA_NamePropertyId).api()?;
                    }
                }
                Target::Ref(_) => unreachable!(),
            }
            let all = root.FindAllBuildCache(TreeScope_Subtree, &a.CreateTrueCondition().api()?, &cache).api()?;
            for i in 0..all.Length().api()? {
                let e = all.GetElement(i).api()?;
                let matched = match target {
                    Target::Id(id) => e.CachedAutomationId().api()? == id.as_str(),
                    Target::Role { role: r, name, .. } => {
                        let control = e.CachedControlType().api()?.0;
                        (role(control).eq_ignore_ascii_case(r) || native_role(control).eq_ignore_ascii_case(r))
                            && match name {
                                Some(n) => e.CachedName().api()? == n.as_str(),
                                None => true,
                            }
                    }
                    Target::Ref(_) => unreachable!(),
                };
                if matched {
                    if matches!(target, Target::Role { nth: Some(k), .. } if *k == found.len()) {
                        return Ok(e);
                    }
                    found.push(e);
                }
            }
        }
        match target {
            Target::Id(id) => match found.len() {
                0 => Err(ProtoError::new(
                    "target_not_found",
                    format!("No element has id \"{id}\" in window {window}: check the inventory."),
                )),
                1 => Ok(found.remove(0)),
                n => Err(ProtoError::new(
                    "target_ambiguous",
                    format!("{n} elements have id \"{id}\": name it by role and name with nth instead."),
                )),
            },
            Target::Role { role, name, nth } => {
                let what = format!("{role}{}", name.as_ref().map(|n| format!(" \"{n}\"")).unwrap_or_default());
                match (found.len(), nth) {
                    (0, _) => Err(ProtoError::new(
                        "target_not_found",
                        format!("No {what} in window {window}: check the inventory."),
                    )),
                    (n, Some(k)) => Err(ProtoError::new(
                        "target_not_found",
                        format!("Only {n} of {what}: nth {k} is past the end."),
                    )),
                    (1, None) => Ok(found.remove(0)),
                    (n, None) => Err(ProtoError::new(
                        "target_ambiguous",
                        format!("{n} elements match {what}: add nth, or name it by id."),
                    )),
                }
            }
            Target::Ref(_) => unreachable!(),
        }
    }

    fn rects(&self, window: &str, targets: &[Target]) -> Reply {
        let h = self.window(window)?;
        let rects: Vec<Option<Rect>> = targets
            .iter()
            .map(|t| {
                self.resolve(window, h, t)
                    .ok()
                    .and_then(|e| unsafe { e.CurrentBoundingRectangle().ok() })
                    .map(|r| stage_rect(h, r))
            })
            .collect();
        Ok(json!({ "t": now_ms(), "rects": rects, "bounds": logical_bounds(h), "minimized": minimized(h) }))
    }

    fn act(&self, p: &ActParams) -> Reply {
        let start = Instant::now();
        validate_route(&p.verb, p.route.as_deref())?;
        let h = self.window(&p.window_id)?;
        // `menu` acts on the window's own menu bar, so its target is optional.
        let e = match &p.target {
            Some(t) => Some(self.resolve(&p.window_id, h, t)?),
            None => None,
        };
        let verify = Duration::from_millis(p.verify_ms.unwrap_or(1000));
        let before_guard = guard();
        // Only diff the subtree for routes whose receipts include changes on other controls.
        let tree = match p.verb {
            Verb::Press | Verb::SelectAll | Verb::Menu { .. } | Verb::Scroll { to_visible: true, .. } => {
                Some(self.root(h)?)
            }
            _ => None,
        };
        let before = if let Some(root) = &tree {
            unsafe { state_tree(root, self.uia()?)? }
        } else {
            json!([])
        };
        let mut expected: Option<Value> = None;
        let mut old: Option<Value> = None;
        let mut scrolled: Option<(IUIAutomationScrollPattern, [f64; 2])> = None;
        let route;
        unsafe {
            if let Some(e) = &e {
                if !e.CurrentIsEnabled().api()?.as_bool() {
                    return Err(ProtoError::new("disabled", "Enable the target before acting on it."));
                }
            }
            let target = || e.as_ref().expect("checked in protocol: every verb but menu has a target");
            let native = match &e {
                Some(e) => e.CurrentNativeWindowHandle().api()?.0 as isize,
                None => 0,
            };
            let edit = is_edit(native, h);
            let control = match &e {
                Some(e) => e.CurrentControlType().api()?,
                None => UIA_WindowControlTypeId,
            };
            // The one route each verb has here, chosen before acting so `args.route` can be checked.
            route = match &p.verb {
                Verb::Type { .. } if edit => "EM_REPLACESEL",
                Verb::SetValue { .. } if edit => "WM_SETTEXT",
                Verb::Type { .. } | Verb::SetValue { .. } => {
                    return Err(no_safe_route(
                        "This element is not a native Edit or RichEdit control, and UIA ValuePattern writes have no measured background route",
                    ))
                }
                Verb::SelectAll if edit => "EM_SETSEL",
                Verb::SelectAll => "UIA.TextPattern.DocumentRange.Select",
                Verb::Press if control == UIA_CheckBoxControlTypeId => "UIA.Toggle",
                Verb::Press if control == UIA_ButtonControlTypeId => "UIA.Invoke",
                Verb::Press => {
                    return Err(no_safe_route(
                        "Only buttons (UIA Invoke) and checkboxes (UIA Toggle) have a measured background press",
                    ))
                }
                Verb::Increment | Verb::Decrement | Verb::SetRange { .. } => "UIA.RangeValue.SetValue",
                Verb::Scroll { to_visible: true, .. } => "UIA.ScrollItem.ScrollIntoView",
                Verb::Scroll { .. } => "UIA.Scroll.Scroll",
                Verb::Menu { .. } => "WM_COMMAND(GetMenu/GetMenuItemID)",
            };
            if let Some(r) = p.route.as_deref() {
                if r != route {
                    return Err(ProtoError::new(
                        "bad_params",
                        format!("{} on this element has one route on Windows, {route}: drop args.route or name that one.", p.verb.name()),
                    ));
                }
            }
            match &p.verb {
                Verb::Type { text } => {
                    let current = edit_text(native)?;
                    old = Some(json!(current));
                    let (a, b) = selection(native)?;
                    let mut units: Vec<u16> = current.encode_utf16().collect();
                    let a = (a as usize).min(units.len());
                    let b = (b as usize).min(units.len());
                    units.splice(a..b, text.encode_utf16());
                    expected = Some(json!(String::from_utf16_lossy(&units)));
                    send_text(native, 0x00c2, 1, text)?;
                }
                Verb::SetValue { value: v } => {
                    let text = v.as_str().ok_or_else(|| {
                        ProtoError::new("bad_params", "setValue on a Windows text field takes a string value.")
                    })?;
                    old = value(target());
                    expected = Some(json!(text));
                    send_text(native, 0x000c, 0, text)?;
                }
                Verb::SelectAll => {
                    if edit {
                        send(native, 0x00b1, 0, -1)?;
                    } else {
                        let tp: IUIAutomationTextPattern = target()
                            .GetCurrentPatternAs(UIA_TextPatternId)
                            .map_err(|_| no_safe_route("This element has neither an Edit control nor a UIA TextPattern"))?;
                        tp.DocumentRange().api()?.Select().api()?;
                    }
                }
                Verb::Press => {
                    if route == "UIA.Toggle" {
                        let tp: IUIAutomationTogglePattern = target()
                            .GetCurrentPatternAs(UIA_TogglePatternId)
                            .map_err(|_| no_safe_route("This checkbox has no UIA TogglePattern"))?;
                        tp.Toggle().api()?;
                    } else {
                        self.uia()?.SetAutoSetFocus(false).api()?;
                        if self.uia()?.AutoSetFocus().api()?.as_bool() {
                            return Err(no_safe_route("UI Automation would move focus to the button (AutoSetFocus stayed on)"));
                        }
                        let ip: IUIAutomationInvokePattern = target()
                            .GetCurrentPatternAs(UIA_InvokePatternId)
                            .map_err(|_| no_safe_route("This button has no UIA InvokePattern"))?;
                        ip.Invoke().api()?;
                    }
                }
                Verb::Increment | Verb::Decrement | Verb::SetRange { .. } => {
                    let rp: IUIAutomationRangeValuePattern = target()
                        .GetCurrentPatternAs(UIA_RangeValuePatternId)
                        .map_err(|_| no_safe_route("This element has no UIA RangeValuePattern"))?;
                    if rp.CurrentIsReadOnly().api()?.as_bool() {
                        return Err(no_safe_route("This element's UIA RangeValue is read-only"));
                    }
                    let current = rp.CurrentValue().api()?;
                    let val = match &p.verb {
                        Verb::SetRange { value } => *value,
                        Verb::Increment => current + rp.CurrentSmallChange().api()?,
                        _ => current - rp.CurrentSmallChange().api()?,
                    };
                    if val < rp.CurrentMinimum().api()? || val > rp.CurrentMaximum().api()? {
                        return Err(ProtoError::new(
                            "out_of_range",
                            "Choose a value within the target's minimum and maximum.",
                        ));
                    }
                    rp.SetValue(val).api()?;
                    old = Some(json!(current));
                    expected = Some(json!(val));
                }
                Verb::Scroll { dx, dy, to_visible } => {
                    if *to_visible {
                        let sp: IUIAutomationScrollItemPattern = target()
                            .GetCurrentPatternAs(UIA_ScrollItemPatternId)
                            .map_err(|_| no_safe_route("This element has no UIA ScrollItemPattern"))?;
                        sp.ScrollIntoView().api()?;
                    } else {
                        let sp: IUIAutomationScrollPattern = target()
                            .GetCurrentPatternAs(UIA_ScrollPatternId)
                            .map_err(|_| no_safe_route("This element has no UIA ScrollPattern"))?;
                        let at = [
                            sp.CurrentHorizontalScrollPercent().api()?,
                            sp.CurrentVerticalScrollPercent().api()?,
                        ];
                        sp.Scroll(scroll_amount(*dx), scroll_amount(*dy)).api()?;
                        scrolled = Some((sp, at));
                    }
                }
                Verb::Menu { path } => {
                    let id = menu_command(h, path)?;
                    send(h, 0x0111, id as usize, 0)?;
                }
            }
        }
        // Read the window (or target) back until it changes or the time is up.
        let end = Instant::now() + verify;
        let values_equal = |a: Option<&Value>, b: Option<&Value>| match (a, b) {
            (Some(Value::String(x)), Some(Value::String(y))) => {
                x.trim_end_matches(['\r', '\n']) == y.trim_end_matches(['\r', '\n'])
            }
            _ => a == b,
        };
        let mut after = json!([]);
        let mut observed: Option<Value> = None;
        let mut scroll_after: Option<([f64; 2], [f64; 2])> = None;
        let changed = if let Some(root) = &tree {
            after = unsafe { state_tree(root, self.uia()?)? };
            while after == before && Instant::now() < end {
                std::thread::sleep(Duration::from_millis(25));
                after = unsafe { state_tree(root, self.uia()?)? };
            }
            observed = e.as_ref().and_then(|e| unsafe { value(e) });
            before != after
        } else if let Some((sp, at)) = &scrolled {
            loop {
                let now = (|| unsafe {
                    Some([
                        sp.CurrentHorizontalScrollPercent().ok()?,
                        sp.CurrentVerticalScrollPercent().ok()?,
                    ])
                })();
                if let Some(cur) = now {
                    scroll_after = Some((*at, cur));
                    if (cur[0] - at[0]).abs() > 1e-4 || (cur[1] - at[1]).abs() > 1e-4 {
                        break true;
                    }
                }
                if Instant::now() >= end {
                    break false;
                }
                std::thread::sleep(Duration::from_millis(12));
            }
        } else {
            loop {
                observed = e.as_ref().and_then(|e| unsafe { value(e) });
                let diff = !values_equal(old.as_ref(), observed.as_ref());
                let matches = expected.is_none() || values_equal(expected.as_ref(), observed.as_ref());
                if diff && matches {
                    break true;
                }
                if Instant::now() >= end {
                    break diff && matches;
                }
                std::thread::sleep(Duration::from_millis(12));
            }
        };
        if before_guard != guard() {
            return Err(ProtoError::new(
                "disturbance",
                "Foreground, focus, pointer or input state changed during the action: stop using this route and record in isolated mode.",
            ));
        }
        let expected_matches = expected.is_none() || values_equal(expected.as_ref(), observed.as_ref());
        let proof = match (&p.verb, &e) {
            (Verb::SelectAll, Some(e)) => unsafe { selection_proof(e, h) },
            _ => None,
        };
        if !changed || !expected_matches || (matches!(p.verb, Verb::SelectAll) && proof.is_none()) {
            return Err(ProtoError::new(
                "no_effect",
                format!("{route} reported success but the read-back did not show the effect: this app ignores that route here, so the step can't run in the background."),
            ));
        }
        let effect = effect(&p.verb, old.as_ref(), observed.as_ref(), proof.as_ref(), scroll_after, &before, &after);
        let mut r = receipt(route, start.elapsed().as_secs_f64() * 1000.0, true, effect);
        r["state"] = json!({ "value": observed, "selection": proof, "changes": differences(&before, &after) });
        Ok(r)
    }

    fn capture_window(&self, p: &CaptureParams) -> Result<isize, ProtoError> {
        if self.capture.is_some() {
            return Err(ProtoError::new("capture_running", "A capture is already running: stop it first."));
        }
        if p.cursor {
            return Err(ProtoError::new(
                "bad_params",
                "cursor: true is not supported on Windows: the capture always leaves the pointer out, and screenplay draws its own.",
            ));
        }
        if p.filter != "window" {
            return Err(ProtoError::new(
                "bad_params",
                format!("No capture filter \"{}\" on Windows: only \"window\".", p.filter),
            ));
        }
        hwnd(&p.window_id)
    }

    fn capture_start(&mut self, p: &CaptureParams, dir: &str) -> Reply {
        let h = self.capture_window(p)?;
        let cap = capture::Capture::start(h, dir, p.quality)?;
        let s = scale(h);
        let result = json!({
            "origin": cap.origin,
            "width": cap.width,
            "height": cap.height,
            "scale": s,
            "stage": { "width": cap.width as f64 / s, "height": cap.height as f64 / s },
            "bounds": logical_bounds(h),
            "filter": "window",
            "startMs": cap.started - cap.origin,
        });
        self.capture = Some(cap);
        Ok(result)
    }
}

impl Backend for Win {
    fn handle(&mut self, command: Command) -> Reply {
        match command {
            Command::Hello => self.hello(),
            Command::Windows { app } => Ok(json!(list_windows(&app)?)),
            Command::Launch { .. } => Err(ProtoError::new(
                "no_background_launch",
                "Windows has no measured launch route that keeps a new app's window under yours: start the app yourself, then call windows, or record in isolated mode.",
            )),
            Command::Inventory { window_id, max } => self.inventory(&window_id, max),
            Command::Act(p) => self.act(&p),
            Command::Rects { window_id, targets } => self.rects(&window_id, &targets),
            Command::Screenshot { params, path } => {
                capture::screenshot(self.capture_window(&params)?, &path, params.quality)
            }
            Command::CaptureStart { params, dir, .. } => self.capture_start(&params, &dir),
            Command::CaptureStop => match self.capture.take() {
                Some(c) => c.stop(),
                None => Err(ProtoError::new("capture_not_running", "No capture is running: call captureStart first.")),
            },
            Command::Quit => Ok(json!({})),
        }
    }
}

/// Reject unknown forced routes even when the target has no safe route for this verb.
fn validate_route(verb: &Verb, route: Option<&str>) -> Result<(), ProtoError> {
    let Some(route) = route else { return Ok(()) };
    let valid = match verb {
        Verb::Type { .. } => route == "EM_REPLACESEL",
        Verb::SetValue { .. } => route == "WM_SETTEXT",
        Verb::SelectAll => matches!(route, "EM_SETSEL" | "UIA.TextPattern.DocumentRange.Select"),
        Verb::Press => matches!(route, "UIA.Invoke" | "UIA.Toggle"),
        Verb::Increment | Verb::Decrement | Verb::SetRange { .. } => route == "UIA.RangeValue.SetValue",
        Verb::Scroll { to_visible: true, .. } => route == "UIA.ScrollItem.ScrollIntoView",
        Verb::Scroll { .. } => route == "UIA.Scroll.Scroll",
        Verb::Menu { .. } => route == "WM_COMMAND(GetMenu/GetMenuItemID)",
    };
    if valid {
        Ok(())
    } else {
        Err(ProtoError::new(
            "bad_params",
            format!("No Windows route \"{route}\" for {}: drop args.route or name a supported route.", verb.name()),
        ))
    }
}

/// UIA has no distance to scroll by, only steps: under 100 stage units is a small step (a line),
/// 100 or more a large one (a page).
fn scroll_amount(delta: f64) -> ScrollAmount {
    if delta == 0.0 {
        ScrollAmount_NoAmount
    } else if delta > 0.0 {
        if delta >= 100.0 {
            ScrollAmount_LargeIncrement
        } else {
            ScrollAmount_SmallIncrement
        }
    } else if delta <= -100.0 {
        ScrollAmount_LargeDecrement
    } else {
        ScrollAmount_SmallDecrement
    }
}

fn step_name(delta: f64) -> &'static str {
    if delta.abs() >= 100.0 {
        "a large step"
    } else {
        "a small step"
    }
}

fn differences(before: &Value, after: &Value) -> Value {
    let b = before.as_array().unwrap();
    let a = after.as_array().unwrap();
    json!(a
        .iter()
        .enumerate()
        .filter(|(i, v)| b.get(*i) != Some(v))
        .map(|(i, v)| json!({"index":i,"before":b.get(i),"after":v}))
        .collect::<Vec<_>>())
}

fn text_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.chars().take(60).collect(),
        Some(Value::Null) | None => String::new(),
        Some(v) => v.to_string(),
    }
}

/// The first change between two state trees, in a few words.
fn first_change(before: &Value, after: &Value) -> String {
    let (b, a) = (before.as_array().unwrap(), after.as_array().unwrap());
    let label = |s: &Value| {
        let id = s["id"].as_str().unwrap_or("");
        if id.is_empty() {
            format!("\"{}\"", s["name"].as_str().unwrap_or(""))
        } else {
            id.to_string()
        }
    };
    for (x, y) in b.iter().zip(a.iter()) {
        if x == y {
            continue;
        }
        if x["name"] != y["name"] {
            return format!("\"{}\" -> \"{}\"", text_of(x.get("name")), text_of(y.get("name")));
        }
        if x["value"] != y["value"] {
            return format!("{} \"{}\" -> \"{}\"", label(x), text_of(x.get("value")), text_of(y.get("value")));
        }
        return format!("{} changed", label(y));
    }
    if a.len() > b.len() {
        format!("{} new elements", a.len() - b.len())
    } else {
        format!("{} elements gone", b.len() - a.len())
    }
}

/// The receipt's `effect`: what the read-back showed, in a few words.
fn effect(
    verb: &Verb,
    old: Option<&Value>,
    observed: Option<&Value>,
    proof: Option<&Value>,
    scroll: Option<([f64; 2], [f64; 2])>,
    before: &Value,
    after: &Value,
) -> String {
    match verb {
        Verb::Type { text } => format!(
            "\"{text}\" inserted, text now {} characters",
            observed.and_then(Value::as_str).map(|s| s.encode_utf16().count()).unwrap_or(0)
        ),
        Verb::SetValue { .. } | Verb::Increment | Verb::Decrement | Verb::SetRange { .. } => {
            format!("value \"{}\" -> \"{}\"", text_of(old), text_of(observed))
        }
        Verb::SelectAll => format!(
            "selected all {} characters",
            proof.and_then(|p| p["text"].as_str()).map(|s| s.encode_utf16().count()).unwrap_or(0)
        ),
        Verb::Scroll { dx, dy, to_visible: false } => match scroll {
            Some(([h0, v0], [h1, v1])) => {
                let mut moved = vec![];
                if *dy != 0.0 {
                    moved.push(format!(
                        "{} {}: vertical {v0:.1}% -> {v1:.1}%",
                        if *dy > 0.0 { "down" } else { "up" },
                        step_name(*dy)
                    ));
                }
                if *dx != 0.0 {
                    moved.push(format!(
                        "{} {}: horizontal {h0:.1}% -> {h1:.1}%",
                        if *dx > 0.0 { "right" } else { "left" },
                        step_name(*dx)
                    ));
                }
                format!("scrolled {}", moved.join(", "))
            }
            None => format!("scrolled: {}", first_change(before, after)),
        },
        Verb::Scroll { .. } => format!("scrolled into view: {}", first_change(before, after)),
        Verb::Press | Verb::Menu { .. } => first_change(before, after),
    }
}

unsafe fn value(e: &IUIAutomationElement) -> Option<Value> {
    unsafe {
        if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId) {
            return p.CurrentValue().ok().map(|v| json!(v));
        }
        if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
            return p.CurrentValue().ok().map(|v| json!(v.to_string()));
        }
        if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
            return p.DocumentRange().ok()?.GetText(-1).ok().map(|v| json!(v.to_string()));
        }
        if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
            return p.CurrentToggleState().ok().map(|v| json!(v.0));
        }
        None
    }
}

/// Batch identity, pattern availability and scalar values in the UIA provider. Text ranges
/// still need a live read, as do the native Edit messages used for selection proof.
unsafe fn value_cache(a: &IUIAutomation6) -> Result<IUIAutomationCacheRequest, ProtoError> {
    unsafe {
        let cache = a.CreateCacheRequest().api()?;
        for property in [
            UIA_AutomationIdPropertyId,
            UIA_NamePropertyId,
            UIA_NativeWindowHandlePropertyId,
            UIA_RangeValueValuePropertyId,
            UIA_ValueValuePropertyId,
            UIA_ToggleToggleStatePropertyId,
        ] {
            cache.AddProperty(property).api()?;
        }
        for pattern in [UIA_RangeValuePatternId, UIA_ValuePatternId, UIA_TextPatternId, UIA_TogglePatternId] {
            cache.AddPattern(pattern).api()?;
        }
        Ok(cache)
    }
}

unsafe fn cached_value(e: &IUIAutomationElement) -> Option<Value> {
    unsafe {
        if let Ok(p) = e.GetCachedPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId) {
            return p.CachedValue().ok().map(|v| json!(v));
        }
        if let Ok(p) = e.GetCachedPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
            return p.CachedValue().ok().map(|v| json!(v.to_string()));
        }
        if let Ok(p) = e.GetCachedPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
            return p.DocumentRange().ok()?.GetText(-1).ok().map(|v| json!(v.to_string()));
        }
        if let Ok(p) = e.GetCachedPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
            return p.CachedToggleState().ok().map(|v| json!(v.0));
        }
        None
    }
}

unsafe fn actions(e: &IUIAutomationElement) -> Vec<&'static str> {
    unsafe {
        let mut actions = vec![];
        let r = e.CachedControlType().map(|v| v.0).unwrap_or(0);
        if (r == UIA_ButtonControlTypeId.0
            && e.GetCachedPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId).is_ok())
            || e.GetCachedPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId).is_ok()
        {
            actions.push("press");
        }
        let native = e.CachedNativeWindowHandle().map(|v| v.0 as isize).unwrap_or(0);
        if native != 0 && edit_class(native) {
            actions.extend(["type", "setValue", "selectAll"]);
        } else if e.GetCachedPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId).is_ok() {
            actions.push("selectAll");
        }
        if e.GetCachedPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId).is_ok() {
            actions.extend(["setRange", "increment", "decrement"]);
        }
        if e.GetCachedPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId).is_ok()
            || e.GetCachedPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId).is_ok()
        {
            actions.push("scroll");
        }
        actions
    }
}

unsafe fn state_tree(root: &IUIAutomationElement, a: &IUIAutomation6) -> Result<Value, ProtoError> {
    unsafe {
        // Build a fresh snapshot on each pass. Keep subtree order for changes on sibling controls.
        let cache = value_cache(a)?;
        cache.AddPattern(UIA_ScrollPatternId).api()?;
        cache.AddPattern(UIA_SelectionItemPatternId).api()?;
        cache.AddProperty(UIA_ScrollHorizontalScrollPercentPropertyId).api()?;
        cache.AddProperty(UIA_ScrollVerticalScrollPercentPropertyId).api()?;
        cache.AddProperty(UIA_SelectionItemIsSelectedPropertyId).api()?;
        let all = root.FindAllBuildCache(TreeScope_Subtree, &a.CreateTrueCondition().api()?, &cache).api()?;
        let mut states = vec![];
        for i in 0..all.Length().api()?.min(1000) {
            let e = all.GetElement(i).api()?;
            let mut state = json!({"id":e.CachedAutomationId().api()?.to_string(),"name":e.CachedName().api()?.to_string(),"value":cached_value(&e)});
            if let Ok(p) = e.GetCachedPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
                if let Ok(s) = p.GetSelection() {
                    let mut strings = vec![];
                    for j in 0..s.Length().api()? {
                        strings.push(s.GetElement(j).api()?.GetText(-1).api()?.to_string());
                    }
                    state["selection"] = json!(strings);
                }
            }
            if let Ok(p) = e.GetCachedPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId) {
                state["scroll"] =
                    json!([p.CachedHorizontalScrollPercent().api()?, p.CachedVerticalScrollPercent().api()?]);
            }
            if let Ok(p) = e.GetCachedPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) {
                state["selected"] = json!(p.CachedIsSelected().api()?.as_bool());
            }
            let native = e.CachedNativeWindowHandle().api()?.0 as isize;
            if edit_class(native) {
                state["nativeText"] = json!(edit_text(native)?);
                state["nativeSelection"] = json!(selection(native)?);
            }
            states.push(state);
        }
        Ok(Value::Array(states))
    }
}

unsafe fn selection_proof(e: &IUIAutomationElement, h: isize) -> Option<Value> {
    unsafe {
        let native = e.CurrentNativeWindowHandle().ok()?.0 as isize;
        if is_edit(native, h) {
            let text = edit_text(native).ok()?;
            let (start, end) = selection(native).ok()?;
            if !text.is_empty() && start == 0 && end as usize >= text.encode_utf16().count() {
                return Some(json!({"start":start,"end":end,"text":text}));
            }
        }
        let p: IUIAutomationTextPattern = e.GetCurrentPatternAs(UIA_TextPatternId).ok()?;
        let text = p.DocumentRange().ok()?.GetText(-1).ok()?.to_string();
        let selections = p.GetSelection().ok()?;
        if selections.Length().ok()? != 1 {
            return None;
        }
        let selected = selections.GetElement(0).ok()?.GetText(-1).ok()?.to_string();
        if !text.is_empty() && selected == text {
            Some(json!({"text":selected}))
        } else {
            None
        }
    }
}

/// UIA's own name for a control type, without the `ControlType.` prefix: `nativeRole`.
fn native_role(id: i32) -> &'static str {
    const NAMES: [&str; 41] = [
        "Button",
        "Calendar",
        "CheckBox",
        "ComboBox",
        "Edit",
        "Hyperlink",
        "Image",
        "ListItem",
        "List",
        "Menu",
        "MenuBar",
        "MenuItem",
        "ProgressBar",
        "RadioButton",
        "ScrollBar",
        "Slider",
        "Spinner",
        "StatusBar",
        "Tab",
        "TabItem",
        "Text",
        "ToolBar",
        "ToolTip",
        "Tree",
        "TreeItem",
        "Custom",
        "Group",
        "Thumb",
        "DataGrid",
        "DataItem",
        "Document",
        "SplitButton",
        "Window",
        "Pane",
        "Header",
        "HeaderItem",
        "Table",
        "TitleBar",
        "Separator",
        "SemanticZoom",
        "AppBar",
    ];
    usize::try_from(id - 50000).ok().and_then(|i| NAMES.get(i)).copied().unwrap_or("Custom")
}

/// The ARIA-style role, the same names the macOS mapping gives (src/macos/ax.rs `norm_role`), so
/// one scenario reads the same on both. UIA types with no macOS counterpart take their ARIA name.
fn role(id: i32) -> &'static str {
    match native_role(id) {
        "Button" | "SplitButton" => "button",
        "CheckBox" => "checkbox",
        "RadioButton" => "radio",
        "Edit" => "textbox",
        "ComboBox" => "combobox",
        "Text" => "text",
        "Slider" => "slider",
        "Spinner" => "spinbutton",
        "ScrollBar" => "scrollbar",
        "Image" => "img",
        "Hyperlink" => "link",
        "List" => "list",
        "ListItem" => "listitem",
        "DataGrid" | "Table" | "Calendar" => "grid",
        "DataItem" => "row",
        "Header" => "rowgroup",
        "HeaderItem" => "columnheader",
        "Tree" => "tree",
        "TreeItem" => "treeitem",
        "Tab" => "tablist",
        "TabItem" => "tab",
        "ToolBar" | "AppBar" => "toolbar",
        "MenuBar" => "menubar",
        "Menu" => "menu",
        "MenuItem" => "menuitem",
        "ProgressBar" => "progressbar",
        "Separator" => "separator",
        "Document" => "document",
        "Window" => "window",
        "StatusBar" => "status",
        "ToolTip" => "tooltip",
        "Group" | "Pane" | "TitleBar" => "group",
        _ => "generic",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unknown_routes_before_resolving_target_capabilities() {
        for verb in [
            Verb::Type { text: "x".into() },
            Verb::Press,
            Verb::SelectAll,
            Verb::Scroll { dx: 0.0, dy: 120.0, to_visible: false },
            Verb::Menu { path: vec!["Demo".into(), "Increment".into()] },
        ] {
            assert_eq!(validate_route(&verb, Some("unknown")).unwrap_err().code, "bad_params");
            assert!(validate_route(&verb, None).is_ok());
        }
        assert!(validate_route(&Verb::Type { text: "x".into() }, Some("EM_REPLACESEL")).is_ok());
        assert!(validate_route(&Verb::Press, Some("UIA.Invoke")).is_ok());
        assert!(validate_route(&Verb::Press, Some("UIA.Toggle")).is_ok());
        assert!(validate_route(&Verb::SelectAll, Some("EM_SETSEL")).is_ok());
        assert!(validate_route(&Verb::SelectAll, Some("UIA.TextPattern.DocumentRange.Select")).is_ok());
        assert_eq!(validate_route(&Verb::Press, Some("WM_SETTEXT")).unwrap_err().code, "bad_params");
    }

    #[test]
    fn roles_match_the_macos_names() {
        assert_eq!((role(50000), native_role(50000)), ("button", "Button"));
        assert_eq!((role(50004), native_role(50004)), ("textbox", "Edit"));
        assert_eq!((role(50002), native_role(50002)), ("checkbox", "CheckBox"));
        assert_eq!((role(50015), native_role(50015)), ("slider", "Slider"));
        assert_eq!((role(50011), native_role(50011)), ("menuitem", "MenuItem"));
        assert_eq!((role(50040), native_role(50040)), ("toolbar", "AppBar"));
        assert_eq!((role(49999), native_role(49999)), ("generic", "Custom"));
        assert_eq!((role(60000), native_role(60000)), ("generic", "Custom"));
    }

    #[test]
    fn scroll_steps_follow_the_distance() {
        assert_eq!(scroll_amount(0.0), ScrollAmount_NoAmount);
        assert_eq!(scroll_amount(40.0), ScrollAmount_SmallIncrement);
        assert_eq!(scroll_amount(120.0), ScrollAmount_LargeIncrement);
        assert_eq!(scroll_amount(-40.0), ScrollAmount_SmallDecrement);
        assert_eq!(scroll_amount(-100.0), ScrollAmount_LargeDecrement);
    }

    #[test]
    fn effects_are_short_sentences() {
        let before = json!([{ "id": "", "name": "Presses: 0", "value": null }]);
        let after = json!([{ "id": "", "name": "Presses: 1", "value": null }]);
        assert_eq!(first_change(&before, &after), "\"Presses: 0\" -> \"Presses: 1\"");
        let b = json!([{ "id": "Intensity", "name": "", "value": 50.0 }]);
        let a = json!([{ "id": "Intensity", "name": "", "value": 65.0 }]);
        assert_eq!(first_change(&b, &a), "Intensity \"50.0\" -> \"65.0\"");
        let more = json!([{ "id": "Intensity", "name": "", "value": 50.0 }, { "id": "x", "name": "", "value": null }]);
        assert_eq!(first_change(&b, &more), "1 new elements");
        assert_eq!(
            effect(
                &Verb::Scroll { dx: 0.0, dy: 120.0, to_visible: false },
                None,
                None,
                None,
                Some(([0.0, 0.0], [0.0, 8.79])),
                &b,
                &a
            ),
            "scrolled down a large step: vertical 0.0% -> 8.8%"
        );
        assert_eq!(
            effect(&Verb::SetRange { value: 65.0 }, Some(&json!(50.0)), Some(&json!(65.0)), None, None, &b, &a),
            "value \"50.0\" -> \"65.0\""
        );
    }
}

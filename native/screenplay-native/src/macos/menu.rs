//! App-menu commands. The candidate routes are all here so each can be measured by name
//! (`args.route`); the default is the one that passed the no-interruption check, and
//! native/README.md records why.

use super::act::{ax_failed, describe, digest, no_effect, wait_for};
use super::ax;
use super::ffi::*;
use super::{Mac, Win};
use crate::protocol::ProtoError;
use core_graphics::event::{CGEvent, CGEventFlags};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use std::time::Duration;

type Done = Result<(String, String), ProtoError>;

/// The default route. `AXPress` on the leaf item, with its menu closed, reaches only commands
/// that don't depend on the app being active; see README.
pub const DEFAULT_ROUTE: &str = "AXPress";

fn label_eq(a: &str, b: &str) -> bool {
    let n = |s: &str| s.trim().replace("...", "…");
    n(a) == n(b)
}

pub struct Path {
    /// The menu bar item, then each menu item down to the leaf.
    pub items: Vec<AXUIElement>,
}

pub fn resolve(app: &AXUIElement, path: &[String]) -> Result<Path, ProtoError> {
    let bar = ax::attr(app, "AXMenuBar").ok().and_then(Val::el).ok_or_else(|| {
        ProtoError::new("menu_not_found", "The app shows no menu bar to accessibility: it may be a background-only app.")
    })?;
    let mut items = vec![];
    let mut level: Vec<AXUIElement> = ax::attr_or(&bar, "AXChildren").els();
    for (i, label) in path.iter().enumerate() {
        let found = level
            .iter()
            .find(|e| label_eq(&ax::attr_or(e, "AXTitle").text(), label))
            .cloned()
            .ok_or_else(|| {
                let have: Vec<String> = level.iter().map(|e| ax::attr_or(e, "AXTitle").text()).filter(|t| !t.is_empty()).collect();
                ProtoError::new(
                    "menu_not_found",
                    format!("No \"{label}\" in {}: it has {}.", if i == 0 { "the menu bar".into() } else { format!("\"{}\"", path[i - 1]) }, have.join(", ")),
                )
            })?;
        // The menu under this item: its one AXMenu child.
        level = ax::attr_or(&found, "AXChildren")
            .els()
            .into_iter()
            .find(|c| ax::attr_or(c, "AXRole").str() == Some("AXMenu"))
            .map(|m| ax::attr_or(&m, "AXChildren").els())
            .unwrap_or_default();
        items.push(found);
    }
    Ok(Path { items })
}

fn mark(el: &AXUIElement) -> String {
    ax::attr_or(el, "AXMenuItemMarkChar").text()
}

pub fn run(m: &mut Mac, win: &Win, path: &[String], route: Option<&str>, allow_cua: bool, verify: Duration) -> Done {
    let explicit = route.is_some();
    let mut route = route.unwrap_or(DEFAULT_ROUTE).to_string();
    if route == "cua.invoke_menu" && !allow_cua {
        return Err(ProtoError::new(
            "cua_disabled",
            "Cua Driver routes are opt-in because they can activate the app or drop keystrokes: pass args.allowCua: true (or set app.cua: true) to allow them.",
        ));
    }
    let p = resolve(&win.app, path)?;
    let leaf = p.items.last().unwrap().clone();
    let top = p.items[0].clone();
    let disabled = ax::attr_or(&leaf, "AXEnabled").bool() == Some(false);
    if disabled {
        if !explicit && allow_cua {
            route = "cua.invoke_menu".to_string();
        } else if route != "cua.invoke_menu" {
            return Err(ProtoError::new(
                "menu_item_disabled",
                format!(
                    "\"{}\" is disabled while the app is in the background: an app enables some commands only for its active window. Set app.cua: true to allow the opt-in Cua route, or record in isolated mode.",
                    path.join(" > ")
                ),
            ));
        }
    }
    let before = digest(win);
    let mark_before = mark(&leaf);
    let fire = |e: &AXUIElement, a: &str| -> Result<(), ProtoError> {
        let err = ax::perform(e, a);
        if err != kAXErrorSuccess {
            return Err(ax_failed(a, err));
        }
        Ok(())
    };
    match route.as_str() {
        // The leaf, with its menu closed: no menu is drawn and nothing is opened.
        "AXPress" => fire(&leaf, "AXPress")?,
        "AXPick" => fire(&leaf, "AXPick")?,
        // Open the menu, then press the item: what a person does, and what draws the menu.
        "AXPress.open" | "AXShowMenu.open" => {
            fire(&top, if route == "AXPress.open" { "AXPress" } else { "AXShowMenu" })?;
            for e in &p.items[1..p.items.len() - 1] {
                let _ = ax::perform(e, "AXPress");
            }
            fire(&leaf, "AXPress")?;
        }
        "AXMenuItemCmdChar" => {
            let v = ax::attrs(&leaf, &["AXMenuItemCmdChar", "AXMenuItemCmdVirtualKey", "AXMenuItemCmdModifiers"]);
            let ch = v[0].text();
            if ch.is_empty() && v[1].num().is_none() {
                return Err(no_effect("AXMenuItemCmdChar", "the item has no key equivalent"));
            }
            post_key_equivalent(win.pid, &ch, v[1].num().map(|k| k as u16), v[2].num().unwrap_or(0.0) as u32);
        }
        "cua.invoke_menu" => {
            let c = super::cua::client(&mut m.cua)?;
            c.call("invoke_menu", serde_json::json!({ "pid": win.pid, "window_id": win.id, "path": path, "delivery_mode": "background" }))?;
        }
        other => {
            return Err(ProtoError::new(
                "bad_params",
                format!("menu has no route \"{other}\": use AXPress, AXPick, AXPress.open, AXShowMenu.open, AXMenuItemCmdChar or cua.invoke_menu."),
            ))
        }
    }
    let effect = wait_for(verify, || {
        let m = mark(&leaf);
        if m != mark_before {
            return Some(format!("\"{}\" mark \"{}\" -> \"{}\"", path.join(" > "), mark_before, m));
        }
        describe(&before, &digest(win))
    });
    // A route that opened the menu leaves nothing open behind it.
    if route.ends_with(".open") {
        let _ = ax::perform(&top, "AXCancel");
    }
    if let Some(e) = effect {
        return Ok((route, e));
    }
    if !explicit && allow_cua && route == DEFAULT_ROUTE {
        let c = super::cua::client(&mut m.cua)?;
        c.call("invoke_menu", serde_json::json!({ "pid": win.pid, "window_id": win.id, "path": path, "delivery_mode": "background" }))?;
        let retry = wait_for(verify, || {
            let m = mark(&leaf);
            if m != mark_before {
                return Some(format!("\"{}\" mark \"{}\" -> \"{}\"", path.join(" > "), mark_before, m));
            }
            describe(&before, &digest(win))
        });
        return retry
            .map(|e| ("cua.invoke_menu".to_string(), e))
            .ok_or_else(|| no_effect("cua.invoke_menu", "neither the window nor the item's mark changed"));
    }
    Err(no_effect(&route, "neither the window nor the item's mark changed"))
}

/// The item's key equivalent, as events addressed to the app's process only.
fn post_key_equivalent(pid: i32, ch: &str, vk: Option<u16>, mods: u32) {
    let Ok(src) = CGEventSource::new(CGEventSourceStateID::Private) else { return };
    // AXMenuItemCmdModifiers: 0 is Command; 1 Shift, 2 Option, 4 Control, 8 no Command.
    let mut flags = CGEventFlags::empty();
    if mods & 8 == 0 {
        flags |= CGEventFlags::CGEventFlagCommand;
    }
    if mods & 1 != 0 {
        flags |= CGEventFlags::CGEventFlagShift;
    }
    if mods & 2 != 0 {
        flags |= CGEventFlags::CGEventFlagAlternate;
    }
    if mods & 4 != 0 {
        flags |= CGEventFlags::CGEventFlagControl;
    }
    let lower = ch.to_lowercase();
    let key = vk.unwrap_or_else(|| key_code(&lower));
    for down in [true, false] {
        if let Ok(e) = CGEvent::new_keyboard_event(src.clone(), key, down) {
            e.set_flags(flags);
            if !lower.is_empty() {
                e.set_string(&lower);
            }
            e.post_to_pid(pid);
        }
    }
}

/// ANSI key codes for letters, for an item that gives only its character.
fn key_code(ch: &str) -> u16 {
    const KEYS: &str = "asdfhgzxcv\u{0}bqweryt123465=97-80]ou[ip\u{0}lj'k;\\,/nm.";
    ch.chars().next().and_then(|c| KEYS.chars().position(|k| k == c)).map(|i| i as u16).unwrap_or(0)
}

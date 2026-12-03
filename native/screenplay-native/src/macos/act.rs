//! The verbs. Each has one default route, chosen because it passed the no-interruption check
//! (native/README.md has the measurements), and is verified by reading the app's state back. A
//! route that reports success with no visible effect fails with `no_effect`.

use super::ax;
use super::ffi::*;
use super::{no_safe_route, Mac, Win};
use crate::protocol::*;
use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;
use core_graphics::event::CGEvent;
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use serde_json::Value;
use std::time::{Duration, Instant};

type Done = Result<(String, String), ProtoError>;

pub fn act(m: &mut Mac, p: ActParams) -> Reply {
    let t0 = Instant::now();
    let win = m.find_window(p.window_id)?;
    let verify = Duration::from_millis(p.verify_ms.unwrap_or(1000));
    let route = p.route.as_deref();
    let done: Done = match &p.verb {
        Verb::Menu { path } => super::menu::run(m, &win, path, route, verify),
        verb => {
            let el = m.resolve(&win, p.target.as_ref().expect("checked in protocol"))?;
            match verb {
                Verb::Press => press(&win, &el, verify),
                Verb::Type { text } => type_text(&win, &el, text, route, verify),
                Verb::SelectAll => select_all(&el, verify),
                Verb::SetValue { value } => set_value(&el, value, verify),
                Verb::Increment => step(&el, "AXIncrement", 1.0, verify),
                Verb::Decrement => step(&el, "AXDecrement", -1.0, verify),
                Verb::SetRange { value } => set_range(&el, *value, verify),
                Verb::Scroll { dx, dy, to_visible } => scroll(&win, &el, *dx, *dy, *to_visible, verify),
                Verb::Menu { .. } => unreachable!(),
            }
        }
    };
    let (route, effect) = done?;
    Ok(receipt(&route, t0.elapsed().as_secs_f64() * 1000.0, true, effect))
}

pub fn ax_failed(what: &str, err: AXError) -> ProtoError {
    ProtoError::new(
        "ax_error",
        format!("{what} failed ({}, {err}): the element may be gone, call inventory again.", ax::err_name(err)),
    )
}

pub fn no_effect(route: &str, what: &str) -> ProtoError {
    ProtoError::new(
        "no_effect",
        format!("{route} reported success but {what}: this app ignores that route here, so the step can't run in the background."),
    )
}

/// Poll `check` until it gives an effect or the time is up.
pub fn wait_for<T>(verify: Duration, mut check: impl FnMut() -> Option<T>) -> Option<T> {
    let end = Instant::now() + verify;
    loop {
        if let Some(t) = check() {
            return Some(t);
        }
        if Instant::now() >= end {
            return None;
        }
        std::thread::sleep(Duration::from_millis(8));
    }
}

/// A content-free fingerprint of what a window shows, to tell whether an action changed it: each
/// element's role, name, value and state, plus the app's window list.
pub fn digest(win: &Win) -> Vec<String> {
    let (walked, _) = ax::walk(&win.el, 800);
    let mut d: Vec<String> = walked
        .iter()
        .map(|w| {
            format!(
                "{}|{}|{}|{}|{}",
                w.info.role,
                w.info.name(),
                w.info.value.text(),
                if w.info.enabled { "" } else { "disabled" },
                match w.info.selected {
                    Some(true) => "selected",
                    _ => "",
                }
            )
        })
        .collect();
    for (w, id) in ax::app_windows(&win.app) {
        let v = ax::attrs(&w, &["AXRole", "AXSubrole", "AXTitle"]);
        d.push(format!("window|{}|{}|{}|{:?}", v[0].text(), v[1].text(), v[2].text(), id));
    }
    d
}

/// What changed between two digests, in a few words.
pub fn describe(before: &[String], after: &[String]) -> Option<String> {
    if before == after {
        return None;
    }
    let short = |s: &str| {
        let p: Vec<&str> = s.split('|').collect();
        let role = p.first().copied().unwrap_or("").trim_start_matches("AX");
        let name = p.get(1).copied().unwrap_or("");
        let value: String = p.get(2).copied().unwrap_or("").chars().take(60).collect();
        if name.is_empty() { format!("{role} \"{value}\"") } else { format!("{role} \"{name}\" = \"{value}\"") }
    };
    for (a, b) in before.iter().zip(after.iter()) {
        if a != b {
            return Some(format!("{} -> {}", short(a), short(b)));
        }
    }
    Some(if after.len() > before.len() {
        format!("{} new elements, first {}", after.len() - before.len(), short(&after[before.len()]))
    } else {
        format!("{} elements gone, first {}", before.len() - after.len(), short(&before[after.len()]))
    })
}

fn press(win: &Win, el: &AXUIElement, verify: Duration) -> Done {
    if !ax::actions(el).iter().any(|a| a == "AXPress") {
        return Err(no_safe_route("This element has no AXPress action, so pressing it needs a real click"));
    }
    let before = digest(win);
    let err = ax::perform(el, "AXPress");
    if err != kAXErrorSuccess {
        return Err(ax_failed("AXPress", err));
    }
    wait_for(verify, || describe(&before, &digest(win)))
        .map(|e| ("AXPress".to_string(), e))
        .ok_or_else(|| no_effect("AXPress", "nothing in the window changed"))
}

pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s` with `text` put in place of the UTF-16 range `r`, as a text view does on insertion.
pub fn splice(s: &str, r: CFRange, text: &str) -> String {
    let u: Vec<u16> = s.encode_utf16().collect();
    let a = (r.location.max(0) as usize).min(u.len());
    let b = (a + r.length.max(0) as usize).min(u.len());
    let mut out: Vec<u16> = u[..a].to_vec();
    out.extend(text.encode_utf16());
    out.extend_from_slice(&u[b..]);
    String::from_utf16_lossy(&out)
}

fn type_text(win: &Win, el: &AXUIElement, text: &str, route: Option<&str>, verify: Duration) -> Done {
    let before = ax::attr_or(el, "AXValue");
    let Some(before) = before.str().map(str::to_string) else {
        return Err(no_safe_route("This element has no text value to type into"));
    };
    let range = match ax::attr_or(el, "AXSelectedTextRange") {
        Val::Range(r) => r,
        _ => CFRange { location: utf16_len(&before) as isize, length: 0 },
    };
    let expected = splice(&before, range, text);
    let route = match route {
        Some(r) => r.to_string(),
        None if ax::settable(el, "AXSelectedText") => "AXSelectedText".to_string(),
        None if ax::settable(el, "AXValue") => "AXValue".to_string(),
        None => return Err(no_safe_route("This field takes neither AXSelectedText nor AXValue, so typing into it needs real keys")),
    };
    match route.as_str() {
        "AXSelectedText" => {
            let err = ax::set(el, "AXSelectedText", &CFString::new(text).as_CFType());
            if err != kAXErrorSuccess {
                return Err(ax_failed("Setting AXSelectedText", err));
            }
        }
        "AXValue" => {
            let err = ax::set(el, "AXValue", &CFString::new(&expected).as_CFType());
            if err != kAXErrorSuccess {
                return Err(ax_failed("Setting AXValue", err));
            }
            // Setting the whole value puts the caret at the end: put it after the new text.
            let caret = CFRange { location: range.location + utf16_len(text) as isize, length: 0 };
            let _ = ax::set(el, "AXSelectedTextRange", &ax_value_range(caret));
        }
        "CGEventPostToPid" => post_text(win.pid, text),
        other => return Err(ProtoError::new("bad_params", format!("type has no route \"{other}\": use AXSelectedText, AXValue or CGEventPostToPid."))),
    }
    let got = wait_for(verify, || {
        let now = ax::attr_or(el, "AXValue").text();
        (now == expected).then_some(now)
    });
    match got {
        Some(_) => Ok((route, format!("text is now {} characters, with \"{}\" inserted at {}", utf16_len(&expected), text, range.location))),
        None => {
            let now = ax::attr_or(el, "AXValue").text();
            if now != before && now.contains(text) {
                Ok((route, format!("\"{text}\" inserted, text now {} characters", utf16_len(&now))))
            } else {
                Err(no_effect(&route, "the field's text did not change"))
            }
        }
    }
}

/// Letters as keyboard events addressed to one process. No modifier flags: a private event
/// source keeps the user's held keys out of them.
pub fn post_text(pid: i32, text: &str) {
    let Ok(src) = CGEventSource::new(CGEventSourceStateID::Private) else { return };
    for ch in text.chars() {
        let mut buf = [0u16; 2];
        let units = ch.encode_utf16(&mut buf);
        for down in [true, false] {
            if let Ok(e) = CGEvent::new_keyboard_event(src.clone(), 0, down) {
                e.set_string_from_utf16_unchecked(units);
                e.post_to_pid(pid);
            }
        }
    }
}

fn select_all(el: &AXUIElement, verify: Duration) -> Done {
    if !ax::settable(el, "AXSelectedTextRange") {
        return Err(no_safe_route("This element's selection can't be set through accessibility, so select-all needs a real shortcut"));
    }
    let len = match ax::attr_or(el, "AXNumberOfCharacters").num() {
        Some(n) => n as isize,
        None => utf16_len(&ax::attr_or(el, "AXValue").text()) as isize,
    };
    let want = CFRange { location: 0, length: len };
    let err = ax::set(el, "AXSelectedTextRange", &ax_value_range(want));
    if err != kAXErrorSuccess {
        return Err(ax_failed("Setting AXSelectedTextRange", err));
    }
    wait_for(verify, || match ax::attr_or(el, "AXSelectedTextRange") {
        Val::Range(r) if r == want => Some(()),
        _ => None,
    })
    .map(|_| ("AXSelectedTextRange".to_string(), format!("selected range is {{0,{len}}}")))
    .ok_or_else(|| no_effect("AXSelectedTextRange", "the selection did not change"))
}

fn cf_of(v: &Value) -> Option<CFType> {
    Some(match v {
        Value::String(s) => CFString::new(s).as_CFType(),
        Value::Bool(b) => CFBoolean::from(*b).as_CFType(),
        Value::Number(n) => CFNumber::from(n.as_f64()?).as_CFType(),
        _ => return None,
    })
}

fn same_value(a: &Val, want: &Value) -> bool {
    match want {
        Value::String(s) => a.str() == Some(s.as_str()),
        Value::Number(n) => a.num().zip(n.as_f64()).is_some_and(|(x, y)| (x - y).abs() < 1e-6),
        Value::Bool(b) => a.bool() == Some(*b),
        _ => false,
    }
}

fn set_value(el: &AXUIElement, value: &Value, verify: Duration) -> Done {
    if !ax::settable(el, "AXValue") {
        return Err(no_safe_route("This element's value can't be set through accessibility"));
    }
    let before = ax::attr_or(el, "AXValue");
    // A checkbox or slider keeps a number: send the number the caller meant.
    let value = match (&before, value) {
        (Val::Num(_), Value::Bool(b)) => Value::from(if *b { 1 } else { 0 }),
        _ => value.clone(),
    };
    let cf = cf_of(&value).ok_or_else(|| ProtoError::new("bad_params", "setValue takes a string, number or boolean"))?;
    let err = ax::set(el, "AXValue", &cf);
    if err != kAXErrorSuccess {
        return Err(ax_failed("Setting AXValue", err));
    }
    wait_for(verify, || same_value(&ax::attr_or(el, "AXValue"), &value).then_some(()))
        .map(|_| ("AXValue".to_string(), format!("value \"{}\" -> {}", before.text(), value)))
        .ok_or_else(|| no_effect("AXValue", "the value read back is not the one set"))
}

fn step(el: &AXUIElement, action: &str, dir: f64, verify: Duration) -> Done {
    if !ax::actions(el).iter().any(|a| a == action) {
        return Err(no_safe_route(&format!("This element has no {action} action")));
    }
    let before = ax::attr_or(el, "AXValue").num();
    let err = ax::perform(el, action);
    if err != kAXErrorSuccess {
        return Err(ax_failed(action, err));
    }
    wait_for(verify, || {
        let now = ax::attr_or(el, "AXValue").num()?;
        let b = before?;
        ((now - b) * dir > 0.0).then_some(format!("value {} -> {}", Val::Num(b).text(), Val::Num(now).text()))
    })
    .map(|e| (action.to_string(), e))
    .ok_or_else(|| no_effect(action, "the value did not move"))
}

fn set_range(el: &AXUIElement, value: f64, verify: Duration) -> Done {
    if !ax::settable(el, "AXValue") {
        return Err(no_safe_route("This slider's value can't be set through accessibility, so it needs a real drag"));
    }
    let v = ax::attrs(el, &["AXValue", "AXMinValue", "AXMaxValue"]);
    let before = v[0].num().unwrap_or(f64::NAN);
    let (lo, hi) = (v[1].num().unwrap_or(f64::MIN), v[2].num().unwrap_or(f64::MAX));
    let want = value.clamp(lo, hi);
    let err = ax::set(el, "AXValue", &CFNumber::from(want).as_CFType());
    if err != kAXErrorSuccess {
        return Err(ax_failed("Setting AXValue", err));
    }
    // Sliders with tick marks snap: anything within 1% of the range counts.
    let tol = if hi > lo && hi < f64::MAX { (hi - lo) * 0.01 } else { 0.5 };
    wait_for(verify, || {
        let now = ax::attr_or(el, "AXValue").num()?;
        ((now - want).abs() <= tol).then_some(now)
    })
    .map(|now| ("AXValue".to_string(), format!("value {} -> {}", Val::Num(before).text(), Val::Num(now).text())))
    .ok_or_else(|| no_effect("AXValue", "the slider did not move to the value"))
}

fn scroll_area_of(el: &AXUIElement) -> Option<AXUIElement> {
    let mut cur = Some(el.clone());
    for _ in 0..16 {
        let e = cur?;
        if ax::attr_or(&e, "AXRole").str() == Some("AXScrollArea") {
            return Some(e);
        }
        cur = ax::parent(&e);
    }
    None
}

fn scroll(win: &Win, el: &AXUIElement, dx: f64, dy: f64, to_visible: bool, verify: Duration) -> Done {
    let area = scroll_area_of(el)
        .or_else(|| ax::walk(el, 200).0.into_iter().find(|w| w.info.role == "AXScrollArea").map(|w| w.el))
        .ok_or_else(|| no_safe_route("No scroll area holds this element, so scrolling it needs a real wheel"))?;
    let area_rect = ax::rect_of(&area).ok_or_else(|| ax_failed("Reading the scroll area's frame", kAXErrorNoValue))?;
    if to_visible {
        if !ax::actions(el).iter().any(|a| a == "AXScrollToVisible") {
            return Err(no_safe_route("This element has no AXScrollToVisible action"));
        }
        let before = ax::rect_of(el);
        let err = ax::perform(el, "AXScrollToVisible");
        if err != kAXErrorSuccess {
            return Err(ax_failed("AXScrollToVisible", err));
        }
        return wait_for(verify, || {
            let r = ax::rect_of(el)?;
            let inside = r.y >= area_rect.y - 1.0 && r.y + r.height <= area_rect.y + area_rect.height + 1.0;
            (inside && Some(r) != before).then_some(r)
        })
        .or_else(|| {
            let r = ax::rect_of(el)?;
            (before == Some(r) && r.intersects(&area_rect)).then_some(r)
        })
        .map(|r| ("AXScrollToVisible".to_string(), format!("element now at y {:.0} in the window", win.stage(r).y)))
        .ok_or_else(|| no_effect("AXScrollToVisible", "the element did not come into view"));
    }
    // The contents' extent: AXContents can be one document view, or, when the document view is
    // a plain NSView that accessibility skips, every element it holds (the rows of a list).
    let content_rect = ax::attr_or(&area, "AXContents").els().iter().filter_map(ax::rect_of).reduce(|a, b| a.union(&b));
    let mut moved = vec![];
    for (delta, bar_attr, along) in [(dy, "AXVerticalScrollBar", true), (dx, "AXHorizontalScrollBar", false)] {
        if delta == 0.0 {
            continue;
        }
        let bar = ax::attr(&area, bar_attr)
            .ok()
            .and_then(Val::el)
            .ok_or_else(|| no_effect("AXScrollBar.AXValue", &format!("the scroll area has no {bar_attr}")))?;
        if !ax::settable(&bar, "AXValue") {
            return Err(no_safe_route("This scroll bar's position can't be set through accessibility"));
        }
        let cr = content_rect.ok_or_else(|| no_effect("AXScrollBar.AXValue", "the scroll area's contents have no size"))?;
        let span = if along { cr.height - area_rect.height } else { cr.width - area_rect.width };
        if span <= 0.5 {
            return Err(no_effect("AXScrollBar.AXValue", "there is nothing to scroll: the contents fit"));
        }
        let before = ax::attr_or(&bar, "AXValue").num().unwrap_or(0.0);
        let want = (before + delta / span).clamp(0.0, 1.0);
        if (want - before).abs() < 1e-6 {
            return Err(no_effect("AXScrollBar.AXValue", "it is already scrolled to the end"));
        }
        let err = ax::set(&bar, "AXValue", &CFNumber::from(want).as_CFType());
        if err != kAXErrorSuccess {
            return Err(ax_failed("Setting the scroll bar's AXValue", err));
        }
        let ok = wait_for(verify, || {
            let now = ax::attr_or(&bar, "AXValue").num()?;
            ((now - want).abs() < 0.01).then_some(now)
        });
        let now = ok.ok_or_else(|| no_effect("AXScrollBar.AXValue", "the scroll position did not change"))?;
        moved.push(format!("{} {:.0} pt ({:.3} -> {:.3})", if along { "down" } else { "right" }, (now - before) * span, before, now));
    }
    Ok(("AXScrollBar.AXValue".to_string(), format!("scrolled {}", moved.join(", "))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splice_inserts_and_replaces_by_utf16_range() {
        assert_eq!(splice("hello", CFRange { location: 5, length: 0 }, "!"), "hello!");
        assert_eq!(splice("hello", CFRange { location: 0, length: 5 }, "bye"), "bye");
        assert_eq!(splice("a😀b", CFRange { location: 3, length: 0 }, "c"), "a😀cb");
        assert_eq!(splice("ab", CFRange { location: 9, length: 4 }, "c"), "abc");
    }

    #[test]
    fn describe_names_the_first_change() {
        let a = vec!["AXStaticText||Count: 1||".to_string()];
        let b = vec!["AXStaticText||Count: 2||".to_string()];
        assert_eq!(describe(&a, &a), None);
        assert_eq!(describe(&a, &b).unwrap(), "StaticText \"Count: 1\" -> StaticText \"Count: 2\"");
        let c = vec![a[0].clone(), "AXSheet|Settings|||".to_string()];
        assert!(describe(&a, &c).unwrap().starts_with("1 new elements"));
    }
}

//! Accessibility reads and writes on another app's elements: attributes, actions, and one walk
//! of a window's tree. Each element is read with one multi-attribute call, which is one round trip
//! to the app instead of one per attribute.

use super::ffi::*;
use crate::protocol::Rect;
use core_foundation::array::{CFArray, CFArrayRef};
use core_foundation::base::{CFType, CFTypeRef, TCFType};
use core_foundation::string::CFString;
use std::collections::VecDeque;

pub fn app_element(pid: i32) -> AXUIElement {
    unsafe {
        let e = AXUIElement::wrap_under_create_rule(AXUIElementCreateApplication(pid));
        // An app that hangs must not hang the helper: a call gives up after 1.5 s.
        AXUIElementSetMessagingTimeout(e.as_concrete_TypeRef(), 1.5);
        e
    }
}

pub fn attr(e: &AXUIElement, name: &str) -> Result<Val, AXError> {
    let mut v: CFTypeRef = std::ptr::null();
    let err = unsafe {
        AXUIElementCopyAttributeValue(e.as_concrete_TypeRef(), cfstr(name).as_concrete_TypeRef(), &mut v)
    };
    if err != kAXErrorSuccess {
        return Err(err);
    }
    if v.is_null() {
        return Err(kAXErrorNoValue);
    }
    let cf = unsafe { CFType::wrap_under_create_rule(v) };
    Ok(Val::from_cf(&cf))
}

pub fn attr_or(e: &AXUIElement, name: &str) -> Val {
    attr(e, name).unwrap_or(Val::Other)
}

pub fn attrs(e: &AXUIElement, names: &[&str]) -> Vec<Val> {
    let keys: Vec<CFString> = names.iter().map(|n| cfstr(n)).collect();
    let arr = CFArray::from_CFTypes(&keys);
    let mut out: CFArrayRef = std::ptr::null();
    let err = unsafe {
        AXUIElementCopyMultipleAttributeValues(e.as_concrete_TypeRef(), arr.as_concrete_TypeRef(), 0, &mut out)
    };
    if err != kAXErrorSuccess || out.is_null() {
        return names.iter().map(|_| Val::Err(err)).collect();
    }
    let vals: CFArray<CFType> = unsafe { CFArray::wrap_under_create_rule(out) };
    vals.iter().map(|v| Val::from_cf(&v)).collect()
}

pub fn set(e: &AXUIElement, name: &str, value: &CFType) -> AXError {
    unsafe {
        AXUIElementSetAttributeValue(e.as_concrete_TypeRef(), cfstr(name).as_concrete_TypeRef(), value.as_CFTypeRef())
    }
}

pub fn settable(e: &AXUIElement, name: &str) -> bool {
    let mut s: u8 = 0;
    let err = unsafe {
        AXUIElementIsAttributeSettable(e.as_concrete_TypeRef(), cfstr(name).as_concrete_TypeRef(), &mut s)
    };
    err == kAXErrorSuccess && s != 0
}

pub fn perform(e: &AXUIElement, action: &str) -> AXError {
    unsafe { AXUIElementPerformAction(e.as_concrete_TypeRef(), cfstr(action).as_concrete_TypeRef()) }
}

pub fn actions(e: &AXUIElement) -> Vec<String> {
    let mut out: CFArrayRef = std::ptr::null();
    let err = unsafe { AXUIElementCopyActionNames(e.as_concrete_TypeRef(), &mut out) };
    if err != kAXErrorSuccess || out.is_null() {
        return vec![];
    }
    let names: CFArray<CFType> = unsafe { CFArray::wrap_under_create_rule(out) };
    names.iter().filter_map(|n| Val::from_cf(&n).str().map(str::to_string)).collect()
}

pub fn window_number(e: &AXUIElement) -> Option<u32> {
    let mut wid: u32 = 0;
    let err = unsafe { _AXUIElementGetWindow(e.as_concrete_TypeRef(), &mut wid) };
    (err == kAXErrorSuccess && wid != 0).then_some(wid)
}

pub fn same(a: &AXUIElement, b: &AXUIElement) -> bool {
    // CFEqual compares AX elements by identity in the target app.
    a.as_CFType() == b.as_CFType()
}

/// The attributes one element is read with.
pub const NODE_ATTRS: [&str; 14] = [
    "AXRole",
    "AXSubrole",
    "AXTitle",
    "AXDescription",
    "AXValue",
    "AXIdentifier",
    "AXPosition",
    "AXSize",
    "AXEnabled",
    "AXFocused",
    "AXChildren",
    "AXPlaceholderValue",
    "AXTitleUIElement",
    "AXSelected",
];

#[derive(Clone, Debug)]
pub struct Info {
    pub role: String,
    pub subrole: String,
    pub title: String,
    pub desc: String,
    pub value: Val,
    pub id: String,
    pub rect: Option<Rect>,
    pub enabled: bool,
    pub focused: bool,
    pub selected: Option<bool>,
    pub children: Vec<AXUIElement>,
    pub placeholder: String,
    pub title_ui: Option<AXUIElement>,
}

pub fn info(e: &AXUIElement) -> Info {
    let mut v = attrs(e, &NODE_ATTRS).into_iter();
    let mut next = || v.next().unwrap_or(Val::Other);
    let s = |v: Val| v.str().unwrap_or("").to_string();
    let role = s(next());
    let subrole = s(next());
    let title = s(next());
    let desc = s(next());
    let value = next();
    let id = s(next());
    let pos = next();
    let size = next();
    let rect = match (pos, size) {
        (Val::Point(p), Val::Size(z)) => Some(Rect { x: p.x, y: p.y, width: z.width, height: z.height }),
        _ => None,
    };
    let enabled = next().bool().unwrap_or(true);
    let focused = next().bool().unwrap_or(false);
    let children = next().els();
    let placeholder = s(next());
    let title_ui = next().el();
    let selected = next().bool();
    Info { role, subrole, title, desc, value, id, rect, enabled, focused, selected, children, placeholder, title_ui }
}

impl Info {
    /// The name a person would call the element by: its title, its description, the text of the
    /// label that titles it, its placeholder, or for static text the text itself.
    pub fn name(&self) -> String {
        for s in [&self.title, &self.desc] {
            if !s.trim().is_empty() {
                return s.trim().to_string();
            }
        }
        if let Some(t) = &self.title_ui {
            let v = attr_or(t, "AXValue");
            let s = v.text();
            if !s.trim().is_empty() {
                return s.trim().to_string();
            }
            let t = attr_or(t, "AXTitle").text();
            if !t.trim().is_empty() {
                return t.trim().to_string();
            }
        }
        if !self.placeholder.trim().is_empty() {
            return self.placeholder.trim().to_string();
        }
        if self.role == "AXStaticText" {
            return self.value.text().trim().to_string();
        }
        String::new()
    }

    /// An ARIA-style role, so one scenario reads the same on macOS and Windows.
    pub fn role(&self) -> &'static str {
        norm_role(&self.role, &self.subrole)
    }
}

pub fn norm_role(role: &str, subrole: &str) -> &'static str {
    match (role, subrole) {
        ("AXButton", "AXCloseButton" | "AXMinimizeButton" | "AXZoomButton" | "AXFullScreenButton") => "button",
        ("AXButton" | "AXMenuButton", _) => "button",
        ("AXCheckBox", "AXSwitch") => "switch",
        ("AXCheckBox", _) => "checkbox",
        ("AXRadioButton", _) => "radio",
        ("AXTextField", "AXSearchField") => "searchbox",
        ("AXTextField" | "AXTextArea" | "AXSecureTextField", _) => "textbox",
        ("AXComboBox" | "AXPopUpButton", _) => "combobox",
        ("AXStaticText", _) => "text",
        ("AXSlider", _) => "slider",
        ("AXIncrementor", _) => "spinbutton",
        ("AXScrollArea", _) => "scrollarea",
        ("AXScrollBar", _) => "scrollbar",
        ("AXImage", _) => "img",
        ("AXLink", _) => "link",
        ("AXList", _) => "list",
        ("AXTable", _) => "grid",
        ("AXOutline", _) => "tree",
        ("AXRow", "AXOutlineRow") => "treeitem",
        ("AXRow", _) => "row",
        ("AXCell", _) => "cell",
        ("AXColumn", _) => "column",
        ("AXTabGroup", _) => "tablist",
        ("AXToolbar", _) => "toolbar",
        ("AXMenuBar", _) => "menubar",
        ("AXMenuBarItem", _) => "menuitem",
        ("AXMenu", _) => "menu",
        ("AXMenuItem", _) => "menuitem",
        ("AXSheet", _) => "dialog",
        ("AXWindow", "AXDialog" | "AXSystemDialog") => "dialog",
        ("AXWindow", _) => "window",
        ("AXProgressIndicator" | "AXBusyIndicator", _) => "progressbar",
        ("AXDisclosureTriangle", _) => "button",
        ("AXSplitter", _) => "separator",
        ("AXHeading", _) => "heading",
        ("AXWebArea", _) => "document",
        ("AXGroup" | "AXSplitGroup" | "AXLayoutArea" | "AXUnknown", _) => "group",
        _ => "generic",
    }
}

pub struct Walked {
    pub el: AXUIElement,
    pub info: Info,
    pub depth: usize,
    pub parent: Option<usize>,
}

/// Breadth first from `root`, at most `max` elements. `complete` is false when it stopped early.
pub fn walk(root: &AXUIElement, max: usize) -> (Vec<Walked>, bool) {
    let mut out: Vec<Walked> = vec![];
    let mut queue: VecDeque<(AXUIElement, usize, Option<usize>)> = VecDeque::new();
    queue.push_back((root.clone(), 0, None));
    while let Some((el, depth, parent)) = queue.pop_front() {
        if out.len() >= max {
            return (out, false);
        }
        let info = info(&el);
        let idx = out.len();
        if depth < 40 {
            for c in &info.children {
                queue.push_back((c.clone(), depth + 1, Some(idx)));
            }
        }
        out.push(Walked { el, info, depth, parent });
    }
    (out, true)
}

/// The AX windows of an app, with their CGWindowIDs where the OS gives them.
pub fn app_windows(app: &AXUIElement) -> Vec<(AXUIElement, Option<u32>)> {
    attr_or(app, "AXWindows").els().into_iter().map(|w| {
        let id = window_number(&w);
        (w, id)
    }).collect()
}

pub fn rect_of(e: &AXUIElement) -> Option<Rect> {
    let v = attrs(e, &["AXPosition", "AXSize"]);
    match (&v[0], &v[1]) {
        (Val::Point(p), Val::Size(z)) => Some(Rect { x: p.x, y: p.y, width: z.width, height: z.height }),
        _ => None,
    }
}

pub fn parent(e: &AXUIElement) -> Option<AXUIElement> {
    attr(e, "AXParent").ok().and_then(Val::el)
}

pub fn err_name(e: AXError) -> &'static str {
    match e {
        kAXErrorSuccess => "success",
        kAXErrorFailure => "failure",
        kAXErrorIllegalArgument => "illegal argument",
        kAXErrorInvalidUIElement => "invalid element",
        kAXErrorCannotComplete => "cannot complete (the app did not answer)",
        kAXErrorAttributeUnsupported => "attribute unsupported",
        kAXErrorActionUnsupported => "action unsupported",
        kAXErrorAPIDisabled => "accessibility not allowed",
        kAXErrorNoValue => "no value",
        _ => "error",
    }
}

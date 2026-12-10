//! Running apps, their windows as WindowServer lists them, and display scale. Titles are read
//! only for the target app's windows: other apps' windows are never named or captured.

use super::ffi::*;
use crate::protocol::{AppSelector, Rect};
use core_foundation::array::CFArray;
use core_foundation::base::{CFType, TCFType};
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::string::CFString;
use objc2_app_kit::{NSRunningApplication, NSWorkspace, NSWorkspaceOpenConfiguration};
use objc2_foundation::{NSArray, NSString, NSURL};

pub const LIST_ON_SCREEN_ONLY: u32 = 1 << 0;
pub const LIST_EXCLUDE_DESKTOP: u32 = 1 << 4;
pub const LIST_ALL: u32 = 0;

#[derive(Clone, Debug)]
pub struct CgWin {
    pub id: u32,
    pub pid: i32,
    pub layer: i32,
    pub bounds: Rect,
    pub on_screen: bool,
    pub alpha: f64,
}

fn num(d: &CFDictionary<CFString, CFType>, k: &str) -> Option<f64> {
    d.find(cfstr(k)).and_then(|v| Val::from_cf(&v).num())
}

/// Window metadata in front-to-back order: number, owner pid, layer, bounds. No titles.
pub fn list(option: u32) -> Vec<CgWin> {
    let raw = unsafe { CGWindowListCopyWindowInfo(option, 0) };
    if raw.is_null() {
        return vec![];
    }
    let arr: CFArray<CFType> = unsafe { CFArray::wrap_under_create_rule(raw) };
    arr.iter()
        .filter_map(|item| {
            let d: CFDictionary<CFString, CFType> =
                unsafe { CFDictionary::wrap_under_get_rule(item.as_CFTypeRef() as CFDictionaryRef) };
            let b = d.find(cfstr("kCGWindowBounds"))?;
            let b: CFDictionary<CFString, CFType> =
                unsafe { CFDictionary::wrap_under_get_rule(b.as_CFTypeRef() as CFDictionaryRef) };
            Some(CgWin {
                id: num(&d, "kCGWindowNumber")? as u32,
                pid: num(&d, "kCGWindowOwnerPID")? as i32,
                layer: num(&d, "kCGWindowLayer").unwrap_or(0.0) as i32,
                on_screen: num(&d, "kCGWindowIsOnscreen").map(|v| v != 0.0).unwrap_or(false),
                alpha: num(&d, "kCGWindowAlpha").unwrap_or(1.0),
                bounds: Rect {
                    x: num(&b, "X").unwrap_or(0.0),
                    y: num(&b, "Y").unwrap_or(0.0),
                    width: num(&b, "Width").unwrap_or(0.0),
                    height: num(&b, "Height").unwrap_or(0.0),
                },
            })
        })
        .collect()
}

/// One window's title, for a window of the target app only.
pub fn title_of(id: u32) -> String {
    let raw = unsafe { CGWindowListCopyWindowInfo(1 << 3 /* IncludingWindow */, id) };
    if raw.is_null() {
        return String::new();
    }
    let arr: CFArray<CFType> = unsafe { CFArray::wrap_under_create_rule(raw) };
    arr.iter()
        .next()
        .and_then(|item| {
            let d: CFDictionary<CFString, CFType> =
                unsafe { CFDictionary::wrap_under_get_rule(item.as_CFTypeRef() as CFDictionaryRef) };
            d.find(cfstr("kCGWindowName")).and_then(|v| Val::from_cf(&v).str().map(str::to_string))
        })
        .unwrap_or_default()
}

/// Whether the console session's screen is locked (or the screen saver asked for a password).
/// While it is, AX shows no app's windows and input goes to the lock screen.
pub fn locked() -> bool {
    let d = unsafe { CGSessionCopyCurrentDictionary() };
    if d.is_null() {
        return false;
    }
    let d: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_create_rule(d) };
    d.find(cfstr("CGSSessionScreenIsLocked")).and_then(|v| Val::from_cf(&v).bool()).unwrap_or(false)
}

pub fn window(id: u32) -> Option<CgWin> {
    list(LIST_ALL).into_iter().find(|w| w.id == id)
}

/// The backing scale of the display the point is on: 2 on a Retina display.
pub fn scale_at(x: f64, y: f64) -> f64 {
    let mut ids = [0u32; 8];
    let mut n = 0u32;
    unsafe { CGGetDisplaysWithPoint(CGPoint { x, y }, 8, ids.as_mut_ptr(), &mut n) };
    let d = if n > 0 { ids[0] } else { unsafe { CGMainDisplayID() } };
    unsafe {
        let m = CGDisplayCopyDisplayMode(d);
        if m.is_null() {
            return 1.0;
        }
        let s = CGDisplayModeGetPixelWidth(m) as f64 / CGDisplayModeGetWidth(m).max(1) as f64;
        CGDisplayModeRelease(m);
        if s > 0.0 { s } else { 1.0 }
    }
}

pub fn display_at(x: f64, y: f64) -> (u32, Rect) {
    let mut ids = [0u32; 8];
    let mut n = 0u32;
    unsafe { CGGetDisplaysWithPoint(CGPoint { x, y }, 8, ids.as_mut_ptr(), &mut n) };
    let d = if n > 0 { ids[0] } else { unsafe { CGMainDisplayID() } };
    let b = unsafe { CGDisplayBounds(d) };
    (d, Rect { x: b.origin.x, y: b.origin.y, width: b.size.width, height: b.size.height })
}

#[derive(Clone, Debug)]
pub struct App {
    pub pid: i32,
    pub bundle_id: String,
    pub name: String,
    pub exe: String,
    pub path: String,
}

fn app_of(a: &NSRunningApplication) -> App {
    let s = |v: Option<objc2::rc::Retained<objc2_foundation::NSString>>| v.map(|s| s.to_string()).unwrap_or_default();
    let path = |u: Option<objc2::rc::Retained<objc2_foundation::NSURL>>| {
        u.and_then(|u| u.path()).map(|p| p.to_string()).unwrap_or_default()
    };
    App {
        pid: a.processIdentifier(),
        bundle_id: s(a.bundleIdentifier()),
        name: s(a.localizedName()),
        exe: path(a.executableURL()),
        path: path(a.bundleURL()),
    }
}

/// NSWorkspace and NSRunningApplication update their lists and states on the main run loop,
/// which never runs while the helper's main thread waits on stdin: without this, an app that
/// started after the first read never shows up. Drain what's pending, without waiting.
fn pump() {
    use core_foundation::runloop::{CFRunLoop, kCFRunLoopDefaultMode};
    CFRunLoop::run_in_mode(unsafe { kCFRunLoopDefaultMode }, std::time::Duration::ZERO, false);
}

pub fn running() -> Vec<App> {
    pump();
    let ws = NSWorkspace::sharedWorkspace();
    ws.runningApplications().iter().map(|a| app_of(&a)).collect()
}

pub fn app_by_pid(pid: i32) -> Option<App> {
    NSRunningApplication::runningApplicationWithProcessIdentifier(pid).map(|a| app_of(&a))
}

fn parent_pid(pid: i32) -> Option<i32> {
    let mut info = ProcBsdShortInfo::default();
    let size = std::mem::size_of::<ProcBsdShortInfo>() as i32;
    let n = unsafe { proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &mut info as *mut _ as *mut std::ffi::c_void, size) };
    if n >= size && info.pbsi_ppid > 0 && info.pbsi_ppid as i32 != pid {
        Some(info.pbsi_ppid as i32)
    } else {
        None
    }
}

/// The responsible GUI app above this process: the app macOS attaches Accessibility and Screen
/// Recording permissions to (e.g. Terminal, VS Code, T3 Code, Claude).
pub fn permission_host() -> Option<App> {
    pump();
    let mut pid = unsafe { getpid() };
    let mut fallback: Option<App> = None;
    let mut outer: Option<App> = None;
    for _ in 0..32 {
        let Some(ppid) = parent_pid(pid) else { break };
        if ppid <= 1 {
            break;
        }
        if let Some(app) = app_by_pid(ppid) {
            if !app.path.is_empty() && app.path.ends_with(".app") && !app.path.contains(".app/Contents/") {
                outer = Some(app);
            } else if fallback.is_none() && (!app.name.is_empty() || !app.bundle_id.is_empty()) {
                fallback = Some(app);
            }
        }
        pid = ppid;
    }
    outer.or(fallback)
}

pub fn frontmost_pid() -> Option<i32> {
    pump();
    NSWorkspace::sharedWorkspace().frontmostApplication().map(|a| a.processIdentifier())
}

pub fn matches(app: &App, sel: &AppSelector) -> bool {
    if let Some(pid) = sel.pid {
        if app.pid as i64 != pid {
            return false;
        }
    }
    if let Some(b) = &sel.bundle_id {
        if &app.bundle_id != b {
            return false;
        }
    }
    if let Some(n) = &sel.name {
        if !app.name.eq_ignore_ascii_case(n) {
            return false;
        }
    }
    if let Some(e) = &sel.exe {
        let file = app.exe.rsplit('/').next().unwrap_or("");
        if &app.exe != e && file != e {
            return false;
        }
    }
    if let Some(p) = &sel.path {
        if app.path.trim_end_matches('/') != p.trim_end_matches('/') {
            return false;
        }
    }
    true
}

/// Open an app through LaunchServices with activation off, and wait for its process.
pub fn launch_inactive(sel: &AppSelector, args: &[String], urls: &[String]) -> Result<i32, crate::protocol::ProtoError> {
    use crate::protocol::ProtoError;
    let ws = NSWorkspace::sharedWorkspace();
    let app_url = match (&sel.path, &sel.bundle_id) {
        (Some(p), _) => NSURL::fileURLWithPath(&NSString::from_str(p)),
        (None, Some(b)) => ws
            .URLForApplicationWithBundleIdentifier(&NSString::from_str(b))
            .ok_or_else(|| ProtoError::new("app_not_found", format!("No app has bundle id {b}.")))?,
        _ => return Err(ProtoError::new("bad_params", "launch takes app.bundleId or app.path")),
    };
    let before: Vec<i32> = running().iter().map(|a| a.pid).collect();
    let cfg = NSWorkspaceOpenConfiguration::configuration();
    cfg.setActivates(false);
    cfg.setAddsToRecentItems(false);
    let a: Vec<objc2::rc::Retained<NSString>> = args.iter().map(|s| NSString::from_str(s)).collect();
    cfg.setArguments(&NSArray::from_retained_slice(&a));
    let docs: Vec<objc2::rc::Retained<NSURL>> = urls.iter().map(|u| NSURL::fileURLWithPath(&NSString::from_str(u))).collect();
    if docs.is_empty() {
        ws.openApplicationAtURL_configuration_completionHandler(&app_url, &cfg, None);
    } else {
        ws.openURLs_withApplicationAtURL_configuration_completionHandler(&NSArray::from_retained_slice(&docs), &app_url, &cfg, None);
    }
    let want = app_url.path().map(|p| p.to_string()).unwrap_or_default();
    for _ in 0..100 {
        std::thread::sleep(std::time::Duration::from_millis(50));
        if let Some(a) = running().into_iter().find(|a| a.path.trim_end_matches('/') == want.trim_end_matches('/') && !before.contains(&a.pid)) {
            return Ok(a.pid);
        }
    }
    Err(ProtoError::new("launch_failed", "The app did not start within 5 s."))
}

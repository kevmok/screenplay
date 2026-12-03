use crate::protocol::*;
use ::windows::Win32::Foundation::RECT;
use std::ffi::c_void;
#[link(name = "user32")]
unsafe extern "system" {
    fn EnumWindows(callback: unsafe extern "system" fn(isize, isize) -> i32, data: isize) -> i32;
    fn IsWindow(h: isize) -> i32;
    fn IsWindowVisible(h: isize) -> i32;
    fn IsIconic(h: isize) -> i32;
    fn IsChild(parent: isize, child: isize) -> i32;
    fn GetWindowThreadProcessId(h: isize, pid: *mut u32) -> u32;
    fn GetWindowTextW(h: isize, text: *mut u16, max: i32) -> i32;
    fn GetClassNameW(h: isize, text: *mut u16, max: i32) -> i32;
    fn GetWindowRect(h: isize, r: *mut RECT) -> i32;
    fn GetDpiForWindow(h: isize) -> u32;
    fn SetProcessDpiAwarenessContext(ctx: isize) -> i32;
    fn SendMessageTimeoutW(
        h: isize,
        msg: u32,
        w: usize,
        l: isize,
        flags: u32,
        timeout: u32,
        result: *mut usize,
    ) -> isize;
    fn GetForegroundWindow() -> isize;
    fn GetCursorPos(point: *mut [i32; 2]) -> i32;
    fn GetGUIThreadInfo(thread: u32, info: *mut Gui) -> i32;
    fn GetLastInputInfo(info: *mut [u32; 2]) -> i32;
    fn GetMenu(h: isize) -> isize;
    fn GetSubMenu(menu: isize, pos: i32) -> isize;
    fn GetMenuItemCount(menu: isize) -> i32;
    fn GetMenuItemID(menu: isize, pos: i32) -> u32;
    fn GetMenuStringW(menu: isize, item: u32, text: *mut u16, max: i32, flags: u32) -> i32;
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
    fn QueryFullProcessImageNameW(process: isize, flags: u32, text: *mut u16, len: *mut u32)
    -> i32;
    fn CloseHandle(h: isize) -> i32;
}
#[link(name = "dwmapi")]
unsafe extern "system" {
    fn DwmGetWindowAttribute(h: isize, attr: u32, value: *mut c_void, len: u32) -> i32;
}
#[repr(C)]
#[derive(Default)]
struct Gui {
    size: u32,
    flags: u32,
    active: isize,
    focus: isize,
    capture: isize,
    menu: isize,
    move_size: isize,
    caret: isize,
    rect: RECT,
}
pub unsafe fn set_dpi_awareness() {
    unsafe {
        SetProcessDpiAwarenessContext(-4);
    }
}
pub fn hwnd(window: &str) -> ApiResult<isize> {
    let h = window
        .parse::<isize>()
        .map_err(|_| ApiError::new("invalid_window", "Use a windowId returned by windows."))?;
    if h == 0 || unsafe { IsWindow(h) } == 0 {
        return Err(ApiError::new(
            "invalid_window",
            "Refresh windows and choose a window that still exists.",
        ));
    }
    Ok(h)
}
pub fn bounds(h: isize) -> RECT {
    let mut r = RECT::default();
    unsafe {
        if DwmGetWindowAttribute(
            h,
            9,
            &mut r as *mut _ as *mut _,
            std::mem::size_of::<RECT>() as u32,
        ) != 0
        {
            GetWindowRect(h, &mut r);
        }
    }
    r
}
pub fn scale(h: isize) -> f64 {
    (unsafe { GetDpiForWindow(h) } as f64 / 96.0).max(1.0)
}
pub fn stage_rect(h: isize, r: RECT) -> Rect {
    let origin = bounds(h);
    let s = scale(h);
    Rect {
        x: (r.left - origin.left) as f64 / s,
        y: (r.top - origin.top) as f64 / s,
        width: (r.right - r.left).max(0) as f64 / s,
        height: (r.bottom - r.top).max(0) as f64 / s,
    }
}
fn exe(pid: u32) -> Option<String> {
    unsafe {
        let process = OpenProcess(0x1000, 0, pid);
        if process == 0 {
            return None;
        }
        let mut text = vec![0u16; 32768];
        let mut len = text.len() as u32;
        let ok = QueryFullProcessImageNameW(process, 0, text.as_mut_ptr(), &mut len);
        CloseHandle(process);
        if ok != 0 {
            Some(String::from_utf16_lossy(&text[..len as usize]))
        } else {
            None
        }
    }
}
pub fn list_windows(app: &App) -> ApiResult<Vec<Window>> {
    if app.pid.is_none() && app.exe.is_none() && app.name.is_none() {
        return Err(ApiError::new(
            "invalid_app",
            "Filter Windows discovery by pid, exe, or executable name.",
        ));
    }
    let mut handles = vec![];
    unsafe extern "system" fn collect(h: isize, p: isize) -> i32 {
        unsafe {
            (*(p as *mut Vec<isize>)).push(h);
        }
        1
    }
    unsafe {
        EnumWindows(collect, &mut handles as *mut _ as isize);
    }
    let mut windows = vec![];
    for h in handles {
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(h, &mut pid);
        }
        if app.pid.is_some_and(|p| p != pid) {
            continue;
        }
        if app.exe.is_some() || app.name.is_some() {
            let Some(path) = exe(pid) else {
                continue;
            };
            let filename = path.rsplit(['\\', '/']).next().unwrap_or("");
            if let Some(filter) = &app.exe {
                if !path.eq_ignore_ascii_case(filter) && !filename.eq_ignore_ascii_case(filter) {
                    continue;
                }
            }
            if let Some(filter) = &app.name {
                if !filename
                    .trim_end_matches(".exe")
                    .eq_ignore_ascii_case(filter.trim_end_matches(".exe"))
                {
                    continue;
                }
            }
        }
        let mut title = [0u16; 4096];
        let len = unsafe { GetWindowTextW(h, title.as_mut_ptr(), title.len() as i32) };
        let r = bounds(h);
        if len == 0 || r.right <= r.left || r.bottom <= r.top {
            continue;
        }
        let s = scale(h);
        let minimized = unsafe { IsIconic(h) != 0 };
        windows.push(Window {
            window_id: h.to_string(),
            pid,
            title: String::from_utf16_lossy(&title[..len as usize]),
            bounds: Rect {
                x: r.left as f64 / s,
                y: r.top as f64 / s,
                width: (r.right - r.left) as f64 / s,
                height: (r.bottom - r.top) as f64 / s,
            },
            scale: s,
            on_screen: unsafe { IsWindowVisible(h) != 0 } && !minimized,
            minimized,
        });
    }
    Ok(windows)
}
pub fn send(h: isize, msg: u32, w: usize, l: isize) -> ApiResult<usize> {
    let mut result = 0;
    if unsafe { SendMessageTimeoutW(h, msg, w, l, 0x0002 | 0x0020, 1500, &mut result) } == 0 {
        return Err(ApiError::new(
            "message_timeout",
            "Choose a responsive control at the same integrity level.",
        ));
    }
    Ok(result)
}
pub fn send_text(h: isize, msg: u32, w: usize, text: &str) -> ApiResult<usize> {
    if text.contains('\0') {
        return Err(ApiError::new(
            "invalid_args",
            "Remove embedded NUL characters from the text.",
        ));
    }
    let units: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
    send(h, msg, w, units.as_ptr() as isize)
}
pub fn edit_text(h: isize) -> ApiResult<String> {
    let len = send(h, 14, 0, 0)?.min(1_000_000);
    let mut text = vec![0u16; len + 1];
    let copied = send(h, 13, text.len(), text.as_mut_ptr() as isize)?;
    Ok(String::from_utf16_lossy(&text[..copied.min(len)]))
}
pub fn selection(h: isize) -> ApiResult<(u32, u32)> {
    let mut a = 0u32;
    let mut b = 0u32;
    send(
        h,
        0xb0,
        &mut a as *mut _ as usize,
        &mut b as *mut _ as isize,
    )?;
    Ok((a, b))
}
pub fn edit_class(h: isize) -> bool {
    if h == 0 {
        return false;
    }
    let mut text = [0u16; 256];
    let len = unsafe { GetClassNameW(h, text.as_mut_ptr(), text.len() as i32) };
    let class = String::from_utf16_lossy(&text[..len as usize]).to_ascii_lowercase();
    class == "edit" || class.starts_with("richedit") || class.starts_with("windowsforms10.edit.")
}
pub fn is_edit(h: isize, parent: isize) -> bool {
    h != 0 && (h == parent || unsafe { IsChild(parent, h) != 0 }) && edit_class(h)
}
#[derive(Debug, PartialEq)]
pub struct Guard {
    foreground: isize,
    focus: isize,
    cursor: [i32; 2],
    last_input: u32,
}
pub fn guard() -> Guard {
    unsafe {
        let foreground = GetForegroundWindow();
        let mut p = 0;
        let tid = GetWindowThreadProcessId(foreground, &mut p);
        let mut gui = Gui {
            size: std::mem::size_of::<Gui>() as u32,
            ..Default::default()
        };
        GetGUIThreadInfo(tid, &mut gui);
        let mut cursor = [0, 0];
        GetCursorPos(&mut cursor);
        let mut last = [8, 0];
        GetLastInputInfo(&mut last);
        Guard {
            foreground,
            focus: gui.focus,
            cursor,
            last_input: last[1],
        }
    }
}
pub fn menu_command(h: isize, path: &[String]) -> ApiResult<u32> {
    if path.is_empty() {
        return Err(ApiError::new(
            "invalid_args",
            "Supply a nonempty menu path.",
        ));
    }
    unsafe {
        let mut menu = GetMenu(h);
        if menu == 0 {
            return Err(ApiError::unsafe_route());
        }
        for (depth, part) in path.iter().enumerate() {
            let mut found = None;
            for pos in 0..GetMenuItemCount(menu) {
                let mut text = [0u16; 1024];
                let len = GetMenuStringW(menu, pos as u32, text.as_mut_ptr(), 1024, 0x400);
                let caption = String::from_utf16_lossy(&text[..len as usize]).replace('&', "");
                if caption.split('\t').next().unwrap_or("") == part {
                    found = Some(pos);
                    break;
                }
            }
            let pos = found.ok_or_else(ApiError::unsafe_route)?;
            if depth == path.len() - 1 {
                let id = GetMenuItemID(menu, pos);
                if id == u32::MAX {
                    return Err(ApiError::unsafe_route());
                }
                return Ok(id);
            }
            menu = GetSubMenu(menu, pos);
            if menu == 0 {
                return Err(ApiError::unsafe_route());
            }
        }
    }
    Err(ApiError::unsafe_route())
}

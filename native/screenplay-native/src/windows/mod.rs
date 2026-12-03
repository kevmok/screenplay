mod capture;
mod win32;

use crate::protocol::*;
use ::windows::Win32::{System::Com::*, UI::Accessibility::*};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use win32::*;

pub struct Backend {
    automation: Option<IUIAutomation6>,
    init_error: Option<String>,
    elements: Vec<(u64, IUIAutomationElement)>,
    inventory_window: String,
    next_ref: u64,
    capture: Option<capture::Capture>,
}
fn os_error(e: ::windows::core::Error) -> ApiError {
    eprintln!("Windows API: {e}");
    ApiError::new(
        "os_error",
        "Check that the target window is responsive and accessible at the same integrity level.",
    )
}
trait Api<T> {
    fn api(self) -> ApiResult<T>;
}
impl<T> Api<T> for ::windows::core::Result<T> {
    fn api(self) -> ApiResult<T> {
        self.map_err(os_error)
    }
}

impl Backend {
    pub fn new() -> Self {
        unsafe {
            set_dpi_awareness();
        }
        let automation = unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED)
                .ok()
                .and_then(|_| {
                    CoCreateInstance::<_, IUIAutomation6>(
                        &CUIAutomation8,
                        None,
                        CLSCTX_INPROC_SERVER,
                    )
                })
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
        Self {
            automation,
            init_error,
            elements: vec![],
            inventory_window: String::new(),
            next_ref: 1,
            capture: None,
        }
    }
    fn uia(&self) -> ApiResult<&IUIAutomation6> {
        self.automation.as_ref().ok_or_else(|| {
            ApiError::new(
                "accessibility_unavailable",
                format!(
                    "Restart the helper after resolving UI Automation initialization: {}.",
                    self.init_error.as_deref().unwrap_or("unknown error")
                ),
            )
        })
    }
    pub fn dispatch(&mut self, command: Command) -> ApiResult<Value> {
        match command {
            Command::Hello => Ok(
                json!({"os":"windows","arch":std::env::consts::ARCH,"version":env!("CARGO_PKG_VERSION"),"permissions":{"accessibility":true,"screenRecording":true}}),
            ),
            Command::Windows { app } => Ok(json!(list_windows(&app)?)),
            Command::Launch { app, args } => {
                let _ = (app.path, app.bundle_id, args);
                Err(ApiError::new(
                    "no_background_launch",
                    "Use an already running window or isolated mode because this executable has no measured nonactivating launch route.",
                ))
            }
            Command::Inventory { window_id, max } => self.inventory(&window_id, max),
            Command::Rects { window_id, targets } => {
                let h = hwnd(&window_id)?;
                let rects: Vec<Option<Rect>> = targets
                    .iter()
                    .map(|t| {
                        self.resolve(&window_id, t)
                            .ok()
                            .and_then(|e| unsafe { e.CurrentBoundingRectangle().ok() })
                            .map(|r| stage_rect(h, r))
                    })
                    .collect();
                Ok(json!({"t":epoch_ms(),"rects":rects}))
            }
            Command::Act {
                window_id,
                target,
                verb,
                args,
            } => self.act(&window_id, &target, verb, &args),
            Command::CaptureStart {
                window_id,
                dir,
                format,
                quality,
                cursor,
            } => {
                if self.capture.is_some() {
                    return Err(ApiError::new(
                        "capture_active",
                        "Stop the active capture before starting another.",
                    ));
                }
                if format != "jpeg" || cursor || !(1..=100).contains(&quality) {
                    return Err(ApiError::new(
                        "invalid_capture",
                        "Use format jpeg, quality 1 through 100, and cursor false.",
                    ));
                }
                let cap = capture::Capture::start(hwnd(&window_id)?, &dir, quality)?;
                let result = json!({"origin":cap.origin,"width":cap.width,"height":cap.height});
                self.capture = Some(cap);
                Ok(result)
            }
            Command::CaptureStop => self
                .capture
                .take()
                .ok_or_else(|| ApiError::new("no_capture", "Start a capture before stopping it."))?
                .stop(),
            Command::Quit => {
                if let Some(c) = self.capture.take() {
                    c.stop()?;
                }
                Ok(json!({}))
            }
        }
    }
    fn root(&self, window: &str) -> ApiResult<IUIAutomationElement> {
        unsafe {
            self.uia()?
                .ElementFromHandle(::windows::Win32::Foundation::HWND(hwnd(window)? as *mut _))
                .api()
        }
    }
    fn inventory(&mut self, window: &str, max: usize) -> ApiResult<Value> {
        self.elements.clear();
        self.inventory_window = window.into();
        let h = hwnd(window)?;
        let root = self.root(window)?;
        let a = self.uia()?;
        let mut found = Vec::new();
        let complete;
        unsafe {
            let cache = a.CreateCacheRequest().api()?;
            for p in [
                UIA_ControlTypePropertyId,
                UIA_NamePropertyId,
                UIA_AutomationIdPropertyId,
                UIA_BoundingRectanglePropertyId,
                UIA_IsEnabledPropertyId,
                UIA_HasKeyboardFocusPropertyId,
                UIA_NativeWindowHandlePropertyId,
            ] {
                cache.AddProperty(p).api()?;
            }
            for p in [
                UIA_InvokePatternId,
                UIA_TogglePatternId,
                UIA_ValuePatternId,
                UIA_TextPatternId,
                UIA_RangeValuePatternId,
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
                if found.len() == max.min(10_000) {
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
            let reference = self.next_ref;
            self.next_ref += 1;
            let node = unsafe {
                Node {
                    r#ref: reference,
                    role: role(e.CachedControlType().api()?.0).into(),
                    name: e.CachedName().api()?.to_string(),
                    id: e.CachedAutomationId().api()?.to_string(),
                    value: value(&e),
                    rect: stage_rect(h, e.CachedBoundingRectangle().api()?),
                    enabled: e.CachedIsEnabled().api()?.as_bool(),
                    focused: e.CachedHasKeyboardFocus().api()?.as_bool(),
                    actions: actions(&e),
                }
            };
            nodes.push(node);
            self.elements.push((reference, e));
        }
        Ok(json!({"nodes":nodes,"complete":complete}))
    }
    fn resolve(&self, window: &str, target: &Target) -> ApiResult<IUIAutomationElement> {
        if let Target::Ref { r#ref } = target {
            if self.inventory_window == window {
                if let Some((_, e)) = self.elements.iter().find(|(r, _)| r == r#ref) {
                    return Ok(e.clone());
                }
            }
            return Err(ApiError::new(
                "stale_ref",
                "Refresh inventory and use a ref from that window's latest inventory.",
            ));
        }
        let root = self.root(window)?;
        unsafe {
            let all = root
                .FindAll(TreeScope_Subtree, &self.uia()?.CreateTrueCondition().api()?)
                .api()?;
            let mut matches = 0;
            for i in 0..all.Length().api()? {
                let e = all.GetElement(i).api()?;
                let (matched, nth) = match target {
                    Target::Id { id } => (e.CurrentAutomationId().api()?.to_string() == *id, 0),
                    Target::RoleName { role: r, name, nth } => (
                        role(e.CurrentControlType().api()?.0).eq_ignore_ascii_case(r)
                            && e.CurrentName().api()?.to_string() == *name,
                        *nth,
                    ),
                    _ => unreachable!(),
                };
                if matched {
                    if matches == nth {
                        return Ok(e);
                    }
                    matches += 1;
                }
            }
        }
        Err(ApiError::new(
            "target_not_found",
            "Refresh inventory and choose a target present in the window.",
        ))
    }
    fn act(&self, window: &str, target: &Target, verb: Verb, args: &Value) -> ApiResult<Value> {
        let h = hwnd(window)?;
        let e = self.resolve(window, target)?;
        let root = self.root(window)?;
        let start = Instant::now();
        let before_guard = guard();
        let before = unsafe { state_tree(&root, self.uia()?)? };
        let mut expected: Option<Value> = None;
        let route;
        unsafe {
            if !e.CurrentIsEnabled().api()?.as_bool() {
                return Err(ApiError::new(
                    "disabled",
                    "Enable the target before acting on it.",
                ));
            }
            let native = e.CurrentNativeWindowHandle().api()?.0 as isize;
            let edit = is_edit(native, h);
            match verb {
                Verb::Type | Verb::SetValue => {
                    if !edit {
                        return Err(ApiError::unsafe_route());
                    }
                    let text = if matches!(verb, Verb::Type) {
                        args["text"].as_str()
                    } else {
                        args["value"].as_str()
                    }
                    .ok_or_else(|| {
                        ApiError::new(
                            "invalid_args",
                            "Supply a string text or value for this verb.",
                        )
                    })?;
                    let old = edit_text(native)?;
                    if matches!(verb, Verb::Type) {
                        let (a, b) = selection(native)?;
                        let mut units: Vec<u16> = old.encode_utf16().collect();
                        let a = (a as usize).min(units.len());
                        let b = (b as usize).min(units.len());
                        units.splice(a..b, text.encode_utf16());
                        expected = Some(json!(String::from_utf16_lossy(&units)));
                        send_text(native, 0x00c2, 1, text)?;
                        route = "EM_REPLACESEL";
                    } else {
                        expected = Some(json!(text));
                        send_text(native, 0x000c, 0, text)?;
                        route = "WM_SETTEXT";
                    }
                }
                Verb::SelectAll => {
                    if edit {
                        send(native, 0x00b1, 0, -1)?;
                        route = "EM_SETSEL";
                    } else {
                        let p: IUIAutomationTextPattern = e
                            .GetCurrentPatternAs(UIA_TextPatternId)
                            .map_err(|_| ApiError::unsafe_route())?;
                        p.DocumentRange().api()?.Select().api()?;
                        route = "UIA.TextPattern.DocumentRange.Select";
                    }
                }
                Verb::Press => {
                    let r = e.CurrentControlType().api()?;
                    if r == UIA_CheckBoxControlTypeId {
                        let p: IUIAutomationTogglePattern = e
                            .GetCurrentPatternAs(UIA_TogglePatternId)
                            .map_err(|_| ApiError::unsafe_route())?;
                        p.Toggle().api()?;
                        route = "UIA.Toggle";
                    } else {
                        if r != UIA_ButtonControlTypeId {
                            return Err(ApiError::unsafe_route());
                        }
                        self.uia()?.SetAutoSetFocus(false).api()?;
                        if self.uia()?.AutoSetFocus().api()?.as_bool() {
                            return Err(ApiError::unsafe_route());
                        }
                        let p: IUIAutomationInvokePattern = e
                            .GetCurrentPatternAs(UIA_InvokePatternId)
                            .map_err(|_| ApiError::unsafe_route())?;
                        p.Invoke().api()?;
                        route = "UIA.Invoke";
                    }
                }
                Verb::Increment | Verb::Decrement | Verb::SetRange => {
                    let p: IUIAutomationRangeValuePattern = e
                        .GetCurrentPatternAs(UIA_RangeValuePatternId)
                        .map_err(|_| ApiError::unsafe_route())?;
                    if p.CurrentIsReadOnly().api()?.as_bool() {
                        return Err(ApiError::unsafe_route());
                    }
                    let old = p.CurrentValue().api()?;
                    let val = match verb {
                        Verb::SetRange => args["value"].as_f64().ok_or_else(|| {
                            ApiError::new(
                                "invalid_args",
                                "Supply a finite numeric value for setRange.",
                            )
                        })?,
                        Verb::Increment => old + p.CurrentSmallChange().api()?.max(1.0),
                        _ => old - p.CurrentSmallChange().api()?.max(1.0),
                    };
                    if val < p.CurrentMinimum().api()? || val > p.CurrentMaximum().api()? {
                        return Err(ApiError::new(
                            "out_of_range",
                            "Choose a value within the target's minimum and maximum.",
                        ));
                    }
                    p.SetValue(val).api()?;
                    expected = Some(json!(val));
                    route = "UIA.RangeValue.SetValue";
                }
                Verb::Scroll => {
                    if args["toVisible"].as_bool() == Some(true) {
                        let p: IUIAutomationScrollItemPattern = e
                            .GetCurrentPatternAs(UIA_ScrollItemPatternId)
                            .map_err(|_| ApiError::unsafe_route())?;
                        p.ScrollIntoView().api()?;
                        route = "UIA.ScrollItem.ScrollIntoView";
                    } else {
                        let p: IUIAutomationScrollPattern = e
                            .GetCurrentPatternAs(UIA_ScrollPatternId)
                            .map_err(|_| ApiError::unsafe_route())?;
                        p.Scroll(
                            scroll_amount(args["dx"].as_f64().unwrap_or(0.0)),
                            scroll_amount(args["dy"].as_f64().unwrap_or(0.0)),
                        )
                        .api()?;
                        route = "UIA.Scroll.Scroll";
                    }
                }
                Verb::Menu => {
                    let path: Vec<String> =
                        serde_json::from_value(args["path"].clone()).map_err(|_| {
                            ApiError::new("invalid_args", "Supply a nonempty menu path array.")
                        })?;
                    let id = menu_command(h, &path)?;
                    send(h, 0x0111, id as usize, 0)?;
                    route = "WM_COMMAND(GetMenu/GetMenuItemID)";
                }
            }
        }
        let mut after = unsafe { state_tree(&root, self.uia()?)? };
        for _ in 0..8 {
            if after != before {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
            after = unsafe { state_tree(&root, self.uia()?)? };
        }
        if before_guard != guard() {
            return Err(ApiError::new(
                "disturbance",
                "Stop this route and use isolated mode because foreground, focus, pointer, or input state changed during the action.",
            ));
        }
        let observed = unsafe { value(&e) };
        let expected_matches = match (expected.as_ref(), observed.as_ref()) {
            (Some(Value::String(a)), Some(Value::String(b))) => {
                a.trim_end_matches(['\r', '\n']) == b.trim_end_matches(['\r', '\n'])
            }
            (Some(a), Some(b)) => a == b,
            (Some(_), None) => false,
            _ => true,
        };
        let proof = if matches!(verb, Verb::SelectAll) {
            unsafe { selection_proof(&e, h) }
        } else {
            None
        };
        if before == after
            || !expected_matches
            || (matches!(verb, Verb::SelectAll) && proof.is_none())
        {
            return Err(ApiError::new(
                "no_effect",
                "Choose a supported state-changing action because readback did not confirm the requested effect.",
            ));
        }
        Ok(
            json!({"route":route,"ms":start.elapsed().as_secs_f64()*1000.0,"verified":true,"effect":{"value":observed,"selection":proof,"changes":differences(&before,&after)}}),
        )
    }
}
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
fn differences(before: &Value, after: &Value) -> Value {
    let b = before.as_array().unwrap();
    let a = after.as_array().unwrap();
    json!(
        a.iter()
            .enumerate()
            .filter(|(i, v)| b.get(*i) != Some(v))
            .map(|(i, v)| json!({"index":i,"before":b.get(i),"after":v}))
            .collect::<Vec<_>>()
    )
}
unsafe fn value(e: &IUIAutomationElement) -> Option<Value> {
    unsafe {
        if let Ok(p) =
            e.GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId)
        {
            return p.CurrentValue().ok().map(|v| json!(v));
        }
        if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
            return p.CurrentValue().ok().map(|v| json!(v.to_string()));
        }
        if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
            return p
                .DocumentRange()
                .ok()?
                .GetText(-1)
                .ok()
                .map(|v| json!(v.to_string()));
        }
        if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
            return p.CurrentToggleState().ok().map(|v| json!(v.0));
        }
        None
    }
}
unsafe fn actions(e: &IUIAutomationElement) -> Vec<String> {
    unsafe {
        let mut actions = vec![];
        let r = e.CurrentControlType().map(|v| v.0).unwrap_or(0);
        if (r == 50000
            && e.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                .is_ok())
            || e.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                .is_ok()
        {
            actions.push("press".into());
        }
        let native = e
            .CurrentNativeWindowHandle()
            .map(|v| v.0 as isize)
            .unwrap_or(0);
        if native != 0 && edit_class(native) {
            actions.extend(["type".into(), "setValue".into(), "selectAll".into()]);
        } else if e
            .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            .is_ok()
        {
            actions.push("selectAll".into());
        }
        if e.GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId)
            .is_ok()
        {
            actions.extend(["setRange".into(), "increment".into(), "decrement".into()]);
        }
        if e.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
            .is_ok()
            || e.GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
                .is_ok()
        {
            actions.push("scroll".into());
        }
        actions
    }
}
unsafe fn state_tree(root: &IUIAutomationElement, a: &IUIAutomation6) -> ApiResult<Value> {
    unsafe {
        let all = root
            .FindAll(TreeScope_Subtree, &a.CreateTrueCondition().api()?)
            .api()?;
        let mut states = vec![];
        for i in 0..all.Length().api()?.min(1000) {
            let e = all.GetElement(i).api()?;
            let mut state = json!({"id":e.CurrentAutomationId().api()?.to_string(),"name":e.CurrentName().api()?.to_string(),"value":value(&e)});
            if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
                if let Ok(s) = p.GetSelection() {
                    let mut strings = vec![];
                    for j in 0..s.Length().api()? {
                        strings.push(s.GetElement(j).api()?.GetText(-1).api()?.to_string());
                    }
                    state["selection"] = json!(strings);
                }
            }
            if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
            {
                state["scroll"] = json!([
                    p.CurrentHorizontalScrollPercent().api()?,
                    p.CurrentVerticalScrollPercent().api()?
                ]);
            }
            if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                UIA_SelectionItemPatternId,
            ) {
                state["selected"] = json!(p.CurrentIsSelected().api()?.as_bool());
            }
            let native = e.CurrentNativeWindowHandle().api()?.0 as isize;
            if edit_class(native) {
                state["nativeText"] = json!(edit_text(native)?);
                state["nativeSelection"] = json!(selection(native)?);
            }
            states.push(state);
        }
        Ok(json!(states))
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
fn role(id: i32) -> &'static str {
    const ROLES: [&str; 39] = [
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
    ];
    ROLES
        .get((id - 50000) as usize)
        .copied()
        .unwrap_or("Custom")
}

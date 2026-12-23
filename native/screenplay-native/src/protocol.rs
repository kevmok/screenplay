//! The wire protocol (native/PROTOCOL.md): one JSON object per line each way. Requests are parsed
//! into typed commands here, so each OS backend only sees checked input, and every reply is
//! serialized here, so both OSes answer in the same shape.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

/// A failure the caller can act on: a snake_case code and one sentence that says what to do.
#[derive(Debug, Clone, PartialEq)]
pub struct ProtoError {
    pub code: &'static str,
    pub message: String,
}

impl ProtoError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

pub type Reply = Result<Value, ProtoError>;

/// Which app a `windows` or `launch` call means. Any field narrows the match.
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppSelector {
    #[serde(default)]
    pub bundle_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default)]
    pub exe: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

impl AppSelector {
    fn is_empty(&self) -> bool {
        self.bundle_id.is_none()
            && self.name.is_none()
            && self.pid.is_none()
            && self.exe.is_none()
            && self.path.is_none()
    }
}

/// The element an `act` or `rects` call means: a ref from the last inventory, a developer id, or
/// a role and name (with `nth` to pick among equals).
#[derive(Debug, Clone, PartialEq)]
pub enum Target {
    Ref(String),
    Id(String),
    Role { role: String, name: Option<String>, nth: Option<usize> },
}

impl Target {
    fn parse(v: &Value) -> Result<Self, ProtoError> {
        let o = v
            .as_object()
            .ok_or_else(|| bad("target must be an object: {ref}, {id} or {role, name, nth?}"))?;
        if let Some(r) = o.get("ref") {
            let r = match r {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => return Err(bad("target.ref must be the string an inventory gave")),
            };
            return Ok(Target::Ref(r));
        }
        if let Some(id) = o.get("id") {
            let id = id.as_str().ok_or_else(|| bad("target.id must be a string"))?;
            return Ok(Target::Id(id.to_string()));
        }
        if let Some(role) = o.get("role") {
            let role = role.as_str().ok_or_else(|| bad("target.role must be a string"))?;
            let name = match o.get("name") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.clone()),
                Some(_) => return Err(bad("target.name must be a string")),
            };
            let nth = match o.get("nth") {
                None | Some(Value::Null) => None,
                Some(n) => Some(
                    n.as_u64().ok_or_else(|| bad("target.nth must be a whole number from 0"))?
                        as usize,
                ),
            };
            return Ok(Target::Role { role: role.to_string(), name, nth });
        }
        Err(bad("target needs one of ref, id or role"))
    }
}

/// What `act` does, with its checked arguments.
#[derive(Debug, Clone, PartialEq)]
pub enum Verb {
    Press,
    Type { text: String },
    SetValue { value: Value },
    SelectAll,
    Menu { path: Vec<String> },
    Scroll { dx: f64, dy: f64, to_visible: bool },
    Increment,
    Decrement,
    SetRange { value: f64 },
}

impl Verb {
    pub fn name(&self) -> &'static str {
        match self {
            Verb::Press => "press",
            Verb::Type { .. } => "type",
            Verb::SetValue { .. } => "setValue",
            Verb::SelectAll => "selectAll",
            Verb::Menu { .. } => "menu",
            Verb::Scroll { .. } => "scroll",
            Verb::Increment => "increment",
            Verb::Decrement => "decrement",
            Verb::SetRange { .. } => "setRange",
        }
    }

    fn parse(verb: &str, args: &Map<String, Value>) -> Result<Self, ProtoError> {
        let num = |k: &str| -> Result<Option<f64>, ProtoError> {
            match args.get(k) {
                None | Some(Value::Null) => Ok(None),
                Some(v) => {
                    v.as_f64().map(Some).ok_or_else(|| bad(format!("args.{k} must be a number")))
                }
            }
        };
        Ok(match verb {
            "press" => Verb::Press,
            "type" => Verb::Type {
                text: args
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or_else(|| bad("type needs args.text, a string"))?
                    .to_string(),
            },
            "setValue" => Verb::SetValue {
                value: args.get("value").cloned().ok_or_else(|| bad("setValue needs args.value"))?,
            },
            "selectAll" => Verb::SelectAll,
            "menu" => {
                let path = args
                    .get("path")
                    .and_then(Value::as_array)
                    .ok_or_else(|| bad("menu needs args.path, e.g. [\"File\", \"Save\"]"))?;
                let path: Option<Vec<String>> =
                    path.iter().map(|p| p.as_str().map(str::to_string)).collect();
                let path = path.ok_or_else(|| bad("menu args.path must hold strings"))?;
                if path.len() < 2 {
                    return Err(bad("menu args.path names a menu and an item, at least two labels"));
                }
                Verb::Menu { path }
            }
            "scroll" => {
                let to_visible = args.get("toVisible").and_then(Value::as_bool).unwrap_or(false);
                let dx = num("dx")?.unwrap_or(0.0);
                let dy = num("dy")?.unwrap_or(0.0);
                if !to_visible && dx == 0.0 && dy == 0.0 {
                    return Err(bad("scroll needs args.dx or args.dy, or args.toVisible: true"));
                }
                Verb::Scroll { dx, dy, to_visible }
            }
            "increment" => Verb::Increment,
            "decrement" => Verb::Decrement,
            "setRange" => Verb::SetRange {
                value: num("value")?.ok_or_else(|| bad("setRange needs args.value, a number"))?,
            },
            other => {
                return Err(ProtoError::new(
                    "unknown_verb",
                    format!(
                        "No verb \"{other}\": use press, type, setValue, selectAll, menu, scroll, increment, decrement or setRange."
                    ),
                ))
            }
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ActParams {
    pub window_id: String,
    /// Required for every verb but `menu`, which acts on the app's menu bar.
    pub target: Option<Target>,
    pub verb: Verb,
    /// Spike only: force a named route, to measure it against the default.
    pub route: Option<String>,
    /// How long to wait for the effect before failing with `no_effect`. Default 1000 ms.
    pub verify_ms: Option<u64>,
    /// Opt-in flag to allow Cua Driver routes (macOS). Off by default.
    pub allow_cua: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CaptureParams {
    pub window_id: String,
    pub quality: f64,
    pub cursor: bool,
    /// Spike only: which ScreenCaptureKit filter. `window` (default), `app` or `windows`.
    pub filter: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    Hello,
    Windows { app: AppSelector },
    Launch { app: AppSelector, args: Vec<String>, urls: Vec<String> },
    Inventory { window_id: String, max: usize },
    Act(ActParams),
    Rects { window_id: String, targets: Vec<Target> },
    Screenshot { params: CaptureParams, path: String },
    CaptureStart { params: CaptureParams, dir: String, fps: u32 },
    CaptureStop,
    Quit,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Request {
    pub id: i64,
    pub command: Command,
}

fn bad(message: impl Into<String>) -> ProtoError {
    ProtoError::new("bad_params", message)
}

/// The default and the ceiling for `inventory`'s `max`.
pub const INVENTORY_MAX_DEFAULT: u64 = 500;
pub const INVENTORY_MAX_LIMIT: u64 = 20_000;

/// A window id is an opaque string from `windows`: each OS reads its own number out of it.
fn window_id(o: &Map<String, Value>) -> Result<String, ProtoError> {
    match o.get("windowId") {
        Some(Value::String(s)) if !s.is_empty() => Ok(s.clone()),
        _ => Err(bad("windowId is required: the string the windows command gave")),
    }
}

fn app(o: &Map<String, Value>) -> Result<AppSelector, ProtoError> {
    let v = o.get("app").ok_or_else(|| bad("app is required: { bundleId, name, pid or exe }"))?;
    let app: AppSelector =
        serde_json::from_value(v.clone()).map_err(|e| bad(format!("app is not valid: {e}")))?;
    if app.is_empty() {
        return Err(bad("app needs one of bundleId, name, pid, exe or path"));
    }
    Ok(app)
}

/// Parse one request line. A failure carries the request's id when it had one that parses as an
/// integer, and 0 otherwise, so every reply names a request.
pub fn parse_request(line: &str) -> Result<Request, (i64, ProtoError)> {
    let v: Value = serde_json::from_str(line).map_err(|e| {
        (0, ProtoError::new("bad_json", format!("The line is not JSON ({e}): send one object per line.")))
    })?;
    let o = v.as_object().ok_or_else(|| {
        (0, ProtoError::new("bad_json", "The line is not a JSON object: send {\"id\", \"cmd\", ...}."))
    })?;
    let id = o
        .get("id")
        .and_then(Value::as_i64)
        .ok_or_else(|| (0, bad("id is required: a whole number the reply will echo")))?;
    let cmd = o.get("cmd").and_then(Value::as_str).ok_or_else(|| (id, bad("cmd is required")))?;
    parse_command(cmd, o).map(|command| Request { id, command }).map_err(|e| (id, e))
}

fn parse_command(cmd: &str, o: &Map<String, Value>) -> Result<Command, ProtoError> {
    Ok(match cmd {
        "hello" => Command::Hello,
        "windows" => Command::Windows { app: app(o)? },
        "launch" => {
            let list = |k: &str| -> Result<Vec<String>, ProtoError> {
                match o.get(k) {
                    None | Some(Value::Null) => Ok(vec![]),
                    Some(v) => serde_json::from_value(v.clone()).map_err(|_| bad(format!("{k} must be a list of strings"))),
                }
            };
            Command::Launch { app: app(o)?, args: list("args")?, urls: list("urls")? }
        }
        "inventory" => Command::Inventory {
            window_id: window_id(o)?,
            max: o
                .get("max")
                .and_then(Value::as_u64)
                .unwrap_or(INVENTORY_MAX_DEFAULT)
                .clamp(1, INVENTORY_MAX_LIMIT) as usize,
        },
        "act" => {
            let verb = o.get("verb").and_then(Value::as_str).ok_or_else(|| bad("verb is required"))?;
            let empty = Map::new();
            let args = match o.get("args") {
                None | Some(Value::Null) => &empty,
                Some(Value::Object(m)) => m,
                Some(_) => return Err(bad("args must be an object")),
            };
            let verb = Verb::parse(verb, args)?;
            let target = match o.get("target") {
                None | Some(Value::Null) => None,
                Some(t) => Some(Target::parse(t)?),
            };
            if target.is_none() && !matches!(verb, Verb::Menu { .. }) {
                return Err(bad(format!("{} needs a target", verb.name())));
            }
            Command::Act(ActParams {
                window_id: window_id(o)?,
                target,
                verb,
                route: args.get("route").and_then(Value::as_str).map(str::to_string),
                verify_ms: args.get("verifyMs").and_then(Value::as_u64),
                allow_cua: args.get("allowCua").and_then(Value::as_bool).unwrap_or(false)
                    || std::env::var("SCREENPLAY_NATIVE_CUA").as_deref() == Ok("1"),
            })
        }
        "rects" => {
            let targets = o
                .get("targets")
                .and_then(Value::as_array)
                .ok_or_else(|| bad("targets is required: a list of targets"))?;
            Command::Rects {
                window_id: window_id(o)?,
                targets: targets.iter().map(Target::parse).collect::<Result<_, _>>()?,
            }
        }
        "screenshot" | "captureStart" => {
            let format = o.get("format").and_then(Value::as_str).unwrap_or("jpeg");
            if format != "jpeg" {
                return Err(ProtoError::new(
                    "unsupported_format",
                    format!("format \"{format}\" is not supported: use \"jpeg\"."),
                ));
            }
            let quality = o.get("quality").and_then(Value::as_f64).unwrap_or(92.0);
            if !(1.0..=100.0).contains(&quality) {
                return Err(bad("quality is 1 to 100"));
            }
            let params = CaptureParams {
                window_id: window_id(o)?,
                quality,
                cursor: o.get("cursor").and_then(Value::as_bool).unwrap_or(false),
                filter: o.get("filter").and_then(Value::as_str).unwrap_or("window").to_string(),
            };
            if cmd == "screenshot" {
                let path = o.get("path").and_then(Value::as_str).filter(|s| !s.is_empty())
                    .ok_or_else(|| bad("path is required: the file the screenshot goes in"))?;
                Command::Screenshot { params, path: path.to_string() }
            } else {
                let dir = o.get("dir").and_then(Value::as_str)
                    .ok_or_else(|| bad("dir is required: the folder the frames go in"))?;
                let fps = o.get("fps").and_then(Value::as_u64).unwrap_or(60).clamp(1, 240) as u32;
                Command::CaptureStart { params, dir: dir.to_string(), fps }
            }
        }
        "captureStop" => Command::CaptureStop,
        "quit" => Command::Quit,
        other => {
            return Err(ProtoError::new(
                "unknown_cmd",
                format!("No command \"{other}\": see PROTOCOL.md for the list."),
            ))
        }
    })
}

/// A reply line, without the trailing newline.
pub fn reply_line(id: i64, reply: &Reply) -> String {
    let v = match reply {
        Ok(result) => json!({ "id": id, "ok": true, "result": result }),
        Err(e) => json!({ "id": id, "ok": false, "error": { "code": e.code, "message": e.message } }),
    };
    v.to_string()
}

/// An event line, with no id. No command sends one yet; PROTOCOL.md reserves the shape.
#[allow(dead_code)]
pub fn event_line(event: &str, mut fields: Map<String, Value>) -> String {
    fields.insert("event".into(), Value::String(event.into()));
    Value::Object(fields).to_string()
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

// The geometry helpers serve the macOS backend's scroll and window matching.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl Rect {
    pub fn center(&self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }
    pub fn intersects(&self, o: &Rect) -> bool {
        self.x < o.x + o.width && o.x < self.x + self.width && self.y < o.y + o.height && o.y < self.y + self.height
    }
    /// The smallest rect holding both.
    pub fn union(&self, o: &Rect) -> Rect {
        let (x, y) = (self.x.min(o.x), self.y.min(o.y));
        let right = (self.x + self.width).max(o.x + o.width);
        let bottom = (self.y + self.height).max(o.y + o.height);
        Rect { x, y, width: right - x, height: bottom - y }
    }
}

/// The receipt every `act` returns.
pub fn receipt(route: &str, ms: f64, verified: bool, effect: impl Into<String>) -> Value {
    json!({ "route": route, "ms": (ms * 10.0).round() / 10.0, "verified": verified, "effect": effect.into() })
}

/// A verb this element has no route for that passes the no-real-input rule.
pub fn no_safe_route(what: &str) -> ProtoError {
    ProtoError::new(
        "no_safe_route",
        format!("{what}, and there is no fallback to real input in your session: record this step in isolated mode (a VM) instead."),
    )
}

/// The elements the last `inventory` handed out. A ref is an opaque string, `<generation>.<index>`;
/// it is good until the next `inventory` call, for any window, whether that call succeeds or not.
pub struct Refs<T> {
    generation: u32,
    window: String,
    items: Vec<T>,
}

impl<T: Clone> Refs<T> {
    pub fn new() -> Self {
        Refs { generation: 0, window: String::new(), items: vec![] }
    }

    /// Forget every ref handed out so far. Call it first thing in `inventory`.
    pub fn begin(&mut self, window: &str) {
        self.generation = self.generation.wrapping_add(1);
        self.window = window.to_string();
        self.items.clear();
    }

    /// Keep an element and give back its ref.
    pub fn push(&mut self, item: T) -> String {
        self.items.push(item);
        format!("{}.{}", self.generation, self.items.len() - 1)
    }

    /// The element a ref names, or `stale_ref` when it is from an earlier inventory or another
    /// window.
    pub fn get(&self, window: &str, r: &str) -> Result<T, ProtoError> {
        let (g, i) = r
            .split_once('.')
            .and_then(|(g, i)| Some((g.parse::<u32>().ok()?, i.parse::<usize>().ok()?)))
            .ok_or_else(|| bad(format!("ref \"{r}\" is not one an inventory gave")))?;
        if g != self.generation || self.window != window {
            return Err(ProtoError::new(
                "stale_ref",
                format!("ref {r} is from an earlier inventory: call inventory again and use its refs."),
            ));
        }
        self.items
            .get(i)
            .cloned()
            .ok_or_else(|| ProtoError::new("stale_ref", format!("ref {r} is not in the last inventory.")))
    }
}

/// The clock every time in the protocol is on: Unix epoch ms, as Node's `Date.now()`.
pub fn now_ms() -> f64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(s: &str) -> Request {
        parse_request(s).unwrap_or_else(|e| panic!("{s}: {e:?}"))
    }

    fn fails(s: &str) -> (i64, &'static str) {
        match parse_request(s) {
            Ok(r) => panic!("{s} parsed as {r:?}"),
            Err((id, e)) => (id, e.code),
        }
    }

    #[test]
    fn parses_each_command() {
        assert_eq!(parse(r#"{"id":1,"cmd":"hello"}"#).command, Command::Hello);
        assert_eq!(
            parse(r#"{"id":2,"cmd":"windows","app":{"bundleId":"com.apple.TextEdit"}}"#).command,
            Command::Windows {
                app: AppSelector { bundle_id: Some("com.apple.TextEdit".into()), ..Default::default() }
            }
        );
        assert_eq!(
            parse(r#"{"id":3,"cmd":"inventory","windowId":"42"}"#).command,
            Command::Inventory { window_id: "42".into(), max: 500 }
        );
        assert_eq!(
            parse(r#"{"id":3,"cmd":"inventory","windowId":"42","max":99999}"#).command,
            Command::Inventory { window_id: "42".into(), max: 20_000 }
        );
        assert_eq!(
            parse(r#"{"id":4,"cmd":"rects","windowId":"42","targets":[{"ref":"1.3"},{"id":"save"}]}"#).command,
            Command::Rects {
                window_id: "42".into(),
                targets: vec![Target::Ref("1.3".into()), Target::Id("save".into())]
            }
        );
        assert_eq!(parse(r#"{"id":5,"cmd":"captureStop"}"#).command, Command::CaptureStop);
        assert_eq!(parse(r#"{"id":6,"cmd":"quit"}"#).command, Command::Quit);
    }

    #[test]
    fn parses_act_verbs_and_targets() {
        let r = parse(
            r#"{"id":7,"cmd":"act","windowId":"9","target":{"role":"button","name":"7","nth":1},"verb":"press"}"#,
        );
        assert_eq!(
            r.command,
            Command::Act(ActParams {
                window_id: "9".into(),
                target: Some(Target::Role { role: "button".into(), name: Some("7".into()), nth: Some(1) }),
                verb: Verb::Press,
                route: None,
                verify_ms: None,
                allow_cua: false,
            })
        );
        let Command::Act(a) = parse(
            r#"{"id":8,"cmd":"act","windowId":"9","target":{"ref":"2.5"},"verb":"type","args":{"text":"hi","route":"AXValue","allowCua":true}}"#,
        )
        .command else { panic!() };
        assert_eq!(a.verb, Verb::Type { text: "hi".into() });
        assert_eq!(a.route.as_deref(), Some("AXValue"));
        assert!(a.allow_cua);
        let Command::Act(a) =
            parse(r#"{"id":9,"cmd":"act","windowId":"9","verb":"menu","args":{"path":["Edit","Select All"]}}"#).command
        else { panic!() };
        assert_eq!(a.verb, Verb::Menu { path: vec!["Edit".into(), "Select All".into()] });
        assert_eq!(a.target, None);
        let Command::Act(a) =
            parse(r#"{"id":10,"cmd":"act","windowId":"9","target":{"id":"s"},"verb":"scroll","args":{"dy":120}}"#).command
        else { panic!() };
        assert_eq!(a.verb, Verb::Scroll { dx: 0.0, dy: 120.0, to_visible: false });
        let Command::Act(a) =
            parse(r#"{"id":11,"cmd":"act","windowId":"9","target":{"id":"s"},"verb":"setRange","args":{"value":40}}"#).command
        else { panic!() };
        assert_eq!(a.verb, Verb::SetRange { value: 40.0 });
    }

    #[test]
    fn rejects_bad_requests_with_the_id_when_known() {
        assert_eq!(fails("not json"), (0, "bad_json"));
        assert_eq!(fails("[1]"), (0, "bad_json"));
        assert_eq!(fails(r#"{"cmd":"hello"}"#), (0, "bad_params"));
        assert_eq!(fails(r#"{"id":"7","cmd":"hello"}"#), (0, "bad_params"));
        assert_eq!(fails(r#"{"id":1.5,"cmd":"hello"}"#), (0, "bad_params"));
        assert_eq!(fails(r#"{"id":-2,"cmd":"dance"}"#), (-2, "unknown_cmd"));
        assert_eq!(fails(r#"{"id":3,"cmd":"dance"}"#), (3, "unknown_cmd"));
        assert_eq!(fails(r#"{"id":4,"cmd":"windows","app":{}}"#), (4, "bad_params"));
        assert_eq!(fails(r#"{"id":5,"cmd":"act","windowId":"1","verb":"press"}"#), (5, "bad_params"));
        assert_eq!(fails(r#"{"id":11,"cmd":"inventory","windowId":42}"#), (11, "bad_params"));
        assert_eq!(fails(r#"{"id":12,"cmd":"inventory","windowId":""}"#), (12, "bad_params"));
        assert_eq!(
            fails(r#"{"id":6,"cmd":"act","windowId":"1","target":{"ref":"1.1"},"verb":"hover"}"#),
            (6, "unknown_verb")
        );
        assert_eq!(
            fails(r#"{"id":7,"cmd":"act","windowId":"1","verb":"menu","args":{"path":["File"]}}"#),
            (7, "bad_params")
        );
        assert_eq!(
            fails(r#"{"id":8,"cmd":"act","windowId":"1","target":{"id":"x"},"verb":"scroll","args":{}}"#),
            (8, "bad_params")
        );
        assert_eq!(
            fails(r#"{"id":9,"cmd":"captureStart","windowId":"1","dir":"/tmp/x","format":"png"}"#),
            (9, "unsupported_format")
        );
        assert_eq!(fails(r#"{"id":10,"cmd":"captureStart","windowId":1}"#), (10, "bad_params"));
    }

    #[test]
    fn capture_defaults() {
        let Command::CaptureStart { params: c, fps, .. } =
            parse(r#"{"id":1,"cmd":"captureStart","windowId":"5","dir":"/tmp/f","format":"jpeg"}"#).command
        else { panic!() };
        assert_eq!(c.quality, 92.0);
        assert!(!c.cursor);
        assert_eq!(fps, 60);
        assert_eq!(c.filter, "window");
    }

    #[test]
    fn screenshot_uses_capture_options_and_requires_a_file() {
        let Command::Screenshot { params, path } =
            parse(r#"{"id":1,"cmd":"screenshot","windowId":"5","path":"still.jpg"}"#).command
        else { panic!() };
        assert_eq!(path, "still.jpg");
        assert_eq!(params.window_id, "5");
        assert_eq!(params.quality, 92.0);
        assert!(!params.cursor);
        assert_eq!(params.filter, "window");
        for extra in [r#""dir":"x""#, r#""path":"""#, r#""path":"x","quality":0"#, r#""path":"x","quality":101"#] {
            assert_eq!(fails(&format!(r#"{{"id":2,"cmd":"screenshot","windowId":"5",{extra}}}"#)), (2, "bad_params"));
        }
        assert_eq!(
            fails(r#"{"id":3,"cmd":"screenshot","windowId":"5","path":"x","format":"png"}"#),
            (3, "unsupported_format")
        );
    }

    #[test]
    fn serializes_replies_and_events() {
        let ok: Value = serde_json::from_str(&reply_line(3, &Ok(json!({"pid": 12})))).unwrap();
        assert_eq!(ok, json!({"id": 3, "ok": true, "result": {"pid": 12}}));
        let err: Value = serde_json::from_str(&reply_line(
            4,
            &Err(ProtoError::new("no_effect", "Nothing changed.")),
        ))
        .unwrap();
        assert_eq!(
            err,
            json!({"id": 4, "ok": false, "error": {"code": "no_effect", "message": "Nothing changed."}})
        );
        let mut f = Map::new();
        f.insert("frames".into(), json!(3));
        let ev: Value = serde_json::from_str(&event_line("captureProgress", f)).unwrap();
        assert_eq!(ev, json!({"event": "captureProgress", "frames": 3}));
        assert!(ev.get("id").is_none());
    }

    #[test]
    fn receipt_rounds_ms() {
        assert_eq!(
            receipt("AXPress", 12.345, true, "count 1 -> 2"),
            json!({"route": "AXPress", "ms": 12.3, "verified": true, "effect": "count 1 -> 2"})
        );
    }

    #[test]
    fn refs_last_until_the_next_inventory_of_any_window() {
        let mut refs: Refs<&str> = Refs::new();
        refs.begin("10");
        let a = refs.push("a");
        let b = refs.push("b");
        assert_eq!(refs.get("10", &b), Ok("b"));
        assert_eq!(refs.get("10", &a), Ok("a"));
        assert_eq!(refs.get("11", &a).unwrap_err().code, "stale_ref");
        assert_eq!(refs.get("10", "x").unwrap_err().code, "bad_params");
        assert_eq!(refs.get("10", &format!("{}9", &a[..a.len() - 1])).unwrap_err().code, "stale_ref");
        // A new inventory, even one that fails after this, retires every earlier ref.
        refs.begin("11");
        assert_eq!(refs.get("10", &a).unwrap_err().code, "stale_ref");
        assert_eq!(refs.get("11", &a).unwrap_err().code, "stale_ref");
        let c = refs.push("c");
        assert_ne!(a, c);
        assert_eq!(refs.get("11", &c), Ok("c"));
    }

    #[test]
    fn rect_geometry() {
        let a = Rect { x: 0.0, y: 0.0, width: 10.0, height: 10.0 };
        assert_eq!(a.center(), (5.0, 5.0));
        assert!(a.intersects(&Rect { x: 9.0, y: 9.0, width: 5.0, height: 5.0 }));
        assert!(!a.intersects(&Rect { x: 10.0, y: 0.0, width: 5.0, height: 5.0 }));
        let rows = Rect { x: 2.0, y: 40.0, width: 6.0, height: 20.0 };
        assert_eq!(a.union(&rows), Rect { x: 0.0, y: 0.0, width: 10.0, height: 60.0 });
    }
}

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Deserialize)]
pub struct Request {
    pub id: i64,
    #[serde(flatten)]
    pub command: Command,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "camelCase")]
pub enum Command {
    Hello,
    Windows {
        app: App,
    },
    Launch {
        app: App,
        #[serde(default)]
        args: Vec<String>,
    },
    Inventory {
        #[serde(rename = "windowId")]
        window_id: String,
        #[serde(default = "default_max")]
        max: usize,
    },
    Act {
        #[serde(rename = "windowId")]
        window_id: String,
        target: Target,
        verb: Verb,
        #[serde(default)]
        args: Value,
    },
    Rects {
        #[serde(rename = "windowId")]
        window_id: String,
        targets: Vec<Target>,
    },
    CaptureStart {
        #[serde(rename = "windowId")]
        window_id: String,
        dir: String,
        format: String,
        quality: u8,
        cursor: bool,
    },
    CaptureStop,
    Quit,
}
fn default_max() -> usize {
    500
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct App {
    pub bundle_id: Option<String>,
    pub name: Option<String>,
    pub pid: Option<u32>,
    pub exe: Option<String>,
    pub path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Target {
    Ref {
        r#ref: u64,
    },
    Id {
        id: String,
    },
    RoleName {
        role: String,
        name: String,
        #[serde(default)]
        nth: usize,
    },
}

#[derive(Debug, Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Verb {
    Press,
    Type,
    SetValue,
    SelectAll,
    Menu,
    Scroll,
    Increment,
    Decrement,
    SetRange,
}

#[derive(Debug, Clone, Serialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    pub window_id: String,
    pub pid: u32,
    pub title: String,
    pub bounds: Rect,
    pub scale: f64,
    pub on_screen: bool,
    pub minimized: bool,
}

#[derive(Debug, Serialize)]
pub struct Node {
    pub r#ref: u64,
    pub role: String,
    pub name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    pub rect: Rect,
    pub enabled: bool,
    pub focused: bool,
    pub actions: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct ApiError {
    pub code: String,
    pub message: String,
}
impl ApiError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
    pub fn unsafe_route() -> Self {
        Self::new(
            "no_safe_route",
            "Use isolated mode because this element has no measured safe background route.",
        )
    }
}
pub type ApiResult<T> = Result<T, ApiError>;

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum Response {
    Success { id: i64, ok: bool, result: Value },
    Failure { id: i64, ok: bool, error: ApiError },
}
impl Response {
    pub fn new(id: i64, result: ApiResult<Value>) -> Self {
        match result {
            Ok(result) => Self::Success {
                id,
                ok: true,
                result,
            },
            Err(error) => Self::Failure {
                id,
                ok: false,
                error,
            },
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Frame {
    pub t: f64,
    pub file: String,
}

pub fn epoch_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
        * 1000.0
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn flattened_commands_and_default_limit() {
        let request: Request =
            serde_json::from_str(r#"{"id":7,"cmd":"inventory","windowId":"42"}"#).unwrap();
        assert_eq!(request.id, 7);
        assert!(matches!(
            request.command,
            Command::Inventory { max: 500, .. }
        ));
    }
    #[test]
    fn all_target_forms_and_verbs() {
        for target in [
            r#"{"ref":42}"#,
            r#"{"id":"104"}"#,
            r#"{"role":"Button","name":"Run","nth":1}"#,
        ] {
            for verb in [
                "press",
                "type",
                "setValue",
                "selectAll",
                "menu",
                "scroll",
                "increment",
                "decrement",
                "setRange",
            ] {
                let line = format!(
                    r#"{{"id":1,"cmd":"act","windowId":"42","target":{target},"verb":"{verb}","args":{{"text":"a\\b\n雪"}}}}"#
                );
                assert!(serde_json::from_str::<Request>(&line).is_ok(), "{line}");
            }
        }
    }
    #[test]
    fn response_shapes_do_not_mix_error_and_result() {
        let ok = serde_json::to_value(Response::new(2, Ok(serde_json::json!({})))).unwrap();
        assert_eq!(ok, serde_json::json!({"id":2,"ok":true,"result":{}}));
        let err = serde_json::to_value(Response::new(3, Err(ApiError::unsafe_route()))).unwrap();
        assert_eq!(err["ok"], false);
        assert_eq!(err["error"]["code"], "no_safe_route");
        assert!(err.get("result").is_none());
    }
    #[test]
    fn rejects_missing_ids_and_unknown_commands() {
        assert!(serde_json::from_str::<Request>(r#"{"cmd":"hello"}"#).is_err());
        assert!(serde_json::from_str::<Request>(r#"{"id":2,"cmd":"click"}"#).is_err());
    }
}

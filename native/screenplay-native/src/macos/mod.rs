use crate::protocol::{ApiError, ApiResult, Command};
pub struct Backend;
impl Backend {
    pub fn new() -> Self {
        Self
    }
    pub fn dispatch(&mut self, command: Command) -> ApiResult<serde_json::Value> {
        if matches!(command, Command::Quit) {
            return Ok(serde_json::json!({}));
        }
        Err(ApiError::new(
            "not_implemented",
            "Build the macOS backend to use this command.",
        ))
    }
}

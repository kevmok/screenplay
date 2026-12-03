//! The Windows half. Stubs for now: the Windows agent fills these in against PROTOCOL.md, with
//! UI Automation for seeing and acting and Windows.Graphics.Capture for recording.

use crate::protocol::{Command, ProtoError, Reply};
use crate::Backend;
use serde_json::json;

pub struct Win;

impl Win {
    pub fn new() -> Self {
        Win
    }
}

fn not_implemented(cmd: &str) -> Reply {
    Err(ProtoError::new(
        "not_implemented",
        format!("{cmd} is not built on Windows yet: use the macOS helper, or fill in src/windows."),
    ))
}

impl Backend for Win {
    fn handle(&mut self, command: Command) -> Reply {
        match command {
            Command::Hello => Ok(json!({
                "os": "windows",
                "arch": std::env::consts::ARCH,
                "version": env!("CARGO_PKG_VERSION"),
                // Windows asks for neither: UIA and capture need no grant.
                "permissions": { "accessibility": true, "screenRecording": true },
            })),
            Command::Quit => Ok(json!({})),
            Command::CaptureStop => not_implemented("captureStop"),
            Command::Windows { .. } => not_implemented("windows"),
            Command::Launch { .. } => not_implemented("launch"),
            Command::Inventory { .. } => not_implemented("inventory"),
            Command::Act(_) => not_implemented("act"),
            Command::Rects { .. } => not_implemented("rects"),
            Command::CaptureStart(_) => not_implemented("captureStart"),
        }
    }
}

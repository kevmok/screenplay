//! screenplay-native: one desktop window, seen, acted on and recorded for screenplay, over JSON
//! lines on stdin and stdout (see native/PROTOCOL.md). Logs go to stderr.

mod frames;
mod protocol;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

use protocol::{parse_request, reply_line, Command, Reply};
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};

/// What each OS implements. Every command arrives parsed and checked.
pub trait Backend {
    fn handle(&mut self, command: Command) -> Reply;
}

/// Lines to stdout, from the command loop and from capture threads, one whole line at a time.
#[derive(Clone)]
pub struct Out(Arc<Mutex<std::io::Stdout>>);

impl Out {
    pub fn line(&self, s: &str) {
        let mut out = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let _ = writeln!(out, "{s}");
        let _ = out.flush();
    }
}

fn main() {
    let out = Out(Arc::new(Mutex::new(std::io::stdout())));
    #[cfg(target_os = "macos")]
    let mut backend = macos::Mac::new(out.clone());
    #[cfg(target_os = "windows")]
    let mut backend = windows::Win::new();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    compile_error!("screenplay-native runs on macOS and Windows");

    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        // Blank lines are ignored, not answered.
        if line.trim().is_empty() {
            continue;
        }
        match parse_request(&line) {
            Err((id, e)) => out.line(&reply_line(id, &Err(e))),
            Ok(req) => {
                let quit = matches!(req.command, Command::Quit);
                let reply = backend.handle(req.command);
                out.line(&reply_line(req.id, &reply));
                if quit {
                    break;
                }
            }
        }
    }
    // stdin closed or quit: stop any capture so its frames are on disk before exit.
    let _ = backend.handle(Command::CaptureStop);
}

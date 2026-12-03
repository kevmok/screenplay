#[cfg(not(target_os = "windows"))]
mod macos;
mod protocol;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(not(target_os = "windows"))]
use macos::Backend;
use protocol::{ApiError, Command, Request, Response};
use std::io::{self, BufRead, Write};
#[cfg(target_os = "windows")]
use windows::Backend;

fn main() {
    let mut backend = Backend::new();
    let stdin = io::stdin();
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(s) => s,
            Err(e) => {
                eprintln!("stdin: {e}");
                break;
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        let parsed = serde_json::from_str::<Request>(&line);
        let (response, quit) = match parsed {
            Ok(request) => {
                let quit = matches!(request.command, Command::Quit);
                (
                    Response::new(request.id, backend.dispatch(request.command)),
                    quit,
                )
            }
            Err(_) => {
                let id = serde_json::from_str::<serde_json::Value>(&line)
                    .ok()
                    .and_then(|v| v["id"].as_i64())
                    .unwrap_or(0);
                (
                    Response::new(
                        id,
                        Err(ApiError::new(
                            "invalid_request",
                            "Send a valid protocol request with an integer id and supported command parameters.",
                        )),
                    ),
                    false,
                )
            }
        };
        if serde_json::to_writer(&mut stdout, &response).is_err()
            || writeln!(stdout).is_err()
            || stdout.flush().is_err()
        {
            break;
        }
        if quit {
            break;
        }
    }
}

//! Cua Driver behind the same verbs, for a route where our own call fails and Cua's passes. It
//! talks MCP over stdio to `cua-driver mcp`, against a daemon the caller started on its own socket
//! (SCREENPLAY_CUA_SOCKET), never the user's default one. Background delivery only.

use crate::protocol::ProtoError;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

pub struct Client {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next: u64,
}

fn unavailable(why: impl Into<String>) -> ProtoError {
    ProtoError::new("cua_unavailable", why)
}

pub fn client(slot: &mut Option<Client>) -> Result<&mut Client, ProtoError> {
    if slot.is_none() {
        *slot = Some(Client::start()?);
    }
    Ok(slot.as_mut().unwrap())
}

impl Client {
    fn start() -> Result<Self, ProtoError> {
        let socket = std::env::var("SCREENPLAY_CUA_SOCKET")
            .map_err(|_| unavailable("Set SCREENPLAY_CUA_SOCKET to a Cua Driver daemon's socket to use a Cua route."))?;
        let bin = std::env::var("SCREENPLAY_CUA_DRIVER")
            .unwrap_or_else(|_| format!("{}/.local/bin/cua-driver", std::env::var("HOME").unwrap_or_default()));
        let mut child = Command::new(&bin)
            .args(["mcp", "--socket", &socket])
            .env_remove("ELECTRON_RUN_AS_NODE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| unavailable(format!("Could not start {bin}: {e}.")))?;
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let mut c = Client { child, stdin, stdout, next: 0 };
        c.rpc("initialize", json!({ "protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": { "name": "screenplay-native", "version": env!("CARGO_PKG_VERSION") } }))?;
        c.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))?;
        Ok(c)
    }

    fn send(&mut self, v: &Value) -> Result<(), ProtoError> {
        writeln!(self.stdin, "{v}").and_then(|_| self.stdin.flush()).map_err(|e| unavailable(format!("Cua Driver closed its input: {e}.")))
    }

    fn rpc(&mut self, method: &str, params: Value) -> Result<Value, ProtoError> {
        self.next += 1;
        let id = self.next;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        loop {
            let mut line = String::new();
            if self.stdout.read_line(&mut line).map_err(|e| unavailable(e.to_string()))? == 0 {
                return Err(unavailable("Cua Driver exited."));
            }
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            if v.get("id").and_then(Value::as_u64) == Some(id) {
                return Ok(v);
            }
        }
    }

    /// Call a Cua tool and return its result, or its refusal as an error.
    pub fn call(&mut self, tool: &str, args: Value) -> Result<Value, ProtoError> {
        let r = self.rpc("tools/call", json!({ "name": tool, "arguments": args }))?;
        let result = r.get("result").cloned().unwrap_or(Value::Null);
        let structured = result.get("structuredContent").cloned().or_else(|| {
            result.get("content")?.as_array()?.iter().find_map(|c| {
                let t = c.get("text")?.as_str()?;
                serde_json::from_str(t).ok().or_else(|| Some(json!({ "text": t })))
            })
        });
        if result.get("isError").and_then(Value::as_bool) == Some(true) || r.get("error").is_some() {
            return Err(ProtoError::new(
                "cua_refused",
                format!("Cua Driver's {tool} refused: {}.", structured.or(r.get("error").cloned()).unwrap_or(Value::Null)),
            ));
        }
        Ok(structured.unwrap_or(result))
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

//! `lizard-bot-host mcp --toolset mac|browser`: the MCP server Claude Code starts for a chat.
//!
//! It speaks MCP (newline-delimited JSON-RPC) on stdin/stdout and passes each tool call to the
//! daemon over its Unix socket; the daemon sends it to Lizard Crew on the Mac as a `browser`
//! frame and returns the answer. File copies between the Mac and the sandbox move in chunks
//! here, so no single message gets large. Browser plans (browser_run and the tools built on it)
//! run here too, on top of the same ops (workflows.rs).

use crate::util::{clip, string_of};
use crate::workflows::{self, Runner, SystemClock};
use anyhow::{anyhow, Context, Result};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::{oneshot, Mutex};

const TOOLS: &str = include_str!("tools.json");
const FILE_MAX: u64 = 200 * 1024 * 1024;
/// Bytes per write to the Mac: under 1 MB once base64'd.
const PUT_CHUNK: usize = 450 * 1024;
/// Bytes per read from the Mac.
const GET_CHUNK: u64 = 4 * 1024 * 1024;

pub struct Options {
    pub toolset: String,
    pub session: String,
    pub socket: PathBuf,
    pub token: String,
}

/// How long to wait for an op: the Mac's command time plus a while for the user's answer.
pub fn op_timeout_ms(op: &str, args: &Value) -> u64 {
    if op.starts_with("mac_") {
        let secs = args.get("timeoutSec").and_then(Value::as_f64).unwrap_or(60.0).clamp(1.0, 600.0) as u64;
        return (secs + 180) * 1000;
    }
    match op {
        "navigate" | "reload" | "screenshot" => 45_000,
        _ => 30_000,
    }
}

struct Relay {
    writer: Mutex<tokio::net::unix::OwnedWriteHalf>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    next: AtomicU64,
    token: String,
    session: String,
}

impl Relay {
    async fn call(&self, op: &str, args: Value) -> Value {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        let line = json!({ "reqId": id, "op": op, "args": args, "session": self.session, "token": self.token }).to_string() + "\n";
        if self.writer.lock().await.write_all(line.as_bytes()).await.is_err() {
            self.pending.lock().await.remove(&id);
            return json!({ "ok": false, "error": "Lizard Crew's host is not answering." });
        }
        let wait = std::time::Duration::from_millis(op_timeout_ms(op, &args) + 5_000);
        match tokio::time::timeout(wait, rx).await {
            Ok(Ok(v)) => v,
            _ => {
                self.pending.lock().await.remove(&id);
                json!({ "ok": false, "error": "Lizard Crew did not answer in time. Check with a read before you repeat an action; it may have happened." })
            }
        }
    }
}

/// A toolset's tools: tools.json's, plus the workflow tools for `browser`.
fn tool_list(toolset: &str) -> Result<Vec<Value>> {
    let tools: Value = serde_json::from_str(TOOLS).context("tools.json")?;
    let mut list = tools.get(toolset).and_then(Value::as_array).cloned().ok_or_else(|| anyhow!("unknown toolset {toolset}"))?;
    if toolset == "browser" {
        list.extend(workflows::tools());
    }
    Ok(list)
}

pub async fn run(opts: Options) -> Result<()> {
    let list = tool_list(&opts.toolset)?;
    let stream = UnixStream::connect(&opts.socket).await.context("connect to the host")?;
    let (read, write) = stream.into_split();
    let relay = Arc::new(Relay {
        writer: Mutex::new(write),
        pending: Mutex::new(HashMap::new()),
        next: AtomicU64::new(1),
        token: opts.token.clone(),
        session: opts.session.clone(),
    });
    // This chat's browser plans, on top of the same ops the single tools send.
    let runner = (opts.toolset == "browser").then(|| {
        let relay = relay.clone();
        let exec: workflows::Exec = Arc::new(move |op: String, args: Value| {
            let relay = relay.clone();
            Box::pin(async move { relay.call(&op, args).await }) as workflows::BoxFuture<Value>
        });
        Arc::new(Runner::new(exec, Arc::new(SystemClock::new()), &list))
    });
    // Answers from the daemon, matched to calls by reqId.
    let reader_relay = relay.clone();
    let reader_runner = runner.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(read).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            // The daemon ends this chat's plans, e.g. when it stops the chat's claude.
            if v.get("type").and_then(Value::as_str) == Some("workflowCancel") {
                if let Some(r) = &reader_runner {
                    r.cancel_all();
                }
                continue;
            }
            let Some(id) = v.get("reqId").and_then(Value::as_u64) else { continue };
            if let Some(tx) = reader_relay.pending.lock().await.remove(&id) {
                let _ = tx.send(v);
            }
        }
        // The daemon went away: no plan can go on, and what is in flight fails.
        if let Some(r) = &reader_runner {
            r.cancel_all();
        }
        for (_, tx) in reader_relay.pending.lock().await.drain() {
            let _ = tx.send(json!({ "ok": false, "error": "Lizard Crew's host restarted during the call." }));
        }
    });

    let stdout = Arc::new(Mutex::new(tokio::io::stdout()));
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    // Claude's stdin closing means the chat ended.
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("").to_owned();
        let out = stdout.clone();
        match method.as_str() {
            "initialize" => {
                let version = msg.pointer("/params/protocolVersion").cloned().unwrap_or(json!("2024-11-05"));
                reply(&out, &id, json!({ "protocolVersion": version, "capabilities": { "tools": {} },
                    "serverInfo": { "name": format!("lizard-bot-{}", opts.toolset), "version": env!("CARGO_PKG_VERSION") } })).await;
            }
            "ping" => reply(&out, &id, json!({})).await,
            "tools/list" => reply(&out, &id, json!({ "tools": list })).await,
            "tools/call" => {
                let relay = relay.clone();
                let toolset = opts.toolset.clone();
                let runner = runner.clone();
                tokio::spawn(async move {
                    let name = msg.pointer("/params/name").and_then(Value::as_str).unwrap_or("").to_owned();
                    let args = msg.pointer("/params/arguments").cloned().unwrap_or(json!({}));
                    if let Some(runner) = runner.filter(|r| r.handles(&name)) {
                        let res = runner.execute(&name, args, id.clone()).await;
                        reply(&out, &id, workflow_result(&name, res)).await;
                        return;
                    }
                    let res = if toolset == "mac" { mac_call(&relay, &name, args).await } else {
                        relay.call(name.trim_start_matches("browser_"), args).await
                    };
                    let result = if res.get("ok").and_then(Value::as_bool) == Some(false) {
                        let err = string_of(&res, "error").unwrap_or_else(|| "the call failed".into());
                        json!({ "content": [{ "type": "text", "text": format!("Error: {err}") }], "isError": true })
                    } else {
                        tool_result(&name, res.get("data").cloned().unwrap_or(Value::Null))
                    };
                    reply(&out, &id, result).await;
                });
            }
            // Claude gave up on a call: stop the plan it started.
            "notifications/cancelled" => {
                if let Some(r) = &runner {
                    r.cancel_request(msg.pointer("/params/requestId").unwrap_or(&Value::Null));
                }
            }
            m if m.starts_with("notifications/") || m == "initialized" => {}
            _ => {
                if !id.is_null() {
                    let line = json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("Method not found: {method}") } });
                    write_line(&out, line).await;
                }
            }
        }
    }
    // Claude is gone (stopped or killed): no plan step may start after it. Returning ends the
    // process, which drops whatever was still running.
    if let Some(r) = &runner {
        r.cancel_all();
    }
    Ok(())
}

async fn reply(out: &Arc<Mutex<tokio::io::Stdout>>, id: &Value, result: Value) {
    if id.is_null() {
        return;
    }
    write_line(out, json!({ "jsonrpc": "2.0", "id": id, "result": result })).await;
}

async fn write_line(out: &Arc<Mutex<tokio::io::Stdout>>, v: Value) {
    let mut o = out.lock().await;
    let _ = o.write_all((v.to_string() + "\n").as_bytes()).await;
    let _ = o.flush().await;
}

/// A tool's answer as MCP content: a `dataUrl` image becomes an image block, the rest text.
pub fn tool_result(_name: &str, data: Value) -> Value {
    if let Some(url) = data.get("dataUrl").and_then(Value::as_str) {
        for mime in ["image/png", "image/jpeg"] {
            let prefix = format!("data:{mime};base64,");
            if let Some(b64) = url.strip_prefix(&prefix) {
                let mut content = vec![json!({ "type": "image", "data": b64, "mimeType": mime })];
                let mut rest = data.clone();
                if let Some(o) = rest.as_object_mut() {
                    o.remove("dataUrl");
                    if !o.is_empty() {
                        content.push(json!({ "type": "text", "text": serde_json::to_string_pretty(&rest).unwrap_or_default() }));
                    }
                }
                return json!({ "content": content });
            }
        }
    }
    let text = match &data {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => serde_json::to_string_pretty(other).unwrap_or_default(),
    };
    json!({ "content": [{ "type": "text", "text": clip(&text, 100_000) }] })
}

/// A workflow tool's answer: its summary as text, an error when the run failed or was
/// cancelled (reading a failed run's result is no error).
pub fn workflow_result(name: &str, res: std::result::Result<Value, String>) -> Value {
    match res {
        Err(e) => json!({ "content": [{ "type": "text", "text": format!("Error: {e}") }], "isError": true }),
        Ok(data) => {
            let failed = name != "browser_run_result" && matches!(data["status"].as_str(), Some("failed" | "cancelled"));
            let mut out = tool_result(name, data);
            if failed {
                out["isError"] = json!(true);
            }
            out
        }
    }
}

async fn mac_call(relay: &Relay, name: &str, args: Value) -> Value {
    match name {
        "file_get" => file_get(relay, args).await.unwrap_or_else(|e| json!({ "ok": false, "error": e.to_string() })),
        "file_put" => file_put(relay, args).await.unwrap_or_else(|e| json!({ "ok": false, "error": e.to_string() })),
        _ => relay.call(&format!("mac_{name}"), args).await,
    }
}

fn b64(data: &Value) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(data.as_str().unwrap_or("")).unwrap_or_default()
}

/// Mac → sandbox, 4 MB at a time.
async fn file_get(relay: &Relay, args: Value) -> Result<Value> {
    let path = args.get("path").and_then(Value::as_str).unwrap_or("").to_owned();
    let first = relay.call("mac_file_read", json!({ "path": path, "offset": 0, "length": GET_CHUNK })).await;
    if first.get("ok").and_then(Value::as_bool) == Some(false) {
        return Ok(first);
    }
    let data = first.get("data").cloned().unwrap_or(Value::Null);
    let size = data.get("size").and_then(Value::as_u64).unwrap_or(0);
    if size > FILE_MAX {
        return Err(anyhow!("The file is {size} bytes, over the 200 MB limit."));
    }
    let name = data.get("name").and_then(Value::as_str).map(str::to_owned)
        .unwrap_or_else(|| PathBuf::from(&path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into()));
    let name = PathBuf::from(&name).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
    let to = string_of(&args, "to").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/tmp/mac-files").join(&name));
    if let Some(dir) = to.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut bytes = b64(&data["data"]);
    while (bytes.len() as u64) < size {
        let next = relay.call("mac_file_read", json!({ "path": path, "offset": bytes.len(), "length": GET_CHUNK })).await;
        if next.get("ok").and_then(Value::as_bool) == Some(false) {
            return Ok(next);
        }
        let chunk = b64(&next["data"]["data"]);
        if chunk.is_empty() {
            return Err(anyhow!("The file got shorter while it was copied."));
        }
        bytes.extend_from_slice(&chunk);
    }
    std::fs::write(&to, &bytes)?;
    Ok(json!({ "ok": true, "data": { "copied": to, "bytes": bytes.len() } }))
}

/// Sandbox → Mac, 450 KB at a time.
async fn file_put(relay: &Relay, args: Value) -> Result<Value> {
    let from = args.get("from").and_then(Value::as_str).unwrap_or("");
    let meta = std::fs::metadata(from).with_context(|| format!("Can't read {from}"))?;
    if !meta.is_file() {
        return Err(anyhow!("Not a file: {from}"));
    }
    if meta.len() > FILE_MAX {
        return Err(anyhow!("The file is {} bytes, over the 200 MB limit.", meta.len()));
    }
    let bytes = std::fs::read(from).with_context(|| format!("Can't read {from}"))?;
    let name = PathBuf::from(from).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
    let mut offset = 0usize;
    loop {
        let end = (offset + PUT_CHUNK).min(bytes.len());
        let data = base64::engine::general_purpose::STANDARD.encode(&bytes[offset..end]);
        let res = relay.call("mac_file_write", json!({ "path": args.get("path"), "name": name, "offset": offset,
            "size": bytes.len(), "data": data, "done": end >= bytes.len() })).await;
        if res.get("ok").and_then(Value::as_bool) == Some(false) || end >= bytes.len() {
            return Ok(res);
        }
        offset = end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tools_json_has_both_sets() {
        let v: Value = serde_json::from_str(TOOLS).unwrap();
        assert_eq!(v["mac"].as_array().unwrap().len(), 13);
        assert!(v["browser"].as_array().unwrap().iter().any(|t| t["name"] == "browser_snapshot"));
    }

    #[test]
    fn browser_list_adds_the_workflow_tools_once() {
        let list = tool_list("browser").unwrap();
        let names: Vec<&str> = list.iter().filter_map(|t| t["name"].as_str()).collect();
        let unique: std::collections::HashSet<&&str> = names.iter().collect();
        assert_eq!(unique.len(), names.len());
        for n in ["browser_run", "browser_resume", "browser_run_result", "browser_cancel", "browser_open_page", "browser_fill_form",
            "browser_click_and_observe", "browser_observe", "browser_check_pages", "browser_wait_for", "browser_assert"] {
            assert!(names.contains(&n), "{n}");
        }
        // Lizard Crew can't serve these; they stay out.
        for n in ["browser_console", "browser_network", "browser_dialog", "browser_handle_dialog", "browser_upload_file"] {
            assert!(!names.contains(&n), "{n}");
        }
        assert_eq!(tool_list("mac").unwrap().len(), 13);
    }

    #[test]
    fn failed_runs_are_errors_but_reading_them_is_not() {
        let failed = json!({ "runId": "r", "status": "failed", "error": "x" });
        assert_eq!(workflow_result("browser_run", Ok(failed.clone()))["isError"], true);
        assert!(workflow_result("browser_run_result", Ok(failed)).get("isError").is_none());
        assert!(workflow_result("browser_run", Ok(json!({ "status": "paused" }))).get("isError").is_none());
        let e = workflow_result("browser_resume", Err("Only paused runs can resume".into()));
        assert_eq!(e["isError"], true);
        assert_eq!(e["content"][0]["text"], "Error: Only paused runs can resume");
    }

    #[test]
    fn images_become_image_blocks() {
        let r = tool_result("screenshot", json!({ "dataUrl": "data:image/jpeg;base64,AAA", "width": 2 }));
        assert_eq!(r["content"][0]["type"], "image");
        assert_eq!(r["content"][0]["mimeType"], "image/jpeg");
        assert!(r["content"][1]["text"].as_str().unwrap().contains("width"));
        let t = tool_result("shell", json!({ "exitCode": 0 }));
        assert_eq!(t["content"][0]["type"], "text");
    }

    #[test]
    fn mac_ops_wait_for_the_user() {
        assert_eq!(op_timeout_ms("mac_shell", &json!({})), 240_000);
        assert_eq!(op_timeout_ms("mac_shell", &json!({ "timeoutSec": 900 })), 780_000);
        assert_eq!(op_timeout_ms("click", &json!({})), 30_000);
    }
}

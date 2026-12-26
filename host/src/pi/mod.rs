//! `lizard-bot-host pi`: the agent of a chat with one of the user's own models.
//!
//! The daemon starts it in place of `claude`, with the same arguments, and hears the same
//! stream-json from it. Inside runs Pi (pi.dev) in its RPC mode: a small agent with a short
//! prompt, no account and, with PI_OFFLINE, no requests of its own. It gets a config folder made
//! for this one process, so neither the user's own Pi settings nor a project's can add code.
//! The chat's history stays in Claude Code's format (convert.rs), what a tool may do without an
//! ask is decided here (rules.rs), and gate.ts makes Pi wait for the answer.

mod convert;
mod rules;

use crate::util::{home, iso_ms, now_ms, str_of, write_private};
use anyhow::{bail, Context, Result};
use rules::{Rules, Say};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;

pub const VERSION: &str = "1.12.0";
const MAIN: &str = "node_modules/@earendil-works/pi-coding-agent/dist/cli.js";
const PROVIDER: &str = "lizard-bot";
const PACKAGE: &str = include_str!("package.json");
const LOCK: &str = include_str!("package-lock.json");
const GATE: &str = include_str!("gate.ts");
/// A Mac tool may wait for the user's yes (mcp::op_timeout_ms goes up to 780 s).
const TOOL_SECS: u64 = 800;

// ---- the install ------------------------------------------------------------------------------

/// The version chats start with: the list's (agents.rs) or this host's own, whichever is newer.
/// None before the first chat.
pub fn current(state: &Path) -> Option<String> {
    let root = state.join("pi");
    let there = |v: &str| root.join(v).join(MAIN).exists();
    let listed = std::fs::read_to_string(root.join("current")).ok().map(|v| v.trim().to_owned())
        .filter(|v| crate::agents::newer(v, VERSION) && there(v));
    listed.or_else(|| there(VERSION).then(|| VERSION.to_owned()))
}

/// The list's version, with the package files it was tested with.
pub async fn update(state: &Path, version: &str, files: Option<&Value>) -> Result<()> {
    let (package, lock) = files.map_or((PACKAGE.to_owned(), LOCK.to_owned()), |f| (f["package"].to_string(), f["lock"].to_string()));
    install_version(state, version, &package, &lock).await?;
    write_private(&state.join("pi/current"), version.as_bytes())?;
    Ok(())
}

pub async fn install(state: &Path) -> Result<PathBuf> {
    match current(state) {
        Some(v) => Ok(state.join("pi").join(v).join(MAIN)),
        None => install_version(state, VERSION, PACKAGE, LOCK).await,
    }
}

/// Pi's entry point, installed on first use: exact versions, checked by npm against the lock
/// file, and no install scripts.
async fn install_version(state: &Path, version: &str, package: &str, lock: &str) -> Result<PathBuf> {
    let root = state.join("pi");
    let dir = root.join(version);
    let main = dir.join(MAIN);
    // One at a time: a second one in this process would clear the first one's folder.
    static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _turn = TURN.lock().await;
    if main.exists() { return Ok(main); }
    std::fs::create_dir_all(&root)?;
    let part = root.join(format!("{version}.{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&part);
    std::fs::create_dir_all(&part)?;
    std::fs::write(part.join("package.json"), package)?;
    std::fs::write(part.join("package-lock.json"), lock)?;
    let out = Command::new("npm").args(["ci", "--ignore-scripts", "--no-audit", "--no-fund"]).current_dir(&part)
        .stdin(Stdio::null()).kill_on_drop(true).output().await.context("npm did not start")?;
    if !out.status.success() {
        let _ = std::fs::remove_dir_all(&part);
        let text = String::from_utf8_lossy(&out.stderr).into_owned();
        bail!("Could not install Pi: {}", text.lines().find(|l| l.contains("npm error")).unwrap_or("npm failed"));
    }
    // Another chat may have been faster.
    if std::fs::rename(&part, &dir).is_err() { let _ = std::fs::remove_dir_all(&part); }
    if !main.exists() { bail!("Could not install Pi: its files are missing"); }
    // Older versions stay while a chat may still run on one; a day later they go.
    for old in std::fs::read_dir(&root).into_iter().flatten().flatten().filter(|e| e.path() != dir && e.path().is_dir()) {
        let aged = old.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|e| e > Duration::from_secs(86_400)));
        if aged && !crate::agents::running(&old.path()) { let _ = std::fs::remove_dir_all(old.path()); }
    }
    Ok(main)
}

// ---- the arguments ----------------------------------------------------------------------------

struct Args {
    resume: Option<String>,
    model: String,
    mode: String,
    effort: Option<String>,
    dirs: Vec<PathBuf>,
    plugins: Vec<PathBuf>,
    prompt: String,
    mcp: Option<PathBuf>,
}

fn args(list: &[String]) -> Args {
    let all = |name: &str| list.iter().enumerate().filter(|(_, a)| *a == name).filter_map(|(i, _)| list.get(i + 1)).cloned().collect::<Vec<_>>();
    let one = |name: &str| all(name).pop();
    Args {
        resume: one("--resume"), model: one("--model").unwrap_or_default(), mode: one("--permission-mode").unwrap_or_else(|| "default".into()),
        effort: one("--effort"), dirs: all("--add-dir").into_iter().map(PathBuf::from).collect(),
        plugins: all("--plugin-dir").into_iter().map(PathBuf::from).collect(),
        prompt: one("--append-system-prompt").unwrap_or_default(), mcp: one("--mcp-config").map(PathBuf::from),
    }
}

/// Claude Code's effort names are Pi's thinking levels.
fn level(effort: Option<&str>) -> &str {
    match effort { Some(e @ ("low" | "medium" | "high" | "xhigh" | "max")) => e, _ => "medium" }
}

fn claude_dir() -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or_else(|| home().join(".claude"))
}

/// Where the chat's history is, or will be.
fn history_file(sid: &str, cwd: &str) -> PathBuf {
    let root = claude_dir().join("projects");
    let dir: String = cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let direct = root.join(dir).join(format!("{sid}.jsonl"));
    if direct.exists() { return direct; }
    std::fs::read_dir(&root).into_iter().flatten().flatten().map(|e| e.path().join(format!("{sid}.jsonl"))).find(|p| p.exists()).unwrap_or(direct)
}

fn uuid() -> String {
    use rand_core::RngCore;
    let mut b = [0u8; 16];
    rand_core::OsRng.fill_bytes(&mut b);
    (b[6], b[8]) = (b[6] & 0x0f | 0x40, b[8] & 0x3f | 0x80);
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

fn say(line: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{line}").and_then(|_| out.flush());
}

// ---- Pi's config folder -----------------------------------------------------------------------

/// Removed with the process; one a killed process left goes with the next start.
struct Folder(PathBuf);

impl Folder {
    fn new(state: &Path) -> Result<Folder> {
        // An incognito chat's folder goes with the chat, whatever happens here.
        let root = if std::env::var_os("CLAUDE_CONFIG_DIR").is_some() { claude_dir().join("pi-run") } else { state.join("pi-run") };
        for old in std::fs::read_dir(&root).into_iter().flatten().flatten() {
            if !Path::new("/proc").join(old.file_name()).exists() { let _ = std::fs::remove_dir_all(old.path()); }
        }
        let dir = root.join(std::process::id().to_string());
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)?;
        std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
        Ok(Folder(dir))
    }
}

impl Drop for Folder {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
}

fn models(model: &str) -> Value {
    let env = |k: &str| std::env::var(k).unwrap_or_default();
    let context: u64 = env("CLAUDE_CODE_MAX_CONTEXT_TOKENS").parse().unwrap_or(131_072);
    let name = Some(env("LIZARD_BOT_MODEL_NAME")).filter(|n| !n.is_empty()).unwrap_or_else(|| model.to_owned());
    let most: u64 = env("CLAUDE_CODE_MAX_OUTPUT_TOKENS").parse().unwrap_or(16_384);
    json!({ "providers": { PROVIDER: {
        "baseUrl": env("ANTHROPIC_BASE_URL"), "api": "anthropic-messages", "apiKey": env("ANTHROPIC_AUTH_TOKEN"), "authHeader": true,
        "compat": { "supportsEagerToolInputStreaming": false, "supportsLongCacheRetention": false, "supportsCacheControlOnTools": false,
            "forceAdaptiveThinking": true, "allowEmptySignature": true },
        "models": [{ "id": model, "name": name, "reasoning": true, "thinkingLevelMap": { "xhigh": "xhigh", "max": "max" },
            "input": if env("LIZARD_BOT_MODEL_IMAGES") == "1" { json!(["text", "image"]) } else { json!(["text"]) },
            "contextWindow": context, "maxTokens": most }],
    } } })
}

/// The host's own servers and no others: the user's may be anyone's machines. Pi loads their
/// tools when the model looks for them, which keeps the prompt short.
fn servers(given: &Value) -> Value {
    let mut all = given.clone();
    for (name, s) in all.as_object_mut().into_iter().flatten() {
        s["exposure"] = json!("deferred");
        s["timeout"] = json!(TOOL_SECS);
        s["description"] = json!(match name.as_str() {
            "mac" => "The user's Mac: run a shell command or AppleScript there, see the screen, click, type, open apps, copy files",
            "browser" => "Chrome on the user's Mac, with the user's sign-ins: tabs, page text, clicks, forms",
            "camoufox" => "A browser in this sandbox: open pages, search the web, read, click, type",
            _ => "Tools",
        });
    }
    json!({ "autoEnableCodemode": false, "mcpServers": all })
}

// ---- the chat ---------------------------------------------------------------------------------

/// A prompt on its way: its blocks as the app sent them.
struct Sent { content: Value }

struct Chat {
    args: Args,
    cwd: String,
    sid: String,
    file: PathBuf,
    leaf: Option<String>,
    rules: Rules,
    /// The history line each message of Pi's conversation began on (none: not in the history).
    lines: Vec<Option<String>>,
    pi: mpsc::UnboundedSender<Value>,
    /// Prompts Pi has and has not begun on.
    sent: VecDeque<Sent>,
    /// Asks the user has not answered: our request, Pi's dialog and the tool.
    asks: HashMap<String, (String, String)>,
    next: u64,
    // The turn.
    began: Option<u64>,
    stopped: bool,
    steps: u64,
    message: String,
    text: String,
    error: Option<String>,
    usage: Value,
    /// How many messages the compaction under way leaves as they are (gate.ts counts them).
    kept: usize,
}

impl Chat {
    fn ask_pi(&mut self, mut command: Value) -> String {
        self.next += 1;
        let id = format!("{}-{}", str_of(&command, "type").unwrap_or(""), self.next);
        command["id"] = json!(id);
        let _ = self.pi.send(command);
        id
    }

    /// Adds a line to the chat's history. None when the disk refused it.
    fn save(&mut self, kind: &str, more: Value) -> Option<String> {
        let id = uuid();
        let mut line = json!({ "parentUuid": self.leaf, "isSidechain": false, "userType": "external", "entrypoint": "lizard-chat", "harness": "pi",
            "cwd": self.cwd, "sessionId": self.sid, "version": "2.1.0", "type": kind, "uuid": id, "timestamp": iso_ms(now_ms() as i64) });
        for (k, v) in more.as_object().into_iter().flatten() { line[k] = v.clone(); }
        let text = line.to_string() + "\n";
        let done = self.file.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|_| {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&self.file)?.write_all(text.as_bytes())
        });
        if let Err(e) = done { eprintln!("The chat's history was not saved: {e}"); return None; }
        self.leaf = Some(id.clone());
        Some(id)
    }

    fn event(&self, event: Value) {
        say(json!({ "type": "stream_event", "session_id": self.sid, "parent_tool_use_id": null, "event": event }));
    }

    fn begin(&mut self) {
        if self.began.is_some() { return; }
        self.began = Some(now_ms());
        (self.stopped, self.steps, self.error) = (false, 0, None);
        self.text.clear();
        // No slash_commands: the host would keep them as Claude Code's for this folder.
        say(json!({ "type": "system", "subtype": "init", "session_id": self.sid, "cwd": self.cwd, "model": self.args.model,
            "permissionMode": self.rules.mode, "tools": ["Bash", "Read", "Edit", "Write"], "mcp_servers": [], "apiKeySource": "none", "harness": "pi" }));
    }

    fn end(&mut self) {
        let Some(began) = self.began.take() else { return };
        self.drop_asks();
        let mut result = json!({ "type": "result", "session_id": self.sid, "is_error": false, "subtype": "success", "duration_ms": now_ms() - began,
            "num_turns": self.steps, "result": self.text, "total_cost_usd": 0, "usage": self.usage,
            "modelUsage": { &self.args.model: { "contextWindow": models(&self.args.model)["providers"][PROVIDER]["models"][0]["contextWindow"] } } });
        if self.stopped {
            let message = json!({ "role": "user", "content": [{ "type": "text", "text": "[Request interrupted by user]" }] });
            self.save("user", json!({ "message": message }));
            say(json!({ "type": "user", "session_id": self.sid, "message": message }));
            (result["subtype"], result["is_error"]) = (json!("error_during_execution"), json!(true));
        } else if let Some(e) = self.error.take() {
            self.note(&e, true);
            (result["is_error"], result["result"]) = (json!(true), json!(e));
        }
        say(result);
        // What was still queued behind a stopped turn is a turn of its own.
        for s in std::mem::take(&mut self.sent) { self.send(s.content); }
    }

    /// Words from here, not from the model.
    fn note(&mut self, text: &str, error: bool) {
        let message = json!({ "id": format!("msg_{}", uuid()), "type": "message", "role": "assistant", "model": "<synthetic>",
            "content": [{ "type": "text", "text": text }], "stop_reason": "stop_sequence", "usage": { "input_tokens": 0, "output_tokens": 0 } });
        if error { self.save("assistant", json!({ "message": message, "isApiErrorMessage": true })); }
        say(json!({ "type": "assistant", "session_id": self.sid, "parent_tool_use_id": null, "message": message }));
    }

    fn prompt(&mut self, content: Value) {
        self.begin();
        let text = convert::blocks_in(&content).iter().filter_map(|b| str_of(b, "text")).collect::<Vec<_>>().join("\n");
        let (word, rest) = text.trim().split_once(char::is_whitespace).unwrap_or((text.trim(), ""));
        match word {
            "/compact" if self.sent.is_empty() && self.steps == 0 => {
                let mut c = json!({ "type": "compact" });
                if !rest.trim().is_empty() { c["customInstructions"] = json!(rest.trim()); }
                self.ask_pi(c);
            }
            "/clear" | "/new" | "/context" | "/cost" | "/usage" | "/model" | "/config" | "/init" | "/review" | "/agents" | "/mcp" | "/memory" if self.sent.is_empty() && self.steps == 0 => {
                self.note(&format!("{word} works in chats with Claude. This chat runs on Pi."), false);
                self.end();
            }
            _ => self.send(content),
        }
    }

    fn send(&mut self, content: Value) {
        self.begin();
        let blocks = convert::blocks_in(&content);
        let mut text = blocks.iter().filter_map(|b| str_of(b, "text")).collect::<Vec<_>>().join("\n");
        // A skill by its name, as in Claude Code.
        if let Some(name) = text.strip_prefix('/').and_then(|t| t.split_whitespace().next()) {
            let name = name.rsplit(':').next().unwrap_or(name);
            let known = |dir: &Path| dir.join(name).join("SKILL.md").is_file() || dir.file_name().is_some_and(|n| n == name) && dir.join("SKILL.md").is_file();
            if !name.is_empty() && !name.contains(['/', '.']) && self.skills().iter().any(|d| known(d)) {
                let rest = text.split_once(char::is_whitespace).map_or("", |(_, r)| r).to_owned();
                text = format!("/skill:{name} {rest}");
            }
        }
        let images: Vec<&Value> = blocks.iter().filter(|b| b["type"] == "image").collect();
        // Mid-turn it joins at the next step.
        let command = json!({ "type": "prompt", "message": text, "images": images, "streamingBehavior": "steer" });
        self.sent.push_back(Sent { content });
        self.ask_pi(command);
    }

    fn skills(&self) -> Vec<PathBuf> {
        let mut all = vec![home().join(".claude/skills"), Path::new(&self.cwd).join(".claude/skills")];
        all.extend(self.args.plugins.iter().cloned());
        all.retain(|d| d.is_dir());
        all
    }

    fn stop(&mut self) {
        if self.began.is_none() { return; }
        self.stopped = true;
        self.drop_asks();
        self.ask_pi(json!({ "type": "clear_queue" }));
        self.ask_pi(json!({ "type": "abort" }));
    }

    fn drop_asks(&mut self) {
        for (rid, (dialog, _)) in std::mem::take(&mut self.asks) {
            say(json!({ "type": "control_cancel_request", "request_id": rid }));
            self.answer(&dialog, false, "The user stopped this turn.");
        }
    }

    fn answer(&mut self, dialog: &str, allow: bool, message: &str) {
        let _ = self.pi.send(json!({ "type": "extension_ui_response", "id": dialog, "value": json!({ "allow": allow, "message": message }).to_string() }));
    }

    // ---- from the host ---------------------------------------------------------------------------

    fn host(&mut self, line: Value) {
        match str_of(&line, "type") {
            Some("user") => self.prompt(line["message"]["content"].clone()),
            Some("control_request") => {
                let (id, request) = (line["request_id"].clone(), &line["request"]);
                let mut refused = None;
                match str_of(request, "subtype") {
                    Some("interrupt") => self.stop(),
                    Some("set_permission_mode") => self.set_mode(str_of(request, "mode").unwrap_or("default")),
                    Some("apply_flag_settings") => {
                        let s = &request["settings"];
                        if let Some(a) = s.pointer("/permissions/allow").and_then(Value::as_array) {
                            self.rules.flag = a.iter().filter_map(Value::as_str).map(str::to_owned).collect();
                        }
                        if let Some(e) = str_of(s, "effortLevel") { self.ask_pi(json!({ "type": "set_thinking_level", "level": level(Some(e)) })); }
                    }
                    // The servers were set at the start; the host sends them once.
                    Some("mcp_set_servers" | "initialize") => {}
                    other => refused = Some(format!("Pi has no {}", other.unwrap_or("such request"))),
                }
                say(json!({ "type": "control_response", "response": match refused {
                    None => json!({ "subtype": "success", "request_id": id, "response": {} }),
                    Some(e) => json!({ "subtype": "error", "request_id": id, "error": e }),
                } }));
            }
            Some("control_response") => {
                let r = &line["response"];
                let Some((dialog, name)) = str_of(r, "request_id").and_then(|id| self.asks.remove(id)) else { return };
                let said = &r["response"];
                if str_of(said, "behavior") != Some("allow") {
                    self.answer(&dialog, false, str_of(said, "message").unwrap_or("The user denied this tool use."));
                    if said["interrupt"] == true { self.stop(); }
                    return;
                }
                for p in said["updatedPermissions"].as_array().into_iter().flatten() {
                    match str_of(p, "type") {
                        Some("setMode") => self.set_mode(str_of(p, "mode").unwrap_or("default")),
                        // Only ever the tool that was asked about, whatever the rule says.
                        Some("addRules") if p["behavior"] == "allow" => { self.rules.session.insert(name.clone()); }
                        _ => {}
                    }
                }
                self.answer(&dialog, true, "");
            }
            _ => {}
        }
    }

    fn set_mode(&mut self, mode: &str) {
        self.rules.mode = mode.to_owned();
    }

    // ---- from Pi -----------------------------------------------------------------------------------

    fn pi_line(&mut self, line: Value) {
        match str_of(&line, "type").unwrap_or("") {
            "extension_ui_request" if line["title"] == "lizard-bot-tool" => self.gate(&line),
            "extension_ui_request" if line["method"] == "notify" => {
                if let Some(n) = str_of(&line, "message").and_then(|m| m.strip_prefix("lizard-bot-kept ")) { self.kept = n.parse().unwrap_or(0); }
            }
            "extension_ui_request" => {
                // Another dialog has nobody to answer it.
                if matches!(str_of(&line, "method"), Some("select" | "confirm" | "input" | "editor")) {
                    let _ = self.pi.send(json!({ "type": "extension_ui_response", "id": line["id"], "cancelled": true }));
                }
            }
            "response" => self.response(&line),
            "agent_start" => self.begin(),
            "agent_settled" => self.end(),
            "message_start" if line["message"]["role"] == "assistant" => {
                self.message = format!("msg_{}", uuid());
                self.steps += 1;
                self.event(json!({ "type": "message_start", "message": { "id": self.message, "type": "message", "role": "assistant", "model": self.args.model,
                    "content": [], "usage": { "input_tokens": 0, "output_tokens": 0 } } }));
            }
            "message_update" => self.update(&line["assistantMessageEvent"]),
            "message_end" => self.message_end(&line["message"]),
            "compaction_start" => say(json!({ "type": "system", "subtype": "status", "status": "compacting", "session_id": self.sid })),
            "compaction_end" if line["result"].is_object() => self.compacted(&line),
            _ => {}
        }
    }

    fn update(&mut self, e: &Value) {
        let i = &e["contentIndex"];
        match str_of(e, "type").unwrap_or("") {
            "text_start" => self.event(json!({ "type": "content_block_start", "index": i, "content_block": { "type": "text", "text": "" } })),
            "text_delta" => self.event(json!({ "type": "content_block_delta", "index": i, "delta": { "type": "text_delta", "text": e["delta"] } })),
            "thinking_start" => self.event(json!({ "type": "content_block_start", "index": i, "content_block": { "type": "thinking", "thinking": "" } })),
            "thinking_delta" => self.event(json!({ "type": "content_block_delta", "index": i, "delta": { "type": "thinking_delta", "thinking": e["delta"] } })),
            "text_end" | "thinking_end" => self.event(json!({ "type": "content_block_stop", "index": i })),
            _ => {}
        }
    }

    fn message_end(&mut self, m: &Value) {
        match str_of(m, "role") {
            Some("user") => {
                // The user's own words, not what Pi made of them (a skill is written out there).
                let content = self.sent.pop_front().map(|s| s.content).unwrap_or_else(|| json!(convert::blocks_out(&m["content"])));
                let at = self.save("user", json!({ "message": { "role": "user", "content": content }, "permissionMode": self.rules.mode }));
                self.lines.push(at);
            }
            Some("assistant") => self.reply(m),
            Some("toolResult") => {
                let id = convert::call_id(str_of(m, "toolCallId").unwrap_or(""));
                let message = json!({ "role": "user", "content": [{ "type": "tool_result", "tool_use_id": id,
                    "content": convert::blocks_out(&m["content"]), "is_error": m["isError"] == true }] });
                let at = self.save("user", json!({ "message": message }));
                self.lines.push(at);
                say(json!({ "type": "user", "session_id": self.sid, "parent_tool_use_id": null, "message": message }));
            }
            _ => {}
        }
    }

    fn reply(&mut self, m: &Value) {
        let n = |k: &str| m["usage"][k].as_u64().unwrap_or(0);
        let usage = json!({ "input_tokens": n("input"), "cache_read_input_tokens": n("cacheRead"), "cache_creation_input_tokens": n("cacheWrite"), "output_tokens": n("output") });
        let ended = str_of(m, "stopReason").unwrap_or("");
        let failed = matches!(ended, "error" | "aborted");
        self.error = (ended == "error").then(|| plain_error(str_of(m, "errorMessage").unwrap_or("The model did not answer.")));
        if !failed { self.usage = usage.clone(); self.text.clear(); }
        let stop = match ended { "toolUse" => "tool_use", "length" => "max_tokens", _ => "end_turn" };
        let mut first = None;
        for b in m["content"].as_array().into_iter().flatten() {
            let block = match str_of(b, "type") {
                Some("text") if !str_of(b, "text").unwrap_or("").trim().is_empty() => {
                    if !failed { self.text += str_of(b, "text").unwrap_or(""); }
                    json!({ "type": "text", "text": b["text"] })
                }
                // Its call never ran.
                Some("toolCall") if !failed => {
                    let (name, input) = convert::tool_out(str_of(b, "name").unwrap_or(""), &b["arguments"], &self.cwd);
                    json!({ "type": "tool_use", "id": convert::call_id(str_of(b, "id").unwrap_or("")), "name": name, "input": input })
                }
                _ => continue,
            };
            let message = json!({ "id": self.message, "type": "message", "role": "assistant", "model": self.args.model, "content": [block],
                "stop_reason": stop, "stop_sequence": null, "usage": usage });
            let at = self.save("assistant", json!({ "message": message }));
            first = first.or(at);
            say(json!({ "type": "assistant", "session_id": self.sid, "parent_tool_use_id": null, "message": message }));
        }
        self.lines.push(first);
        self.event(json!({ "type": "message_delta", "delta": { "stop_reason": stop }, "usage": { "output_tokens": n("output") } }));
        self.event(json!({ "type": "message_stop" }));
    }

    fn gate(&mut self, line: &Value) {
        let dialog = str_of(line, "id").unwrap_or("").to_owned();
        let Some(call) = str_of(line, "placeholder").and_then(|t| serde_json::from_str::<Value>(t).ok()) else {
            return self.answer(&dialog, false, "Lizard Crew could not read this call.");
        };
        let (name, input) = convert::tool_out(str_of(&call, "name").unwrap_or(""), &call["input"], &self.cwd);
        match self.rules.say(&name, &input, &self.cwd) {
            _ if self.stopped => self.answer(&dialog, false, "The user stopped this turn."),
            Say::Yes => self.answer(&dialog, true, ""),
            Say::No(why) => self.answer(&dialog, false, why),
            Say::Ask => {
                let rid = uuid();
                say(json!({ "type": "control_request", "request_id": rid, "request": { "subtype": "can_use_tool", "tool_name": name, "input": input,
                    "tool_use_id": convert::call_id(str_of(&call, "id").unwrap_or("")) } }));
                self.asks.insert(rid, (dialog, name));
            }
        }
    }

    fn response(&mut self, line: &Value) {
        let (ok, command) = (line["success"] == true, str_of(line, "command").unwrap_or(""));
        let why = || str_of(line, "error").unwrap_or("Pi refused it.").to_owned();
        match command {
            "prompt" if !ok => {
                self.sent.pop_back();
                self.error = Some(why());
                if self.steps == 0 { self.end(); }
            }
            "prompt" if line["data"]["disposition"] == "handled" => { self.sent.pop_back(); self.end(); }
            "compact" => {
                if !ok && !self.stopped { self.note(&why(), false); }
                if ok { say(json!({ "type": "user", "session_id": self.sid, "message": { "role": "user", "content": "<local-command-stdout>Compacted</local-command-stdout>" } })); }
                self.end();
            }
            _ => {}
        }
    }

    /// Pi has put the older part of the conversation into a summary: the history says so in
    /// Claude Code's way, plus where the part Pi kept begins.
    fn compacted(&mut self, line: &Value) {
        let r = &line["result"];
        let kept = std::mem::take(&mut self.kept).min(self.lines.len());
        self.lines.drain(..self.lines.len() - kept);
        let from = self.lines.iter().flatten().next().cloned();
        let was = self.leaf.take();
        self.save("system", json!({ "subtype": "compact_boundary", "content": "Conversation compacted", "isMeta": false, "level": "info",
            "logicalParentUuid": was, "piKeptFrom": from,
            "compactMetadata": { "trigger": if line["reason"] == "manual" { "manual" } else { "auto" }, "preTokens": r["tokensBefore"] } }));
        self.save("user", json!({ "isCompactSummary": true, "isVisibleInTranscriptOnly": true, "message": { "role": "user", "content": r["summary"] } }));
        say(json!({ "type": "system", "subtype": "compact_boundary", "session_id": self.sid }));
    }
}

/// The proxy's words without the API's wrapping: `502 {"type":"error","error":{"message":"…"}}`.
fn plain_error(text: &str) -> String {
    text.find('{').and_then(|i| serde_json::from_str::<Value>(&text[i..]).ok())
        .and_then(|v| v.pointer("/error/message").or(v.get("message")).and_then(Value::as_str).map(str::to_owned)).unwrap_or_else(|| text.to_owned())
}

// ---- the process ------------------------------------------------------------------------------

fn write(out: Option<impl tokio::io::AsyncWrite + Unpin + Send + 'static>) -> mpsc::UnboundedSender<Value> {
    let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
    if let Some(mut out) = out {
        tokio::spawn(async move {
            while let Some(v) = rx.recv().await {
                if out.write_all((v.to_string() + "\n").as_bytes()).await.is_err() || out.flush().await.is_err() { return; }
            }
        });
    }
    tx
}

fn read(input: impl tokio::io::AsyncRead + Unpin + Send + 'static) -> mpsc::UnboundedReceiver<Value> {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut lines = BufReader::new(input).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str(&l) { if tx.send(v).is_err() { return; } }
        }
    });
    rx
}

fn start(main: &Path, chat_args: &Args, folder: &Path, session: &Path, cwd: &str, skills: &[PathBuf]) -> Result<Child> {
    let text = |p: &Path| p.to_string_lossy().into_owned();
    let mut a: Vec<String> = vec![text(main), "--mode".into(), "rpc".into(), "--agent-dir".into(), text(folder), "--session".into(), text(session),
        "--provider".into(), PROVIDER.into(), "--model".into(), chat_args.model.clone(), "--thinking".into(), level(chat_args.effort.as_deref()).into(),
        "--no-approve".into(), "--extension".into(), text(&folder.join("gate.ts")), "--append-system-prompt".into(), text(&folder.join("briefing.md"))];
    for s in skills { a.extend(["--skill".into(), text(s)]); }
    let mut cmd = Command::new("node");
    cmd.args(a).current_dir(cwd).env("PI_OFFLINE", "1");
    // Only gate.ts's folder tells Pi where the model is: its commands get no key to it.
    for (k, _) in std::env::vars().filter(|(k, _)| k.starts_with("ANTHROPIC_") || k.starts_with("CLAUDE_") || k.starts_with("LIZARD_BOT_MODEL")) { cmd.env_remove(k); }
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    cmd.spawn().context("Pi did not start (is Node there?)")
}

pub async fn run(list: Vec<String>) -> Result<()> {
    let args = args(&list);
    let cwd = std::env::current_dir()?.to_string_lossy().into_owned();
    let state = std::env::var_os("LIZARD_BOT_STATE").map(PathBuf::from).unwrap_or_else(|| "/workspace/.lizard-bot/state".into());
    let sid = args.resume.clone().unwrap_or_else(uuid);
    let file = history_file(&sid, &cwd);
    // The daemon knows these words (claude_exit).
    if args.resume.is_some() && !file.exists() { bail!("No conversation found with session ID: {sid}"); }

    // The host's first line names its servers (or --mcp-config did); the rest waits its turn.
    let mut host = read(tokio::io::stdin());
    let mut early = Vec::new();
    let mut given = args.mcp.as_ref().map(|p| crate::util::read_json(p)["mcpServers"].take());
    while given.is_none() {
        let Some(line) = host.recv().await else { return Ok(()) };
        if line.pointer("/request/subtype") == Some(&json!("mcp_set_servers")) { given = Some(line["request"]["servers"].clone()); }
        let last = line["type"] == "user";
        early.push(line);
        if last { break; }
    }

    let main = install(&state).await?;
    let folder = Folder::new(&state)?;
    let at = |name: &str| folder.0.join(name);
    write_private(&at("models.json"), models(&args.model).to_string().as_bytes())?;
    write_private(&at("mcp.json"), servers(&given.unwrap_or(json!({}))).to_string().as_bytes())?;
    // No reports, no version checks; PI_OFFLINE says the same.
    std::fs::write(at("settings.json"), json!({ "enableAnalytics": false, "quietStartup": true, "defaultProjectTrust": "never" }).to_string())?;
    std::fs::write(at("gate.ts"), GATE)?;
    std::fs::write(at("briefing.md"), &args.prompt)?;
    // The user's instructions for every project, as Claude Code reads them.
    let own = home().join(".claude/CLAUDE.md");
    if own.is_file() { let _ = std::os::unix::fs::symlink(own, at("AGENTS.md")); }

    let past = convert::history(&std::fs::read_to_string(&file).unwrap_or_default(), &args.model);
    // In a folder of its own: Pi moves session files it finds beside its settings.
    std::fs::create_dir(at("chat"))?;
    let session = at("chat/session.jsonl");
    write_private(&session, convert::session_file(&past, &sid, &cwd, &iso_ms(now_ms() as i64)).as_bytes())?;

    let mut roots = vec![PathBuf::from(&cwd)];
    roots.extend(args.dirs.iter().cloned());
    let mut chat = Chat {
        rules: Rules { mode: args.mode.clone(), roots, readable: vec![], flag: HashSet::new(), session: HashSet::new() },
        cwd, sid, file, leaf: past.leaf, lines: past.messages.iter().map(|m| Some(m.uuid.clone())).collect(),
        pi: mpsc::unbounded_channel().0, sent: VecDeque::new(), asks: HashMap::new(), next: 0,
        began: None, stopped: false, steps: 0, message: String::new(), text: String::new(), error: None, usage: json!({}), kept: 0, args,
    };
    chat.rules.readable = chat.skills();
    let mut child = start(&main, &chat.args, &folder.0, &session, &chat.cwd, &chat.skills())?;
    chat.pi = write(child.stdin.take());
    let mut pi = read(child.stdout.take().unwrap());
    let mut stderr = child.stderr.take().unwrap();
    let words = tokio::spawn(async move {
        let mut all = Vec::new();
        let mut buf = [0u8; 4096];
        while let Ok(n) = stderr.read(&mut buf).await {
            if n == 0 { break; }
            all.extend_from_slice(&buf[..n]);
            if all.len() > 64 << 10 { all.drain(..32 << 10); }
        }
        String::from_utf8_lossy(&all).into_owned()
    });
    for line in early { chat.host(line); }
    let mut open = true;
    loop {
        // The host is gone: a turn under way still ends, as claude's does, and nobody can answer an ask.
        if !open {
            chat.drop_asks();
            if chat.began.is_none() { break; }
        }
        tokio::select! {
            line = host.recv(), if open => match line { Some(l) => chat.host(l), None => open = false },
            line = pi.recv() => match line {
                Some(l) => chat.pi_line(l),
                None => {
                    let text = tokio::time::timeout(Duration::from_secs(2), words).await.ok().and_then(Result::ok).unwrap_or_default();
                    let why = text.lines().find(|l| l.contains("rror")).or(text.lines().rev().find(|l| !l.trim().is_empty())).unwrap_or("no reason given").to_owned();
                    bail!("Pi ended: {why}");
                }
            },
        }
    }
    // Pi ends in order once its stdin closes.
    chat.pi = mpsc::unbounded_channel().0;
    let _ = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
    Ok(())
}

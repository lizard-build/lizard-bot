//! Grok Build and Gemini CLI speak Agent Client Protocol (ACP) on stdio.
//! The CLI owns the session. Keep a separate, paged copy of the visible messages so
//! opening a chat doesn't have to launch a CLI or wait for a full session/load replay.

use crate::util::{home, now_ms, str_of, string_of, write_private};
use anyhow::{anyhow, bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc::UnboundedReceiver, Mutex};
use tokio::time::timeout;

pub const AGENTS: [&str; 2] = ["grok", "gemini"];
/// Agents whose model, effort and permission mode the panel sets (`ready.acpControls`).
pub const CONTROLS: [&str; 2] = ["grok", "gemini"];

/// The permission modes each agent takes (`ready.acpModes`). For acceptEdits this host approves
/// the edits inside the chat's folder itself: Grok's own needs its daemon.
pub fn modes(agent: &str) -> &'static [&'static str] {
    match agent {
        "grok" => &["default", "acceptEdits", "plan", "auto", "bypassPermissions"],
        "gemini" => &["default", "acceptEdits", "plan", "bypassPermissions"],
        _ => &["default"],
    }
}

/// The agent's own session mode for one of ours. Grok's auto and always-approve are switches of
/// the session (`_meta`), not modes.
fn session_mode(agent: &str, mode: &str) -> &'static str {
    match (agent, mode) {
        (_, "plan") => "plan",
        ("gemini", "bypassPermissions") => "yolo",
        _ => "default",
    }
}

pub struct Options {
    pub agent: String,
    pub cwd: String,
    pub state: PathBuf,
    pub resume: Option<String>,
    pub servers: Value,
    /// "default" or no value keeps the CLI's own choice.
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mode: String,
}

pub fn root(agent: &str) -> PathBuf {
    home().join(".local/share/lizard-bot").join(agent)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 160 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn matches_agent(agent: &str, sid: &str) -> bool {
    match sid.split_once('-') {
        Some((prefix, id)) if AGENTS.contains(&prefix) => prefix == agent && valid_id(id),
        _ => agent == "claude",
    }
}

pub fn transcript(sid: &str) -> Option<PathBuf> {
    let (agent, id) = sid.split_once('-')?;
    if !AGENTS.contains(&agent) || !valid_id(id) { return None; }
    Some(root(agent).join("sessions").join(format!("{sid}.jsonl")))
}

// Credentials go directly to the sandbox, never into a prompt, a URL or a command line.
pub fn save_key(state: &Path, agent: &str, key: &str) -> bool {
    let key = key.trim();
    AGENTS.contains(&agent) && !key.is_empty() && key.len() <= 4096 && !key.contains(char::is_whitespace)
        && write_private(&state.join(format!("{agent}.key")), key.as_bytes()).is_ok()
}

fn key(agent: &str, state: &Path, name: &str) -> Option<String> {
    std::fs::read_to_string(state.join(format!("{agent}.key"))).ok()
        .or_else(|| crate::briefing::agent_env(&home()).into_iter().find(|(k, _)| k == name).map(|(_, v)| v))
        .or_else(|| std::env::var(name).ok()).filter(|v| !v.trim().is_empty())
}

/// Grok's profile on the mounted volume, when the setup made one. The agent and its
/// sign-in use the same folder, so a sign-in reaches every Grok chat.
pub fn grok_home(state: &Path) -> Option<PathBuf> {
    state.parent().map(|p| p.join("home/.grok")).filter(|p| p.is_dir())
}

/// `grok login --device-auth`, which prints a link and a code and waits for the user to
/// confirm them in a browser. Installs the CLI first when the image lacks it.
pub async fn grok_login(state: &Path) -> Result<Command> {
    let bin = executable("grok", true).await?;
    let mut cmd = Command::new(bin);
    cmd.args(["login", "--device-auth"]).current_dir(home());
    if let Some(path) = grok_home(state) { cmd.env("GROK_HOME", path); }
    Ok(cmd)
}

/// The device link and its code, once the CLI has printed the whole line.
pub fn device_link(out: &str) -> Option<(String, String)> {
    let done = &out[..out.rfind('\n')?];
    let url = done.split_whitespace().find(|w| w.starts_with("https://") && w.contains("user_code="))?;
    let code = url.split("user_code=").nth(1)?.split('&').next()?;
    let valid = !code.is_empty() && code.len() <= 32 && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    valid.then(|| (url.to_owned(), code.to_owned()))
}

// Older desktop images have Node but neither agent. Install only the chosen CLI,
// once on the persistent volume. Concurrency is per host, including other tabs.
static INSTALL: Mutex<()> = Mutex::const_new(());
async fn executable(agent: &str, has_key: bool) -> Result<PathBuf> {
    let pkg = match agent {
        "grok" => "@xai-official/grok@1.0.112",
        "gemini" => "@google/gemini-cli@0.74.1",
        _ => bail!("Unsupported agent"),
    };
    let prefix = home().join(".local");
    let bin = prefix.join("bin").join(agent);
    let _lock = INSTALL.lock().await;
    if bin.is_file() { return Ok(bin); }
    if let Some(path) = std::env::var_os("PATH").and_then(|p| {
        std::env::split_paths(&p).filter(|d| d.is_absolute()).map(|d| d.join(agent)).find(|p| p.is_file())
    }) { return Ok(path); }
    // A fresh image with no CLI has no CLI login either. Offer the key field
    // immediately instead of making the user wait through an install first.
    ensure!(has_key || home().join(format!(".{agent}")).read_dir().is_ok_and(|mut dir| dir.next().is_some()),
        "Run /login to connect this agent.");
    let install = Command::new("npm").current_dir(home())
        .args(["install", "--global", "--prefix"]).arg(prefix)
        .args(["--no-audit", "--no-fund", pkg])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true)
        .spawn().context("Could not start npm")?;
    let status = timeout(Duration::from_secs(180), install.wait_with_output()).await
        .context("The agent download timed out. Try again.")??;
    ensure!(status.status.success() && bin.is_file(), "Could not install {pkg}. Check npm access and try again.");
    Ok(bin)
}

fn mcp_servers(servers: &Value) -> Vec<Value> {
    fn pairs(v: &Value) -> Vec<Value> {
        v.as_object().into_iter().flatten().map(|(key, value)| json!({"name":key, "value":value})).collect()
    }
    servers.as_object().into_iter().flatten().map(|(name, server)| {
        if server["type"] == "http" {
            json!({"type":"http", "name":name, "url":server["url"], "headers":pairs(&server["headers"])})
        } else {
            json!({"name":name, "command":server["command"], "args":server["args"], "env":pairs(&server["env"])})
        }
    }).collect()
}

struct Client {
    rpc: Rpc,
    id: String,
    file: tokio::fs::File,
    /// The session's model once the chat's choice is applied, when the agent reports one.
    model: Option<String>,
    /// The chat's permission mode now, and the one it takes when its plan is approved.
    mode: String,
    after_plan: String,
    /// What the agent's last answer took of the context, in Claude's words, and how much there is.
    usage: Value,
    window: Option<u64>,
}

/// What the user said to an ask: yes, or no and to stop there; a mode to go on with; answers to questions.
struct Answer {
    allow: bool,
    stop: bool,
    mode: Option<String>,
    answers: Value,
}

struct Rpc {
    child: Child,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    seq: u64,
}

impl Rpc {
    async fn write(&mut self, frame: Value) -> Result<()> {
        let mut bytes = serde_json::to_vec(&frame)?;
        bytes.push(b'\n');
        self.stdin.write_all(&bytes).await.context("The agent stopped reading")?;
        Ok(())
    }

    async fn read(&mut self) -> Result<Value> {
        while let Some(line) = self.lines.next_line().await? {
            if let Ok(msg) = serde_json::from_str::<Value>(&line) {
                if msg["jsonrpc"] == "2.0" { return Ok(msg); }
            }
        }
        bail!("The agent stopped. Try sending your message again.")
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<()> {
        self.seq += 1;
        self.write(json!({"jsonrpc":"2.0","id":self.seq,"method":method,"params":params})).await
    }

    async fn reject(&mut self, msg: &Value) -> Result<()> {
        if msg.get("id").is_some() && msg.get("method").is_some() {
            self.write(json!({"jsonrpc":"2.0","id":msg["id"],"error":{"code":-32601,"message":"Unsupported method"}})).await?;
        }
        Ok(())
    }

    // session/load replays the old transcript as notifications. It is already
    // visible in the panel. Only process updates once the next prompt starts.
    async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        self.request(method, params).await?;
        loop {
            let frame = self.read().await?;
            if let Some(response) = response(&frame, self.seq) { return response; }
            self.reject(&frame).await?;
        }
    }
}

fn response(msg: &Value, id: u64) -> Option<Result<Value>> {
    if msg["id"] != id || msg.get("method").is_some() { return None; }
    if let Some(e) = msg.get("error") {
        // Some providers echo parts of keys in errors. Never forward raw errors or stderr.
        let message = e.to_string().to_lowercase();
        if e["code"] == -32000 || ["api_key_invalid", "api key", "authentication", "unauthorized", "401"]
            .iter().any(|part| message.contains(part)) {
            return Some(Err(anyhow!("Run /login to connect this agent.")));
        }
        if message.contains("quota") || message.contains("429") {
            return Some(Err(anyhow!("The provider's usage limit has been reached. Try again later.")));
        }
        if ["session not found", "session does not exist", "invalid session identifier"].iter().any(|part| message.contains(part)) {
            return Some(Err(anyhow!("The agent no longer has this session. Start a new chat.")));
        }
        return Some(Err(anyhow!("The agent could not complete this request ({}).", e["code"].as_i64().unwrap_or(-1))));
    }
    Some(Ok(msg["result"].clone()))
}

impl Client {
    async fn connect(opts: &Options) -> Result<Self> {
        let cwd = crate::cloud_files::real_path(&opts.cwd);
        let gemini = opts.agent == "gemini";
        let (mut rpc, has_key) = start(&opts.agent, &opts.state, &cwd, false).await?;
        let initialize = async {
            let info = rpc.call("initialize", json!({
                "protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"lizard-bot","version":crate::daemon::BUILD}
            })).await?;
            ensure!(info["protocolVersion"] == 1, "This agent needs a newer protocol.");
            if gemini && has_key {
                rpc.call("authenticate", json!({"methodId":"gemini-api-key"})).await?;
            }
            let mut params = json!({"cwd":cwd,"mcpServers":mcp_servers(&opts.servers)});
            if !gemini {
                // Grok's per-session switches, sent both ways: a fresh process may load a
                // session that last ran always-approve.
                params["_meta"] = json!({"yoloMode": opts.mode == "bypassPermissions", "autoMode": opts.mode == "auto"});
            }
            let (id, opened) = if let Some(sid) = &opts.resume {
                ensure!(matches_agent(&opts.agent, sid), "This session belongs to another agent.");
                ensure!(info["agentCapabilities"]["loadSession"] == true, "This agent cannot resume chats.");
                let native = sid.split_once('-').unwrap().1;
                params["sessionId"] = json!(native);
                (native.to_owned(), rpc.call("session/load", params).await?)
            } else {
                let opened = rpc.call("session/new", params).await?;
                (string_of(&opened, "sessionId").context("No session ID from agent")?, opened)
            };
            ensure!(valid_id(&id), "Invalid agent session ID");
            let model = if gemini {
                pick_model(&mut rpc, &id, &opened["models"], opts.model.as_deref()).await?
            } else {
                configure(&mut rpc, &id, &opened["configOptions"], opts.model.as_deref(), opts.effort.as_deref()).await?
            };
            // Grok keeps plan mode with the session, so a loaded one is told both ways.
            let mode = session_mode(&opts.agent, &opts.mode);
            if mode != "default" || (!gemini && opts.resume.is_some()) {
                rpc.call("session/set_mode", json!({"sessionId":id, "modeId":mode})).await?;
            }
            Ok::<_, anyhow::Error>((id, model, info))
        };
        let (id, model, info) = timeout(Duration::from_secs(90), initialize).await.context("The agent took too long to start.")??;
        let path = transcript(&format!("{}-{id}", opts.agent)).context("Invalid session")?;
        tokio::fs::create_dir_all(path.parent().unwrap()).await?;
        let file = tokio::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(path).await?;
        let window = grok_window(&info["_meta"]["modelState"], model.as_deref());
        Ok(Self {rpc, id, file, model, mode: opts.mode.clone(), after_plan: "default".into(), usage: Value::Null, window})
    }

    /// The agent's line with the model and the context it took, as Claude's have them.
    fn measured(&self, mut line: Value) -> Value {
        if line["type"] == "assistant" && !self.usage.is_null() {
            line["message"]["usage"] = self.usage.clone();
            if let Some(m) = &self.model { line["message"]["model"] = json!(m); }
        }
        line
    }

    async fn record(&mut self, opts: &Options, mut line: Value) -> Result<()> {
        line["cwd"] = json!(opts.cwd);
        line["sessionId"] = json!(opts.resume);
        line["timestamp"] = json!(crate::util::iso_ms(now_ms() as i64));
        let mut data = serde_json::to_vec(&line)?;
        data.push(b'\n');
        self.file.write_all(&data).await?;
        self.file.flush().await?;
        Ok(())
    }

    /// Answers the agent's request. A no ends the turn, as in Claude's chats: the user says next
    /// what to do instead.
    async fn reply(&mut self, msg: &Value, result: Value, stop: bool, reply: &mut Reply) -> Result<()> {
        self.rpc.write(json!({"jsonrpc":"2.0","id":msg["id"],"result":result})).await?;
        if stop {
            reply.stopped = true;
            self.rpc.write(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":self.id}})).await?;
        }
        Ok(())
    }

    /// Puts an ask in the chat, as Claude's own, and waits for the answer.
    async fn ask(&self, msg: &Value, mut request: Value, input: &mut UnboundedReceiver<String>, emit: &impl Fn(Value)) -> Result<Answer> {
        let rid = format!("acp-{}-{}", self.id, msg["id"]);
        request["subtype"] = json!("can_use_tool");
        emit(json!({"type":"control_request","request_id":rid,"request":request}));
        loop {
            let line = input.recv().await.context("Chat closed")?;
            let line: Value = serde_json::from_str(&line)?;
            if line["type"] != "control_response" || line["response"]["request_id"] != rid { continue; }
            let given = &line["response"]["response"];
            return Ok(Answer {
                allow: given["behavior"] == "allow",
                stop: given["behavior"] != "allow" && given["interrupt"] == true,
                mode: given["updatedPermissions"].as_array().into_iter().flatten()
                    .find(|p| p["type"] == "setMode" && p["mode"] == "acceptEdits").map(|_| "acceptEdits".to_owned()),
                answers: given["updatedInput"]["answers"].clone(),
            });
        }
    }

    fn set_mode(&mut self, mode: &str, emit: &impl Fn(Value)) {
        if self.mode == mode { return; }
        self.mode = mode.to_owned();
        emit(json!({"type":"system","subtype":"mode","permissionMode":mode}));
    }

    /// The agent says it is in plan mode (it may go there by itself) or out of it (the plan was approved).
    fn agent_mode(&mut self, now: &str, emit: &impl Fn(Value)) {
        if now == "plan" {
            if self.mode != "plan" { self.after_plan = self.mode.clone(); }
            self.set_mode("plan", emit);
        } else if self.mode == "plan" {
            let mode = self.after_plan.clone();
            self.set_mode(&mode, emit);
        }
    }

    async fn permission(&mut self, opts: &Options, msg: &Value, reply: &mut Reply, input: &mut UnboundedReceiver<String>, emit: &impl Fn(Value)) -> Result<()> {
        let tool = &msg["params"]["toolCall"];
        let (allow, stop) = if let Some(path) = gemini_plan(tool) {
            let plan = tokio::fs::read_to_string(path).await.unwrap_or_default();
            let answer = self.plan(opts, msg, &tool["toolCallId"], &plan, reply, input, emit).await?;
            (answer.allow, answer.stop)
        } else {
            let inside = edit_inside(tool, &crate::cloud_files::real_path(&opts.cwd));
            // Gemini leaves a plan in its ask mode, whatever it was in before.
            if (inside && self.mode == "acceptEdits") || (opts.agent == "gemini" && self.mode == "bypassPermissions") { (true, false) } else {
                let name = str_of(tool, "title").unwrap_or("Tool");
                let raw = tool.get("rawInput").cloned().unwrap_or_else(|| json!({}));
                let more = if inside && self.mode == "default" { accept_edits() } else { Value::Null };
                let answer = self.ask(msg, json!({"tool_name":name,"description":name,"tool_use_id":tool["toolCallId"],
                    "input":raw,"permission_suggestions":more}), input, emit).await?;
                if let Some(mode) = answer.mode.filter(|_| answer.allow) { self.set_mode(&mode, emit); }
                (answer.allow, answer.stop)
            }
        };
        let outcome = permission_outcome(&msg["params"]["options"], allow);
        self.reply(msg, json!({"outcome":outcome}), stop, reply).await
    }

    /// Shows the plan the agent hands in. With a yes the agent leaves plan mode and says so (agent_mode).
    async fn plan(&mut self, opts: &Options, msg: &Value, tool: &Value, plan: &str, reply: &mut Reply, input: &mut UnboundedReceiver<String>, emit: &impl Fn(Value)) -> Result<Answer> {
        let plan = if plan.trim().is_empty() { "The agent has not written a plan yet." } else { plan };
        let shown = json!({"plan":plan});
        self.show_tool(opts, tool, "ExitPlanMode", &shown, reply, emit).await?;
        // Always approve and Auto go on as they were.
        let more = if matches!(self.after_plan.as_str(), "default" | "acceptEdits") { accept_edits() } else { Value::Null };
        let choice = !more.is_null();
        let answer = self.ask(msg, json!({"tool_name":"ExitPlanMode","tool_use_id":tool,"input":shown,"permission_suggestions":more}), input, emit).await?;
        if answer.allow && choice { self.after_plan = answer.mode.clone().unwrap_or_else(|| "default".into()); }
        Ok(answer)
    }

    /// Grok's questions to the user, as Claude's AskUserQuestion.
    async fn question(&mut self, opts: &Options, msg: &Value, reply: &mut Reply, input: &mut UnboundedReceiver<String>, emit: &impl Fn(Value)) -> Result<()> {
        let tool = &msg["params"]["toolCallId"];
        let questions = questions(&msg["params"]["questions"]);
        let shown = json!({"questions":questions});
        self.show_tool(opts, tool, "AskUserQuestion", &shown, reply, emit).await?;
        let answer = self.ask(msg, json!({"tool_name":"AskUserQuestion","tool_use_id":tool,"input":shown}), input, emit).await?;
        let (result, said) = if answer.allow { question_answers(&questions, &answer.answers) } else { (json!({"outcome":"cancelled"}), String::new()) };
        if let Some(id) = tool.as_str().filter(|id| reply.done.insert((*id).to_owned())) {
            let line = json!({"type":"user","message":{"role":"user","content":[
                {"type":"tool_result","tool_use_id":id,"content":said,"is_error":!answer.allow}]}});
            self.record(opts, line.clone()).await?;
            emit(line);
        }
        self.reply(msg, result, answer.stop, reply).await
    }

    /// The tool behind an ask, in the chat with what it asks: the agent's own line has none of it.
    async fn show_tool(&mut self, opts: &Options, id: &Value, name: &str, shown: &Value, reply: &mut Reply, emit: &impl Fn(Value)) -> Result<()> {
        self.finish_text(opts, reply, emit).await?;
        let Some(id) = id.as_str().filter(|id| reply.tools.insert((*id).to_owned())) else { return Ok(()) };
        let line = self.measured(tool_use(id, name, shown.clone()));
        self.record(opts, line.clone()).await?;
        emit(line);
        Ok(())
    }

    async fn turn(&mut self, opts: &Options, user: Value, input: &mut UnboundedReceiver<String>, emit: &impl Fn(Value)) -> Result<()> {
        let prompt = blocks(&user["message"]["content"]);
        self.rpc.request("session/prompt", json!({"sessionId":self.id, "prompt":prompt})).await?;
        self.record(opts, user).await?;
        let mut reply = Reply::default();
        loop {
            let msg = self.rpc.read().await?;
            if let Some(result) = response(&msg, self.rpc.seq) {
                self.finish_text(opts, &mut reply, emit).await?;
                let result = result?;
                match result["stopReason"].as_str() {
                    Some("refusal") => bail!("The agent declined this request."),
                    Some("max_tokens" | "max_turn_requests") => bail!("The agent reached its response limit."),
                    _ => return Ok(()),
                }
            }
            let same = msg["params"]["sessionId"] == self.id;
            match str_of(&msg, "method") {
                Some("session/update") if same => {
                    let u = &msg["params"]["update"];
                    match str_of(u, "sessionUpdate") {
                        Some("agent_message_chunk") if u["content"]["type"] == "text" => {
                            let text = str_of(&u["content"], "text").unwrap_or("");
                            match gemini_mode(text).filter(|_| opts.agent == "gemini") {
                                Some(now) => self.agent_mode(now, emit),
                                None => reply.chunk(text, &self.id, self.rpc.seq, emit),
                            }
                        }
                        // Gemini's count after each answer.
                        Some("usage_update") => {
                            self.usage = json!({"input_tokens":u["used"].as_u64().unwrap_or(0)});
                            self.window = u["size"].as_u64().filter(|n| *n > 0).or(self.window);
                        }
                        Some("current_mode_update") => self.agent_mode(str_of(u, "currentModeId").unwrap_or(""), emit),
                        Some("tool_call" | "tool_call_update") => {
                            self.finish_text(opts, &mut reply, emit).await?;
                            for line in reply.tool(u) {
                                let line = self.measured(line);
                                self.record(opts, line.clone()).await?;
                                emit(line);
                            }
                        }
                        _ => {}
                    }
                }
                // Grok's, which comes after the answer's words and before its tools.
                Some("_x.ai/session_notification" | "x.ai/session_notification") if same => {
                    let u = &msg["params"]["update"];
                    if u["sessionUpdate"] == "response_completed" && u["usage"].is_object() { self.usage = u["usage"].clone(); }
                }
                // The user stopped the turn with a no: nothing more to ask before it ends.
                Some("session/request_permission") if reply.stopped => self.reply(&msg, json!({"outcome":{"outcome":"cancelled"}}), false, &mut reply).await?,
                Some(m) if reply.stopped && m.contains("x.ai/") && msg.get("id").is_some() => self.reply(&msg, json!({"outcome":"cancelled"}), false, &mut reply).await?,
                Some("session/request_permission") if same && msg.get("id").is_some() => self.permission(opts, &msg, &mut reply, input, emit).await?,
                // Grok's own requests (github.com/xai-org/grok-build, exit_plan_mode and ask_user_question types.rs).
                Some("_x.ai/exit_plan_mode" | "x.ai/exit_plan_mode") if same && msg.get("id").is_some() => {
                    let p = &msg["params"];
                    let answer = self.plan(opts, &msg, &p["toolCallId"], str_of(p, "planContent").unwrap_or(""), &mut reply, input, emit).await?;
                    // "cancelled" keeps plan mode on.
                    let result = json!({"outcome": if answer.allow { "approved" } else { "cancelled" }});
                    self.reply(&msg, result, answer.stop, &mut reply).await?;
                }
                Some("_x.ai/ask_user_question" | "x.ai/ask_user_question") if same && msg.get("id").is_some() => self.question(opts, &msg, &mut reply, input, emit).await?,
                _ => self.rpc.reject(&msg).await?,
            }
        }
    }

    async fn finish_text(&mut self, opts: &Options, reply: &mut Reply, emit: &impl Fn(Value)) -> Result<()> {
        if reply.text.is_empty() { return Ok(()); }
        emit(json!({"type":"stream_event","event":{"type":"content_block_stop","index":0}}));
        emit(json!({"type":"stream_event","event":{"type":"message_stop"}}));
        let text = std::mem::take(&mut reply.text);
        let line = self.measured(json!({"type":"assistant","message":{"id":reply.id,"role":"assistant","content":[{"type":"text","text":text}]}}));
        self.record(opts, line.clone()).await?;
        emit(line);
        Ok(())
    }
}

/// The agent's CLI on ACP, and whether it has a key. Its key and profile are the volume's.
/// `listing`: only to ask for its models.
async fn start(agent: &str, state: &Path, cwd: &Path, listing: bool) -> Result<(Rpc, bool)> {
    let gemini = agent == "gemini";
    let name = if gemini { "GEMINI_API_KEY" } else { "XAI_API_KEY" };
    let credential = key(agent, state, name);
    let mut cmd = Command::new(executable(agent, credential.is_some()).await?);
    if let Some(v) = &credential { cmd.env(name, v); }
    if gemini {
        cmd.arg("--acp").env("GEMINI_CLI_NO_RELAUNCH", "true");
        if !listing {
            // In a folder nobody marked as trusted Gemini starts no MCP servers (the Mac, Chrome and
            // the cloud browser) and refuses always-approve. The chat's folder is the user's own
            // choice, as for the other agents.
            cmd.env("GEMINI_CLI_TRUST_WORKSPACE", "true");
            // At each start Gemini deletes the folder's chats that are a month old or have no reply
            // in words yet (a plan the user turned down). They are in the chat list here and must
            // open again. The user's own settings come before these.
            let defaults = state.join("gemini-defaults.json");
            tokio::fs::write(&defaults, r#"{"general":{"sessionRetention":{"enabled":false}}}"#).await?;
            cmd.env("GEMINI_CLI_SYSTEM_DEFAULTS_PATH", defaults);
        }
    } else {
        cmd.args(["agent", "stdio"]);
        // A template may have its own ~/.grok/bin. Use the existing profile
        // on the mounted volume even when that directory already exists.
        if let Some(path) = grok_home(state) { cmd.env("GROK_HOME", path); }
    }
    end_with_host(&mut cmd);
    let mut child = cmd.current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped())
        .stderr(Stdio::null()).kill_on_drop(true).spawn().context("Could not start the agent")?;
    let rpc = Rpc {
        stdin: child.stdin.take().unwrap(), lines: BufReader::new(child.stdout.take().unwrap()).lines(), child, seq: 0,
    };
    Ok((rpc, credential.is_some()))
}

/// The kernel ends the agent when this host is gone, whichever way it went: an update, a crash.
/// kill_on_drop doesn't run then, and a Gemini with MCP servers stays up after its input closes.
/// The kernel watches the thread that starts the agent, not the process: only the runtime's own
/// threads will do (tokio::spawn), as those of spawn_blocking end after ten idle seconds.
/// Linux only, as the sandbox is; on a Mac the host runs for tests.
fn end_with_host(#[allow(unused_variables)] cmd: &mut Command) {
    #[cfg(target_os = "linux")]
    {
        let host = std::process::id() as libc::pid_t;
        // SAFETY: prctl and getppid are async-signal-safe, and nothing here allocates.
        unsafe {
            cmd.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 { return Err(std::io::Error::last_os_error()); }
                // The host went before the line above.
                if libc::getppid() != host { return Err(std::io::ErrorKind::BrokenPipe.into()); }
                Ok(())
            });
        }
    }
}

/// The panel's "accept edits" button for an ask, in Claude's words for it.
fn accept_edits() -> Value {
    json!([{"type":"setMode","mode":"acceptEdits","destination":"session"}])
}

fn tool_use(id: &str, name: &str, input: Value) -> Value {
    json!({"type":"assistant","message":{"id":id,"role":"assistant","content":[
        {"type":"tool_use","id":id,"name":name,"input":input}
    ]}})
}

/// The mode Gemini changed to: it says so in the reply's own text, as a chunk by itself.
fn gemini_mode(text: &str) -> Option<&str> {
    text.strip_prefix("[MODE_UPDATE] ").filter(|m| ["default", "autoEdit", "yolo", "plan"].contains(m))
}

/// The plan's file when this ask is Gemini's plan approval: its title is all that names it.
fn gemini_plan(tool: &Value) -> Option<&str> {
    if !str_of(tool, "toolCallId")?.starts_with("exit_plan_mode") { return None; }
    str_of(tool, "title")?.split_once(": ").map(|(_, path)| path.trim())
}

/// A tool whose line waits for its ask, which has the plan or the questions (Client::show_tool).
fn shown_by_ask(u: &Value) -> bool {
    matches!(u.pointer("/_meta/x.ai~1tool/name").and_then(Value::as_str), Some("exit_plan_mode" | "ask_user_question"))
        || str_of(u, "toolCallId").is_some_and(|id| id.starts_with("exit_plan_mode"))
}

/// Grok's questions in the shape of Claude's.
fn questions(list: &Value) -> Vec<Value> {
    list.as_array().into_iter().flatten().filter(|q| q["question"].is_string()).map(|q| {
        let options: Vec<Value> = q["options"].as_array().into_iter().flatten().filter(|o| o["label"].is_string())
            .map(|o| json!({"label":o["label"], "description":o["description"].as_str().unwrap_or("")})).collect();
        json!({"question":q["question"], "header":q["header"].as_str().unwrap_or(""), "multiSelect":q["multiSelect"] == true, "options":options})
    }).collect()
}

/// The panel's answers (question → label, several joined with ", ", or the user's own words) for
/// Grok, where own words are "Other" with a note; and the line the chat keeps, as Claude words it.
fn question_answers(questions: &[Value], given: &Value) -> (Value, String) {
    let (mut answers, mut notes, mut said) = (serde_json::Map::new(), serde_json::Map::new(), Vec::new());
    for q in questions {
        let text = q["question"].as_str().unwrap_or("");
        let Some(answer) = given[text].as_str().map(str::trim).filter(|a| !a.is_empty()) else { continue };
        said.push(format!("\"{text}\"=\"{answer}\""));
        let labels: Vec<&str> = q["options"].as_array().into_iter().flatten().filter_map(|o| o["label"].as_str()).collect();
        let (mut picked, mut rest) = (Vec::new(), answer);
        // The panel lists the picks in the options' order, then the own words. A label may have a comma.
        for label in labels {
            if rest == label { picked.push(label); rest = ""; break; }
            if q["multiSelect"] != true { continue; }
            if let Some(more) = rest.strip_prefix(label).and_then(|r| r.strip_prefix(", ")) { picked.push(label); rest = more; }
        }
        if !rest.is_empty() {
            picked.push("Other");
            notes.insert(text.to_owned(), json!({"notes":rest}));
        }
        answers.insert(text.to_owned(), json!(picked));
    }
    let mut result = json!({"outcome":"accepted", "answers":answers});
    if !notes.is_empty() { result["annotations"] = json!(notes); }
    (result, format!("Your questions have been answered: {}. You can now continue with these answers in mind.", said.join(", ")))
}

/// Gemini's model for the session. One it does not list is left to it.
async fn pick_model(rpc: &mut Rpc, sid: &str, models: &Value, want: Option<&str>) -> Result<Option<String>> {
    let current = models["currentModelId"].as_str().map(str::to_owned);
    let listed = |id: &str| models["availableModels"].as_array().is_some_and(|a| a.iter().any(|m| m["modelId"] == id));
    let Some(want) = want.filter(|w| listed(w) && current.as_deref() != Some(*w)) else { return Ok(current) };
    rpc.call("session/set_model", json!({"sessionId":sid, "modelId":want})).await?;
    Ok(Some(want.to_owned()))
}

/// Applies the chat's model, then its effort, through the session's config options (standard
/// ACP `session/set_config_option`). A value the agent does not list is left to the agent: the
/// effort ladder depends on the model, so it is read again after the model changes.
async fn configure(rpc: &mut Rpc, sid: &str, options: &Value, model: Option<&str>, effort: Option<&str>) -> Result<Option<String>> {
    let mut options = options.clone();
    for (category, want) in [("model", model), ("thought_level", effort)] {
        let Some(want) = want.filter(|w| !w.is_empty() && *w != "default") else { continue };
        let Some(option) = options.as_array().and_then(|a| a.iter().find(|o| o["category"] == category)).cloned() else { continue };
        let listed = option["options"].as_array().is_some_and(|a| a.iter().any(|o| o["value"] == want));
        if option["currentValue"] == want || !listed { continue; }
        let changed = rpc.call("session/set_config_option", json!({"sessionId":sid, "configId":option["id"], "value":want})).await?;
        if changed["configOptions"].is_array() { options = changed["configOptions"].clone(); }
    }
    Ok(options.as_array().and_then(|a| a.iter().find(|o| o["category"] == "model"))
        .and_then(|o| o["currentValue"].as_str()).map(str::to_owned))
}

/// An edit whose every path is inside the chat's folder. Paths with `..` never count.
fn edit_inside(tool: &Value, cwd: &Path) -> bool {
    if tool["kind"] != "edit" { return false; }
    let mut paths: Vec<&str> = tool["locations"].as_array().into_iter().flatten().filter_map(|l| l["path"].as_str()).collect();
    for key in ["file_path", "path"] {
        if let Some(p) = tool["rawInput"][key].as_str() { paths.push(p); }
    }
    !paths.is_empty() && paths.iter().all(|p| {
        let path = Path::new(p);
        path.is_absolute() && path.starts_with(cwd)
            && !path.components().any(|c| matches!(c, std::path::Component::ParentDir))
    })
}

/// An agent's model list for the panel, in the shape of Codex's catalog. Grok's, with each model's
/// reasoning levels, is in `initialize` (`_meta.modelState`), so listing opens no session. Gemini's comes
/// only with a session, which is closed at once: it has a folder of its own, where Gemini's clean-up
/// deletes the ones before it.
pub async fn models(agent: &str, state: &Path) -> Result<Value> {
    let cwd = if agent == "gemini" { std::path::absolute(state.join("gemini-models"))? } else { home() };
    tokio::fs::create_dir_all(&cwd).await?;
    let (mut rpc, has_key) = start(agent, state, &cwd, true).await?;
    timeout(Duration::from_secs(40), async {
        let info = rpc.call("initialize", json!({
            "protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"lizard-bot","version":crate::daemon::BUILD}
        })).await?;
        if agent == "grok" { return catalog(&info["_meta"]["modelState"]).context("Sign in to Grok to see its models."); }
        if has_key { rpc.call("authenticate", json!({"methodId":"gemini-api-key"})).await?; }
        let opened = rpc.call("session/new", json!({"cwd":cwd,"mcpServers":[]})).await?;
        _ = rpc.call("session/close", json!({"sessionId":opened["sessionId"]})).await;
        gemini_catalog(&opened["models"]).context("Gemini listed no models.")
    }).await.context("The agent took too long to start.")?
}

fn gemini_catalog(list: &Value) -> Option<Value> {
    let models: Vec<Value> = list["availableModels"].as_array()?.iter().filter_map(|m| {
        let id = m["modelId"].as_str().filter(|id| !id.is_empty())?;
        // "auto" alone would read as the permission mode of that name.
        let label = if id == "auto" { "Gemini Auto".to_owned() } else { words(m["name"].as_str().unwrap_or(id)) };
        Some(json!({"id":id, "label":label, "description":m["description"].as_str().unwrap_or(""), "efforts":[], "effortInfo":{}, "defaultEffort":null}))
    }).collect();
    let first = models.first()?["id"].clone();
    let current = list["currentModelId"].as_str().filter(|id| models.iter().any(|m| m["id"] == *id));
    Some(json!({"type":"models","agent":"gemini","defaultModel":current.map_or(first, |c| json!(c)),"models":models}))
}

/// "gemini-3.1-pro-preview" → "Gemini 3.1 Pro Preview".
fn words(id: &str) -> String {
    id.split('-').map(|w| {
        let mut c = w.chars();
        c.next().map_or(String::new(), |f| f.to_uppercase().collect::<String>() + c.as_str())
    }).collect::<Vec<_>>().join(" ")
}

/// The tokens of context a Grok model has, from its model list.
fn grok_window(state: &Value, model: Option<&str>) -> Option<u64> {
    state["availableModels"].as_array()?.iter().find(|m| m["modelId"].as_str() == model)?["_meta"]["totalContextTokens"].as_u64()
}

fn catalog(state: &Value) -> Option<Value> {
    const LADDER: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    let rank = |id: &str| LADDER.iter().position(|l| *l == id).unwrap_or(LADDER.len());
    let models: Vec<Value> = state["availableModels"].as_array()?.iter().filter_map(|m| {
        let id = m["modelId"].as_str().filter(|id| !id.is_empty())?;
        let meta = &m["_meta"];
        let mut rungs: Vec<&Value> = meta["reasoningEfforts"].as_array().into_iter().flatten()
            .filter(|r| r["id"].is_string()).collect();
        if meta["supportsReasoningEffort"] == false { rungs.clear(); }
        rungs.sort_by_key(|r| rank(r["id"].as_str().unwrap_or("")));
        let info: serde_json::Map<String, Value> = rungs.iter()
            .map(|r| (r["id"].as_str().unwrap().to_owned(), r["description"].clone())).collect();
        let default = rungs.iter().find(|r| r["default"] == true).map(|r| r["id"].clone()).unwrap_or(meta["reasoningEffort"].clone());
        Some(json!({"id":id, "label":m["name"].as_str().unwrap_or(id), "description":m["description"].as_str().unwrap_or(""),
            "efforts":rungs.iter().map(|r| r["id"].clone()).collect::<Vec<_>>(), "effortInfo":info,
            "defaultEffort":default, "contextWindow":meta["totalContextTokens"]}))
    }).collect();
    if models.is_empty() { return None; }
    let current = state["currentModelId"].as_str().filter(|id| models.iter().any(|m| m["id"] == *id));
    Some(json!({"type":"models","agent":"grok","models":models,"defaultModel":current.map_or(models[0]["id"].clone(), |c| json!(c))}))
}

fn blocks(content: &Value) -> Vec<Value> {
    content.as_array().into_iter().flatten().filter_map(|b| match str_of(b, "type") {
        Some("image") => Some(json!({"type":"image","mimeType":b["source"]["media_type"],"data":b["source"]["data"]})),
        Some("text") => Some(b.clone()),
        _ => None,
    }).collect()
}

fn permission_outcome(options: &Value, allow: bool) -> Value {
    // Never turn an approval in the panel into an "always allow" rule.
    let kind = if allow { "allow_once" } else { "reject_once" };
    for option in options.as_array().into_iter().flatten() {
        if option["kind"] == kind && option["optionId"].is_string() {
            return json!({"outcome":"selected","optionId":option["optionId"]});
        }
    }
    json!({"outcome":"cancelled"})
}

#[derive(Default)]
struct Reply {
    text: String,
    id: String,
    index: usize,
    /// The tools in the chat, and those whose result is there too.
    tools: std::collections::HashSet<String>,
    done: std::collections::HashSet<String>,
    /// Tools that wait for their ask (shown_by_ask).
    held: std::collections::HashSet<String>,
    /// The user answered an ask with a no: the turn is ending.
    stopped: bool,
}

impl Reply {
    fn chunk(&mut self, text: &str, sid: &str, seq: u64, emit: &impl Fn(Value)) {
        if text.is_empty() { return; }
        if self.text.is_empty() {
            self.index += 1;
            self.id = format!("{sid}-{seq}-{}-{}", now_ms(), self.index);
            emit(json!({"type":"stream_event","event":{"type":"message_start","message":{"id":self.id,"role":"assistant","content":[]}}}));
            emit(json!({"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}));
        }
        self.text.push_str(text);
        emit(json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":text}}}));
    }

    fn tool(&mut self, u: &Value) -> Vec<Value> {
        let mut lines = Vec::new();
        let Some(id) = str_of(u, "toolCallId") else { return lines };
        let over = matches!(str_of(u, "status"), Some("completed" | "failed"));
        if shown_by_ask(u) { self.held.insert(id.to_owned()); }
        if self.done.contains(id) || (!over && self.held.contains(id) && !self.tools.contains(id)) { return lines; }
        if self.tools.insert(id.to_owned()) {
            let raw = u.get("rawInput").cloned().unwrap_or_else(|| json!({}));
            lines.push(tool_use(id, str_of(u, "title").unwrap_or("Tool"), raw));
        }
        if over {
            let text = u["content"].as_array().into_iter().flatten()
                .filter_map(|item| item.pointer("/content/text").and_then(Value::as_str))
                .collect::<Vec<_>>().join("\n");
            lines.push(json!({"type":"user","message":{"role":"user","content":[
                {"type":"tool_result","tool_use_id":id,"content":text,"is_error":u["status"]=="failed"}
            ]}}));
        }
        lines
    }
}

pub async fn run(mut opts: Options, mut input: UnboundedReceiver<String>, emit: impl Fn(Value)) {
    let mut client: Option<Client> = None;
    loop {
        // Release an idle CLI without losing its session. Stop/close drops this entire
        // future and the kill_on_drop child, even during installation or a permission ask.
        let line = if client.is_some() {
            match timeout(Duration::from_secs(600), input.recv()).await {
                Ok(line) => line,
                Err(_) => { client = None; continue; }
            }
        } else { input.recv().await };
        let Some(line) = line else { return };
        let Ok(user) = serde_json::from_str::<Value>(&line) else { continue };
        if user["type"] != "user" { continue; }
        let result: Result<()> = async {
            if client.as_mut().is_some_and(|c| c.rpc.child.try_wait().ok().flatten().is_some()) {
                client = None;
            }
            if client.is_none() {
                let c = Client::connect(&opts).await?;
                opts.resume = Some(format!("{}-{}", opts.agent, c.id));
                emit(json!({"type":"system","subtype":"init","session_id":opts.resume,"cwd":opts.cwd,"slash_commands":[],"model":c.model}));
                client = Some(c);
            }
            let c = client.as_mut().unwrap();
            let turn = c.turn(&opts, user, &mut input, &emit).await;
            // The next process, if there is one, starts in the mode this one ended in.
            opts.mode = c.mode.clone();
            turn
        }.await;
        let error = result.err().map(|e| e.to_string());
        let window = client.as_ref().and_then(|c| Some(json!({ c.model.as_ref()?: { "contextWindow": c.window? } })));
        if error.is_some() { client = None; }
        emit(json!({"type":"result","session_id":opts.resume,"is_error":error.is_some(),
            "subtype":if error.is_some() { "error_during_execution" } else { "success" },
            "result":error.unwrap_or_default(),"modelUsage":window}));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sessions_stay_with_their_agent() {
        assert!(matches_agent("gemini", "gemini-abc-123"));
        for wrong in ["grok", "claude", "codex"] { assert!(!matches_agent(wrong, "gemini-abc-123")); }
        assert!(matches_agent("claude", "old-uuid"));
        for id in ["grok-../test", "grok-", "gemini-a/b", "not-an-agent", "gemini-.."] {
            assert!(transcript(id).is_none());
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn an_agent_ends_with_its_host() {
        use std::os::unix::process::ExitStatusExt;
        // A thread's end is to the kernel what the host's end is.
        let runtime = tokio::runtime::Handle::current();
        let mut child = std::thread::spawn(move || {
            let _in = runtime.enter();
            let mut cmd = Command::new("sleep");
            cmd.arg("30").kill_on_drop(true);
            end_with_host(&mut cmd);
            cmd.spawn().unwrap()
        }).join().unwrap();
        let status = timeout(Duration::from_secs(10), child.wait()).await.expect("still running").unwrap();
        assert_eq!(status.signal(), Some(libc::SIGTERM));
    }

    #[test]
    fn device_link_waits_for_the_whole_line() {
        let out = "\nTo sign in, open this URL in your browser:\n\n  https://accounts.x.ai/oauth2/device?user_code=P8JX-4HWK";
        assert!(device_link(out).is_none());
        let (url, code) = device_link(&format!("{out}\n\nConfirm this code")).unwrap();
        assert_eq!(url, "https://accounts.x.ai/oauth2/device?user_code=P8JX-4HWK");
        assert_eq!(code, "P8JX-4HWK");
        assert!(device_link("https://x.test/device?user_code=<b>\n").is_none());
    }

    #[test]
    fn permission_can_only_be_granted_once() {
        let options = json!([{"optionId":"yes","kind":"allow_always"}, {"optionId":"no","kind":"reject_once"}]);
        assert_eq!(permission_outcome(&options, true)["outcome"], "cancelled");
        assert_eq!(permission_outcome(&options, false)["optionId"], "no");
        assert_eq!(permission_outcome(&json!([{"optionId":"ok","kind":"allow_once"}]), true)["optionId"], "ok");
    }

    #[test]
    fn grok_catalog_from_initialize() {
        let state = json!({"currentModelId":"grok-b","availableModels":[
            {"modelId":"grok-a","name":"Grok A","_meta":{"supportsReasoningEffort":true,"totalContextTokens":256000,"reasoningEfforts":[
                {"id":"xhigh","description":"Most"},{"id":"high","description":"More","default":true},{"id":"low","description":"Least"}]}},
            {"modelId":"grok-b","name":"Grok B","description":"Fast","_meta":{"supportsReasoningEffort":false,"reasoningEfforts":[{"id":"low"}]}},
            {"name":"no id"}]});
        let frame = catalog(&state).unwrap();
        assert_eq!(frame["agent"], "grok");
        assert_eq!(frame["defaultModel"], "grok-b");
        let rows = frame["models"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["efforts"], json!(["low", "high", "xhigh"]));
        assert_eq!(rows[0]["defaultEffort"], "high");
        assert_eq!(rows[0]["effortInfo"]["xhigh"], "Most");
        assert_eq!(rows[0]["contextWindow"], 256000);
        assert_eq!(rows[1]["efforts"], json!([]));
        assert!(catalog(&json!({})).is_none());
        let other = catalog(&json!({"currentModelId":"gone","availableModels":[{"modelId":"grok-a"}]})).unwrap();
        assert_eq!(other["defaultModel"], "grok-a");
        assert_eq!((grok_window(&state, Some("grok-a")), grok_window(&state, Some("grok-b")), grok_window(&state, None)), (Some(256000), None, None));
    }

    #[test]
    fn accept_edits_stays_in_the_folder() {
        let cwd = Path::new("/work/app");
        let edit = |path: &str| json!({"kind":"edit","rawInput":{"file_path":path},"locations":[{"path":path}]});
        assert!(edit_inside(&edit("/work/app/src/a.rs"), cwd));
        for outside in ["/work/other.rs", "/work/app/../x", "relative.rs", "/work/apple/a.rs"] {
            assert!(!edit_inside(&edit(outside), cwd), "{outside}");
        }
        assert!(!edit_inside(&json!({"kind":"execute","rawInput":{"path":"/work/app/a"}}), cwd));
        assert!(!edit_inside(&json!({"kind":"edit","rawInput":{}}), cwd));
    }

    #[test]
    fn modes_of_the_agents() {
        assert_eq!(modes("claude"), ["default"]);
        for agent in CONTROLS {
            for mode in modes(agent) {
                let native = session_mode(agent, mode);
                assert_eq!(native == "plan", *mode == "plan", "{agent} {mode}");
                assert_eq!(native == "yolo", agent == "gemini" && *mode == "bypassPermissions", "{agent} {mode}");
            }
        }
        assert_eq!(gemini_mode("[MODE_UPDATE] plan"), Some("plan"));
        for text in ["[MODE_UPDATE] is a line", "[MODE_UPDATE] ", "plan", "See [MODE_UPDATE] plan"] { assert!(gemini_mode(text).is_none(), "{text}"); }
    }

    #[test]
    fn gemini_catalog_from_a_session() {
        let frame = gemini_catalog(&json!({"currentModelId":"auto","availableModels":[
            {"modelId":"auto","name":"auto","description":"Picks a model"}, {"modelId":"gemini-2.5-pro","name":"gemini-2.5-pro"}, {"name":"no id"}]})).unwrap();
        assert_eq!((&frame["agent"], &frame["defaultModel"]), (&json!("gemini"), &json!("auto")));
        let rows = frame["models"].as_array().unwrap();
        assert_eq!(rows.iter().map(|m| m["label"].as_str().unwrap()).collect::<Vec<_>>(), ["Gemini Auto", "Gemini 2.5 Pro"]);
        assert_eq!(rows[1]["efforts"], json!([]));
        assert!(gemini_catalog(&json!(null)).is_none());
        assert!(gemini_catalog(&json!({"availableModels":[]})).is_none());
    }

    #[test]
    fn a_plan_or_question_waits_for_its_ask() {
        let call = |id: &str, name: &str, status: &str| json!({"toolCallId":id,"title":name,"status":status,"_meta":{"x.ai/tool":{"name":name}}});
        let mut reply = Reply::default();
        assert_eq!(reply.tool(&call("t1", "read_file", "pending")).len(), 1);
        assert!(reply.tool(&call("t2", "exit_plan_mode", "pending")).is_empty());
        // Later updates may leave the name out.
        assert!(reply.tool(&json!({"toolCallId":"t2","status":"in_progress"})).is_empty());
        reply.tools.insert("t2".into());
        assert_eq!(reply.tool(&json!({"toolCallId":"t2","status":"completed"})).len(), 1);
        // It failed before it asked: shown as any tool.
        assert!(reply.tool(&call("t3", "ask_user_question", "pending")).is_empty());
        assert_eq!(reply.tool(&call("t3", "ask_user_question", "failed")).len(), 2);
        // The host has put the answers in the chat itself.
        reply.done.insert("t4".into());
        assert!(reply.tool(&call("t4", "ask_user_question", "completed")).is_empty());

        let ask = json!({"toolCallId":"exit_plan_mode-1","title":"Requesting plan approval for: /root/.gemini/tmp/a b/plan.md"});
        assert_eq!(gemini_plan(&ask), Some("/root/.gemini/tmp/a b/plan.md"));
        assert!(gemini_plan(&json!({"toolCallId":"write_file-1","title":"a: b"})).is_none());
        assert!(shown_by_ask(&ask));
    }

    #[test]
    fn answers_for_grok() {
        let list = questions(&json!([
            {"question":"Which color?","options":[{"label":"Red","description":"Warm"},{"label":"Blue, dark"}],"multiSelect":null},
            {"question":"Which files?","options":[{"label":"a"},{"label":"b, c"},{"label":"d"}],"multiSelect":true},
            {"question":"Name?","options":[]}, {"options":[]}]));
        assert_eq!(list.len(), 3);
        assert_eq!(list[0]["multiSelect"], false);
        assert_eq!(list[0]["options"][1], json!({"label":"Blue, dark","description":""}));
        let (got, said) = question_answers(&list, &json!({"Which color?":"Blue, dark","Which files?":"a, b, c, and e","Name?":" Bob "}));
        assert_eq!(got["outcome"], "accepted");
        assert_eq!(got["answers"], json!({"Which color?":["Blue, dark"],"Which files?":["a","b, c","Other"],"Name?":["Other"]}));
        assert_eq!(got["annotations"], json!({"Which files?":{"notes":"and e"},"Name?":{"notes":"Bob"}}));
        assert!(said.starts_with("Your questions have been answered: \"Which color?\"=\"Blue, dark\", "), "{said}");
        let (got, _) = question_answers(&list, &json!({"Which color?":"Red"}));
        assert_eq!(got, json!({"outcome":"accepted","answers":{"Which color?":["Red"]}}));
    }

    #[test]
    fn typed_attachments_and_sanitized_errors() {
        let blocks = blocks(&json!([{"type":"image","source":{"media_type":"image/png","data":"abcd"}},{"type":"text","text":"Hi"}]));
        assert_eq!(blocks[0], json!({"type":"image","mimeType":"image/png","data":"abcd"}));
        assert_eq!(blocks[1]["text"], "Hi");
        let msg = json!({"id":3, "error":{"code":-32000,"message":"invalid key private-text"}});
        assert_eq!(response(&msg, 3).unwrap().unwrap_err().to_string(), "Run /login to connect this agent.");
        assert!(response(&msg, 1).is_none());
    }
}

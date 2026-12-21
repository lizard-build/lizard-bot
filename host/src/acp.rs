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
pub const CONTROLS: [&str; 1] = ["grok"];

/// The permission modes each agent takes. Grok's ACP has no acceptEdits of its own (its
/// `--permission-mode acceptEdits` needs Grok's daemon): this host approves those edits.
pub fn modes(agent: &str) -> &'static [&'static str] {
    match agent {
        "grok" => &["default", "acceptEdits", "auto", "bypassPermissions"],
        _ => &["default"],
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

fn key(opts: &Options, name: &str) -> Option<String> {
    std::fs::read_to_string(opts.state.join(format!("{}.key", opts.agent))).ok()
        .or_else(|| crate::briefing::agent_env(&home()).into_iter().find(|(k, _)| k == name).map(|(_, v)| v))
        .or_else(|| std::env::var(name).ok()).filter(|v| !v.trim().is_empty())
}

/// Grok's profile on the mounted volume, when the setup made one. The agent and its
/// sign-in use the same folder, so a sign-in reaches every Grok chat.
fn grok_home(state: &Path) -> Option<PathBuf> {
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
        "gemini" => "@google/gemini-cli@0.73.0",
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
        if message.contains("session not found") || message.contains("session does not exist") {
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
        let name = if gemini { "GEMINI_API_KEY" } else { "XAI_API_KEY" };
        let credential = key(opts, name);
        let bin = executable(&opts.agent, credential.is_some()).await?;
        let mut cmd = Command::new(bin);
        if let Some(v) = &credential { cmd.env(name, v); }
        if gemini {
            cmd.arg("--acp").env("GEMINI_CLI_NO_RELAUNCH", "true");
        } else {
            cmd.args(["agent", "stdio"]);
        }
        // A template may have its own ~/.grok/bin. Use the existing profile
        // on the mounted volume even when that directory already exists.
        if let Some(path) = grok_home(&opts.state).filter(|_| !gemini) {
            cmd.env("GROK_HOME", path);
        }
        let mut child = cmd.current_dir(&cwd).stdin(Stdio::piped()).stdout(Stdio::piped())
            .stderr(Stdio::null()).kill_on_drop(true).spawn().context("Could not start the agent")?;
        let mut rpc = Rpc {
            stdin: child.stdin.take().unwrap(), lines: BufReader::new(child.stdout.take().unwrap()).lines(),
            child, seq: 0,
        };
        let initialize = async {
            let info = rpc.call("initialize", json!({
                "protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"lizard-bot","version":crate::daemon::BUILD}
            })).await?;
            ensure!(info["protocolVersion"] == 1, "This agent needs a newer protocol.");
            if gemini && credential.is_some() {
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
            let model = configure(&mut rpc, &id, &opened["configOptions"], opts.model.as_deref(), opts.effort.as_deref()).await?;
            Ok::<_, anyhow::Error>((id, model))
        };
        let (id, model) = timeout(Duration::from_secs(90), initialize).await.context("The agent took too long to start.")??;
        let path = transcript(&format!("{}-{id}", opts.agent)).context("Invalid session")?;
        tokio::fs::create_dir_all(path.parent().unwrap()).await?;
        let file = tokio::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(path).await?;
        Ok(Self {rpc, id, file, model})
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

    async fn permission(&mut self, opts: &Options, msg: &Value, input: &mut UnboundedReceiver<String>, emit: &impl Fn(Value)) -> Result<()> {
        let tool = &msg["params"]["toolCall"];
        if opts.mode == "acceptEdits" && edit_inside(tool, &crate::cloud_files::real_path(&opts.cwd)) {
            let outcome = permission_outcome(&msg["params"]["options"], true);
            return self.rpc.write(json!({"jsonrpc":"2.0","id":msg["id"],"result":{"outcome":outcome}})).await;
        }
        let rid = format!("acp-{}-{}", self.id, msg["id"]);
        let name = str_of(tool, "title").unwrap_or("Tool");
        let raw = tool.get("rawInput").cloned().unwrap_or_else(|| json!({}));
        emit(json!({"type":"control_request","request_id":rid,"request":{
            "subtype":"can_use_tool","tool_name":name,"description":name,"tool_use_id":tool["toolCallId"],"input":raw
        }}));
        let allow = loop {
            let line = input.recv().await.context("Chat closed")?;
            let response: Value = serde_json::from_str(&line)?;
            if response["type"] == "control_response" && response["response"]["request_id"] == rid {
                break response["response"]["response"]["behavior"] == "allow";
            }
        };
        let outcome = permission_outcome(&msg["params"]["options"], allow);
        self.rpc.write(json!({"jsonrpc":"2.0","id":msg["id"],"result":{"outcome":outcome}})).await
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
                            if let Some(text) = str_of(&u["content"], "text") {
                                reply.chunk(text, &self.id, self.rpc.seq, emit);
                            }
                        }
                        Some("tool_call" | "tool_call_update") => {
                            self.finish_text(opts, &mut reply, emit).await?;
                            for line in reply.tool(u) {
                                self.record(opts, line.clone()).await?;
                                emit(line);
                            }
                        }
                        _ => {}
                    }
                }
                Some("session/request_permission") if same && msg.get("id").is_some() => self.permission(opts, &msg, input, emit).await?,
                _ => self.rpc.reject(&msg).await?,
            }
        }
    }

    async fn finish_text(&mut self, opts: &Options, reply: &mut Reply, emit: &impl Fn(Value)) -> Result<()> {
        if reply.text.is_empty() { return Ok(()); }
        emit(json!({"type":"stream_event","event":{"type":"content_block_stop","index":0}}));
        emit(json!({"type":"stream_event","event":{"type":"message_stop"}}));
        let text = std::mem::take(&mut reply.text);
        let line = json!({"type":"assistant","message":{"id":reply.id,"role":"assistant","content":[{"type":"text","text":text}]}});
        self.record(opts, line.clone()).await?;
        emit(line);
        Ok(())
    }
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

/// Grok's model list and each model's reasoning levels, from `initialize` alone (Grok's
/// `_meta.modelState`), so listing them opens no session. Rows use the shape of Codex's catalog.
pub async fn grok_models(state: &Path) -> Result<Value> {
    let credential = std::fs::read_to_string(state.join("grok.key")).ok().filter(|k| !k.trim().is_empty())
        .or_else(|| std::env::var("XAI_API_KEY").ok().filter(|k| !k.trim().is_empty()));
    let mut cmd = Command::new(executable("grok", credential.is_some()).await?);
    if let Some(v) = &credential { cmd.env("XAI_API_KEY", v); }
    if let Some(path) = grok_home(state) { cmd.env("GROK_HOME", path); }
    let mut child = cmd.args(["agent", "stdio"]).current_dir(home()).stdin(Stdio::piped()).stdout(Stdio::piped())
        .stderr(Stdio::null()).kill_on_drop(true).spawn().context("Could not start Grok")?;
    let mut rpc = Rpc {
        stdin: child.stdin.take().unwrap(), lines: BufReader::new(child.stdout.take().unwrap()).lines(), child, seq: 0,
    };
    let info = timeout(Duration::from_secs(30), rpc.call("initialize", json!({
        "protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"lizard-bot","version":crate::daemon::BUILD}
    }))).await.context("Grok took too long to start.")??;
    catalog(&info["_meta"]["modelState"]).context("Sign in to Grok to see its models.")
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
    tools: std::collections::HashSet<String>,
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
        if self.tools.insert(id.to_owned()) {
            let name = str_of(u, "title").unwrap_or("Tool");
            let raw = u.get("rawInput").cloned().unwrap_or_else(|| json!({}));
            lines.push(json!({"type":"assistant","message":{"id":id,"role":"assistant","content":[
                {"type":"tool_use","id":id,"name":name,"input":raw}
            ]}}));
        }
        if matches!(str_of(u,"status"), Some("completed" | "failed")) {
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
            client.as_mut().unwrap().turn(&opts, user, &mut input, &emit).await
        }.await;
        let error = result.err().map(|e| e.to_string());
        if error.is_some() { client = None; }
        emit(json!({"type":"result","session_id":opts.resume,"is_error":error.is_some(),
            "subtype":if error.is_some() { "error_during_execution" } else { "success" },
            "result":error.unwrap_or_default()}));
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
        assert_eq!(modes("grok"), ["default", "acceptEdits", "auto", "bypassPermissions"]);
        assert_eq!(modes("gemini"), ["default"]);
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

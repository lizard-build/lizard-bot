//! `lizard-bot-host serve`: the daemon in the Lizard Bot sandbox.
//!
//! One WebSocket client at a time (the Mac app) on `/bot?k=<key>`; one `claude` process per
//! chat, driven with stream-json. All state lives in one loop task fed by events, so nothing
//! here needs a lock: the WebSocket, the children's output, the MCP relay and the timers only
//! send it messages.

use crate::mcp::op_timeout_ms;
use crate::transcript;
use crate::util::{home, now_ms, obj, read_json, same_secret, str_of, string_of, write_private};
use crate::log;
use anyhow::{Context, Result};
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};

/// The protocol this host speaks; the app shows a banner below 47 (the Mac tools).
pub const PROTOCOL: u64 = 100;
pub const BUILD: &str = match option_env!("LIZARD_BOT_VERSION") { Some(v) => v, None => "dev" };

pub struct Options {
    pub port: u16,
    pub state: PathBuf,
}

// ---- events into the loop -------------------------------------------------------------

enum Ev {
    Connected { conn: u64, tx: mpsc::UnboundedSender<Out> },
    FromClient { conn: u64, msg: Value },
    Closed { conn: u64 },
    Claude { id: String, gen: u64, line: Value },
    Stderr { id: String, gen: u64, text: String },
    Exit { id: String, gen: u64, code: Option<i32> },
    Relay { req: Value, reply: oneshot::Sender<Value> },
    OpTimeout { bid: u64 },
    /// A finished background job's message for the client (history, folders, models, sign-in).
    Send(Value),
    AuthOutput(String),
    AuthExit(Option<i32>),
    ModelsDone(Option<Value>),
    Tick,
}

enum Out {
    Text(String),
    Close(u16, String),
}

type Tx = mpsc::UnboundedSender<Ev>;

// ---- sessions --------------------------------------------------------------------------

struct Session {
    id: String,
    cwd: String,
    model: Option<String>,
    effort: Option<String>,
    mode: String,
    session_id: Option<String>,
    gen: u64,
    stdin: Option<mpsc::UnboundedSender<String>>,
    kill: Option<oneshot::Sender<()>>,
    started: bool,
    running: bool,
    failed: bool,
    saw_init: bool,
    resumed: bool,
    pending_prompt: Option<Value>,
    perm_pending: HashMap<String, Value>,
    /// The current turn's frames, replayed to a client that connects mid-turn.
    journal: Vec<String>,
    turn_started_at: u64,
    last_result_at: u64,
    stderr: String,
}

struct Pending {
    reply: oneshot::Sender<Value>,
}

/// `claude auth login` while it runs: the chat that asked, a way to stop it, its stdin.
struct Auth {
    id: String,
    kill: Option<oneshot::Sender<()>>,
    stdin: mpsc::UnboundedSender<String>,
}

struct Hub {
    opts: Options,
    tx: Tx,
    exe: PathBuf,
    relay_socket: PathBuf,
    relay_token: String,
    client: Option<(u64, mpsc::UnboundedSender<Out>)>,
    sessions: HashMap<String, Session>,
    next_gen: u64,
    ops: HashMap<u64, Pending>,
    next_bid: u64,
    models: Option<Value>,
    models_running: bool,
    auth: Option<Auth>,
    auth_buf: String,
    auth_url_sent: bool,
    auth_rejected: Option<String>,
    last_activity: u64,
    client_gone_at: u64,
    lifetime_at: u64,
    pausing: bool,
}

// ---- entry --------------------------------------------------------------------------------

pub async fn serve(opts: Options) -> Result<()> {
    std::fs::create_dir_all(&opts.state)?;
    crate::util::init_log(opts.state.join("host.log"));
    let key = std::fs::read_to_string(opts.state.join("key")).context("no key file in the state folder")?.trim().to_owned();
    // A Unix socket path must stay under 108 bytes; the state folder may be longer.
    let relay_socket = std::env::temp_dir().join(format!("lizard-bot-{}.sock", opts.port));
    let _ = std::fs::remove_file(&relay_socket);
    let relay_token = random_hex(32);
    let (tx, rx) = mpsc::unbounded_channel::<Ev>();

    // The MCP servers Claude starts reach the loop through this socket.
    let listener = UnixListener::bind(&relay_socket).context("bind the relay socket")?;
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&relay_socket, std::fs::Permissions::from_mode(0o600));
    }
    tokio::spawn(relay_accept(listener, tx.clone(), relay_token.clone()));

    let port = opts.port;
    let hub = Hub {
        exe: std::env::current_exe().unwrap_or_else(|_| PathBuf::from("lizard-bot-host")),
        opts,
        tx: tx.clone(),
        relay_socket,
        relay_token,
        client: None,
        sessions: HashMap::new(),
        next_gen: 1,
        ops: HashMap::new(),
        next_bid: 1,
        models: None,
        models_running: false,
        auth: None,
        auth_buf: String::new(),
        auth_url_sent: false,
        auth_rejected: None,
        last_activity: now_ms(),
        client_gone_at: now_ms(),
        lifetime_at: 0,
        pausing: false,
    };
    tokio::spawn(hub.run(rx));
    let ticker = tx.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_secs(30));
        loop {
            every.tick().await;
            if ticker.send(Ev::Tick).is_err() {
                break;
            }
        }
    });

    let state = Arc::new((tx, key));
    let app = Router::new()
        .route("/health", get(|| async { axum::Json(json!({ "ok": true, "protocol": PROTOCOL, "build": BUILD })) }))
        .route("/bot", get(ws_upgrade))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await.with_context(|| format!("bind port {port}"))?;
    log!("lizard-bot-host {BUILD} listening on {port}");
    axum::serve(listener, app).await?;
    Ok(())
}

async fn ws_upgrade(ws: WebSocketUpgrade, Query(q): Query<HashMap<String, String>>, State(state): State<Arc<(Tx, String)>>) -> Response {
    let (tx, key) = (state.0.clone(), state.1.clone());
    if !same_secret(q.get("k").map(String::as_str).unwrap_or(""), &key) {
        return (axum::http::StatusCode::FORBIDDEN, "Forbidden").into_response();
    }
    ws.max_message_size(256 * 1024 * 1024).max_frame_size(256 * 1024 * 1024).on_upgrade(move |socket| client(socket, tx))
}

static CONN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

async fn client(socket: WebSocket, tx: Tx) {
    use futures_util::{SinkExt, StreamExt};
    let conn = CONN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let (mut sink, mut stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Out>();
    let _ = tx.send(Ev::Connected { conn, tx: out_tx });
    let writer = tokio::spawn(async move {
        // Proxies drop a quiet connection; a ping every 25 s keeps it open.
        let mut ping = tokio::time::interval(Duration::from_secs(25));
        loop {
            tokio::select! {
                msg = out_rx.recv() => match msg {
                    Some(Out::Text(t)) => if sink.send(Message::Text(t.into())).await.is_err() { break },
                    Some(Out::Close(code, why)) => {
                        let _ = sink.send(Message::Close(Some(CloseFrame { code, reason: why.into() }))).await;
                        break;
                    }
                    None => break,
                },
                _ = ping.tick() => if sink.send(Message::Ping(Vec::new().into())).await.is_err() { break },
            }
        }
    });
    while let Some(Ok(msg)) = stream.next().await {
        match msg {
            Message::Text(t) => {
                if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) {
                    let _ = tx.send(Ev::FromClient { conn, msg: v });
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
    writer.abort();
    let _ = tx.send(Ev::Closed { conn });
}

// ---- the relay socket -------------------------------------------------------------------

async fn relay_accept(listener: UnixListener, tx: Tx, token: String) {
    while let Ok((stream, _)) = listener.accept().await {
        let (tx, token) = (tx.clone(), token.clone());
        tokio::spawn(async move {
            let (read, write) = stream.into_split();
            let write = Arc::new(tokio::sync::Mutex::new(write));
            let mut lines = BufReader::new(read).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(req) = serde_json::from_str::<Value>(&line) else { continue };
                if !same_secret(str_of(&req, "token").unwrap_or(""), &token) {
                    log!("relay: dropped a connection with a bad token");
                    return;
                }
                let req_id = req.get("reqId").cloned().unwrap_or(Value::Null);
                let (reply_tx, reply_rx) = oneshot::channel();
                let _ = tx.send(Ev::Relay { req, reply: reply_tx });
                let write = write.clone();
                tokio::spawn(async move {
                    let mut answer = reply_rx.await.unwrap_or_else(|_| json!({ "ok": false, "error": "The host stopped." }));
                    answer["reqId"] = req_id;
                    let _ = write.lock().await.write_all((answer.to_string() + "\n").as_bytes()).await;
                });
            }
        });
    }
}

// ---- the loop -----------------------------------------------------------------------------

impl Hub {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<Ev>) {
        while let Some(ev) = rx.recv().await {
            match ev {
                Ev::Connected { conn, tx } => self.connected(conn, tx),
                Ev::FromClient { conn, msg } => {
                    if self.client.as_ref().map(|c| c.0) == Some(conn) {
                        self.from_client(msg);
                    }
                }
                Ev::Closed { conn } => {
                    if self.client.as_ref().map(|c| c.0) == Some(conn) {
                        self.client = None;
                        self.client_gone_at = now_ms();
                        // Nobody can answer the calls in flight now.
                        for (_, p) in self.ops.drain() {
                            let _ = p.reply.send(json!({ "ok": false, "error": "Lizard Bot disconnected during the call. Check with a read before you repeat an action; it may have happened." }));
                        }
                        log!("client {conn} gone");
                    }
                }
                Ev::Claude { id, gen, line } => self.claude_line(&id, gen, line),
                Ev::Stderr { id, gen, text } => {
                    if let Some(s) = self.sessions.get_mut(&id).filter(|s| s.gen == gen) {
                        s.stderr.push_str(&text);
                        if s.stderr.len() > 4000 {
                            let cut = s.stderr.len() - 4000;
                            let cut = (cut..s.stderr.len()).find(|i| s.stderr.is_char_boundary(*i)).unwrap_or(0);
                            s.stderr.drain(..cut);
                        }
                    }
                }
                Ev::Exit { id, gen, code } => self.claude_exit(&id, gen, code),
                Ev::Relay { req, reply } => self.relay_call(req, reply),
                Ev::OpTimeout { bid } => {
                    if let Some(p) = self.ops.remove(&bid) {
                        let _ = p.reply.send(json!({ "ok": false, "error": "Lizard Bot did not answer in time. Check with a read before you repeat an action; it may have happened." }));
                    }
                }
                Ev::Send(msg) => self.send(msg),
                Ev::AuthOutput(text) => self.auth_output(text),
                Ev::AuthExit(code) => self.auth_exit(code),
                Ev::ModelsDone(models) => {
                    self.models_running = false;
                    if let Some(m) = models {
                        self.models = Some(m.clone());
                        self.send(m);
                    }
                }
                Ev::Tick => self.tick(),
            }
        }
    }

    fn send(&mut self, msg: Value) {
        if let Some((_, tx)) = &self.client {
            let _ = tx.send(Out::Text(msg.to_string()));
        }
    }

    /// Sends a chat's frame and keeps it for a client that connects mid-turn.
    fn send_chat(&mut self, id: &str, msg: Value) {
        let text = msg.to_string();
        if let Some(s) = self.sessions.get_mut(id) {
            s.journal.push(text.clone());
        }
        if let Some((_, tx)) = &self.client {
            let _ = tx.send(Out::Text(text));
        }
    }

    fn connected(&mut self, conn: u64, tx: mpsc::UnboundedSender<Out>) {
        if let Some((old, old_tx)) = self.client.take() {
            log!("client {old} taken over by {conn}");
            let _ = old_tx.send(Out::Close(4009, "Lizard Bot opened on another Mac".into()));
        }
        self.client = Some((conn, tx));
        self.last_activity = now_ms();
        log!("client {conn} connected");
    }

    fn from_client(&mut self, msg: Value) {
        let kind = str_of(&msg, "type").unwrap_or("").to_owned();
        let id = string_of(&msg, "id").unwrap_or_else(|| "default".into());
        if !matches!(kind.as_str(), "cloudPing" | "cloudStats") {
            self.last_activity = now_ms();
        }
        match kind.as_str() {
            "cloudPing" => self.send(json!({ "type": "cloudPong", "at": now_ms() })),
            "cloudHello" => {
                let chats: serde_json::Map<String, Value> = self.sessions.values().map(|s| (s.id.clone(), json!({
                    "running": s.running, "waiting": !s.perm_pending.is_empty(), "lastResultAt": s.last_result_at, "failed": s.failed,
                }))).collect();
                let cfg = self.config();
                self.send(json!({ "type": "cloudHello", "bridgeVersion": PROTOCOL, "build": BUILD,
                    "sandboxId": cfg.get("sandboxId"), "idleMinutes": self.idle_minutes(), "chats": chats, "now": now_ms() }));
            }
            "cloudConfig" => {
                if let Some(m) = msg.get("idleMinutes").and_then(Value::as_u64).filter(|m| *m <= 24 * 60) {
                    let mut cfg = self.config();
                    cfg["idleMinutes"] = json!(m);
                    let _ = write_private(&self.opts.state.join("config.json"), cfg.to_string().as_bytes());
                }
            }
            "cloudPauseNow" => {
                if let Some((_, tx)) = &self.client {
                    let _ = tx.send(Out::Close(1000, "Pausing".into()));
                }
                self.pause("asked by the user");
            }
            "runtimeAttach" => self.attach(),
            "start" => self.start(&id, &msg),
            "prompt" => self.prompt(&id, &msg),
            "interrupt" => {
                if self.sessions.contains_key(&id) {
                    self.send(json!({ "type": "interrupted", "id": id }));
                    self.respawn(&id, None, None, None);
                }
            }
            "restartSession" => {
                if self.sessions.contains_key(&id) {
                    self.send(json!({ "type": "interrupted", "id": id }));
                    self.respawn(&id, Some(string_of(&msg, "model")), Some(string_of(&msg, "effort")), string_of(&msg, "permissionMode"));
                }
            }
            "stop" => self.kill(&id),
            "close" => {
                self.kill(&id);
                self.sessions.remove(&id);
                let _ = std::fs::remove_file(self.mcp_config_path(&id));
            }
            "permissionResult" => self.permission_result(&id, &msg),
            "browserResult" => {
                if let Some(bid) = msg.get("bid").and_then(Value::as_u64) {
                    if let Some(p) = self.ops.remove(&bid) {
                        let ok = msg.get("ok").and_then(Value::as_bool) != Some(false);
                        let _ = p.reply.send(obj(vec![("ok", json!(ok)), ("data", msg.get("data").cloned().unwrap_or(Value::Null)),
                            ("error", msg.get("error").cloned().unwrap_or(Value::Null))]));
                    }
                }
            }
            "loadTranscript" => self.load_transcript(&id, &msg),
            "refreshModels" => self.refresh_models(string_of(&msg, "cwd")),
            "authLogin" => self.auth_login(&id),
            "authCode" => {
                if let Some(auth) = &self.auth {
                    let _ = auth.stdin.send(format!("{}\n", str_of(&msg, "code").unwrap_or("").trim()));
                } else {
                    self.send(json!({ "type": "authDone", "id": id, "ok": false, "message": "No sign-in is in progress." }));
                }
            }
            "authCancel" => {
                if let Some(kill) = self.auth.take().and_then(|a| a.kill) {
                    let _ = kill.send(());
                }
            }
            "cloudListDirs" => {
                let req = msg.get("reqId").cloned();
                self.send(json!({ "type": "cloudDirs", "reqId": req, "root": "/workspace", "dirs": list_dirs() }));
            }
            "cloudMkdir" => {
                let req = msg.get("reqId").cloned();
                let reply = make_dir(str_of(&msg, "name").unwrap_or(""));
                let mut out = json!({ "type": "cloudDone", "reqId": req });
                merge(&mut out, reply);
                self.send(out);
            }
            "cloudClone" => {
                let (tx, req, url) = (self.tx.clone(), msg.get("reqId").cloned(), string_of(&msg, "url").unwrap_or_default());
                tokio::spawn(async move {
                    let mut out = json!({ "type": "cloudDone", "reqId": req });
                    merge(&mut out, clone_repo(&url).await);
                    let _ = tx.send(Ev::Send(out));
                });
            }
            _ => {}
        }
    }

    /// What a (re)connecting app needs: the chats that live here, then each running turn so far.
    fn attach(&mut self) {
        let sessions: Vec<Value> = self.sessions.values().map(|s| json!({
            "id": s.id, "agent": "claude",
            "spec": { "cwd": s.cwd, "model": s.model, "effort": s.effort, "permissionMode": s.mode },
            "started": s.started, "running": s.running, "submitted": s.running, "sessionId": s.session_id,
            "turnIds": [], "turnStartedAt": s.turn_started_at, "failed": s.failed,
        })).collect();
        self.send(json!({ "type": "daemonSnapshot", "sessions": sessions }));
        let claude_ok = which("claude").is_some();
        self.send(json!({ "type": "ready", "version": PROTOCOL, "build": BUILD, "home": home(), "ok": claude_ok, "user": std::env::var("USER").ok() }));
        if let Some(m) = self.models.clone() {
            self.send(m);
        }
        let replay: Vec<String> = self.sessions.values()
            .filter(|s| s.running || !s.perm_pending.is_empty())
            .flat_map(|s| s.journal.clone()).collect();
        if let Some((_, tx)) = &self.client {
            for text in replay {
                let _ = tx.send(Out::Text(text));
            }
        }
        self.send(json!({ "type": "daemonRestoreDone" }));
    }

    // ---- claude ---------------------------------------------------------------------------

    fn start(&mut self, id: &str, msg: &Value) {
        let cwd = string_of(msg, "cwd").unwrap_or_default();
        if let Some(s) = self.sessions.get(id) {
            // The app asked again for a chat that is mid-turn: keep the turn.
            let resume = string_of(msg, "resume");
            if s.stdin.is_some() && s.running && s.cwd == cwd && (resume.is_none() || resume == s.session_id) {
                let m = json!({ "type": "started", "id": id, "cwd": s.cwd, "model": s.model, "effort": s.effort, "permissionMode": s.mode });
                self.send(m);
                return;
            }
        }
        if cwd.is_empty() || !Path::new(&cwd).is_dir() {
            self.send(json!({ "type": "needsFolder", "id": id, "message": "Choose a folder in the cloud to start the chat." }));
            return;
        }
        let mode = string_of(msg, "permissionMode").unwrap_or_else(|| "default".into());
        if !["default", "acceptEdits", "auto", "bypassPermissions", "dontAsk", "plan"].contains(&mode.as_str()) {
            self.send(json!({ "type": "error", "id": id, "code": "INVALID_PERMISSION_MODE", "message": "This permission setting is not supported by Claude Code." }));
            return;
        }
        self.kill(id);
        let s = Session {
            id: id.to_owned(), cwd, model: string_of(msg, "model"), effort: string_of(msg, "effort"), mode,
            session_id: string_of(msg, "resume"), gen: 0, stdin: None, kill: None, started: false, running: false,
            failed: false, saw_init: false, resumed: false, pending_prompt: None, perm_pending: HashMap::new(),
            journal: Vec::new(), turn_started_at: 0, last_result_at: 0, stderr: String::new(),
        };
        self.sessions.insert(id.to_owned(), s);
        self.spawn(id);
    }

    /// Kill and start again with the same session (Stop, a model or mode switch).
    fn respawn(&mut self, id: &str, model: Option<Option<String>>, effort: Option<Option<String>>, mode: Option<String>) {
        self.kill(id);
        if let Some(s) = self.sessions.get_mut(id) {
            if let Some(m) = model { s.model = m; }
            if let Some(e) = effort { s.effort = e; }
            if let Some(m) = mode { s.mode = m; }
            s.running = false;
            s.perm_pending.clear();
        }
        self.spawn(id);
    }

    fn kill(&mut self, id: &str) {
        if let Some(s) = self.sessions.get_mut(id) {
            s.gen = 0; // late output from the old process is ignored
            s.stdin = None;
            if let Some(k) = s.kill.take() {
                let _ = k.send(());
            }
            s.started = false;
        }
    }

    fn mcp_config_path(&self, id: &str) -> PathBuf {
        let safe: String = id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
        self.opts.state.join(format!("mcp-{safe}.json"))
    }

    fn spawn(&mut self, id: &str) {
        let gen = self.next_gen;
        self.next_gen += 1;
        let mcp_path = self.mcp_config_path(id);
        let exe = self.exe.to_string_lossy().into_owned();
        let server = |toolset: &str| json!({
            "command": exe,
            "args": ["mcp", "--toolset", toolset, "--session", id, "--socket", self.relay_socket],
            "env": { "LIZARD_BOT_RELAY_TOKEN": self.relay_token },
        });
        // The relay token rides in this file, so it is owner-only and never on argv.
        let config = json!({ "mcpServers": { "mac": server("mac"), "browser": server("browser") } });
        if let Err(e) = write_private(&mcp_path, config.to_string().as_bytes()) {
            log!("mcp config for {id}: {e}");
        }
        let Some(s) = self.sessions.get_mut(id) else { return };
        let mut args: Vec<String> = ["-p", "--input-format", "stream-json", "--output-format", "stream-json",
            "--include-partial-messages", "--verbose", "--permission-prompt-tool", "stdio"].iter().map(|a| a.to_string()).collect();
        args.extend(["--permission-mode".into(), s.mode.clone()]);
        if let Some(m) = s.model.as_ref().filter(|m| m.as_str() != "default") { args.extend(["--model".into(), m.clone()]); }
        if let Some(e) = &s.effort { args.extend(["--effort".into(), e.clone()]); }
        if let Some(r) = &s.session_id { args.extend(["--resume".into(), r.clone()]); }
        args.extend(["--mcp-config".into(), mcp_path.to_string_lossy().into_owned()]);
        args.extend(["--append-system-prompt".into(), HINT.into()]);

        let mut cmd = Command::new("claude");
        cmd.args(&args).current_dir(&s.cwd).env("IS_SANDBOX", "1")
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        let mut child: Child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let msg = json!({ "type": "error", "id": id, "message": format!("Could not start Claude Code: {e}") });
                self.send(msg);
                return;
            }
        };
        s.gen = gen;
        s.saw_init = false;
        s.started = true;
        s.stderr.clear();
        s.resumed = s.session_id.is_some();
        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let (kill_tx, kill_rx) = oneshot::channel::<()>();
        s.stdin = Some(stdin_tx);
        s.kill = Some(kill_tx);
        let started = json!({ "type": "started", "id": id, "pid": child.id(), "cwd": s.cwd, "model": s.model, "effort": s.effort, "permissionMode": s.mode });
        log!("claude {} for {id} in {} (gen {gen})", args.join(" ").chars().take(300).collect::<String>(), s.cwd);

        let mut stdin = child.stdin.take().unwrap();
        tokio::spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.write_all(b"\n").await.is_err() {
                    break;
                }
                let _ = stdin.flush().await;
            }
        });
        let (tx, sid) = (self.tx.clone(), id.to_owned());
        let stdout = child.stdout.take().unwrap();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    let _ = tx.send(Ev::Claude { id: sid.clone(), gen, line: v });
                }
            }
        });
        let (tx, sid) = (self.tx.clone(), id.to_owned());
        let mut stderr = child.stderr.take().unwrap();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 4096];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 { break; }
                let _ = tx.send(Ev::Stderr { id: sid.clone(), gen, text: String::from_utf8_lossy(&buf[..n]).into_owned() });
            }
        });
        let (tx, sid) = (self.tx.clone(), id.to_owned());
        tokio::spawn(async move {
            let code = tokio::select! {
                status = child.wait() => status.ok().and_then(|s| s.code()),
                _ = kill_rx => { let _ = child.kill().await; return; }
            };
            let _ = tx.send(Ev::Exit { id: sid, gen, code });
        });
        self.send(started);
    }

    fn write_child(&mut self, id: &str, line: Value) -> bool {
        match self.sessions.get(id).and_then(|s| s.stdin.clone()) {
            Some(tx) => tx.send(line.to_string()).is_ok(),
            None => false,
        }
    }

    fn prompt(&mut self, id: &str, msg: &Value) {
        let mut content = Vec::new();
        // Images first, then the text, as Anthropic recommends.
        for im in msg.get("images").and_then(Value::as_array).cloned().unwrap_or_default() {
            if let Some(data) = str_of(&im, "data").filter(|d| !d.is_empty()) {
                content.push(json!({ "type": "image", "source": { "type": "base64",
                    "media_type": str_of(&im, "mediaType").unwrap_or("image/png"), "data": data } }));
            }
        }
        let text = str_of(msg, "text").unwrap_or("");
        if !text.trim().is_empty() || content.is_empty() {
            content.push(json!({ "type": "text", "text": text }));
        }
        let line = json!({ "type": "user", "message": { "role": "user", "content": content } });
        let Some(s) = self.sessions.get_mut(id) else {
            self.send(json!({ "type": "error", "id": id, "message": "No active Claude session. Start one first." }));
            return;
        };
        if s.stdin.is_none() {
            self.send(json!({ "type": "error", "id": id, "message": "No active Claude session. Start one first." }));
            return;
        }
        if !s.running {
            s.journal.clear();
            s.turn_started_at = now_ms();
        }
        // Kept until claude proves it read it, so a dead --resume can hand it to a fresh session.
        if !s.saw_init {
            s.pending_prompt = Some(line.clone());
        }
        s.running = true;
        s.failed = false;
        self.write_child(id, line);
    }

    fn claude_line(&mut self, id: &str, gen: u64, line: Value) {
        let Some(s) = self.sessions.get_mut(id) else { return };
        if s.gen != gen || gen == 0 {
            return;
        }
        let kind = str_of(&line, "type").unwrap_or("");
        match kind {
            "control_request" => {
                let req_id = line.get("request_id").cloned().unwrap_or(Value::Null);
                let req = line.get("request").cloned().unwrap_or(Value::Null);
                if str_of(&req, "subtype") == Some("can_use_tool") {
                    let rid = req_id.as_str().unwrap_or("").to_owned();
                    s.perm_pending.insert(rid.clone(), req.get("input").cloned().unwrap_or(json!({})));
                    let ask = json!({ "type": "permission", "id": id, "requestId": rid,
                        "toolName": req.get("tool_name"), "input": req.get("input").cloned().unwrap_or(json!({})),
                        "suggestions": req.get("permission_suggestions"), "description": req.get("description"),
                        "toolUseId": req.get("tool_use_id") });
                    self.send_chat(id, ask);
                } else {
                    // A control request this host does not do: refuse it so claude never waits on it.
                    let refuse = json!({ "type": "control_response", "response": { "subtype": "error", "request_id": req_id,
                        "error": format!("unsupported control request: {}", str_of(&req, "subtype").unwrap_or("?")) } });
                    self.write_child(id, refuse);
                }
            }
            "control_response" => {}
            "control_cancel_request" => {
                let rid = str_of(&line, "request_id").unwrap_or("").to_owned();
                s.perm_pending.remove(&rid);
                self.send_chat(id, json!({ "type": "permissionCancel", "id": id, "requestId": rid }));
            }
            _ => {
                if kind == "system" && str_of(&line, "subtype") == Some("init") {
                    if let Some(sid) = string_of(&line, "session_id") {
                        s.session_id = Some(sid);
                    }
                    s.saw_init = true;
                    s.pending_prompt = None;
                }
                if kind == "result" {
                    s.running = false;
                    s.failed = line.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                    s.last_result_at = now_ms();
                    s.perm_pending.clear();
                    self.last_activity = now_ms();
                }
                let data = if kind == "user" && line.get("message").is_some() {
                    let mut l = line.clone();
                    l["message"] = transcript::drop_result_images(l["message"].take());
                    l
                } else {
                    line
                };
                self.send_chat(id, json!({ "type": "event", "id": id, "data": data }));
            }
        }
    }

    fn claude_exit(&mut self, id: &str, gen: u64, code: Option<i32>) {
        let Some(s) = self.sessions.get_mut(id) else { return };
        if s.gen != gen {
            return;
        }
        s.gen = 0;
        s.stdin = None;
        s.kill = None;
        s.started = false;
        let was_running = s.running;
        s.running = false;
        s.perm_pending.clear();
        // A --resume onto a session claude can no longer read dies before `init`: start a
        // fresh session and give it the prompt the dead one never read.
        if s.resumed && !s.saw_init && s.stderr.contains("No conversation found with session ID") {
            log!("resume failed for {id}; starting a fresh session");
            let pending = s.pending_prompt.take();
            s.session_id = None;
            self.spawn(id);
            if let Some(p) = pending {
                if let Some(s) = self.sessions.get_mut(id) { s.running = true; s.pending_prompt = Some(p.clone()); }
                self.write_child(id, p);
            }
            return;
        }
        let stderr = s.stderr.trim().to_owned();
        s.failed = was_running;
        log!("claude for {id} exited with {code:?}: {}", stderr.chars().take(300).collect::<String>());
        if !stderr.is_empty() {
            self.send_chat(id, json!({ "type": "error", "id": id, "message": stderr }));
        }
        self.send_chat(id, json!({ "type": "exit", "id": id, "code": code.unwrap_or(-1) }));
    }

    fn permission_result(&mut self, id: &str, msg: &Value) {
        let Some(s) = self.sessions.get_mut(id) else { return };
        let rid = str_of(msg, "requestId").unwrap_or("").to_owned();
        // The input claude sent, not the app's copy: a big Write must go back whole.
        let input = s.perm_pending.remove(&rid).unwrap_or(json!({}));
        let response = if str_of(msg, "behavior") == Some("allow") {
            let mut updated = input;
            if let (Some(base), Some(extra)) = (updated.as_object_mut(), msg.get("updatedInput").and_then(Value::as_object)) {
                for (k, v) in extra { base.insert(k.clone(), v.clone()); }
            }
            let mut r = json!({ "behavior": "allow", "updatedInput": updated });
            if let Some(p) = msg.get("updatedPermissions").filter(|p| p.as_array().map(|a| !a.is_empty()).unwrap_or(false)) {
                r["updatedPermissions"] = p.clone();
            }
            r
        } else {
            let mut r = json!({ "behavior": "deny", "message": str_of(msg, "message").unwrap_or("The user denied this tool use.") });
            if msg.get("interrupt").and_then(Value::as_bool) == Some(true) { r["interrupt"] = json!(true); }
            r
        };
        let line = json!({ "type": "control_response", "response": { "subtype": "success", "request_id": rid, "response": response } });
        self.write_child(id, line);
    }

    // ---- the Mac's ops ----------------------------------------------------------------

    fn relay_call(&mut self, req: Value, reply: oneshot::Sender<Value>) {
        let op = string_of(&req, "op").unwrap_or_default();
        let args = req.get("args").cloned().unwrap_or(json!({}));
        if self.client.is_none() {
            let _ = reply.send(json!({ "ok": false, "error": "Lizard Bot is not connected right now (the Mac may be asleep or the app closed). Continue with work that does not need the Mac or its browser, and say what you could not do." }));
            return;
        }
        let bid = self.next_bid;
        self.next_bid += 1;
        self.ops.insert(bid, Pending { reply });
        self.last_activity = now_ms();
        let frame = json!({ "type": "browser", "bid": bid, "op": op, "args": args, "session": req.get("session") });
        self.send(frame);
        let (tx, wait) = (self.tx.clone(), op_timeout_ms(&op, &args));
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            let _ = tx.send(Ev::OpTimeout { bid });
        });
    }

    // ---- history, models, sign-in -------------------------------------------------------

    fn load_transcript(&mut self, id: &str, msg: &Value) {
        let (tx, id) = (self.tx.clone(), id.to_owned());
        let req = msg.get("requestId").cloned().unwrap_or(Value::Null);
        let session = string_of(msg, "sessionId").unwrap_or_default();
        let cwd = string_of(msg, "cwd");
        tokio::task::spawn_blocking(move || {
            let Some(path) = transcript::find(&session, cwd.as_deref()) else {
                let _ = tx.send(Ev::Send(json!({ "type": "transcript", "id": id, "requestId": req, "events": [], "done": true, "missing": true })));
                return;
            };
            match transcript::read_batches(&path, 700_000) {
                Ok(batches) => {
                    let n = batches.len();
                    for (i, events) in batches.into_iter().enumerate() {
                        let _ = tx.send(Ev::Send(json!({ "type": "transcript", "id": id, "requestId": req, "events": events, "done": i + 1 == n })));
                    }
                }
                Err(e) => {
                    log!("transcript {}: {e}", path.display());
                    let _ = tx.send(Ev::Send(json!({ "type": "transcript", "id": id, "requestId": req, "events": [], "done": true, "error": e.to_string() })));
                }
            }
        });
    }

    /// Claude's own model picker, from an `initialize` request to a throwaway process.
    fn refresh_models(&mut self, cwd: Option<String>) {
        if let Some(m) = self.models.clone() {
            self.send(m);
            return;
        }
        if self.models_running {
            return;
        }
        self.models_running = true;
        let tx = self.tx.clone();
        let cwd = cwd.filter(|c| Path::new(c).is_dir()).unwrap_or_else(|| "/".into());
        tokio::spawn(async move {
            let result = tokio::time::timeout(Duration::from_secs(35), probe_models(cwd)).await.ok().flatten();
            let _ = tx.send(Ev::ModelsDone(result));
        });
    }

    fn auth_login(&mut self, id: &str) {
        if let Some(kill) = self.auth.take().and_then(|a| a.kill) {
            let _ = kill.send(());
        }
        let mut cmd = Command::new("claude");
        cmd.args(["auth", "login", "--claudeai"]).current_dir(home()).env("IS_SANDBOX", "1")
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                self.send(json!({ "type": "authDone", "id": id, "ok": false, "message": format!("Failed to start login: {e}") }));
                return;
            }
        };
        self.auth_buf.clear();
        self.auth_url_sent = false;
        self.auth_rejected = None;
        let (kill_tx, kill_rx) = oneshot::channel::<()>();
        let (in_tx, mut in_rx) = mpsc::unbounded_channel::<String>();
        self.auth = Some(Auth { id: id.to_owned(), kill: Some(kill_tx), stdin: in_tx });
        let mut stdin = child.stdin.take().unwrap();
        tokio::spawn(async move {
            while let Some(line) = in_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() { break; }
                let _ = stdin.flush().await;
            }
        });
        for stream in [child.stdout.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
                       child.stderr.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>)].into_iter().flatten() {
            let tx = self.tx.clone();
            tokio::spawn(async move {
                let mut stream = stream;
                let mut buf = vec![0u8; 4096];
                while let Ok(n) = stream.read(&mut buf).await {
                    if n == 0 { break; }
                    let _ = tx.send(Ev::AuthOutput(String::from_utf8_lossy(&buf[..n]).into_owned()));
                }
            });
        }
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let code = tokio::select! {
                s = child.wait() => s.ok().and_then(|s| s.code()),
                _ = kill_rx => { let _ = child.kill().await; Some(-9) }
            };
            let _ = tx.send(Ev::AuthExit(code));
        });
    }

    fn auth_output(&mut self, text: String) {
        self.auth_buf.push_str(&text);
        let Some(id) = self.auth.as_ref().map(|a| a.id.clone()) else { return };
        if !self.auth_url_sent {
            if let Some(url) = self.auth_buf.split_whitespace().find(|w| w.starts_with("http") && w.contains("oauth")) {
                self.auth_url_sent = true;
                let url = url.to_owned();
                self.send(json!({ "type": "authUrl", "id": id, "url": url }));
            }
        }
        // A code the CLI can't read gets "Invalid code" and a silent wait: end it and say why.
        if self.auth_rejected.is_none() && self.auth_buf.to_lowercase().contains("invalid code") {
            self.auth_rejected = Some("Invalid code: paste the code the sign-in page shows after you click Authorize.".into());
            if let Some(kill) = self.auth.as_mut().and_then(|a| a.kill.take()) {
                let _ = kill.send(());
            }
        }
    }

    fn auth_exit(&mut self, code: Option<i32>) {
        let Some(Auth { id, .. }) = self.auth.take() else { return };
        let ok = code == Some(0);
        let tail: String = self.auth_buf.trim().chars().rev().take(300).collect::<Vec<_>>().into_iter().rev().collect();
        let message = if ok { String::new() } else { self.auth_rejected.take().unwrap_or(if tail.is_empty() { format!("login exited with code {code:?}") } else { tail }) };
        self.send(json!({ "type": "authDone", "id": id, "ok": ok, "message": message }));
    }

    // ---- the sandbox's life ------------------------------------------------------------------

    fn config(&self) -> Value {
        let v = read_json(&self.opts.state.join("config.json"));
        if v.is_object() { v } else { json!({}) }
    }

    fn idle_minutes(&self) -> u64 {
        self.config().get("idleMinutes").and_then(Value::as_u64).unwrap_or(30)
    }

    /// Pause after the idle time with no client and nothing running; keep a "pause, never
    /// delete" lifetime two hours ahead so a stuck box still stops.
    fn tick(&mut self) {
        let now = now_ms();
        if now.saturating_sub(self.lifetime_at) > 3_600_000 {
            self.lifetime_at = now;
            let cfg = self.config();
            tokio::spawn(async move {
                if let Err(e) = lizard_call(&cfg, "timeout", json!({ "timeoutMs": 7_200_000, "onTimeout": "pause" })).await {
                    log!("lifetime not set: {e}");
                }
            });
        }
        let idle = self.idle_minutes();
        if idle == 0 || self.client.is_some() || self.pausing {
            return;
        }
        if now.saturating_sub(self.last_activity.max(self.client_gone_at)) < idle * 60_000 {
            return;
        }
        // A turn waiting for an answer nobody can give is stopped; its question stays in the chat.
        let stuck: Vec<String> = self.sessions.values().filter(|s| s.running && !s.perm_pending.is_empty()).map(|s| s.id.clone()).collect();
        for id in stuck {
            log!("stopping a turn that waits for an answer: {id}");
            self.respawn(&id, None, None, None);
        }
        if self.sessions.values().any(|s| s.running) {
            return;
        }
        self.pause(&format!("idle for {idle} min"));
    }

    fn pause(&mut self, why: &str) {
        if self.pausing {
            return;
        }
        self.pausing = true;
        log!("pausing the sandbox: {why}");
        let cfg = self.config();
        tokio::spawn(async move {
            if let Err(e) = lizard_call(&cfg, "pause", json!({})).await {
                log!("pause failed: {e}");
            }
        });
    }
}

// ---- helpers ----------------------------------------------------------------------------------

const HINT: &str = "You run in the user's Lizard Bot sandbox, a Linux machine in the cloud; the user talks to you from Lizard Bot, a Mac app. \
The mcp__mac__* tools act on that Mac, not on this sandbox: shell runs zsh there, applescript runs AppleScript or JavaScript for Automation, screenshot / click / drag / scroll / type / key see and drive the screen (click with the pixel coordinates of the last screenshot), open opens URLs, files and apps, apps lists displays, apps and windows, clipboard reads or writes the clipboard, file_get copies a file from the Mac into this sandbox and file_put copies one back. \
The mcp__browser__browser_* tools drive Chrome on the same Mac through AppleScript: tabs, page text, snapshot with @refs, clicks, typing, navigation and screenshots; there are no console or network logs. \
Files and programs on the Mac are not in this sandbox, and the reverse. Prefer shell and applescript when an app can be scripted; use the screen tools for the rest. \
Keys and clicks go to the app in front, which is often Lizard Bot itself: pass app to type, key and click to bring the right app forward first. \
The user may approve or refuse each action on the Mac; a refusal is final for that action. Never run a destructive command on the Mac (deleting files, changing system settings, sending messages or mail) unless the user asked for exactly that. \
When the Mac is not connected those tools fail at once: continue with what you can do here and say what you could not. \
Only /workspace (and ~/.claude, ~/.config, ~/.ssh) survive if this sandbox is replaced; keep projects in /workspace.";

fn merge(target: &mut Value, extra: Value) {
    if let (Some(t), Value::Object(e)) = (target.as_object_mut(), extra) {
        for (k, v) in e { t.insert(k, v); }
    }
}

fn which(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|paths| std::env::split_paths(&paths).map(|p| p.join(name)).find(|p| p.is_file()))
}

fn list_dirs() -> Vec<Value> {
    let mut dirs: Vec<String> = std::fs::read_dir("/workspace").map(|rd| rd.flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.') && n != "lost+found")
        .map(|n| format!("/workspace/{n}")).collect()).unwrap_or_default();
    dirs.sort();
    dirs.into_iter().map(Value::String).collect()
}

fn make_dir(name: &str) -> Value {
    let name = name.trim();
    if name.is_empty() || name.contains('/') || name.starts_with('.') {
        return json!({ "ok": false, "error": "Use a plain folder name." });
    }
    let path = format!("/workspace/{name}");
    match std::fs::create_dir_all(&path) {
        Ok(()) => json!({ "ok": true, "path": path }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

async fn clone_repo(url: &str) -> Value {
    let url = url.trim();
    if !(url.starts_with("https://") || url.starts_with("git@")) {
        return json!({ "ok": false, "error": "Use an https:// or git@ address." });
    }
    let base = url.trim_end_matches('/').rsplit(['/', ':']).next().unwrap_or("repo").trim_end_matches(".git").to_owned();
    let base: String = base.chars().filter(|c| c.is_ascii_alphanumeric() || "-_.".contains(*c)).collect();
    let base = if base.is_empty() || base.starts_with('.') { "repo".to_owned() } else { base };
    let mut path = format!("/workspace/{base}");
    let mut n = 2;
    while Path::new(&path).exists() {
        path = format!("/workspace/{base}-{n}");
        n += 1;
    }
    let out = Command::new("git").args(["clone", "--", url, &path]).env("GIT_TERMINAL_PROMPT", "0").output().await;
    match out {
        Ok(o) if o.status.success() => json!({ "ok": true, "path": path }),
        Ok(o) => json!({ "ok": false, "error": String::from_utf8_lossy(&o.stderr).trim().lines().last().unwrap_or("git clone failed").to_owned() }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

async fn probe_models(cwd: String) -> Option<Value> {
    let mut child = Command::new("claude")
        .args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
               "--no-session-persistence", "--strict-mcp-config", "--mcp-config", r#"{"mcpServers":{}}"#,
               "--settings", r#"{"disableAllHooks":true}"#])
        .current_dir(cwd).env("IS_SANDBOX", "1")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn().ok()?;
    let mut stdin = child.stdin.take()?;
    let req = json!({ "type": "control_request", "request_id": "model-catalog", "request": { "subtype": "initialize" } });
    stdin.write_all((req.to_string() + "\n").as_bytes()).await.ok()?;
    let mut lines = BufReader::new(child.stdout.take()?).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        if str_of(&v, "type") != Some("control_response") || v.pointer("/response/request_id").and_then(Value::as_str) != Some("model-catalog") {
            continue;
        }
        let _ = child.kill().await;
        let rows = v.pointer("/response/response/models").and_then(Value::as_array).cloned().unwrap_or_default();
        let models: Vec<Value> = rows.iter().filter_map(|r| {
            let id = str_of(r, "value")?.trim();
            let label = str_of(r, "displayName")?.trim();
            (!id.is_empty() && !label.is_empty()).then(|| json!({ "id": id, "label": label,
                "resolvedModel": str_of(r, "resolvedModel").unwrap_or(""), "description": str_of(r, "description").unwrap_or("") }))
        }).collect();
        if models.is_empty() {
            return None;
        }
        let default = if models.iter().any(|m| m["id"] == "default") { json!("default") } else { models[0]["id"].clone() };
        return Some(json!({ "type": "models", "agent": "claude", "models": models, "defaultModel": default }));
    }
    None
}

/// The sandbox's own Lizard key (created with withSessionKey): it may pause the sandbox and
/// set its lifetime. Without one the app handles both.
async fn lizard_call(cfg: &Value, action: &str, body: Value) -> Result<()> {
    let sandbox = str_of(cfg, "sandboxId").filter(|s| !s.is_empty()).context("no sandbox id")?.to_owned();
    let api = str_of(cfg, "api").filter(|a| a.starts_with("https://")).unwrap_or("https://lizard.build").trim_end_matches('/').to_owned();
    let key = read_json(&home().join(".lizard").join("config.json")).pointer("/credentials/accessToken")
        .and_then(Value::as_str).filter(|k| !k.is_empty()).context("no sandbox session key")?.to_owned();
    let out = Command::new("curl")
        .args(["-fsS", "-m", "30", "-X", "POST", "-H", "Content-Type: application/json", "-H", "@-",
               "--data", &body.to_string(), &format!("{api}/api/sandboxes/{sandbox}/{action}")])
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .spawn()
        .and_then(|mut c| {
            // The key goes in on stdin as a header line, never on the command line.
            let mut stdin = c.stdin.take().unwrap();
            let header = format!("Authorization: Bearer {key}\n");
            tokio::spawn(async move { let _ = stdin.write_all(header.as_bytes()).await; });
            Ok(c)
        })?
        .wait_with_output().await?;
    if !out.status.success() {
        anyhow::bail!("{action}: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(())
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        use std::io::Read;
        let _ = f.read_exact(&mut buf);
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

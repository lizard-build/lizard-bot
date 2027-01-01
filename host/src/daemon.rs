//! `lizard-bot-host serve`: the daemon in the Lizard Crew sandbox.
//!
//! WebSocket clients share chats over `/bot?k=<key>`. Claude uses stream-json, Codex
//! uses app-server, and Gemini and Grok use ACP. One loop task owns the state, so nothing
//! here needs a lock: the WebSocket, the children's output, the MCP relay and the timers only
//! send it messages.

use crate::mcp::op_timeout_ms;
use crate::warm::{self, Spec};
use crate::wire::{self, Frame, Outbox, Pack};
use crate::{acp, transcript};
use crate::util::{home, now_ms, obj, read_json, same_secret, str_of, string_of, write_private};
use crate::log;

/// Turns running now, for /health: the apps' setup script leaves a busy host as it is instead of
/// replacing it with a newer release, which would stop those turns (it updates on a later connect).
static BUSY: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
use anyhow::{Context, Result};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};

/// The bots' turns: a child of this file, so it works on the Hub's chats (docs/bots.md).
#[path = "bots/hub.rs"]
mod bots_hub;
use bots_hub::{BotEv, Bots};

/// The protocol this host speaks; the app shows a banner below 47 (the Mac tools).
pub const PROTOCOL: u64 = 100;
/// Apps connected at once (Macs and phones); one more makes the quietest leave.
const MAX_CLIENTS: usize = 6;
pub const BUILD: &str = match option_env!("LIZARD_BOT_VERSION") { Some(v) => v, None => "dev" };

pub struct Options {
    pub port: u16,
    pub state: PathBuf,
}

// ---- events into the loop -------------------------------------------------------------

enum Ev {
    /// `kind`: the app that connected, from the URL's `client` ("mac", or "phone" for the web app).
    Connected { conn: u64, out: Arc<Outbox>, files: mpsc::Sender<String>, kind: String },
    FromClient { conn: u64, msg: Value },
    Closed { conn: u64 },
    Claude { id: String, gen: u64, line: Value },
    Stderr { id: String, gen: u64, text: String },
    Exit { id: String, gen: u64, code: Option<i32> },
    /// A claude we killed has exited (a rewind waits for this before it cuts the file).
    Killed { id: String, gen: u64 },
    /// The session file was cut back for a rewind: resume it, or start fresh when nothing is left.
    RewindCut { id: String, resume: bool },
    Relay { req: Value, reply: oneshot::Sender<Value> },
    OpTimeout { bid: u64 },
    /// A finished background job's message: for the app that asked (history, folders, files), or
    /// for every app when no one asked (models, sign-in).
    Send(Option<u64>, Value),
    /// A frame of a chat's own (a bash run's output): sent and kept for a client that connects.
    Chat(Value),
    /// A frame from the Codex harness (ChatGPT chats); its router keeps the journal.
    Codex(Value),
    AuthOutput(u64, String),
    AuthExit(u64, Option<i32>),
    /// The login could not start (no CLI, a failed install).
    AuthFailed(u64, String),
    ModelsDone(Result<Value, String>),
    /// The user's own models changed (own_models.rs): for every app.
    OwnModels(Value),
    /// A control request we sent claude (Remote Control) got no answer in time.
    CtrlTimeout { id: String, rid: String },
    /// A folder's slash commands, skills and plugins came back from a throwaway claude.
    CommandsDone { cwd: String, found: Option<crate::commands::Commands> },
    /// A Stop, or new settings, that this claude should have taken by now.
    Unsettled { gen: u64, stop: u64 },
    /// What a claude's folder holds now (warm::folder_stamp).
    Stamp { gen: u64, stamp: u64 },
    /// A chat that was in use when the last host ended (live.json).
    Resume(Value),
    /// Time to see to the spare and to the claudes nobody uses.
    Upkeep,
    /// Time to delete the incognito chats that have ended.
    IncognitoOver,
    /// Codex deleted an incognito chat's threads, or could not.
    IncognitoGone(Box<crate::incognito::Chat>, bool),
    /// The push service forgot this subscription (the phone turned notifications off).
    PushGone(String),
    /// Lizard did not pause the sandbox.
    PauseFailed,
    /// The conversations on disk (transcript::past_chats), for the chat list; with `reply`, also
    /// the answer to an app's cloudSessions.
    PastChats { to: Option<u64>, req: Value, list: Vec<Value>, reply: bool },
    /// A newer version of an agent is in (agents.rs).
    AgentCame(String),
    Bots(BotEv),
    Tick,
}

impl Ev {
    /// A line of a running turn: it changes neither what the chat list says (send_book) nor
    /// whether a turn runs. Hundreds come a second, and that work reads every chat.
    fn mid_turn(&self) -> bool {
        let line = match self {
            Ev::Stderr { .. } => return true,
            Ev::Claude { line, .. } => line,
            Ev::Codex(frame) if str_of(frame, "type") == Some("event") => &frame["data"],
            _ => return false,
        };
        match str_of(line, "type") {
            // A message may begin a turn of claude's own (claude_line).
            Some("stream_event") => line.pointer("/event/type").and_then(Value::as_str) != Some("message_start"),
            Some("assistant" | "user") => true,
            // "mode": the chat list has each chat's settings.
            Some("system") => !matches!(str_of(line, "subtype"), Some("init" | "mode")),
            _ => false,
        }
    }
}

type Tx = mpsc::UnboundedSender<Ev>;

// ---- sessions --------------------------------------------------------------------------

struct Session {
    id: String,
    agent: String,
    cwd: String,
    model: Option<String>,
    effort: Option<String>,
    mode: String,
    session_id: Option<String>,
    /// The conversation this chat left for a new one (an edit of its first prompt, a --resume
    /// that failed): claude names the new one at `init`, and the list then swaps them.
    replaces: Option<String>,
    gen: u64,
    /// The live claude's pid: kept away from killShell's reach.
    pid: Option<u32>,
    stdin: Option<mpsc::UnboundedSender<String>>,
    kill: Option<oneshot::Sender<()>>,
    started: bool,
    running: bool,
    failed: bool,
    saw_init: bool,
    resumed: bool,
    /// Prompts written to a claude that has not begun a turn since.
    pending: Vec<Value>,
    /// Prompts to write once a Stop has ended the turn or claude has taken new settings.
    held: Vec<Value>,
    /// The settings requests claude has not answered.
    waits: std::collections::HashSet<String>,
    /// A Stop asked of claude itself: which one, until its `result`.
    stopping: Option<u64>,
    /// Another chat's turn runs on this conversation: this one goes on when that ends.
    blocked: bool,
    /// claude is in a turn, its own (a background job ended, the phone app asked) or a prompt's.
    in_turn: bool,
    /// Background shells and agents run under it, or it set itself a timer: never ended for being idle.
    tasks: bool,
    /// Those that run now (jobs.rs), for an app that opens the chat.
    jobs: crate::jobs::Jobs,
    timers: bool,
    /// It has answered something: it is up.
    up: bool,
    /// Its pid's start time (warm::born), and when the host started it.
    born: Option<u64>,
    spawned_at: u64,
    /// Its prompt went to a second process, the first having ended before it took it.
    retried: bool,
    /// The name its Mac and browser tools call the relay by (a spare gets its chat later).
    relay: String,
    used_at: u64,
    /// The sign-in and the folder (warm.rs) as this claude read them.
    sign_in: u64,
    stamp: u64,
    /// The session file's length when the last prompt was written.
    file_len: Option<u64>,
    /// No app has asked for this chat yet: the spare, or one brought back after a restart.
    hidden: bool,
    /// What waits for the user: the tool and its input.
    perm_pending: HashMap<String, (String, Value)>,
    /// Control requests we sent claude, by request id: Remote Control on or off, and its name.
    ctrl_pending: HashMap<String, (bool, Option<String>)>,
    /// Remote Control was on: turned on again in the next process (a Stop or a model switch).
    rc_on: Option<Option<String>>,
    /// That re-arm waits for the new process's `init`: its control channel answers only then.
    rc_rearm: bool,
    /// The chat has a conversation (resumed or prompted): the panel shows its history.
    submitted: bool,
    /// The chat's frames since its last prompt (and its start), replayed to a client that
    /// connects later, as Lizard Studio's router does.
    journal: Vec<Frame>,
    /// The block of a message that streams now (wire.rs): its deltas grow into one frame.
    block: Option<Arc<wire::Block>>,
    /// Where the message streaming now has its token frames in `journal` (compact_message).
    stream_frames: Vec<usize>,
    turn_started_at: u64,
    last_result_at: u64,
    stderr: String,
    /// The first prompt's words: the chat's title in other apps' history (cloudSessions).
    title: Option<String>,
    /// When this chat took its conversation (start): of two chats on one conversation, the
    /// later is the one every app opens it under (chatList's `tab`).
    took_at: u64,
    /// The last prompts' promptIds, newest last: an app whose connection dropped as it sent one
    /// looks here (attach) to tell a prompt the host got from one it must send again.
    prompt_ids: Vec<String>,
}

/// The spare claude's place in `sessions`.
const SPARE: &str = "spare";
/// How long a spare waits for a chat, and how long after the last use there is one at all.
const SPARE_MS: u64 = 20 * 60_000;
/// A Stop that claude has not carried out by now ends its process instead.
const STOP_MS: u64 = 1500;
/// Settings: longer, a claude still starting answers when it is up.
const SETTINGS_MS: u64 = 30_000;
/// How long after the last activity a chat's background work, or a time it waits for, keeps the
/// computer up.
const BACKGROUND_MS: u64 = 4 * 3_600_000;
/// How long it stays up after a routine it woke for, with no app open.
const ALONE_MS: u64 = 2 * 60_000;
/// How long a pause may take.
const PAUSE_MS: u64 = 120_000;
/// What an app sends only because its user did something (Client::sleeps).
const USER_FRAMES: &[&str] = &["clientActive", "prompt", "interrupt", "restartSession", "chatWake", "bashExec", "permissionResult", "authLogin", "authCode", "acpKey", "rewind"];

impl Session {
    fn new(id: &str, agent: &str, cwd: String, spec: Spec, session_id: Option<String>) -> Session {
        Session {
            id: id.to_owned(), agent: agent.to_owned(), cwd, model: spec.model, effort: spec.effort, mode: spec.mode,
            submitted: session_id.is_some(), session_id, replaces: None, gen: 0, pid: None, stdin: None, kill: None, started: false,
            running: false, failed: false, saw_init: false, resumed: false, pending: Vec::new(), held: Vec::new(), waits: Default::default(),
            stopping: None, blocked: false, in_turn: false, tasks: false, jobs: Default::default(), timers: false, up: false, born: None, spawned_at: 0, retried: false, relay: String::new(), used_at: now_ms(),
            sign_in: 0, stamp: 0, file_len: None, hidden: false, perm_pending: HashMap::new(), ctrl_pending: HashMap::new(),
            rc_on: None, rc_rearm: false, journal: Vec::new(), block: None, stream_frames: Vec::new(), turn_started_at: 0, last_result_at: 0,
            stderr: String::new(), title: None, took_at: now_ms(), prompt_ids: Vec::new(),
        }
    }

    fn spec(&self) -> Spec {
        Spec { model: self.model.clone(), effort: self.effort.clone(), mode: self.mode.clone() }
    }

    fn set_spec(&mut self, spec: Spec) {
        (self.model, self.effort, self.mode) = (spec.model, spec.effort, spec.mode);
    }

    /// Something would be lost with its process: a turn, a question, a job, Remote Control.
    fn busy(&self) -> bool {
        self.running || self.in_turn || self.tasks || self.timers || self.stopping.is_some() || !self.waits.is_empty() || !self.held.is_empty()
            || !self.perm_pending.is_empty() || !self.ctrl_pending.is_empty() || self.rc_on.is_some()
    }

    fn started_frame(&self) -> Value {
        json!({ "type": "started", "id": self.id, "cwd": self.cwd, "model": self.model, "effort": self.effort, "permissionMode": self.mode })
    }
}

struct Pending {
    reply: oneshot::Sender<Value>,
    /// The app the op went to: its going away ends the call.
    conn: u64,
}

/// One connected app. Several may be connected at once (the Mac app, a phone, another Mac):
/// each sees every chat live; replies go to the app that asked; Mac tools go to a Mac.
struct Client {
    /// What waits to go to it (wire.rs).
    out: Arc<Outbox>,
    /// The pieces of files it reads.
    files: mpsc::Sender<String>,
    /// "mac", or "phone" (the web app, Web/pwa, which has no Mac or Chrome tools).
    kind: String,
    /// The app left the screen (the phone's web app says so): it sleeps soon after.
    hidden: bool,
    /// Its push subscription (pushConfig, pushSubscribe), if notifications are on there.
    endpoint: String,
    /// When it last sent anything: Mac tools go to the Mac used last.
    seen: u64,
    /// It may stay open while the computer sleeps (cloudConfig `sleeps`): it says itself when its
    /// user does something (clientActive), and connects again when they come back.
    sleeps: bool,
    /// When it connected, and the last activity before that.
    since: (u64, u64),
}

/// `claude auth login` or `grok login` while it runs: the chat that asked, a way to stop it, its stdin.
struct Auth {
    gen: u64,
    id: String,
    grok: bool,
    kill: Option<oneshot::Sender<()>>,
    stdin: mpsc::UnboundedSender<String>,
}

struct Hub {
    own_models: crate::own_models::OwnModels,
    bots: Bots,
    opts: Options,
    tx: Tx,
    exe: PathBuf,
    relay_socket: PathBuf,
    relay_token: String,
    clients: std::collections::BTreeMap<u64, Client>,
    /// The app whose frame is being handled: send() answers it alone.
    origin: Option<u64>,
    /// Codex requests (history, prompts) by requestId: the app that asked, for the answer.
    codex_asks: HashMap<String, u64>,
    push: crate::push::Push,
    sessions: HashMap<String, Session>,
    next_gen: u64,
    ops: HashMap<u64, Pending>,
    next_bid: u64,
    models: Option<Value>,
    models_running: bool,
    /// Folders the user opened as a chat this run: the only ones settings files may be written in.
    opened_cwds: std::collections::HashSet<String>,
    /// Each chat's last folder, kept after its claude stops (the settings it may edit).
    cwd_by_id: HashMap<String, String>,
    commands: crate::commands::Cache,
    /// Chats moved in from the user's computer, while their archives arrive.
    uploads: crate::cloud_move::Uploads,
    /// The composer's `!` commands.
    bash: crate::bash::BashRuns,
    /// ChatGPT chats: one `codex app-server` for all of them (codex/), and what to replay of them.
    codex: crate::codex::Codex,
    codex_router: crate::codex::Router,
    /// Claude pids killed moments ago (killShell must not walk through them).
    recent_claudes: crate::shells::RecentPids,
    /// Stops of one background job that claude has not answered yet: the job, and the app that asked.
    job_stops: HashMap<String, (String, String, Option<u64>)>,
    /// A claude handed to another chat (adopt): its generation, and the chat its output is for.
    moved: HashMap<u64, String>,
    /// Folder and settings of the last new chat: the spare's.
    spare_for: Option<(String, Spec)>,
    /// The last host's chats, by conversation, until this one has seen to their processes.
    orphans: HashMap<String, Value>,
    /// live.json as last written.
    live_saved: String,
    live_dirty: bool,
    /// This claude can't take our MCP servers by control request (an old CLI): by --mcp-config.
    mcp_by_flag: bool,
    /// The chats no list shows, and which app each is for (incognito.rs).
    incognito: crate::incognito::Book,
    /// Rewinds waiting for the chat's old claude to exit: its generation, the turn, the prompt.
    rewinds: HashMap<String, (u64, u64, Value, Option<u64>)>,
    /// The bundled lizard skill's folder (--plugin-dir), when it could be written.
    skill_dir: Option<PathBuf>,
    /// The cloud browser's --mcp-config entry, where the sandbox has Camoufox (cloud_browser.rs).
    cloud_browser: Option<Value>,
    /// When each chat's last turn ended, kept across host restarts (chats.json) for cloudHello.
    last_results: serde_json::Map<String, Value>,
    /// When someone last read each chat, on any device (seen.json): a result read on the phone
    /// is not new on the Mac. Same clock as last_results.
    seen: serde_json::Map<String, Value>,
    /// The conversation of each chat with a result (chat-sids.json): an app that lists it under
    /// another id, or as a past chat, still finds its mark, also after a restart here.
    result_sids: serde_json::Map<String, Value>,
    /// Results from before this host kept unread marks (unread-since) are not news.
    unread_since: u64,
    /// The chats' states as the apps have them (tell_states).
    told: HashMap<String, ChatState>,
    /// A ChatGPT chat may have changed since tell_states last looked.
    codex_moved: bool,
    next_ctrl: u64,
    auth: Option<Auth>,
    auth_buf: String,
    auth_url_sent: bool,
    auth_rejected: Option<String>,
    /// The chat list every app shows (chat_book.rs), and the chat holding each conversation as
    /// last sent.
    book: crate::chat_book::Book,
    book_tabs: HashMap<String, String>,
    last_activity: u64,
    client_gone_at: u64,
    lifetime_at: u64,
    /// When it asked Lizard for the pause: not again for PAUSE_MS.
    pause_at: u64,
    /// Not to sleep before this: the last try failed.
    awake_until: u64,
    ticked_at: u64,
}

/// What a chat's dot shows in every app's list.
#[derive(Clone, Default, PartialEq)]
struct ChatState {
    running: bool,
    /// It waits for the user's answer.
    waiting: bool,
    failed: bool,
    turn_started_at: u64,
    result_at: u64,
    session_id: Option<String>,
    codex: bool,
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
    tokio::spawn(relay_accept(listener, tx.clone(), relay_token.clone(), key.clone()));

    let port = opts.port;
    // Session mcp configs a host that died left behind carry its relay token: drop them.
    if let Ok(rd) = std::fs::read_dir(&opts.state) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with("mcp-") && name.ends_with(".json") { let _ = std::fs::remove_file(e.path()); }
        }
    }
    let skill_dir = crate::briefing::install_skill(&opts.state);
    let cloud_browser = crate::cloud_browser::start(&opts.state);
    let uploads_dir = opts.state.join("incoming");
    // Codex chats reach the Mac and the browser through the same relay as claude's.
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("lizard-bot-host"));
    let (codex_tx, mut codex_rx) = mpsc::unbounded_channel::<Value>();
    let codex = crate::codex::Codex::new(crate::codex::Options {
        relay: Some(crate::codex::Relay { exe: exe.clone(), socket: relay_socket.clone(), token: relay_token.clone() }),
        skill_root: skill_dir.as_deref().and_then(std::path::Path::parent).map(std::path::Path::to_path_buf),
        ..Default::default()
    }, codex_tx);
    {
        let tx = tx.clone();
        tokio::spawn(async move {
            while let Some(frame) = codex_rx.recv().await {
                if tx.send(Ev::Codex(frame)).is_err() { break; }
            }
        });
    }
    // Bash runs report through a channel of their own; their frames join their chat's journal.
    let (bash_tx, mut bash_rx) = mpsc::unbounded_channel::<Value>();
    {
        let tx = tx.clone();
        tokio::spawn(async move {
            while let Some(frame) = bash_rx.recv().await {
                if tx.send(Ev::Chat(frame)).is_err() { break; }
            }
        });
    }
    // Before anything looks for past chats: it tells which are not to be found.
    let incognito = crate::incognito::Book::open(&opts.state);
    let mut last_results = read_json(&opts.state.join("chats.json")).as_object().cloned().unwrap_or_default();
    let mut seen = read_json(&opts.state.join("seen.json")).as_object().cloned().unwrap_or_default();
    for c in incognito.chats.iter().filter(|c| c.result_at > 0) {
        last_results.insert(c.id.clone(), json!(c.result_at));
        seen.insert(c.id.clone(), json!(c.seen_at));
    }
    let result_sids = read_json(&opts.state.join("chat-sids.json")).as_object().cloned().unwrap_or_default();
    let since = opts.state.join("unread-since");
    let unread_since = std::fs::read_to_string(&since).ok().and_then(|t| t.trim().parse().ok()).unwrap_or_else(|| {
        let now = now_ms();
        let _ = write_private(&since, now.to_string().as_bytes());
        now
    });
    let push = crate::push::Push::load(&opts.state);
    let book = crate::chat_book::Book::open(opts.state.join("chat-book.json"));
    transcript::keep_in(&opts.state);
    crate::briefing::mark_tools(&opts.state);
    crate::briefing::use_config(&opts.state);
    {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let _ = tx.send(Ev::PastChats { to: None, req: Value::Null, list: transcript::past_chats(), reply: false });
            transcript::keep_past();
            // Once the apps that wait for this start have what they show first.
            std::thread::sleep(Duration::from_secs(5));
            transcript::warm_indexes();
        });
    }
    let commands_path = opts.state.join("commands.json");
    let models = Some(read_json(&opts.state.join("models.json"))).filter(|m| str_of(m, "type") == Some("models"));
    let live = read_json(&warm::live_path(&opts.state));
    let spare_for = live.get("spare").and_then(|s| Some((string_of(s, "cwd")?, Spec::from_json(s))));
    {
        // The chats in use when the last host ended, one after the other: each claude is a second
        // or more of work. The cloud browser first, or they would start without its tools.
        let (tx, mut chats, browser) = (tx.clone(), warm::in_use(&live), cloud_browser.is_some());
        chats.extend(incognito.chats.iter().filter(|c| c.agent == "claude" && c.pid.is_some() && c.ended_at == 0).filter_map(resumable));
        tokio::spawn(async move {
            if browser && !chats.is_empty() { crate::cloud_browser::ready(Duration::from_secs(15)).await; }
            for chat in chats {
                let orphan = chat.clone();
                let _ = tokio::task::spawn_blocking(move || warm::end_orphan(&orphan, Duration::from_secs(600))).await;
                let _ = tx.send(Ev::Resume(chat));
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });
    }
    let (own_tx, mut own_rx) = mpsc::unbounded_channel();
    let own_models = crate::own_models::OwnModels::open(opts.state.clone(), own_tx);
    own_models.serve().await;
    {
        let tx = tx.clone();
        tokio::spawn(async move { while let Some(frame) = own_rx.recv().await { let _ = tx.send(Ev::OwnModels(frame)); } });
    }
    let agents_state = opts.state.clone();
    crate::bots::cloud::write_wake(&opts.state, opts.port);
    let hub = Hub {
        own_models,
        bots: Bots::open(&opts.state),
        exe,
        opts,
        tx: tx.clone(),
        relay_socket,
        relay_token,
        clients: std::collections::BTreeMap::new(),
        origin: None,
        codex_asks: HashMap::new(),
        push,
        sessions: HashMap::new(),
        next_gen: 1,
        ops: HashMap::new(),
        next_bid: 1,
        models,
        models_running: false,
        opened_cwds: Default::default(),
        cwd_by_id: HashMap::new(),
        commands: crate::commands::Cache::open(commands_path),
        moved: HashMap::new(),
        spare_for,
        orphans: live.get("chats").and_then(Value::as_array).into_iter().flatten().cloned().chain(incognito.chats.iter().filter_map(resumable))
            .filter_map(|c| Some((string_of(&c, "sessionId")?, c))).collect(),
        incognito,
        live_saved: String::new(),
        live_dirty: false,
        mcp_by_flag: false,
        rewinds: HashMap::new(),
        bash: crate::bash::BashRuns::new(bash_tx),
        codex,
        codex_router: crate::codex::Router::new(),
        uploads: crate::cloud_move::Uploads::new(uploads_dir),
        recent_claudes: Default::default(),
        job_stops: HashMap::new(),
        skill_dir,
        cloud_browser,
        last_results,
        seen,
        result_sids,
        unread_since,
        told: HashMap::new(),
        codex_moved: false,
        next_ctrl: 1,
        auth: None,
        auth_buf: String::new(),
        auth_url_sent: false,
        auth_rejected: None,
        book,
        book_tabs: HashMap::new(),
        last_activity: now_ms(),
        client_gone_at: now_ms(),
        lifetime_at: 0,
        pause_at: 0,
        awake_until: 0,
        ticked_at: now_ms(),
    };
    tokio::spawn(crate::cloud_files::keep_meter());
    {
        let (tx, state) = (tx.clone(), agents_state);
        tokio::spawn(crate::agents::keep(state, move |agent| { let _ = tx.send(Ev::AgentCame(agent.to_owned())); }));
    }
    tokio::spawn(hub.run(rx));
    let ticker = tx.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_secs(if test_idle_ms().is_some() { 1 } else { 30 }));
        loop {
            every.tick().await;
            if ticker.send(Ev::Tick).is_err() {
                break;
            }
        }
    });

    let state = Arc::new((tx, key));
    let app = Router::new()
        .route("/health", get(|| async { axum::Json(json!({ "ok": true, "protocol": PROTOCOL, "build": BUILD,
            "busy": BUSY.load(std::sync::atomic::Ordering::Relaxed) })) }))
        .route("/bot", get(ws_upgrade))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await.with_context(|| format!("bind port {port}"))?;
    log!("lizard-bot-host {BUILD} listening on {port}");
    // Small frames go at once: Nagle's algorithm held a reply's words until the last were acked.
    let listener = axum::serve::ListenerExt::tap_io(listener, |s| { let _ = s.set_nodelay(true); });
    axum::serve(listener, app).await?;
    Ok(())
}

async fn ws_upgrade(ws: WebSocketUpgrade, Query(q): Query<HashMap<String, String>>, State(state): State<Arc<(Tx, String)>>) -> Response {
    let (tx, key) = (state.0.clone(), state.1.clone());
    if !same_secret(q.get("k").map(String::as_str).unwrap_or(""), &key) {
        return (axum::http::StatusCode::FORBIDDEN, "Forbidden").into_response();
    }
    let kind = if q.get("client").map(String::as_str) == Some("phone") { "phone" } else { "mac" }.to_owned();
    let pack = Pack::from_query(q.get("pack").map(String::as_str));
    ws.max_message_size(256 * 1024 * 1024).max_frame_size(256 * 1024 * 1024).on_upgrade(move |socket| client(socket, tx, kind, pack))
}

static CONN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

async fn client(socket: WebSocket, tx: Tx, kind: String, pack: Pack) {
    use futures_util::StreamExt;
    let conn = CONN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let (sink, mut stream) = socket.split();
    let (out, line) = (Outbox::new(pack), wire::Line::new());
    let (files, pieces) = mpsc::channel::<String>(1);
    let _ = tx.send(Ev::Connected { conn, out: out.clone(), files, kind });
    let writer = tokio::spawn(wire::write(sink, out.clone(), pieces, line.clone()));
    let read = async {
        while let Some(Ok(msg)) = stream.next().await {
            match msg {
                Message::Text(t) => {
                    if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) {
                        let _ = tx.send(Ev::FromClient { conn, msg: v });
                    }
                }
                Message::Pong(mark) => line.pong(&mark),
                Message::Close(_) => break,
                _ => {}
            }
        }
    };
    tokio::select! {
        _ = read => {}
        _ = out.dropped() => log!("client {conn} fell too far behind: it connects again"),
    }
    writer.abort();
    let _ = tx.send(Ev::Closed { conn });
}

// ---- the relay socket -------------------------------------------------------------------

async fn relay_accept(listener: UnixListener, tx: Tx, token: String, key: String) {
    while let Ok((stream, _)) = listener.accept().await {
        let (tx, token, key) = (tx.clone(), token.clone(), key.clone());
        tokio::spawn(async move {
            let (read, write) = stream.into_split();
            let write = Arc::new(tokio::sync::Mutex::new(write));
            let mut lines = BufReader::new(read).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(req) = serde_json::from_str::<Value>(&line) else { continue };
                // `./bot` outlives a host, so it knows the lasting key, not this run's token.
                let own = matches!(str_of(&req, "op"), Some("bot" | "hook"));
                if !same_secret(str_of(&req, "token").unwrap_or(""), if own { &key } else { &token }) {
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
            let mid_turn = ev.mid_turn();
            match ev {
                Ev::Connected { conn, out, files, kind } => self.connected(conn, out, files, kind),
                Ev::FromClient { conn, msg } => {
                    if let Some(c) = self.clients.get_mut(&conn) {
                        c.seen = now_ms();
                        self.origin = Some(conn);
                        self.from_client(msg);
                        self.origin = None;
                    }
                }
                Ev::Closed { conn } => {
                    if let Some(c) = self.clients.remove(&conn) {
                        self.codex_asks.retain(|_, c| *c != conn);
                        self.incognito.gone(conn);
                        if self.clients.is_empty() && !c.sleeps {
                            self.client_gone_at = now_ms();
                        }
                        // Nobody can answer this app's calls in flight now.
                        let gone: Vec<u64> = self.ops.iter().filter(|(_, p)| p.conn == conn).map(|(b, _)| *b).collect();
                        for bid in gone {
                            if let Some(p) = self.ops.remove(&bid) {
                                let _ = p.reply.send(json!({ "ok": false, "error": "Lizard Crew disconnected during the call. Check with a read before you repeat an action; it may have happened." }));
                            }
                        }
                        log!("client {conn} gone, {} left", self.clients.len());
                    }
                }
                Ev::Claude { id, gen, line } => self.claude_line(&self.owner(gen, id), gen, line),
                Ev::Stderr { id, gen, text } => {
                    let id = self.owner(gen, id);
                    if let Some(s) = self.sessions.get_mut(&id).filter(|s| s.gen == gen) {
                        s.stderr.push_str(&text);
                        if s.stderr.len() > 4000 {
                            let cut = s.stderr.len() - 4000;
                            let cut = (cut..s.stderr.len()).find(|i| s.stderr.is_char_boundary(*i)).unwrap_or(0);
                            s.stderr.drain(..cut);
                        }
                    }
                }
                Ev::Exit { id, gen, code } => {
                    let id = self.owner(gen, id);
                    self.moved.remove(&gen);
                    self.claude_exit(&id, gen, code);
                }
                Ev::Killed { id, gen } => {
                    let id = self.moved.remove(&gen).unwrap_or(id);
                    if self.rewinds.get(&id).map(|r| r.0) == Some(gen) {
                        self.rewind_cut(&id);
                    }
                }
                Ev::RewindCut { id, resume } => self.rewind_resume(&id, resume),
                Ev::Relay { req, reply } => self.relay_call(req, reply),
                Ev::OpTimeout { bid } => {
                    if let Some(p) = self.ops.remove(&bid) {
                        let _ = p.reply.send(json!({ "ok": false, "error": "Lizard Crew did not answer in time. Check with a read before you repeat an action; it may have happened." }));
                    }
                }
                Ev::Send(to, msg) => {
                    self.origin = to;
                    if to.is_none() || to.is_some_and(|c| self.clients.contains_key(&c)) {
                        self.send(msg);
                    }
                    self.origin = None;
                }
                Ev::Codex(mut frame) => {
                    if let (Some(id), Some("event")) = (string_of(&frame, "id").filter(|id| id.starts_with("bot-")), str_of(&frame, "type")) {
                        self.bot_heard(&id, &frame["data"]);
                    }
                    if str_of(&frame, "type") == Some("event") && frame.pointer("/data/type").and_then(Value::as_str) == Some("result") {
                        self.last_activity = now_ms();
                        if let Some(id) = string_of(&frame, "id") {
                            let note = self.bot_result(&id, frame.get("data").unwrap_or(&Value::Null));
                            let at = self.result_time(&id);
                            frame["resultAt"] = json!(at);
                            let quiet = note.is_none();
                            if let Some(note) = note { self.notify(note); }
                            let sid = self.codex_router.tabs().find(|(_, c)| **c == id).map(|(sid, _)| sid.clone());
                            self.keep_result(&id, at, sid);
                            if quiet { self.read_here(&id, at); }
                        }
                    }
                    self.codex_moved = true;
                    let asked = frame.get("requestId").filter(|_| matches!(str_of(&frame, "type"), Some("transcript" | "rewindResult" | "promptResult")))
                        .and_then(|r| self.codex_asks.remove(&r.to_string()));
                    let chat = str_of(&frame, "id").map(wire::chat_key);
                    let frame = self.codex_router.record(frame);
                    self.codex_moves();
                    match asked {
                        Some(conn) => self.send_to(conn, frame, chat),
                        None => self.news(&frame, chat, None),
                    }
                }
                Ev::Chat(msg) => match string_of(&msg, "id") {
                    Some(id) if self.sessions.contains_key(&id) => self.send_chat(&id, msg),
                    _ => self.send_all(msg),
                },
                Ev::AuthOutput(gen, text) => if self.auth.as_ref().map(|a| a.gen) == Some(gen) { self.auth_output(text) },
                Ev::AuthExit(gen, code) => if self.auth.as_ref().map(|a| a.gen) == Some(gen) { self.auth_exit(code) },
                Ev::AuthFailed(gen, message) => if self.auth.as_ref().map(|a| a.gen) == Some(gen) { self.auth_failed(message) },
                Ev::OwnModels(frame) => self.send_all(frame),
                Ev::Bots(ev) => self.bot_event(ev),
                // The next new chat starts on it, and it may know new models. The others hold no
                // spare and say their models when the menu opens.
                Ev::AgentCame(agent) => if agent == "claude" {
                    self.kill(SPARE);
                    self.sessions.remove(SPARE);
                    self.upkeep();
                    self.refresh_models(None);
                },
                Ev::ModelsDone(result) => {
                    self.models_running = false;
                    match result {
                        Ok(m) => {
                            let _ = write_private(&self.opts.state.join("models.json"), m.to_string().as_bytes());
                            self.models = Some(m.clone());
                            self.send(m);
                        }
                        Err(error) => self.send(json!({ "type": "modelsError", "agent": "claude", "error": error })),
                    }
                }
                Ev::CommandsDone { cwd, found } => {
                    for frame in self.commands.finish(&cwd, found) {
                        self.send(frame);
                    }
                }
                Ev::CtrlTimeout { id, rid } => {
                    if self.sessions.get_mut(&id).and_then(|s| s.ctrl_pending.remove(&rid)).is_some() {
                        self.send(json!({ "type": "remoteControl", "id": id, "ok": false, "enabled": false, "error": "Claude didn't answer the Remote Control request." }));
                    }
                }
                Ev::Unsettled { gen, stop } => self.unsettled(gen, stop),
                Ev::Stamp { gen, stamp } => self.stamped(gen, stamp),
                Ev::Resume(chat) => self.resume(chat),
                Ev::Upkeep => self.upkeep(),
                Ev::PushGone(endpoint) => self.push.unsubscribe(&endpoint),
                Ev::PauseFailed => self.awake_until = now_ms() + 3_600_000,
                Ev::PastChats { to, req, list, reply } => {
                    if reply && to.is_some_and(|c| self.clients.contains_key(&c)) {
                        self.origin = to;
                        self.send(json!({ "type": "cloudSessions", "reqId": req, "sessions": list.iter().filter(|c| !transcript::is_own_run(c) && !str_of(c, "cwd").is_some_and(crate::bots::is_home)).collect::<Vec<_>>() }));
                        self.origin = None;
                    }
                    self.book.load(list);
                }
                Ev::IncognitoOver => self.end_incognito(),
                Ev::IncognitoGone(chat, ok) => self.incognito_gone(*chat, ok),
                Ev::Tick => self.tick(),
            }
            if mid_turn {
                continue;
            }
            self.after_bots();
            self.send_book();
            self.release();
            self.tell_states();
            self.keep_incognito();
            self.save_live();
            let busy = self.sessions.values().filter(|s| s.running || s.in_turn).count()
                + usize::from(self.codex.running() || self.codex_router.running());
            BUSY.store(busy, std::sync::atomic::Ordering::Relaxed);
        }
    }

    /// An answer: to the app whose frame is being handled, else to every app.
    fn send(&mut self, msg: Value) {
        let chat = str_of(&msg, "id").map(wire::chat_key);
        match self.origin {
            Some(conn) => self.send_to(conn, Frame::text(msg.to_string()), chat),
            None => self.news(&Frame::text(msg.to_string()), chat, None),
        }
    }

    /// News every app needs, whoever asked.
    fn send_all(&mut self, msg: Value) {
        self.broadcast(msg, None);
    }

    fn send_to(&self, conn: u64, frame: Frame, chat: wire::Chat) {
        if let Some(c) = self.clients.get(&conn) {
            c.out.answer(frame, chat);
        }
    }

    fn broadcast(&self, msg: Value, except: Option<u64>) {
        self.news(&Frame::text(msg.to_string()), str_of(&msg, "id").map(wire::chat_key), except);
    }

    fn news(&self, frame: &Frame, chat: wire::Chat, except: Option<u64>) {
        for (conn, c) in &self.clients {
            if Some(*conn) != except && self.incognito.hears(*conn, chat) {
                c.out.news(frame, chat);
            }
        }
    }

    /// Sends a chat's frame to every app and keeps it for an app that connects mid-turn.
    fn send_chat(&mut self, id: &str, msg: Value) {
        self.send_frame(id, Frame::text(msg.to_string()));
    }

    fn send_frame(&mut self, id: &str, frame: Frame) {
        if !self.sessions.get(id).is_some_and(|s| s.hidden) {
            self.news(&frame, Some(wire::chat_key(id)), None);
        }
        if let Some(s) = self.sessions.get_mut(id) {
            if !s.journal.last_mut().is_some_and(|last| last.join(&frame)) {
                s.journal.push(frame);
            }
        }
    }

    /// A push to every device that turned notifications on, except one whose app is on screen
    /// now: it shows the chat itself. The Mac app or a computer's browser being open does not
    /// keep the phone quiet (the Mac never says it left the screen, so it used to stop them all).
    fn notify(&mut self, mut note: crate::push::Note) {
        if !self.push.any() {
            return;
        }
        // An incognito chat's: to the app that made it, and without a word of it.
        let only = match self.incognito.get(&note.chat) {
            Some(c) if c.ended_at > 0 => return,
            Some(c) => {
                note = crate::incognito::quiet(&c.id, self.sessions.get(&c.id).is_some_and(|s| !s.perm_pending.is_empty()));
                Some(c.endpoints.clone())
            }
            None => None,
        };
        let watching: Vec<String> = self.clients.values()
            .filter(|c| !c.hidden && !c.endpoint.is_empty()).map(|c| c.endpoint.clone()).collect();
        let tx = self.tx.clone();
        self.push.send_all(&note, &watching, only.as_deref(), move |endpoint| { let _ = tx.send(Ev::PushGone(endpoint)); });
    }

    /// Apps no longer take the host from each other: the Mac and a phone stay connected together.
    /// Past MAX_CLIENTS the one quiet longest makes room.
    fn connected(&mut self, conn: u64, out: Arc<Outbox>, files: mpsc::Sender<String>, kind: String) {
        if self.clients.len() >= MAX_CLIENTS {
            if let Some((&old, _)) = self.clients.iter().min_by_key(|(_, c)| c.seen) {
                if let Some(c) = self.clients.remove(&old) {
                    c.out.close(4009, "Lizard Crew opened on too many devices");
                }
            }
        }
        self.bots.alone = false;
        log!("client {conn} connected ({kind}), {} in all", self.clients.len() + 1);
        let now = now_ms();
        self.clients.insert(conn, Client { out, files, kind, hidden: false, endpoint: String::new(), seen: now, sleeps: false, since: (now, self.last_activity) });
        self.last_activity = now;
    }

    /// A chat's turn ended: when, and in which conversation, kept across restarts.
    fn keep_result(&mut self, id: &str, at: u64, sid: Option<String>) {
        self.last_results.insert(id.to_owned(), json!(at));
        if let Some(c) = self.incognito.get_mut(id) {
            (c.result_at, c.last_at) = (at, now_ms());
            return;
        }
        let _ = write_private(&self.opts.state.join("chats.json"), self.kept(&self.last_results).to_string().as_bytes());
        if sid.as_deref().is_some_and(|sid| self.result_sids.get(id).and_then(Value::as_str) != Some(sid)) {
            self.result_sids.insert(id.to_owned(), json!(sid));
            self.save_sids();
        }
    }

    /// What may be written down of a map by chat: nothing of the incognito ones.
    fn kept(&self, map: &serde_json::Map<String, Value>) -> Value {
        map.iter().filter(|(id, _)| !self.incognito.has(id)).map(|(id, v)| (id.clone(), v.clone())).collect()
    }

    /// A result nobody has to read (a routine with nothing to tell, a muted bot's keeps its mark).
    fn read_here(&mut self, id: &str, at: u64) {
        if id.starts_with("bot-") && self.bots.quiet_mark(id) {
            self.seen.insert(id.to_owned(), json!(at));
            let _ = write_private(&self.opts.state.join("seen.json"), self.kept(&self.seen).to_string().as_bytes());
        }
    }

    fn save_sids(&self) {
        let _ = write_private(&self.opts.state.join("chat-sids.json"), Value::Object(self.result_sids.clone()).to_string().as_bytes());
    }

    /// No device has read the chat's last result.
    fn unread(&self, id: &str) -> bool {
        let at = |m: &serde_json::Map<String, Value>| m.get(id).and_then(Value::as_u64).unwrap_or(0);
        at(&self.last_results) > at(&self.seen).max(self.unread_since)
    }

    /// Each chat's state as the apps get it (cloudHello, chatStates).
    fn state_json(&self, id: &str, s: &ChatState) -> Value {
        let mut v = json!({ "running": s.running, "waiting": s.waiting, "failed": s.failed, "lastResultAt": s.result_at, "unread": self.unread(id) });
        if s.running && s.turn_started_at > 0 {
            v["turnStartedAt"] = json!(s.turn_started_at);
        }
        if let Some(sid) = &s.session_id {
            v["sessionId"] = json!(sid);
        }
        v
    }

    /// The chats that live here now, by id.
    fn states(&self, codex: bool) -> HashMap<String, ChatState> {
        let result_at = |id: &str| self.last_results.get(id).and_then(Value::as_u64).unwrap_or(0);
        let mut all: HashMap<String, ChatState> = self.sessions.values().filter(|s| !s.hidden).map(|s| (s.id.clone(), ChatState {
            running: s.running, waiting: !s.perm_pending.is_empty(), failed: s.failed, turn_started_at: s.turn_started_at,
            result_at: s.last_result_at.max(result_at(&s.id)), session_id: s.session_id.clone(), codex: false })).collect();
        if codex {
            let sids: HashMap<&String, &String> = self.codex_router.tabs().map(|(sid, id)| (id, sid)).collect();
            for (id, c) in self.codex.chats() {
                let flag = |k: &str| c.get(k).and_then(Value::as_bool).unwrap_or(false);
                let state = ChatState { running: flag("running"), waiting: flag("waiting"), failed: flag("failed"), turn_started_at: 0,
                    result_at: result_at(&id).max(c.get("lastResultAt").and_then(Value::as_u64).unwrap_or(0)), session_id: sids.get(&id).map(|s| s.to_string()), codex: true };
                all.insert(id, state);
            }
        }
        all
    }

    /// Tells every app which chats began or ended a turn, ask something, or have news. The apps
    /// used to work this out from the frames that reached them: a turn another app started, or
    /// one claude began itself after a background task, had no dot until the next reconnect.
    fn tell_states(&mut self) {
        let codex = std::mem::take(&mut self.codex_moved);
        let now = self.states(codex);
        let mut changed = serde_json::Map::new();
        for (id, s) in &now {
            if self.told.get(id) != Some(s) {
                changed.insert(id.clone(), self.state_json(id, s));
            }
        }
        // A chat closed in the middle of a turn runs nowhere.
        let gone: Vec<String> = self.told.iter().filter(|(id, s)| !now.contains_key(*id) && (codex || !s.codex)).map(|(id, _)| id.clone()).collect();
        for id in gone {
            if let Some(mut s) = self.told.remove(&id).filter(|s| s.running || s.waiting) {
                (s.running, s.waiting) = (false, false);
                changed.insert(id.clone(), self.state_json(&id, &s));
            }
        }
        self.told.extend(now);
        // Of an incognito chat only its app hears: a frame of its own, by the chat's id.
        for id in changed.keys().filter(|id| self.incognito.has(id)).cloned().collect::<Vec<_>>() {
            let state = changed.remove(&id);
            self.send_all(json!({ "type": "chatStates", "id": id, "chats": { &id: state } }));
        }
        if !changed.is_empty() {
            self.send_all(json!({ "type": "chatStates", "chats": changed }));
        }
    }

    fn result_time(&self, id: &str) -> u64 {
        let previous = self.last_results.get(id).and_then(Value::as_u64).unwrap_or(0);
        now_ms().max(previous.saturating_add(1))
    }

    fn from_client(&mut self, mut msg: Value) {
        let kind = str_of(&msg, "type").unwrap_or("").to_owned();
        let id = string_of(&msg, "id").unwrap_or_else(|| "default".into());
        // An app that sleeps asks for much by itself (lists, histories, the usage): only what its
        // user does counts.
        let sleeps = self.origin.and_then(|o| self.clients.get(&o)).is_some_and(|c| c.sleeps);
        if if sleeps { USER_FRAMES.contains(&kind.as_str()) } else { !matches!(kind.as_str(), "cloudPing" | "cloudStats") } {
            self.last_activity = now_ms();
        }
        if self.from_bots(&kind, &msg) {
            return;
        }
        if id.starts_with("bot-") {
            self.bot_settings(&kind, &id, &mut msg);
        }
        // A device read a chat's result: every device drops its unread mark (Web/bot/worker.js).
        if kind == "chatSeen" {
            // A delayed acknowledgement must never mark a later reply as read.
            if let Some(at) = self.last_results.get(&id).and_then(Value::as_u64) {
                if msg.get("resultAt").and_then(Value::as_u64) != Some(at) { return; }
                self.seen.insert(id.clone(), json!(at));
                if let Some(c) = self.incognito.get_mut(&id) {
                    c.seen_at = at;
                    return;
                }
                if self.seen.len() > 2000 {
                    // Keep the newest: the oldest chats have long been read everywhere.
                    let mut all: Vec<(String, u64)> = self.seen.iter().map(|(k, v)| (k.clone(), v.as_u64().unwrap_or(0))).collect();
                    all.sort_by_key(|(_, t)| std::cmp::Reverse(*t));
                    self.seen = all.into_iter().take(1500).map(|(k, t)| (k, json!(t))).collect();
                }
                self.send_all(json!({ "type": "chatSeen", "id": id, "at": at }));
                // Read under another id of the same conversation (a past chat opened anew).
                let sid = self.result_sids.get(&id).and_then(Value::as_str);
                let twins: Vec<(String, u64)> = self.result_sids.iter().filter(|(other, s)| **other != id && s.as_str() == sid)
                    .filter_map(|(other, _)| self.last_results.get(other).and_then(Value::as_u64).map(|t| (other.clone(), t)))
                    .filter(|(other, t)| *t <= at && self.unread(other)).collect();
                for (other, t) in twins {
                    self.seen.insert(other.clone(), json!(t));
                    self.send_all(json!({ "type": "chatSeen", "id": other, "at": t }));
                }
                let _ = write_private(&self.opts.state.join("seen.json"), self.kept(&self.seen).to_string().as_bytes());
            }
            return;
        }
        if self.from_incognito(&kind, &id, &msg) {
            return;
        }
        // A ChatGPT chat's messages (by `agent`, or the chat's binding) go to the Codex harness.
        if self.codex_router.claims(&msg) {
            if let (Some(r), Some(conn)) = (msg.get("requestId"), self.origin) {
                self.codex_asks.insert(r.to_string(), conn);
            }
            self.codex.handle(&msg);
            self.codex_moved = true;
            self.codex_moves();
            // The other apps show a ChatGPT prompt too, as Claude's (prompt()): an answer to a
            // question card carries questionReplyId, and closes that card in every app. Without
            // it the card stayed open in the app that did not answer.
            if kind == "prompt" {
                let mut echo = json!({ "type": "promptElsewhere", "id": msg.get("id"), "text": msg.get("text").cloned().unwrap_or(json!("")),
                    "images": msg.get("images").cloned().unwrap_or_else(|| json!([])) });
                if let Some(q) = msg.get("questionReplyId").filter(|q| !q.is_null()) {
                    echo["questionReplyId"] = q.clone();
                }
                self.broadcast(echo, self.origin);
            }
            return;
        }
        // Keep vendor-specific operations out of Claude's command and login handlers.
        let agent = str_of(&msg, "agent").or_else(|| self.sessions.get(&id).map(|s| s.agent.as_str())).unwrap_or("claude");
        if kind == "acpKey" {
            let ok = acp::save_key(&self.opts.state, agent, str_of(&msg, "key").unwrap_or(""));
            if ok && self.sessions.get(&id).is_some_and(|s| s.agent == agent && !s.running) {
                self.kill(&id);
            }
            self.send(json!({ "type": "authDone", "id": id, "ok": ok,
                "message": if ok { "Key saved." } else { "Could not save the key" } }));
            return;
        }
        // Grok signs in with its account (`grok login`); the other ACP agent only takes a key.
        let grok_login = agent == "grok" && matches!(kind.as_str(), "authLogin" | "authCancel");
        // The ACP agents list their models themselves (acp::models).
        let acp_models = acp::CONTROLS.contains(&agent) && kind == "refreshModels";
        if acp::AGENTS.contains(&agent) && !grok_login && !acp_models && matches!(kind.as_str(), "remoteControl" | "listSkills" | "authLogin" | "authCode" | "authCancel" | "refreshModels" | "rewind") {
            self.send(json!({ "type": "error", "id": id, "message": "This operation is unavailable for this agent." }));
            return;
        }
        match kind.as_str() {
            "cloudPing" => self.send(json!({ "type": "cloudPong", "at": now_ms() })),
            // The web app on a phone (Web/pwa): whether it is on screen, and its push subscription.
            "clientState" => {
                let hidden = msg.get("hidden").and_then(Value::as_bool).unwrap_or(false);
                if let Some(c) = self.origin.and_then(|o| self.clients.get_mut(&o)) {
                    c.hidden = hidden;
                }
            }
            "pushConfig" => {
                let endpoint = str_of(&msg, "endpoint").unwrap_or("");
                if let Some(c) = self.origin.and_then(|o| self.clients.get_mut(&o)) {
                    c.endpoint = endpoint.to_owned();
                }
                self.incognito_endpoints();
                let frame = json!({ "type": "pushConfig", "key": self.push.public_key(), "subscribed": self.push.has(endpoint) });
                self.send(frame);
            }
            "pushSubscribe" => {
                let ok = msg.get("subscription").map(|s| self.push.subscribe(s));
                if let (Some(Ok(())), Some(e)) = (&ok, msg.pointer("/subscription/endpoint").and_then(Value::as_str)) {
                    if let Some(c) = self.origin.and_then(|o| self.clients.get_mut(&o)) {
                        c.endpoint = e.to_owned();
                    }
                    self.incognito_endpoints();
                }
                let frame = match ok {
                    Some(Ok(())) => json!({ "type": "pushSubscribed", "ok": true }),
                    Some(Err(e)) => json!({ "type": "pushSubscribed", "ok": false, "error": e.to_string() }),
                    None => json!({ "type": "pushSubscribed", "ok": false, "error": "no subscription" }),
                };
                self.send(frame);
            }
            "pushUnsubscribe" => {
                if let Some(endpoint) = str_of(&msg, "endpoint") {
                    self.push.unsubscribe(endpoint);
                }
            }
            "cloudHello" => {
                let mut states = self.states(true);
                for (id, at) in &self.last_results {
                    states.entry(id.clone()).or_insert_with(|| ChatState { result_at: at.as_u64().unwrap_or(0),
                        session_id: self.result_sids.get(id).and_then(Value::as_str).map(str::to_owned), ..Default::default() });
                }
                let origin = self.origin.unwrap_or(0);
                let mut chats: serde_json::Map<String, Value> = states.iter().filter(|(id, _)| self.incognito.hears(origin, Some(wire::chat_key(id)))).map(|(id, s)| (id.clone(), self.state_json(id, s))).collect();
                for (id, c) in chats.iter_mut() {
                    if let Some(at) = self.seen.get(id) {
                        c["seenAt"] = at.clone();
                    }
                }
                let cfg = self.config();
                // `shared`: the Mac app and phones use this host together, so each adds the chats
                // made on the others to its history: it asks for cloudSessions at once. An app
                // new enough for `pack` has them all from chatList; the same list twice was a
                // third of what a connect sent.
                let shared = !self.origin.and_then(|o| self.clients.get(&o)).is_some_and(|c| c.out.pack != Pack::No);
                if !shared {
                    // That question also made the host look at the disk again, for chats that came
                    // there without it (moved in, or run in a terminal): the list says what is new.
                    let tx = self.tx.clone();
                    tokio::task::spawn_blocking(move || {
                        let _ = tx.send(Ev::PastChats { to: None, req: Value::Null, list: crate::transcript::past_chats(), reply: false });
                    });
                }
                self.send(json!({ "type": "cloudHello", "bridgeVersion": PROTOCOL, "build": BUILD, "shared": shared,
                    "previewRanges": true, "searchIndex": true, "chatStates": true, "chatWake": true, "tidy": true,
                    "sandboxId": cfg.get("sandboxId"), "idleMinutes": self.idle_minutes(), "chats": chats, "now": now_ms() }));
            }
            // Dictation: how soon the device heard and where its speech files came from, how its
            // microphone did, how a recording ended. No words.
            "speechReady" => {
                let short = |key: &str| str_of(&msg, key).unwrap_or("").chars().filter(|c| !c.is_control()).take(160).collect::<String>();
                let (from, why, ms) = (short("from"), short("why"), msg["ms"].as_u64().unwrap_or(0));
                if matches!(from.as_str(), "microphone" | "recording") { log!("speech: {from}: {why} ({ms} ms)"); }
                else { log!("speech: ready in {ms} ms from {from} {why}"); }
            }
            // Dictation: the microphone is on, and later its words (tidy.rs).
            "tidyReady" => {
                tokio::spawn(crate::tidy::ready(self.opts.state.clone(), msg["incognito"] == true));
            }
            "tidy" => {
                let (tx, to, state) = (self.tx.clone(), self.origin, self.opts.state.clone());
                tokio::spawn(async move {
                    let text = crate::tidy::run(state, &msg).await;
                    let _ = tx.send(Ev::Send(to, json!({ "type": "tidied", "reqId": msg.get("reqId"), "text": text })));
                });
            }
            "cloudRange" | "cloudSearch" => {
                let (tx, to) = (self.tx.clone(), self.origin);
                tokio::task::spawn_blocking(move || {
                    let reply = if kind == "cloudRange" { crate::cloud_files::preview_range(&msg) }
                        else { crate::search::search(&msg) };
                    let _ = tx.send(Ev::Send(to, reply));
                });
            }
            "cloudSessions" => {
                let (tx, to, req) = (self.tx.clone(), self.origin, msg.get("reqId").cloned().unwrap_or(Value::Null));
                tokio::task::spawn_blocking(move || {
                    let _ = tx.send(Ev::PastChats { to, req, list: transcript::past_chats(), reply: true });
                    transcript::keep_past();
                });
            }
            // The chat list (chat_book.rs): the whole of it on asking; the apps get each change.
            "chatList" => {
                let mut frame = self.book.frame(&self.canonical_tabs());
                self.add_specs(&mut frame);
                self.send(frame);
            }
            "chatRename" => {
                if let Some(sid) = str_of(&msg, "sessionId") {
                    self.book.rename(sid, str_of(&msg, "title").unwrap_or(""));
                }
            }
            "chatRemove" => {
                if let Some(sid) = str_of(&msg, "sessionId") {
                    self.book.remove(sid, now_ms());
                    // Its unread mark would count a chat no list shows.
                    let ids: Vec<String> = self.result_sids.iter().filter(|(_, s)| s.as_str() == Some(sid)).map(|(id, _)| id.clone()).collect();
                    for id in &ids {
                        self.result_sids.remove(id);
                        if let Some(at) = self.last_results.get(id).cloned() {
                            self.seen.insert(id.clone(), at.clone());
                            self.send_all(json!({ "type": "chatSeen", "id": id, "at": at }));
                        }
                    }
                    if !ids.is_empty() {
                        self.save_sids();
                    }
                }
            }
            "clientActive" => {}
            "cloudConfig" => {
                let quiet = msg.get("quietMs").and_then(Value::as_u64).unwrap_or(0);
                if let Some(c) = self.origin.and_then(|o| self.clients.get_mut(&o)).filter(|_| msg.get("sleeps") == Some(&json!(true))) {
                    // An app that connected by itself (the line dropped, a laptop woke for a
                    // minute) is not its user coming back.
                    if !c.sleeps && self.last_activity.saturating_sub(c.since.0) < 5_000 {
                        self.last_activity = c.since.1.max(now_ms().saturating_sub(quiet));
                    }
                    c.sleeps = true;
                }
                if let Some(m) = msg.get("idleMinutes").and_then(Value::as_u64).filter(|m| *m <= 24 * 60) {
                    let mut cfg = self.config();
                    cfg["idleMinutes"] = json!(m);
                    // A computer without a Lizard key never slept. The one it gets for its bots'
                    // addresses must not change that: only the user's own choice does (`picked`).
                    match (msg.get("stayUp"), msg.get("picked")) {
                        (Some(Value::Bool(true)), _) => cfg["stayUp"] = json!(true),
                        (_, Some(Value::Bool(true))) => { cfg.as_object_mut().map(|c| c.remove("stayUp")); }
                        _ => {}
                    }
                    let _ = write_private(&self.opts.state.join("config.json"), cfg.to_string().as_bytes());
                }
            }
            "cloudPauseNow" => {
                for c in self.clients.values() {
                    c.out.close(1000, "Pausing");
                }
                self.pause("asked by the user");
            }
            "runtimeAttach" => {
                self.claim_incognito(&msg);
                self.attach(str_of(&msg, "activeId").filter(|s| !s.is_empty()));
            }
            "start" => self.start(&id, &msg, false),
            "prompt" => self.prompt(&id, &msg),
            "interrupt" => self.stop_turn(&id),
            "restartSession" => {
                // The panel sends the whole wanted trio (model, effort, mode), not what changed.
                let (cwd, resume) = self.sessions.get(&id).map(|s| (Some(s.cwd.clone()), s.session_id.clone())).unwrap_or((None, None));
                let mut m = json!({ "id": id, "agent": agent, "cwd": cwd, "model": msg.get("model"), "effort": msg.get("effort"),
                    "permissionMode": msg.get("permissionMode"), "resume": resume });
                if m["cwd"].is_null() { m["cwd"] = json!(""); }
                self.start(&id, &m, true);
            }
            // The user is about to write in this chat (Web/pwa/start.inc.js).
            "chatWake" => self.wake(&id),
            "stop" | "close" => {
                self.bash.kill_chat(&id);
                self.kill(&id);
                self.sessions.remove(&id);
            }
            "remoteControl" => self.remote_control(&id, &msg),
            "listSkills" => self.ensure_commands(&id, string_of(&msg, "cwd"), None),
            "rewind" => self.rewind(&id, &msg),
            "bashExec" => self.bash.exec(&id, &msg),
            "bashKill" => self.bash.kill(&msg),
            "chatTasks" => {
                let (live, jobs) = self.live_claude(&id, &msg).map_or((false, json!([])), |s| (true, s.jobs.list()));
                let ids: Vec<String> = msg.get("ids").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).take(500).map(str::to_owned).collect();
                self.read_session(&id, &msg, move |id, file| {
                    let ended = file.map_or(json!({}), |f| crate::jobs::ended(&f, &ids));
                    json!({ "type": "chatTasks", "id": id, "live": live, "jobs": jobs, "ended": ended })
                });
            }
            "taskNews" => {
                let live = self.live_claude(&id, &msg).map(|s| (s.id.clone(), s.pid, s.session_id.clone()));
                let (on, own, ran) = live.unwrap_or_else(|| (id.clone(), None, None));
                let session = string_of(&msg, "sessionId").or(ran).unwrap_or_default();
                let scope = crate::shells::Scope { own, others: self.sessions.values().filter(|s| s.id != on).filter_map(|s| s.pid).collect(), recent: self.recent_claudes.list() };
                let (tx, to, id, msg) = (self.tx.clone(), self.origin, id.clone(), msg.clone());
                tokio::spawn(async move { let _ = tx.send(Ev::Send(to, crate::shells::task_news(&id, &msg, &session, scope).await)); });
            }
            "taskTranscript" => {
                let task = str_of(&msg, "taskId").unwrap_or("").to_owned();
                self.read_session(&id, &msg, move |id, file| {
                    let (events, cut) = file.map_or((Vec::new(), false), |f| crate::jobs::agent_steps(&f, &task));
                    json!({ "type": "taskTranscript", "id": id, "taskId": task, "events": events, "cut": cut })
                });
            }
            "stopTask" => {
                let task = str_of(&msg, "taskId").unwrap_or("").to_owned();
                if let Some(on) = self.live_claude(&id, &msg).map(|s| s.id.clone()) {
                    let rid = self.control(&on, "job", json!({ "subtype": "stop_task", "task_id": task }));
                    self.job_stops.insert(rid, (id, task, self.origin));
                } else {
                    self.send(json!({ "type": "taskStopped", "id": id, "taskId": task, "ok": false, "error": "claude is not running" }));
                }
            }
            "probeShells" | "probeShellPort" | "killShell" => {
                let scope = crate::shells::Scope {
                    own: self.sessions.get(&id).and_then(|s| s.pid),
                    others: self.sessions.values().filter(|s| s.id != id).filter_map(|s| s.pid).collect(),
                    recent: self.recent_claudes.list(),
                };
                let (tx, to, id, msg, kind) = (self.tx.clone(), self.origin, id.clone(), msg.clone(), kind.clone());
                tokio::spawn(async move {
                    let frame = match kind.as_str() {
                        "probeShells" => crate::shells::probe_shells(&id, &msg, scope).await,
                        "probeShellPort" => crate::shells::probe_shell_port(&id, &msg, scope).await,
                        _ => crate::shells::kill_shell(&id, &msg, scope).await,
                    };
                    let _ = tx.send(Ev::Send(to, frame));
                });
            }
            // The sandbox has no desktop: the panel asks for a folder path itself.
            "pickFolder" => self.send(json!({ "type": "folder", "id": id, "path": Value::Null, "manual": true })),
            "openPath" => {
                let path = str_of(&msg, "path").unwrap_or("").trim().to_owned();
                let error = if path.is_empty() { "there's no path to open." } else { "this cloud sandbox has no desktop to open it in." };
                self.send(json!({ "type": "openPath", "id": id, "path": path, "ok": false, "error": error }));
            }
            "gitBranches" | "checkoutBranch" | "gitDiff" => {
                let (tx, to, id, msg) = (self.tx.clone(), self.origin, id.clone(), msg.clone());
                tokio::spawn(async move {
                    for frame in crate::git::reply(&id, &msg).await {
                        let _ = tx.send(Ev::Send(to, frame));
                    }
                });
            }
            "configRead" => self.config_file(&id, &msg, false),
            "configWrite" => self.config_file(&id, &msg, true),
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
            "ownModels" | "ownModelLook" | "ownModelSave" | "ownModelSetup" | "ownModelSleep" | "ownModelRemove" => {
                let (tx, to) = (self.tx.clone(), self.origin);
                self.own_models.handle(&msg, move |frame| { let _ = tx.send(Ev::Send(to, frame)); });
            }
            "agentAccounts" => {
                let (tx, to, state) = (self.tx.clone(), self.origin, self.opts.state.clone());
                tokio::spawn(async move { let _ = tx.send(Ev::Send(to, crate::accounts::frame(&state).await)); });
            }
            "refreshModels" if acp_models => {
                let (tx, to, state, agent) = (self.tx.clone(), self.origin, self.opts.state.clone(), agent.to_owned());
                tokio::spawn(async move {
                    let frame = acp::models(&agent, &state).await.unwrap_or_else(|e| {
                        json!({ "type": "modelsError", "agent": agent, "error": format!("{e:#}") })
                    });
                    let _ = tx.send(Ev::Send(to, frame));
                });
            }
            "refreshModels" => self.refresh_models(string_of(&msg, "cwd")),
            "authLogin" => self.auth_login(&id, grok_login),
            "authCode" => {
                if let Some(auth) = &self.auth {
                    let _ = auth.stdin.send(format!("{}\n", str_of(&msg, "code").unwrap_or("").trim()));
                } else {
                    self.send(json!({ "type": "authDone", "id": id, "ok": false, "message": "No sign-in is in progress." }));
                }
            }
            "authCancel" => {
                // The login ends; its exit answers the chat with authDone.
                if let Some(kill) = self.auth.as_mut().and_then(|a| a.kill.take()) {
                    let _ = kill.send(());
                }
            }
            "cloudListDirs" => self.send(crate::cloud_files::list_dirs(&msg)),
            "cloudMkdir" => self.send(crate::cloud_files::make_dir(&msg)),
            "cloudClone" => {
                let (tx, to, msg) = (self.tx.clone(), self.origin, msg.clone());
                tokio::spawn(async move { let _ = tx.send(Ev::Send(to, crate::cloud_files::clone_repo(&msg).await)); });
            }
            "cloudStats" => {
                let (tx, to, msg) = (self.tx.clone(), self.origin, msg.clone());
                tokio::spawn(async move { let _ = tx.send(Ev::Send(to, crate::cloud_files::stats(&msg).await)); });
            }
            "cloudReadFile" => {
                // A download goes out in 64 KB pieces, each read when the app has taken the ones
                // before; it stops when the app that asked is gone.
                let Some(files) = self.origin.and_then(|o| self.clients.get(&o)).map(|c| c.files.clone()) else { return };
                tokio::task::spawn_blocking(move || {
                    for frame in crate::cloud_files::read_file(&msg) {
                        if files.blocking_send(frame.to_string()).is_err() { break; }
                    }
                });
            }
            "stashFile" => {
                let (tx, to, msg) = (self.tx.clone(), self.origin, msg.clone());
                tokio::task::spawn_blocking(move || { let _ = tx.send(Ev::Send(to, crate::cloud_files::stash_file(&msg))); });
            }
            "cloudUploadStart" => { let r = self.uploads.start(&msg); self.send(r); }
            "cloudUploadPart" => { let r = self.uploads.part(&msg); self.send(r); }
            "cloudUploadCancel" => self.uploads.cancel(&msg),
            "cloudMoveIn" => {
                let (tx, to, job) = (self.tx.clone(), self.origin, self.uploads.move_in(&msg));
                tokio::spawn(async move { let _ = tx.send(Ev::Send(to, job.run().await)); });
            }
            _ => {}
        }
    }

    /// What a (re)connecting app needs: the chats that live here, then each running turn so far.
    fn attach(&mut self, active: Option<&str>) {
        // One chat per conversation: an app that opens every chat here would list a copy for
        // each chat that once held it.
        let tabs = self.canonical_tabs();
        let origin = self.origin.unwrap_or(0);
        let hears = |id: &str| self.incognito.hears(origin, Some(wire::chat_key(id)));
        let sessions: Vec<Value> = self.sessions.values().filter(|s| !s.hidden && hears(&s.id))
            .filter(|s| self.incognito.has(&s.id) || s.session_id.as_ref().map_or(true, |sid| tabs.get(sid) == Some(&s.id))).map(|s| json!({
            "id": s.id, "agent": s.agent,
            "spec": { "cwd": s.cwd, "model": s.model, "effort": s.effort, "permissionMode": s.mode },
            "started": s.started, "running": s.running, "submitted": s.submitted, "sessionId": s.session_id,
            "turnIds": [], "turnStartedAt": s.turn_started_at, "failed": s.failed, "promptIds": s.prompt_ids,
        })).collect();
        let mut sessions = sessions;
        sessions.extend(self.codex_router.snapshot(active).into_iter().filter(|c| str_of(c, "id").is_none_or(hears)));
        let Some(out) = self.origin.and_then(|o| self.clients.get(&o)).map(|c| c.out.clone()) else { return };
        let claude = which("claude");
        let mut frames: Vec<Frame> = [Some(json!({ "type": "daemonSnapshot", "sessions": sessions })),
            Some(json!({ "type": "ready", "version": PROTOCOL, "build": BUILD, "home": home(), "claudePath": claude,
                "ok": claude.is_some(), "user": std::env::var("USER").ok(), "acp": acp::AGENTS, "acpControls": acp::CONTROLS,
                "acpModes": acp::CONTROLS.iter().map(|a| ((*a).to_owned(), json!(acp::MODES))).collect::<serde_json::Map<_, _>>(), "acpUsage": true, "incognito": true, "tasks": true, "taskNews": true, "accounts": true })),
            self.models.clone(), Some(self.own_models.frame())].into_iter().flatten().map(|m| Frame::text(m.to_string())).collect();
        frames.extend(self.codex_router.ready().into_iter().map(Frame::text));
        frames.extend([self.bots_frame(), self.bots.book.board()].map(|m| Frame::text(m.to_string())));
        // A new client can open inactive conversations from disk. Keep the
        // live state and any outstanding permission cards on every device.
        // Of a Claude chat's journal the app takes only the state: session-runtime.js drops the
        // words and tools before daemonRestoreDone, and the panel reads the session file. That
        // was megabytes for a long turn; an app from before `pack` still gets all of it.
        let whole = out.pack == Pack::No;
        frames.extend(self.sessions.values().filter(|s| !s.hidden && hears(&s.id)).filter(|s| active.is_none() || active == Some(s.id.as_str())
            || s.running || s.failed || !s.perm_pending.is_empty() || s.session_id.is_none())
            .flat_map(|s| s.journal.iter().filter(|f| whole || f.is_state()).cloned()));
        frames.extend(self.codex_router.journals(active, hears));
        frames.push(Frame::text(json!({ "type": "daemonRestoreDone" }).to_string()));
        // The app's chats show with the first of these two; the list may come a moment later.
        out.answer_all(frames);
        let mut list = self.book.frame(&tabs);
        self.add_specs(&mut list);
        out.answer_all(vec![Frame::text(list.to_string())]);
        // The spare after the app has what it asked for.
        self.later(3000, Ev::Upkeep);
    }

    /// The chat that holds each conversation now: of two on one conversation (each app opened it
    /// from its list), the one with a turn running, else the one with a live claude, else the
    /// one that took it last. Every app opens the conversation under this chat (chatList's `tab`).
    fn canonical_tabs(&self) -> HashMap<String, String> {
        let mut best: HashMap<String, &Session> = HashMap::new();
        for s in self.sessions.values() {
            let Some(sid) = s.session_id.as_ref().filter(|_| !self.incognito.has(&s.id)) else { continue };
            let rank = |s: &Session| (s.running, s.stdin.is_some(), s.took_at, s.id.clone());
            if best.get(sid).map_or(true, |b| rank(s) > rank(b)) {
                best.insert(sid.clone(), s);
            }
        }
        let mut tabs: HashMap<String, String> = best.into_iter().map(|(sid, s)| (sid, s.id.clone())).collect();
        for (sid, id) in self.codex_router.tabs().filter(|(_, id)| !self.incognito.has(id)) {
            tabs.entry(sid.clone()).or_insert_with(|| id.clone());
        }
        tabs
    }

    /// ChatGPT chats in the chat list, as Claude's get there from broadcast_chat: the first
    /// prompt's words and the time, so every app names and orders them alike.
    fn codex_moves(&mut self) {
        for line in self.codex_router.take_moves() {
            if str_of(&line, "tab").is_some_and(|id| self.incognito.has(id)) { continue; }
            self.book.touch(line.clone());
            self.send_all(json!({ "type": "cloudSessions", "reqId": "live", "sessions": [line] }));
        }
    }

    /// A chat's settings for chatList's `spec`, Claude's or ChatGPT's.
    fn spec_of(&self, id: &str) -> Option<Value> {
        match self.sessions.get(id) {
            Some(s) => Some(json!({ "model": s.model, "effort": s.effort, "permissionMode": s.mode })),
            None => self.codex_router.spec(id),
        }
    }

    /// The settings of the chat that holds each conversation (`spec`: model, effort, mode): an app
    /// that opens the conversation takes them, so it shows what runs and never restarts the
    /// chat with settings of its own.
    fn add_specs(&self, frame: &mut Value) {
        for c in frame.get_mut("chats").and_then(Value::as_array_mut).into_iter().flatten() {
            let Some(spec) = c.get("tab").and_then(Value::as_str).and_then(|t| self.spec_of(t)) else { continue };
            c["spec"] = spec;
        }
    }

    /// Sends what changed in the chat list to every app: a name, a removal, a conversation that
    /// moved, or a different chat holding a conversation.
    fn send_book(&mut self) {
        let tabs = self.canonical_tabs();
        // The chat and its settings: another app switching the model is news too.
        let marks: HashMap<String, String> = tabs.iter().filter_map(|(sid, id)| self.spec_of(id)
            .map(|spec| (sid.clone(), format!("{id}|{spec}")))).collect();
        if marks != self.book_tabs {
            for sid in marks.keys().chain(self.book_tabs.keys()) {
                if marks.get(sid) != self.book_tabs.get(sid) {
                    self.book.mark(sid);
                }
            }
            self.book_tabs = marks;
        }
        if self.clients.is_empty() {
            return;
        }
        if let Some(mut frame) = self.book.take_changes(&tabs) {
            self.add_specs(&mut frame);
            self.send_all(frame);
        }
    }

    // ---- claude ---------------------------------------------------------------------------

    /// `start` from the panel (or a restart): the chat in its folder, with its settings. A panel that
    /// reconnected without knowing the chat is mid-turn asks again; that keeps the turn. A claude
    /// that is up takes new settings as it is. `lazy`: the app says when the user is about to
    /// write (chatWake), so a chat that is only looked at starts no process.
    fn start(&mut self, id: &str, msg: &Value, restart: bool) {
        let cwd = string_of(msg, "cwd").unwrap_or_default();
        let resume = string_of(msg, "resume");
        let agent = str_of(msg, "agent").unwrap_or("claude");
        let acp = acp::AGENTS.contains(&agent);
        if (!acp && agent != "claude") || resume.as_deref().is_some_and(|sid| !acp::matches_agent(agent, sid)) {
            self.send(json!({ "type": "error", "id": id, "message": "The selected agent cannot resume this conversation." }));
            return;
        }
        let want = Spec { model: string_of(msg, "model"), effort: string_of(msg, "effort"),
            mode: warm::mode(str_of(msg, "permissionMode")) };
        let lazy = msg.get("lazy").and_then(Value::as_bool) == Some(true);
        let here = self.sessions.get(id).is_some_and(|s| s.agent == agent && (cwd.is_empty() || same_folder(&s.cwd, &cwd))
            && (resume.is_none() || s.session_id.is_none() || resume == s.session_id));
        if let Some(s) = self.sessions.get_mut(id).filter(|_| here) {
            let live = s.stdin.is_some();
            // An idle claude is kept: another app opening the chat (under the id chatList gave
            // it) must not restart it.
            let keep = if !restart && (live || s.blocked) && (s.running || s.in_turn) {
                true
            } else if acp {
                !restart && live && s.spec() == want
            } else if !s.started || s.running || s.in_turn {
                false
            } else if !live {
                s.set_spec(want.clone());
                true
            } else {
                // A sign-in since it started: a new process, unless jobs run under this one.
                let from = s.spec();
                (s.tasks || s.sign_in == warm::sign_in()) && self.change(id, &from, want.clone())
            };
            if keep {
                let s = self.sessions.get_mut(id).unwrap();
                s.hidden = false;
                s.used_at = now_ms();
                let (cwd, new) = (s.cwd.clone(), s.session_id.is_none());
                self.live_dirty = true;
                self.opened_cwds.insert(cwd.clone());
                self.cwd_by_id.insert(id.to_owned(), cwd.clone());
                self.chat_open(id, cwd, new.then_some(want));
                if !lazy { self.wake(id); }
                return;
            }
        }
        if restart {
            self.send_all(json!({ "type": "interrupted", "id": id }));
        }
        let rc_on = self.sessions.get(id).and_then(|s| s.rc_on.clone());
        let title = self.sessions.get(id).and_then(|s| s.title.clone());
        // Right after a host restart the app can be here before resume().
        let prompt_ids = self.sessions.get(id).map(|s| s.prompt_ids.clone())
            .or_else(|| resume.as_ref().and_then(|sid| self.orphans.get(sid)).map(saved_prompt_ids)).unwrap_or_default();
        self.kill(id);
        // The same conversation opened in another app (from its history): this chat has it now,
        // and every app opens it here (chatList). A claude the other chat has up comes over when
        // it is needed (wake).
        if let Some(sid) = resume.as_deref() {
            self.sessions.retain(|o, s| o == id || s.session_id.as_deref() != Some(sid) || s.stdin.is_some() || s.running);
        }
        // No silent fallback to $HOME: a chat runs in a real folder the user chose.
        if cwd.is_empty() || !crate::cloud_files::real_path(&cwd).is_dir() {
            self.sessions.remove(id);
            self.send(json!({ "type": "needsFolder", "id": id, "message": "Choose a project folder to start a session." }));
            return;
        }
        self.opened_cwds.insert(cwd.clone());
        self.cwd_by_id.insert(id.to_owned(), cwd.clone());
        let new = resume.is_none();
        let mut s = Session::new(id, agent, cwd.clone(), want.clone(), resume);
        (s.rc_on, s.title, s.prompt_ids, s.started) = (rc_on, title, prompt_ids, !acp);
        self.sessions.insert(id.to_owned(), s);
        self.live_dirty = true;
        if acp {
            // Reuses the host's channels: no process until a prompt.
            self.spawn(id);
            self.ensure_commands(id, Some(cwd), want.model);
            return;
        }
        self.chat_open(id, cwd, new.then_some(want));
        if !lazy { self.wake(id); }
    }

    /// Tells the apps a Claude chat is ready to take a prompt. `new`: a chat without a
    /// conversation yet, whose folder and settings are the next spare's.
    fn chat_open(&mut self, id: &str, cwd: String, new: Option<Spec>) {
        let Some(s) = self.sessions.get(id) else { return };
        let (frame, model) = (s.started_frame(), s.model.clone());
        self.send_chat(id, frame);
        self.ensure_commands(id, Some(cwd.clone()), model);
        // Not a bot's: its folder is no place for the user's next chat.
        if self.incognito.has(id) || crate::bots::is_home(&cwd) { return; }
        if let Some(spec) = new {
            self.spare_for = Some((cwd, spec));
            self.check_folder(SPARE);
        } else if self.spare_for.is_none() {
            // No new chat yet: it will most likely be like this one.
            self.spare_for = self.sessions.get(id).map(|s| (cwd, s.spec()));
        }
    }

    /// The claude of this chat, up: the user is about to write, or has. The one another chat
    /// has on the same conversation, the spare for a new chat, else a new process.
    fn wake(&mut self, id: &str) {
        let Some(s) = self.sessions.get_mut(id).filter(|s| s.agent == "claude" && s.started) else { return };
        s.used_at = now_ms();
        self.live_dirty = true;
        if s.stdin.is_some() {
            if !s.busy() && s.sign_in != warm::sign_in() {
                self.respawn(id);
            } else if !s.saw_init && now_ms().saturating_sub(s.spawned_at) > 60_000 {
                self.check_folder(id);
            }
            return;
        }
        let (want, cwd) = (s.spec(), s.cwd.clone());
        let from = match s.session_id.clone() {
            // A claude with a config folder of its own: never the spare, never another chat's.
            _ if self.incognito.has(id) => None,
            Some(sid) => self.sessions.values().find(|o| o.id != id && o.stdin.is_some() && o.session_id.as_ref() == Some(&sid)),
            None => self.sessions.get(SPARE).filter(|o| o.stdin.is_some() && same_folder(&o.cwd, &cwd) && o.sign_in == warm::sign_in()
                && warm::changes(&o.spec(), &want).is_some()),
        };
        let Some((from, had, turning)) = from.map(|o| (o.id.clone(), o.spec(), o.running || o.in_turn || o.stopping.is_some())) else {
            self.spawn(id);
            self.trim();
            return;
        };
        if turning {
            // Two claudes would each write turns the other never saw (release goes on from here).
            self.sessions.get_mut(id).unwrap().blocked = true;
            return;
        }
        log!("{id} takes the claude of {from}");
        self.adopt(&from, id);
        if from == SPARE {
            self.later(10_000, Ev::Upkeep);
        } else {
            self.send_all(json!({ "type": "exit", "id": from, "code": 0 }));
        }
        if !self.change(id, &had, want) {
            self.respawn(id);
        }
    }

    /// Hands a claude that is up to another chat; the chat it had leaves this host.
    fn adopt(&mut self, from: &str, to: &str) {
        let Some(o) = self.sessions.remove(from) else { return };
        let Some(s) = self.sessions.get_mut(to) else { return };
        self.moved.insert(o.gen, to.to_owned());
        (s.gen, s.pid, s.stdin, s.kill, s.born, s.spawned_at) = (o.gen, o.pid, o.stdin, o.kill, o.born, o.spawned_at);
        (s.saw_init, s.resumed, s.up, s.stderr, s.relay) = (o.saw_init, o.resumed, o.up, o.stderr, o.relay);
        (s.sign_in, s.stamp, s.waits, s.tasks, s.timers) = (o.sign_in, o.stamp, o.waits, o.tasks, o.timers);
        s.jobs = o.jobs;
        (s.ctrl_pending, s.rc_on, s.rc_rearm) = (o.ctrl_pending, o.rc_on.or(s.rc_on.take()), o.rc_rearm);
        s.started = true;
        self.live_dirty = true;
    }

    /// The chat a claude's output is for (adopt).
    fn owner(&self, gen: u64, id: String) -> String {
        self.moved.get(&gen).cloned().unwrap_or(id)
    }

    /// Gives a claude that is up new settings. False when it needs a new process (warm::changes).
    /// Prompts wait for its answer: none runs with the settings the user just left.
    fn change(&mut self, id: &str, from: &Spec, to: Spec) -> bool {
        let Some(requests) = warm::changes(from, &to) else { return false };
        let Some(s) = self.sessions.get_mut(id) else { return false };
        s.set_spec(to);
        self.live_dirty = true;
        let (gen, any) = (s.gen, !requests.is_empty());
        for request in requests {
            let rid = self.control(id, "set", request);
            if let Some(s) = self.sessions.get_mut(id) { s.waits.insert(rid); }
        }
        if any { self.later(SETTINGS_MS, Ev::Unsettled { gen, stop: 0 }); }
        true
    }

    /// Sends claude a control request of ours; its id begins with `kind`.
    fn control(&mut self, id: &str, kind: &str, request: Value) -> String {
        let rid = format!("{kind}-{}", self.next_ctrl);
        self.next_ctrl += 1;
        self.write_child(id, json!({ "type": "control_request", "request_id": rid, "request": request }));
        rid
    }

    fn later(&self, ms: u64, ev: Ev) {
        let tx = self.tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            let _ = tx.send(ev);
        });
    }

    /// Stop. claude ends the turn itself, in milliseconds, and stays up for the next prompt with
    /// its background jobs; one that has not by STOP_MS, or has not begun the turn, is ended
    /// and the conversation resumed in a fresh one. Its last words on the turn are dropped.
    fn stop_turn(&mut self, id: &str) {
        let Some(s) = self.sessions.get_mut(id) else { return };
        s.held.clear();
        let claude = s.agent == "claude";
        let begun = claude && s.stdin.is_some() && s.in_turn && s.pending.is_empty() && s.stopping.is_none();
        // Nothing of this prompt has gone to claude: it waited here.
        let waited = claude && (s.blocked || s.stopping.is_some() || (s.pending.is_empty() && !s.in_turn));
        if !begun && !waited {
            self.send_chat(id, json!({ "type": "interrupted", "id": id }));
            self.respawn(id);
            return;
        }
        s.running = false;
        s.blocked = false;
        let gen = s.gen;
        let asks: Vec<String> = s.perm_pending.drain().map(|(rid, _)| rid).collect();
        for rid in asks {
            self.send_chat(id, json!({ "type": "permissionCancel", "id": id, "requestId": rid }));
        }
        if begun {
            let stop = self.next_ctrl;
            self.control(id, "stop", json!({ "subtype": "interrupt" }));
            if let Some(s) = self.sessions.get_mut(id) { s.stopping = Some(stop); }
            self.later(STOP_MS, Ev::Unsettled { gen, stop });
        }
        // respawn: the same claude goes on, so the panel waits for no new one.
        self.send_chat(id, json!({ "type": "interrupted", "id": id, "respawn": false }));
        if let Some(frame) = self.sessions.get(id).map(Session::started_frame) { self.send_chat(id, frame); }
    }

    fn unsettled(&mut self, gen: u64, stop: u64) {
        let late = |s: &&Session| s.gen == gen && if stop == 0 { !s.waits.is_empty() } else { s.stopping == Some(stop) };
        if let Some(id) = self.sessions.values().find(late).map(|s| s.id.clone()) {
            log!("claude for {id} did not take {}: starting another", if stop == 0 { "its new settings" } else { "a Stop" });
            self.replace(&id);
        }
    }

    /// A new process with the chat's settings, and the prompts that waited for the old one.
    fn replace(&mut self, id: &str) {
        let running = self.sessions.get(id).is_some_and(|s| !s.held.is_empty());
        self.respawn(id);
        if let Some(s) = self.sessions.get_mut(id) { s.running = running; }
        self.flush(id);
    }

    /// Writes the prompts that waited, when nothing keeps them any more.
    fn flush(&mut self, id: &str) {
        let Some(s) = self.sessions.get_mut(id).filter(|s| !s.blocked && s.stopping.is_none() && s.waits.is_empty()) else { return };
        for line in std::mem::take(&mut s.held) {
            self.write_prompt(id, line);
        }
    }

    /// Goes on with the chats that waited for another chat's turn on their conversation.
    fn release(&mut self) {
        let free: Vec<String> = self.sessions.values().filter(|s| s.blocked && !self.sessions.values()
            .any(|o| o.id != s.id && o.stdin.is_some() && o.session_id == s.session_id && (o.running || o.in_turn || o.stopping.is_some())))
            .map(|s| s.id.clone()).collect();
        for id in free {
            if let Some(s) = self.sessions.get_mut(&id) { s.blocked = false; }
            self.wake(&id);
            self.flush(&id);
        }
    }

    /// Reads the chat's folder again (warm::folder_stamp) for a claude that has had no prompt.
    fn check_folder(&self, id: &str) {
        let Some(s) = self.sessions.get(id).filter(|s| s.stdin.is_some() && !s.saw_init) else { return };
        let (tx, gen, cwd) = (self.tx.clone(), s.gen, crate::cloud_files::real_path(&s.cwd));
        tokio::task::spawn_blocking(move || { let _ = tx.send(Ev::Stamp { gen, stamp: warm::folder_stamp(&cwd) }); });
    }

    fn stamped(&mut self, gen: u64, stamp: u64) {
        let Some(s) = self.sessions.values_mut().find(|s| s.gen == gen) else { return };
        if s.stamp == 0 {
            s.stamp = stamp;
        } else if s.stamp != stamp && !s.saw_init && !s.busy() {
            let id = s.id.clone();
            log!("the folder of {id} changed since its claude started: starting another");
            self.respawn(&id);
        }
    }

    /// Ends the claudes used least when there are many or memory is short, never one that is
    /// doing something. Their chats stay as they are and start one again when needed.
    fn trim(&mut self) {
        let idle = self.sessions.values().filter(|s| s.agent == "claude" && s.id != SPARE && s.stdin.is_some() && !s.busy())
            .map(|s| (s.id.clone(), s.used_at)).collect();
        for id in warm::surplus(idle, now_ms(), warm::memory_tight()) {
            log!("ending the idle claude of {id}");
            self.kill(&id);
            if let Some(s) = self.sessions.get_mut(&id) { s.started = true; }
        }
    }

    /// Ends what nobody uses, and keeps a spare for the next new chat while an app is in use.
    fn upkeep(&mut self) {
        self.trim();
        let now = now_ms();
        let want = self.spare_for.clone().filter(|(cwd, _)| !self.clients.is_empty() && now.saturating_sub(self.last_activity) < SPARE_MS
            && !warm::memory_tight() && crate::cloud_files::real_path(cwd).is_dir());
        if let Some(s) = self.sessions.get(SPARE) {
            let fits = want.as_ref().is_some_and(|(cwd, spec)| same_folder(&s.cwd, cwd) && now.saturating_sub(s.spawned_at) < SPARE_MS
                && warm::changes(&s.spec(), spec).is_some());
            if fits { return; }
            self.kill(SPARE);
            self.sessions.remove(SPARE);
        }
        let Some((cwd, spec)) = want else { return };
        let mut s = Session::new(SPARE, "claude", cwd, spec, None);
        s.hidden = true;
        self.sessions.insert(SPARE.into(), s);
        self.spawn(SPARE);
    }

    /// A chat in use when the last host ended: its claude again, before anyone asks.
    fn resume(&mut self, chat: Value) {
        let get = |k: &str| string_of(&chat, k).unwrap_or_default();
        let (id, cwd, sid) = (get("id"), get("cwd"), get("sessionId"));
        if self.sessions.contains_key(&id) || self.sessions.values().any(|s| s.session_id.as_deref() == Some(sid.as_str()))
            || warm::memory_tight() || !crate::cloud_files::real_path(&cwd).is_dir() {
            return;
        }
        let mut s = Session::new(&id, "claude", cwd, Spec::from_json(&chat), Some(sid));
        s.hidden = true;
        s.title = string_of(&chat, "title");
        s.used_at = chat.get("usedAt").and_then(Value::as_u64).unwrap_or(0);
        s.prompt_ids = saved_prompt_ids(&chat);
        self.sessions.insert(id.clone(), s);
        self.spawn(&id);
    }

    /// live.json: the chats in use and their processes, for the next host (resume, end_orphan).
    fn save_live(&mut self) {
        if !std::mem::take(&mut self.live_dirty) { return; }
        let mut chats: Vec<Value> = Vec::new();
        for s in self.sessions.values().filter(|s| s.agent == "claude" && !self.incognito.has(&s.id)) {
            let Some(sid) = &s.session_id else { continue };
            let mut c = s.spec().json();
            for (k, v) in [("id", json!(s.id)), ("cwd", json!(s.cwd)), ("sessionId", json!(sid)), ("title", json!(s.title)),
                ("usedAt", json!(s.used_at)), ("pid", json!(s.pid)), ("born", json!(s.born)), ("promptIds", json!(s.prompt_ids))] { c[k] = v; }
            chats.push(c);
        }
        chats.extend(self.orphans.iter().filter(|(_, c)| !str_of(c, "id").is_some_and(|id| self.incognito.has(id))).filter(|(sid, _)| !self.sessions.values().any(|s| s.session_id.as_ref() == Some(sid))).map(|(_, c)| c.clone()));
        chats.sort_by_key(|c| std::cmp::Reverse(c["usedAt"].as_u64()));
        chats.truncate(40);
        let spare = self.spare_for.as_ref().map(|(cwd, spec)| { let mut v = spec.json(); v["cwd"] = json!(cwd); v });
        let text = json!({ "chats": chats, "spare": spare }).to_string();
        if text != self.live_saved {
            let _ = write_private(&warm::live_path(&self.opts.state), text.as_bytes());
            self.live_saved = text;
        }
    }

    /// Kill and start again with the same session.
    fn respawn(&mut self, id: &str) {
        self.kill(id);
        if let Some(s) = self.sessions.get_mut(id) {
            s.running = false;
        }
        self.spawn(id);
    }

    /// Ends the chat's claude. Late output from it is ignored, and an ask still waiting on the
    /// user is withdrawn, or its card would wait on a process that can't hear the answer.
    fn kill(&mut self, id: &str) {
        let mut withdrawn = Vec::new();
        if let Some(pid) = self.sessions.get_mut(id).and_then(|s| s.pid.take()) {
            self.recent_claudes.add(pid);
        }
        if let Some(s) = self.sessions.get_mut(id) {
            s.gen = 0;
            s.stdin = None;
            if let Some(k) = s.kill.take() {
                let _ = k.send(());
            }
            s.started = false;
            s.born = None;
            (s.up, s.in_turn, s.tasks, s.timers, s.stopping) = (false, false, false, false, None);
            s.jobs = Default::default();
            s.waits.clear();
            s.pending.clear();
            withdrawn = s.perm_pending.drain().map(|(rid, _)| rid).collect();
            s.ctrl_pending.clear();
        }
        for rid in withdrawn {
            self.send_chat(id, json!({ "type": "permissionCancel", "id": id, "requestId": rid }));
        }
        let _ = std::fs::remove_file(self.mcp_config_path(id));
        self.live_dirty = true;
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
        let acp = self.sessions.get(id).is_some_and(|s| s.agent != "claude");
        let relay = if acp { id.to_owned() } else { format!("claude-{gen}") };
        let server = |toolset: &str| json!({
            "command": exe,
            "args": ["mcp", "--toolset", toolset, "--session", relay, "--socket", self.relay_socket],
            "env": { "LIZARD_BOT_RELAY_TOKEN": self.relay_token },
        });
        // The relay token goes in on stdin, or in an owner-only file, never on argv.
        let mut servers = json!({ "mac": server("mac"), "browser": server("browser") });
        if let Some(cb) = &self.cloud_browser { servers["camoufox"] = cb.clone(); }
        for (name, own) in self.bot_servers(id) { servers[name] = own; }
        if let Some(s) = self.sessions.get_mut(id).filter(|s| acp::AGENTS.contains(&s.agent.as_str())) {
            // Reuse the host's chat, permission and replay channels. No CLI process or
            // network request until a prompt arrives, including on restore of old tabs.
            let options = acp::Options {
                agent: s.agent.clone(), cwd: s.cwd.clone(), state: self.opts.state.clone(),
                resume: s.session_id.clone(), servers,
                model: s.model.clone(), effort: s.effort.clone(), mode: s.mode.clone(),
            };
            let (input, rx) = mpsc::unbounded_channel();
            let (kill, stop) = oneshot::channel();
            s.gen = gen;
            s.started = true;
            s.saw_init = false;
            s.stdin = Some(input);
            s.kill = Some(kill);
            let (tx, tab) = (self.tx.clone(), id.to_owned());
            tokio::spawn(async move {
                let emit = |line| { let _ = tx.send(Ev::Claude { id: tab.clone(), gen, line }); };
                tokio::select! {
                    _ = acp::run(options, rx, emit) => (),
                    _ = stop => (),
                }
            });
            let started = json!({ "type": "started", "id": id, "agent": s.agent, "cwd": s.cwd, "model": s.model, "effort": s.effort, "permissionMode": s.mode });
            self.send_chat(id, started);
            return;
        }
        if self.mcp_by_flag {
            if let Err(e) = write_private(&mcp_path, json!({ "mcpServers": servers }).to_string().as_bytes()) {
                log!("mcp config for {id}: {e}");
            }
        }
        // What the last host left on this conversation ends first: two must never write it.
        if let Some(o) = self.sessions.get(id).and_then(|s| s.session_id.as_ref()).and_then(|sid| self.orphans.remove(sid)) {
            warm::end_orphan(&o, Duration::ZERO);
        }
        let Some(s) = self.sessions.get_mut(id) else { return };
        let mut args: Vec<String> = ["-p", "--input-format", "stream-json", "--output-format", "stream-json",
            "--include-partial-messages", "--verbose", "--permission-prompt-tool", "stdio"].iter().map(|a| a.to_string()).collect();
        // The second flag lets a claude that began with a plan go on to the work without a new process.
        args.extend(["--permission-mode".into(), s.mode.clone(), "--allow-dangerously-skip-permissions".into()]);
        if let Some(m) = s.model.as_ref().filter(|m| m.as_str() != "default") { args.extend(["--model".into(), m.clone()]); }
        // "ultracode" is no --effort value: it is xhigh plus the dynamic-workflow setting.
        match s.effort.as_deref() {
            Some("ultracode") => args.extend(["--effort".into(), "xhigh".into(), "--settings".into(), r#"{"ultracode":true}"#.into()]),
            Some(e) => args.extend(["--effort".into(), e.to_owned()]),
            None => {}
        }
        if let Some(r) = &s.session_id { args.extend(["--resume".into(), r.clone()]); }
        // Attachments the user picked in the panel: claude may read them without an ask.
        if let Ok(dir) = crate::cloud_files::make_stash_dir() { args.extend(["--add-dir".into(), dir.to_string_lossy().into_owned()]); }
        if let Some(dir) = &self.skill_dir { args.extend(["--plugin-dir".into(), dir.to_string_lossy().into_owned()]); }
        if self.mcp_by_flag { args.extend(["--mcp-config".into(), mcp_path.to_string_lossy().into_owned()]); }
        let cloud = self.cloud_browser.is_some();
        args.extend(["--append-system-prompt".into(), crate::briefing::system_prompt(self.skill_dir.is_some(), cloud)]);

        let on_pi = s.model.as_deref().is_some_and(|m| crate::own_models::is(Some(m)) && self.own_models.on_pi(m));
        let mut cmd = if on_pi { Command::new(&self.exe) } else { Command::new("claude") };
        if on_pi { cmd.arg("pi"); }
        cmd.args(&args).current_dir(crate::cloud_files::real_path(&s.cwd));
        crate::briefing::apply_env(&mut cmd);
        if crate::own_models::is(s.model.as_deref()) {
            let Some(own) = self.own_models.env(s.model.as_deref().unwrap_or("")) else {
                s.started = false;
                self.send(json!({ "type": "error", "id": id, "message": "This model was removed. Pick another one." }));
                return;
            };
            // Only this model's sign-in: Claude's must not go there.
            for name in ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] { cmd.env_remove(name); }
            cmd.envs(own);
        }
        if self.incognito.has(id) {
            match self.incognito.claude_env(id, &home()) {
                Ok(own) => { cmd.envs(own); }
                // Without its own folder the chat would be saved: it does not start.
                Err(e) => {
                    s.started = false;
                    self.send(json!({ "type": "error", "id": id, "message": format!("Failed to start an incognito chat: {e}") }));
                    return;
                }
            }
        }
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        let mut child: Child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                s.started = false;
                self.send(json!({ "type": "error", "id": id, "message": format!("Failed to start {}: {e}", if on_pi { "Pi" } else { "claude" }) }));
                return;
            }
        };
        s.gen = gen;
        s.pid = child.id();
        s.born = s.pid.and_then(warm::born);
        s.spawned_at = now_ms();
        s.sign_in = warm::sign_in();
        s.stamp = 0;
        s.relay = relay;
        s.saw_init = false;
        // A chat that was open without a claude has told the apps so.
        let told = std::mem::replace(&mut s.started, true);
        s.rc_rearm = s.rc_on.is_some();
        s.stderr.clear();
        s.resumed = s.session_id.is_some();
        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let (kill_tx, kill_rx) = oneshot::channel::<()>();
        s.stdin = Some(stdin_tx);
        s.kill = Some(kill_tx);
        let started = s.started_frame();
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
                _ = kill_rx => {
                    let _ = child.kill().await;
                    let _ = tx.send(Ev::Killed { id: sid, gen });
                    return;
                }
            };
            let _ = tx.send(Ev::Exit { id: sid, gen, code });
        });
        // Our MCP servers by control request, before any prompt: with --mcp-config claude waits
        // for every server the user has, however slow, where by itself it gives them two
        // seconds and lets the late ones join.
        if !self.mcp_by_flag {
            self.control(id, "mcp", json!({ "subtype": "mcp_set_servers", "servers": servers }));
        }
        self.live_dirty = true;
        if !told { self.send_chat(id, started); }
        self.check_folder(id);
    }

    /// The `commands` frame for a chat's folder: cached, or found by a throwaway claude.
    fn ensure_commands(&mut self, id: &str, cwd: Option<String>, model: Option<String>) {
        let cwd = crate::commands::folder(cwd.as_deref(), &home());
        match self.commands.request(id, &cwd) {
            crate::commands::Next::Send(frame) => self.send(frame),
            crate::commands::Next::Wait => {}
            crate::commands::Next::Probe => {
                let mut probe = crate::commands::Probe::new(&crate::cloud_files::real_path(&cwd).to_string_lossy(), model.filter(|m| !crate::own_models::is(Some(m))));
                probe.env = crate::briefing::child_env();
                probe.plugin_dir = self.skill_dir.clone();
                let tx = self.tx.clone();
                tokio::spawn(async move {
                    let found = probe.run().await;
                    let _ = tx.send(Ev::CommandsDone { cwd, found });
                });
            }
        }
    }

    /// The settings files the panel edits (CLAUDE.md, hooks, MCP servers, plugins).
    fn config_file(&mut self, id: &str, msg: &Value, write: bool) {
        let home = home();
        let own = self.sessions.get(id).map(|s| s.cwd.clone()).or_else(|| self.cwd_by_id.get(id).cloned());
        let folders = crate::claude_config::Folders { home: &home, own: own.as_deref(), opened: &self.opened_cwds };
        let reply = if write { crate::claude_config::write(id, msg, &folders) } else { crate::claude_config::read(id, msg, &folders) };
        self.send(reply);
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
        if let Some(s) = self.sessions.get_mut(id).filter(|s| s.title.is_none()) {
            let title = transcript::prompt_title(text);
            if !title.is_empty() { s.title = Some(title); }
        }
        if !text.trim().is_empty() || content.is_empty() {
            content.push(json!({ "type": "text", "text": text }));
        }
        let line = json!({ "type": "user", "message": { "role": "user", "content": content } });
        let Some(s) = self.sessions.get_mut(id) else {
            self.send(json!({ "type": "error", "id": id, "message": "No active session. Start one first." }));
            return;
        };
        if str_of(msg, "agent").is_some_and(|a| a != s.agent) {
            self.send(json!({ "type": "error", "id": id, "message": "The chat changed agents. Reopen it before sending." }));
            return;
        }
        s.hidden = false;
        // The app sent it again, not knowing that it had arrived: once is enough.
        let prompt_id = string_of(msg, "promptId");
        if let Some(pid) = prompt_id.as_ref().filter(|p| s.prompt_ids.contains(p)) {
            self.send(json!({ "type": "promptAck", "id": id, "promptId": pid }));
            return;
        }
        s.used_at = now_ms();
        self.live_dirty = true;
        // Not up: it starts now (or comes from another chat), and the prompt goes to it.
        if s.stdin.is_none() && s.started && s.agent == "claude" { self.wake(id); }
        let Some(s) = self.sessions.get_mut(id) else { return };
        if s.stdin.is_none() && !s.blocked {
            self.send(json!({ "type": "error", "id": id, "message": "No active session. Start one first." }));
            return;
        }
        if !s.running {
            s.journal.clear();
            s.stream_frames.clear();
            s.turn_started_at = now_ms();
        }
        s.running = true;
        s.failed = false;
        s.submitted = true;
        // promptAck tells the app that sent it the prompt arrived. A connection that drops as it
        // goes may lose the ack too: the app then finds the id in attach's promptIds, or sends
        // the prompt again (Web/pwa/resend.inc.js).
        let starting = s.agent == "claude" && !s.up;
        let waits = s.blocked || s.stopping.is_some() || !s.waits.is_empty();
        if waits { s.held.push(line.clone()); }
        if waits || self.write_prompt(id, line) {
            if let Some(pid) = prompt_id {
                if let Some(s) = self.sessions.get_mut(id) {
                    s.prompt_ids.push(pid.clone());
                    let extra = s.prompt_ids.len().saturating_sub(16);
                    s.prompt_ids.drain(..extra);
                }
                self.send(json!({ "type": "promptAck", "id": id, "promptId": pid }));
            }
        }
        // The other apps show the prompt in this chat too, before its reply streams in: each app
        // draws the prompts it sends itself, so another app on the same chat showed the reply
        // run on into the last one, without the words that asked it (Web/pwa/chat-sync.inc.js).
        // turnIndex: an edit, which cuts the chat back to that turn first.
        // promptId: the app that sent it may be back on a new connection already.
        let echo = json!({ "type": "promptElsewhere", "id": id, "text": text, "promptId": msg.get("promptId").cloned().unwrap_or(Value::Null),
            "images": msg.get("images").cloned().unwrap_or_else(|| json!([])),
            "turnIndex": msg.get("turnIndex").cloned().unwrap_or(Value::Null) });
        self.broadcast(echo, self.origin);
        // The chat says so while its claude comes up (Web/pwa/start.inc.js), in the apps that have
        // just heard of the prompt too.
        if starting { self.broadcast(json!({ "type": "chatStarting", "id": id }), None); }
        self.broadcast_chat(id);
    }

    /// A prompt to claude, kept until it begins the turn: should it end first (a dead --resume, a
    /// process that was gone already), another one gets it (claude_exit).
    fn write_prompt(&mut self, id: &str, line: Value) -> bool {
        if let Some(s) = self.sessions.get_mut(id).filter(|s| s.agent == "claude") {
            s.file_len = session_len(s);
            s.pending.push(line.clone());
        }
        self.write_child(id, line)
    }

    /// The chat in every app's list at once (cloudSessions), when a prompt goes out and when its
    /// reply lands: each app orders its chats by these times (Web/bot/worker.js), so the Mac and
    /// a phone show one order, and a chat used on one moves up on all.
    fn broadcast_chat(&mut self, id: &str) {
        if self.incognito.has(id) || crate::bots::parse(id).is_some() { return; }
        let Some(s) = self.sessions.get(id) else { return };
        if let (Some(sid), Some(title)) = (s.session_id.clone(), s.title.clone()) {
            // tab: the chat that moved it. An app with that tab got its events; one with the same
            // conversation in another tab reads it again (Web/pwa/chat-sync.inc.js).
            let entry = json!({ "agent": s.agent, "sessionId": sid, "cwd": s.cwd, "title": title, "updatedAt": now_ms(), "tab": id });
            self.book.touch(entry.clone());
            self.send_all(json!({ "type": "cloudSessions", "reqId": "live", "sessions": [entry] }));
        }
    }

    fn claude_line(&mut self, id: &str, gen: u64, line: Value) {
        let Some(s) = self.sessions.get_mut(id) else { return };
        if s.gen != gen || gen == 0 {
            return;
        }
        let kind = str_of(&line, "type").unwrap_or("");
        s.up = true;
        if kind == "system" { s.jobs.heard(&line); }
        if kind == "system" && str_of(&line, "subtype") == Some("background_tasks_changed") {
            s.tasks = line.get("tasks").and_then(Value::as_array).is_some_and(|t| !t.is_empty());
        }
        if kind == "assistant" && line.pointer("/message/content").and_then(Value::as_array).into_iter().flatten()
            .any(|b| matches!(str_of(b, "name"), Some("CronCreate" | "ScheduleWakeup" | "Monitor"))) {
            s.timers = true;
        }
        if kind == "user" && transcript::is_note(&line) { return; }
        // A turn the user stopped: the app has ended it. Only the jobs that go on are news.
        if s.stopping.is_some() && kind != "control_response" {
            if kind == "result" {
                s.stopping = None;
                s.in_turn = false;
                self.flush(id);
                return;
            }
            if !(kind == "system" && str_of(&line, "subtype").is_some_and(|t| t.starts_with("task_") || t == "background_tasks_changed")) { return; }
        }
        match kind {
            "control_request" => {
                let req_id = line.get("request_id").cloned().unwrap_or(Value::Null);
                let req = line.get("request").cloned().unwrap_or(Value::Null);
                if str_of(&req, "subtype") == Some("can_use_tool") {
                    let rid = req_id.as_str().unwrap_or("").to_owned();
                    let (tool, input) = (string_of(&req, "tool_name").unwrap_or_default(), req.get("input").cloned().unwrap_or(json!({})));
                    if let Some(response) = warm::answer(&s.mode, &tool, &input) {
                        log!("{id}: {tool} asked, the host said {}: {}", response["behavior"], str_of(&req, "decision_reason").unwrap_or("-"));
                        self.write_child(id, json!({ "type": "control_response", "response": { "subtype": "success", "request_id": rid, "response": response } }));
                        return;
                    }
                    s.perm_pending.insert(rid.clone(), (tool, input.clone()));
                    let ask = json!({ "type": "permission", "id": id, "requestId": rid,
                        "toolName": req.get("tool_name"), "input": input,
                        "suggestions": req.get("permission_suggestions"), "description": req.get("description"),
                        "toolUseId": req.get("tool_use_id") });
                    let note = ask_note(id, &req);
                    self.send_chat(id, ask);
                    self.notify(note);
                } else {
                    // A control request this host does not do: refuse it so claude never waits on it.
                    let refuse = json!({ "type": "control_response", "response": { "subtype": "error", "request_id": req_id,
                        "error": format!("unsupported control request: {}", str_of(&req, "subtype").unwrap_or("?")) } });
                    self.write_child(id, refuse);
                }
            }
            "control_response" => {
                // The answer to a control request we sent (Remote Control); never a transcript event.
                let rid = line.pointer("/response/request_id").and_then(Value::as_str).unwrap_or("").to_owned();
                // Stop on one job: its end comes as events; only a refusal is news.
                if let Some((chat, task, to)) = self.job_stops.remove(&rid) {
                    if line.pointer("/response/subtype").and_then(Value::as_str) != Some("success") {
                        let frame = json!({ "type": "taskStopped", "id": chat, "taskId": task, "ok": false, "error": line.pointer("/response/error") });
                        let _ = self.tx.send(Ev::Send(to, frame));
                    }
                    return;
                }
                let refused = (line.pointer("/response/subtype").and_then(Value::as_str) != Some("success"))
                    .then(|| line.pointer("/response/error").and_then(Value::as_str).unwrap_or("?").to_owned());
                if let Some(error) = refused.as_ref().filter(|_| !rid.starts_with("rc-")) {
                    log!("claude for {id} refused {rid}: {error}");
                    if rid.starts_with("mcp-") {
                        self.mcp_by_flag = true;
                        if !s.busy() { self.respawn(id); }
                        return;
                    }
                }
                if s.waits.remove(&rid) {
                    if refused.is_some() { self.replace(id); } else { self.flush(id); }
                    return;
                }
                if let Some((enabled, name)) = s.ctrl_pending.remove(&rid) {
                    let resp = line.get("response").cloned().unwrap_or(Value::Null);
                    let frame = if str_of(&resp, "subtype") != Some("success") {
                        json!({ "type": "remoteControl", "id": id, "ok": false, "enabled": false,
                            "error": str_of(&resp, "error").unwrap_or("Remote Control failed.") })
                    } else {
                        s.rc_on = if enabled { Some(name) } else { None };
                        let payload = resp.get("response").cloned().unwrap_or(json!({}));
                        json!({ "type": "remoteControl", "id": id, "ok": true, "enabled": enabled,
                            "sessionUrl": payload.get("session_url"), "connectUrl": payload.get("connect_url") })
                    };
                    self.send(frame);
                }
            }
            "control_cancel_request" => {
                let rid = str_of(&line, "request_id").unwrap_or("").to_owned();
                s.perm_pending.remove(&rid);
                self.send_chat(id, json!({ "type": "permissionCancel", "id": id, "requestId": rid }));
            }
            _ => {
                let mut new_sid = false;
                if kind == "system" && str_of(&line, "subtype") == Some("init") {
                    if let Some(sid) = string_of(&line, "session_id") {
                        new_sid = s.session_id.as_deref() != Some(sid.as_str());
                        if let Some(old) = s.replaces.take().filter(|o| *o != sid && !self.incognito.has(id)) {
                            self.book.replace(&old, &sid);
                        }
                        s.session_id = Some(sid);
                    }
                    s.saw_init = true;
                    s.in_turn = true;
                    s.retried = false;
                    s.pending.clear();
                    let prompted = s.running;
                    let cwd = s.cwd.clone();
                    self.live_dirty |= new_sid;
                    if s.rc_rearm {
                        s.rc_rearm = false;
                        let name = s.rc_on.clone().flatten();
                        self.rc_request(id, true, name);
                    }
                    self.commands.learn(&crate::commands::folder(Some(&cwd), &home()), &line);
                    // A new conversation's first prompt went out before claude named it: it joins
                    // every app's list now, not when the reply is in.
                    if new_sid && prompted {
                        self.broadcast_chat(id);
                    }
                }
                // An ACP agent changed its mode: a plan was approved, or it began one itself (acp.rs).
                if let Some(mode) = string_of(&line, "permissionMode").filter(|_| kind == "system" && str_of(&line, "subtype") == Some("mode")) {
                    if let Some(s) = self.sessions.get_mut(id).filter(|s| s.agent != "claude") {
                        s.mode = mode;
                        self.live_dirty = true;
                    }
                }
                if kind == "result" {
                    let at = self.result_time(id);
                    let note = self.bot_result(id, &line);
                    let quiet = note.is_none();
                    if let Some(note) = note { self.notify(note); }
                    self.broadcast_chat(id);
                    let Some(s) = self.sessions.get_mut(id) else { return };
                    s.running = false;
                    s.in_turn = false;
                    s.failed = line.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                    s.last_result_at = at;
                    s.perm_pending.clear();
                    let sid = s.session_id.clone();
                    self.last_activity = now_ms();
                    self.keep_result(id, at, sid);
                    if quiet { self.read_here(id, at); }
                }
                if kind == "assistant" { self.bot_heard(id, &line); }
                let stream = if kind == "stream_event" { line.pointer("/event/type").and_then(Value::as_str).map(str::to_owned) } else { None };
                // Claude answers without a prompt when a background task of its own ends.
                if stream.as_deref() == Some("message_start") && line.get("parent_tool_use_id").map_or(true, Value::is_null) {
                    if let Some(s) = self.sessions.get_mut(id).filter(|s| !s.running) {
                        // The last turn's `result` would tell an app that connects now that
                        // nothing runs here.
                        s.journal.clear();
                        s.stream_frames.clear();
                        s.running = true;
                        s.hidden = false;
                        s.failed = false;
                        s.turn_started_at = now_ms();
                    }
                }
                let thinking_tokens = kind == "system" && str_of(&line, "subtype") == Some("thinking_tokens");
                let data = if kind == "user" && line.get("message").is_some() {
                    let mut l = line;
                    l["message"] = transcript::drop_result_images(l["message"].take());
                    // The tool's own copy of its output (a picture it read, as base64): no app
                    // reads it, and it went to every app and into the journal, megabytes a turn.
                    if let Some(o) = l.as_object_mut() {
                        o.remove("tool_use_result");
                    }
                    l
                } else {
                    line
                };
                let mut frame = json!({ "type": "event", "id": id, "data": data });
                if frame["data"]["type"] == "result" {
                    frame["resultAt"] = self.last_results[id].clone();
                }
                let Some(s) = self.sessions.get_mut(id) else { return };
                let frame = Frame::event(frame, &mut s.block);
                self.send_frame(id, frame);
                if let Some(s) = self.sessions.get_mut(id) {
                    compact_message(&mut s.journal, &mut s.stream_frames, stream.as_deref(), thinking_tokens);
                }
            }
        }
    }

    fn claude_exit(&mut self, id: &str, gen: u64, code: Option<i32>) {
        let Some(s) = self.sessions.get_mut(id) else { return };
        if s.gen != gen {
            return;
        }
        s.gen = 0;
        s.pid = None;
        s.stdin = None;
        s.kill = None;
        s.started = false;
        let was_running = s.running || s.in_turn;
        let pending = std::mem::take(&mut s.pending);
        let lost = s.rc_on.is_some() || s.tasks || s.timers;
        let taken = session_len(s) != s.file_len;
        s.running = false;
        s.perm_pending.clear();
        s.waits.clear();
        (s.pid, s.born, s.in_turn, s.tasks, s.timers, s.stopping) = (None, None, false, false, false, None);
        s.jobs = Default::default();
        self.live_dirty = true;
        // A --resume onto a session claude can no longer read dies before `init`: start a
        // fresh session and give it the prompt the dead one never read.
        if s.resumed && !s.saw_init && s.stderr.contains("No conversation found with session ID") {
            log!("resume failed for {id}; starting a fresh session");
            s.replaces = s.session_id.take().or(s.replaces.take());
            self.again(id, pending);
            return;
        }
        // It ended before it took the prompt: its session file is as it was. Another gets it, once.
        if (!pending.is_empty() && !taken || !s.held.is_empty()) && !std::mem::replace(&mut s.retried, true) {
            let pending = if taken { Vec::new() } else { pending };
            log!("claude for {id} ended ({code:?}) before it took the prompt: starting another");
            self.again(id, pending);
            return;
        }
        // Nobody waits for it and nothing went with it: the next prompt starts another.
        if !was_running && !lost && s.held.is_empty() {
            log!("the idle claude of {id} exited with {code:?}: {}", quiet_stderr(&s.stderr).chars().take(300).collect::<String>());
            s.started = true;
            if id == SPARE {
                if !s.up { self.spare_for = None; }
                self.sessions.remove(SPARE);
            }
            return;
        }
        let stderr = quiet_stderr(&s.stderr);
        s.failed = was_running;
        log!("claude for {id} exited with {code:?}: {}", stderr.chars().take(300).collect::<String>());
        if !stderr.is_empty() {
            self.send_chat(id, json!({ "type": "error", "id": id, "message": stderr }));
        }
        self.send_chat(id, json!({ "type": "exit", "id": id, "code": code.unwrap_or(-1) }));
    }

    /// A new process, and the prompts the last one did not take.
    fn again(&mut self, id: &str, prompts: Vec<Value>) {
        self.spawn(id);
        if let Some(s) = self.sessions.get_mut(id) { s.running = !prompts.is_empty() || !s.held.is_empty(); }
        for p in prompts { self.write_prompt(id, p); }
        self.flush(id);
    }

    fn permission_result(&mut self, id: &str, msg: &Value) {
        let Some(s) = self.sessions.get_mut(id) else { return };
        let rid = str_of(msg, "requestId").unwrap_or("").to_owned();
        // The input claude sent, not the app's copy: a big Write must go back whole.
        let (tool, input) = s.perm_pending.remove(&rid).unwrap_or_else(|| (String::new(), json!({})));
        let claude = s.agent == "claude";
        let response = if str_of(msg, "behavior") == Some("allow") {
            let mut updated = input;
            if let (Some(base), Some(extra)) = (updated.as_object_mut(), msg.get("updatedInput").and_then(Value::as_object)) {
                for (k, v) in extra { base.insert(k.clone(), v.clone()); }
            }
            let mut r = json!({ "behavior": "allow", "updatedInput": updated });
            if tool == "ExitPlanMode" {
                r["updatedPermissions"] = json!([{ "type": "setMode", "mode": warm::WORK, "destination": "session" }]);
            }
            r
        } else {
            let mut r = json!({ "behavior": "deny", "message": str_of(msg, "message").unwrap_or("The user denied this tool use.") });
            if msg.get("interrupt").and_then(Value::as_bool) == Some(true) { r["interrupt"] = json!(true); }
            r
        };
        // Answered on one app: the ask leaves the others (and a replay to an app that connects).
        let cancel = json!({ "type": "permissionCancel", "id": id, "requestId": rid });
        let line = json!({ "type": "control_response", "response": { "subtype": "success", "request_id": rid, "response": response } });
        let planned = claude && tool == "ExitPlanMode" && line.pointer("/response/response/behavior") == Some(&json!("allow"));
        self.write_child(id, line);
        if let Some(s) = self.sessions.get_mut(id) {
            s.journal.push(Frame::text(cancel.to_string()));
        }
        self.broadcast(cancel, self.origin);
        // The plan is approved: the chat works from here on, in every app (as acp.rs says it).
        if planned {
            if let Some(s) = self.sessions.get_mut(id) { s.mode = warm::WORK.into(); }
            self.live_dirty = true;
            self.send_chat(id, json!({ "type": "event", "id": id, "data": { "type": "system", "subtype": "mode", "permissionMode": warm::WORK } }));
        }
    }

    /// Remote Control (claude.ai and the phone app join the chat): a control request to claude.
    fn remote_control(&mut self, id: &str, msg: &Value) {
        if self.incognito.has(id) {
            // It would put the chat in the user's list at claude.ai.
            self.send(json!({ "type": "remoteControl", "id": id, "ok": false, "enabled": false, "error": "Remote Control does not work in an incognito chat." }));
            return;
        }
        self.wake(id);
        if !self.sessions.get(id).map(|s| s.stdin.is_some()).unwrap_or(false) {
            self.send(json!({ "type": "remoteControl", "id": id, "ok": false, "enabled": false, "error": "No active session. Start one first." }));
            return;
        }
        let enabled = msg.get("enabled").and_then(Value::as_bool) != Some(false);
        let name = string_of(msg, "name").map(|n| n.trim().to_owned()).filter(|n| !n.is_empty());
        self.rc_request(id, enabled, name);
    }

    fn rc_request(&mut self, id: &str, enabled: bool, name: Option<String>) {
        let rid = format!("rc-{}", self.next_ctrl);
        self.next_ctrl += 1;
        let mut request = json!({ "subtype": "remote_control", "enabled": enabled });
        if let Some(n) = &name { request["name"] = json!(n); }
        if let Some(s) = self.sessions.get_mut(id) { s.ctrl_pending.insert(rid.clone(), (enabled, name)); }
        if !self.write_child(id, json!({ "type": "control_request", "request_id": rid, "request": request })) {
            if let Some(s) = self.sessions.get_mut(id) { s.ctrl_pending.remove(&rid); }
            self.send(json!({ "type": "remoteControl", "id": id, "ok": false, "enabled": false, "error": "No active session. Start one first." }));
            return;
        }
        // Claude answers when the bridge to claude.ai is up, and a dead child never does.
        let (tx, id) = (self.tx.clone(), id.to_owned());
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(45)).await;
            let _ = tx.send(Ev::CtrlTimeout { id, rid });
        });
    }

    // ---- the Mac's ops ----------------------------------------------------------------

    fn relay_call(&mut self, req: Value, reply: oneshot::Sender<Value>) {
        let op = string_of(&req, "op").unwrap_or_default();
        if op == "bot" || op == "hook" {
            let answer = self.bot_call(&req);
            let _ = reply.send(answer);
            return;
        }
        let args = req.get("args").cloned().unwrap_or(json!({}));
        // To the Mac used last; a phone has no Mac tools.
        let mac = self.clients.iter().filter(|(_, c)| c.kind == "mac").max_by_key(|(_, c)| c.seen).map(|(conn, _)| *conn);
        let Some(mac) = mac else {
            let error = if self.clients.is_empty() {
                "Lizard Crew is not connected right now (the Mac may be asleep or the app closed). Continue with work that does not need the Mac or its browser, and say what you could not do."
            } else {
                "Lizard Crew is open only on the user's phone now, not on the Mac: the Mac and its Chrome can't be reached until the Mac app is open. Use the sandbox (its own Chrome is there for web work), and say what you could not do."
            };
            let _ = reply.send(json!({ "ok": false, "error": error }));
            return;
        };
        let mut session = req.get("session").cloned().unwrap_or(Value::Null);
        if let Some(name) = session.as_str().filter(|s| s.starts_with("codex-")).map(str::to_owned) {
            match self.codex.browser_owner(&name) {
                Some(chat) => session = json!(chat),
                None => {
                    let _ = reply.send(json!({ "ok": false, "error": "This browser session is no longer open." }));
                    return;
                }
            }
        }
        // A claude's tools call by its own name; the chat it works for may have come later.
        if let Some(s) = session.as_str().and_then(|name| self.sessions.values().find(|s| s.relay == name)) {
            session = json!(s.id);
        }
        let bid = self.next_bid;
        self.next_bid += 1;
        self.ops.insert(bid, Pending { reply, conn: mac });
        self.last_activity = now_ms();
        let frame = json!({ "type": "browser", "bid": bid, "op": op, "args": args, "session": session });
        self.send_to(mac, Frame::text(frame.to_string()), None);
        let (tx, wait) = (self.tx.clone(), op_timeout_ms(&op, &args));
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            let _ = tx.send(Ev::OpTimeout { bid });
        });
    }

    // ---- incognito chats (incognito.rs) ---------------------------------------------------------

    /// What an app says of its incognito chats (Web/pwa/incognito.inc.js). True: that was all.
    fn from_incognito(&mut self, kind: &str, id: &str, msg: &Value) -> bool {
        use crate::incognito::Rule;
        let rule = |k: &str| str_of(msg, k).map(|r| Rule::parse(r).unwrap_or(Rule::Leave));
        match kind {
            "start" => {
                let Some(rule) = rule("incognito") else {
                    self.incognito.claim(id, self.origin);
                    return false;
                };
                let agent = str_of(msg, "agent").unwrap_or("claude");
                if !matches!(agent, "claude" | "codex") {
                    // Their CLIs keep each chat in files of their own.
                    self.send(json!({ "type": "error", "id": id, "message": "Incognito chats work with Claude and ChatGPT only." }));
                    return true;
                }
                if !self.incognito.has(id) {
                    // A claude that is up for this chat would save it.
                    self.kill(id);
                    self.sessions.remove(id);
                }
                if !self.incognito.start(id, agent, rule, str_of(msg, "resume").filter(|r| !r.is_empty()), self.origin) {
                    self.send(json!({ "type": "incognitoEnded", "id": id }));
                    return true;
                }
                self.incognito_endpoints();
                false
            }
            "prompt" | "rewind" => {
                self.incognito.prompted(id, str_of(msg, "text").unwrap_or(""), &crate::cloud_files::stash_dir());
                false
            }
            "close" if self.incognito.has(id) => {
                self.drop_incognito(id);
                true
            }
            "incognitoRule" => {
                if let Some(c) = self.incognito.get_mut(id) {
                    if let Some(rule) = rule("rule") { c.rule = rule; }
                    c.left = msg.get("left").and_then(Value::as_bool).unwrap_or(false);
                }
                true
            }
            // The user is writing: an hour from now.
            "incognitoTouch" => {
                if let Some(c) = self.incognito.get_mut(id) { c.last_at = now_ms(); }
                true
            }
            "incognitoEnd" => {
                match self.incognito.get_mut(id) {
                    // Kept a moment for Undo, its turn with it.
                    Some(c) if c.sid().is_some() || c.running => {
                        if c.ended_at == 0 { c.ended_at = now_ms(); }
                        self.later(crate::incognito::GRACE_MS + 100, Ev::IncognitoOver);
                    }
                    Some(_) => self.drop_incognito(id),
                    None => {}
                }
                true
            }
            "incognitoKeep" => {
                match self.incognito.get_mut(id) {
                    Some(c) => (c.ended_at, c.left) = (0, false),
                    None => self.send(json!({ "type": "incognitoEnded", "id": id })),
                }
                true
            }
            "incognitoSave" => {
                let answer = match self.save_incognito(id) {
                    Ok(line) => json!({ "type": "incognitoSaved", "id": id, "ok": true, "title": line["title"], "sessionId": line["sessionId"] }),
                    Err(error) => json!({ "type": "incognitoSaved", "id": id, "ok": false, "error": error }),
                };
                self.send(answer);
                true
            }
            _ => false,
        }
    }

    /// The incognito chats an app that connects has open: their frames go to it from here on, and
    /// it hears which of them ended meanwhile.
    fn claim_incognito(&mut self, msg: &Value) {
        for id in msg.get("incognito").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            if !self.incognito.claim(id, self.origin) {
                self.send(json!({ "type": "incognitoEnded", "id": id }));
            } else {
                self.told.remove(id);
            }
        }
        // Ended in the app while it could not say so. The answer is its proof that they are gone.
        for id in msg.get("incognitoOver").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            self.drop_incognito(id);
            self.send(json!({ "type": "incognitoEnded", "id": id }));
        }
        self.incognito_endpoints();
    }

    /// Pushes about a chat go to the app that has it.
    fn incognito_endpoints(&mut self) {
        let Some(conn) = self.origin else { return };
        let Some(endpoint) = self.clients.get(&conn).map(|c| c.endpoint.clone()).filter(|e| !e.is_empty()) else { return };
        for c in self.incognito.chats.iter_mut().filter(|c| c.owners.contains(&conn)) {
            c.endpoints = vec![endpoint.clone()];
        }
    }

    /// Takes what moved in each chat into its record, and tells its app when it ends.
    fn keep_incognito(&mut self) {
        if self.incognito.chats.is_empty() { return; }
        let codex = self.codex_router.snapshot(Some(""));
        for c in &mut self.incognito.chats {
            if let Some(s) = self.sessions.get(&c.id) {
                (c.cwd, c.spec, c.pid, c.born, c.prompt_ids) = (s.cwd.clone(), s.spec().json(), s.pid, s.born, s.prompt_ids.clone());
                c.running = s.running || s.in_turn;
                if let Some(sid) = &s.session_id { c.note_sid("claude", sid); }
            } else if let Some(v) = codex.iter().find(|v| str_of(v, "id") == Some(&c.id)) {
                (c.cwd, c.spec) = (v.pointer("/spec/cwd").and_then(Value::as_str).unwrap_or("").to_owned(), v["spec"].clone());
                c.running = v["running"] == true;
                // A thread nobody wrote in is in no file.
                if let Some(sid) = str_of(v, "sessionId").filter(|_| v["submitted"] == true) { c.note_sid("codex", sid); }
            } else {
                c.running = false;
            }
        }
        for (_, frame) in self.incognito.changes() { self.send_all(frame); }
    }

    /// Deletes the chats whose time is up.
    fn end_incognito(&mut self) {
        for id in self.incognito.over(now_ms()) { self.drop_incognito(&id); }
    }

    /// Ends a chat now, whatever it does, and deletes it.
    fn drop_incognito(&mut self, id: &str) {
        self.bash.kill_chat(id);
        self.kill(id);
        self.sessions.remove(id);
        self.rewinds.remove(id);
        let Some(chat) = self.incognito.take(id) else { return };
        log!("incognito: deleting a chat");
        let ended = Frame::text(json!({ "type": "incognitoEnded", "id": id }).to_string());
        for conn in &chat.owners { self.send_to(*conn, ended.clone(), Some(wire::chat_key(id))); }
        self.last_results.remove(id);
        self.seen.remove(id);
        self.told.remove(id);
        self.cwd_by_id.remove(id);
        // Its claude from before this host started may still be going.
        let old: Vec<Value> = chat.sids.iter().filter_map(|(_, sid)| self.orphans.remove(sid)).collect();
        let close = json!({ "type": "close", "id": id, "agent": "codex" });
        let codex = chat.agent == "codex" || !chat.threads().is_empty();
        if codex && self.codex_router.claims(&close) { self.codex.handle(&close); }
        let tx = self.tx.clone();
        if !chat.threads().is_empty() {
            self.codex.forget(chat.threads(), move |ok| { let _ = tx.send(Ev::IncognitoGone(Box::new(chat), ok)); });
            return;
        }
        tokio::task::spawn_blocking(move || {
            for o in old { warm::end_orphan(&o, Duration::ZERO); }
            crate::incognito::wipe(&chat, &crate::cloud_files::stash_dir(), &home());
        });
    }

    /// Codex has answered. When it could not delete the chat it is asked again later, and in the
    /// end the chat's file goes without it.
    fn incognito_gone(&mut self, mut chat: crate::incognito::Chat, ok: bool) {
        if !ok && chat.tries < 5 {
            chat.tries += 1;
            self.incognito.retry(chat);
            return;
        }
        tokio::task::spawn_blocking(move || {
            if crate::incognito::codex_gone(&chat, &home()) {
                crate::incognito::wipe(&chat, &crate::cloud_files::stash_dir(), &home());
            }
        });
    }

    /// "Save to chats": the chat becomes one like the others, in every app's list.
    fn save_incognito(&mut self, id: &str) -> Result<Value, String> {
        let chat = self.incognito.get(id).ok_or("This chat has ended.")?;
        if chat.running || self.sessions.get(id).is_some_and(Session::busy) {
            return Err("Save the chat when the reply is in.".into());
        }
        if chat.sid().is_none() { return Err("There is nothing to save yet.".into()); }
        // Its claude writes in the folder that goes: the next prompt starts one like any other.
        if self.sessions.contains_key(id) {
            self.kill(id);
            if let Some(s) = self.sessions.get_mut(id) { s.started = true; }
        }
        let chat = self.incognito.save(id, &home()).map_err(|e| format!("Could not save the chat: {e}"))?;
        let line = chat.line().ok_or("There is nothing to save yet.")?;
        self.book.touch(line.clone());
        self.send_all(json!({ "type": "cloudSessions", "reqId": "live", "sessions": [line.clone()] }));
        if chat.result_at > 0 {
            self.seen.insert(id.to_owned(), json!(chat.result_at));
            let _ = write_private(&self.opts.state.join("seen.json"), self.kept(&self.seen).to_string().as_bytes());
            self.keep_result(id, chat.result_at, chat.sid().map(str::to_owned));
        }
        self.live_dirty = true;
        Ok(line)
    }

    // ---- history, models, sign-in -------------------------------------------------------

    /// The running claude of a chat, which another app may have opened under an id of its own.
    fn live_claude(&self, id: &str, msg: &Value) -> Option<&Session> {
        let sid = str_of(msg, "sessionId");
        let live = |s: &&Session| s.agent == "claude" && s.stdin.is_some();
        self.sessions.get(id).filter(live).or_else(|| self.sessions.values().filter(live).find(|s| sid.is_some() && s.session_id.as_deref() == sid))
    }

    /// Reads the chat's session file off this thread and answers the app that asked.
    fn read_session(&self, id: &str, msg: &Value, read: impl FnOnce(&str, Option<std::path::PathBuf>) -> Value + Send + 'static) {
        let (tx, to, id) = (self.tx.clone(), self.origin, id.to_owned());
        let sid = string_of(msg, "sessionId").or_else(|| self.sessions.get(&id).and_then(|s| s.session_id.clone())).unwrap_or_default();
        let cwd = self.sessions.get(&id).map(|s| crate::cloud_files::real_path(&s.cwd).to_string_lossy().into_owned());
        tokio::task::spawn_blocking(move || {
            let _ = tx.send(Ev::Send(to, read(&id, transcript::find(&sid, cwd.as_deref()))));
        });
    }

    /// A chat's history from its session file, a page at a time (transcript.rs).
    fn load_transcript(&mut self, id: &str, msg: &Value) {
        let mut req = transcript::HistoryRequest::from_msg(id, msg);
        req.cwd = req.cwd.map(|c| crate::cloud_files::real_path(&c).to_string_lossy().into_owned());
        let (tx, to) = (self.tx.clone(), self.origin);
        tokio::spawn(async move {
            if req.paged && req.cursor.is_null() && req.after.is_some() {
                let (sid, cwd) = (req.session_id.clone(), req.cwd.clone());
                if let Ok(Some(path)) = tokio::task::spawn_blocking(move || transcript::find(&sid, cwd.as_deref())).await {
                    transcript::wait_for_write(&path, req.after.as_deref().unwrap_or_default()).await;
                }
            }
            tokio::task::spawn_blocking(move || {
                for frame in transcript::history_page(&req) {
                    let _ = tx.send(Ev::Send(to, frame));
                }
                transcript::keep_indexes();
            });
        });
    }

    // ---- rewind ------------------------------------------------------------------------------

    /// Back to a turn: stop claude, cut the session file before that turn, then resume (or
    /// start fresh when nothing is left) and send the edited prompt (claude-host.mjs rewindSession).
    fn rewind(&mut self, id: &str, msg: &Value) {
        let Some(s) = self.sessions.get(id) else { return };
        if s.session_id.is_none() {
            return;
        }
        let running = s.stdin.is_some();
        let gen = s.gen;
        let turn = msg.get("turnIndex").and_then(Value::as_u64).unwrap_or(0);
        let prompt = json!({ "text": msg.get("text").cloned().unwrap_or(json!("")), "images": msg.get("images").cloned().unwrap_or(json!([])),
            "turnIndex": turn });
        // The app that edited draws the new prompt itself; the resend comes later, from another
        // event, so the host keeps who asked to leave that app out of promptElsewhere.
        self.rewinds.insert(id.to_owned(), (gen, turn, prompt, self.origin));
        self.kill(id);
        if let Some(s) = self.sessions.get_mut(id) {
            s.running = false;
        }
        if !running {
            self.rewind_cut(id);
        }
    }

    fn rewind_cut(&mut self, id: &str) {
        let (Some(&(_, turn, _, _)), Some(s)) = (self.rewinds.get(id), self.sessions.get(id)) else { return };
        let (sid, cwd) = (s.session_id.clone().unwrap_or_default(), crate::cloud_files::real_path(&s.cwd).to_string_lossy().into_owned());
        let (tx, id) = (self.tx.clone(), id.to_owned());
        tokio::task::spawn_blocking(move || {
            let resume = transcript::rewind(&sid, Some(&cwd), turn);
            let _ = tx.send(Ev::RewindCut { id, resume });
        });
    }

    fn rewind_resume(&mut self, id: &str, resume: bool) {
        let Some((_, _, prompt, from)) = self.rewinds.remove(id) else { return };
        let Some(s) = self.sessions.get_mut(id) else { return };
        if !resume {
            s.replaces = s.session_id.take().or(s.replaces.take());
        }
        s.journal.clear();
        s.stream_frames.clear();
        self.spawn(id);
        let origin = std::mem::replace(&mut self.origin, from);
        self.prompt(id, &prompt);
        self.origin = origin;
    }

    /// Claude's own model picker, from an `initialize` request to a throwaway process. Asked
    /// again on every refresh (a login or an update changes it); the last list goes out first.
    fn refresh_models(&mut self, cwd: Option<String>) {
        if let Some(m) = self.models.clone() {
            self.send(m);
        }
        if self.models_running {
            return;
        }
        self.models_running = true;
        let tx = self.tx.clone();
        let cwd = cwd.map(|c| crate::cloud_files::real_path(&c)).filter(|c| c.is_dir()).unwrap_or_else(home);
        tokio::spawn(async move {
            let result = tokio::time::timeout(Duration::from_secs(35), probe_models(cwd)).await
                .unwrap_or_else(|_| Err("Claude Code model refresh timed out. Try again.".into()));
            let _ = tx.send(Ev::ModelsDone(result));
        });
    }

    fn auth_login(&mut self, id: &str, grok: bool) {
        // Another chat's sign-in is in progress: tell it before taking over, or its card waits.
        if let Some(old) = self.auth.take() {
            if old.id != id {
                self.send(json!({ "type": "authDone", "id": old.id, "ok": false, "message": "Sign-in was started in another tab." }));
            }
            if let Some(kill) = old.kill { let _ = kill.send(()); }
        }
        self.auth_buf.clear();
        self.auth_url_sent = false;
        self.auth_rejected = None;
        let gen = self.next_gen;
        self.next_gen += 1;
        let (kill_tx, mut kill_rx) = oneshot::channel::<()>();
        let (in_tx, mut in_rx) = mpsc::unbounded_channel::<String>();
        self.auth = Some(Auth { gen, id: id.to_owned(), grok, kill: Some(kill_tx), stdin: in_tx });
        let (tx, state) = (self.tx.clone(), self.opts.state.clone());
        tokio::spawn(async move {
            // Grok's CLI may still need installing; a cancel meanwhile ends the wait.
            let cmd = if grok {
                tokio::select! {
                    c = acp::grok_login(&state) => c.map_err(|e| format!("{e:#}")),
                    _ = &mut kill_rx => { let _ = tx.send(Ev::AuthExit(gen, Some(-9))); return; }
                }
            } else {
                let mut cmd = Command::new("claude");
                cmd.args(["auth", "login", "--claudeai"]).current_dir(home());
                crate::briefing::apply_env(&mut cmd);
                Ok(cmd)
            };
            let child = cmd.and_then(|mut cmd| {
                cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
                cmd.spawn().map_err(|e| format!("Failed to start login: {e}"))
            });
            let mut child = match child {
                Ok(c) => c,
                Err(message) => { let _ = tx.send(Ev::AuthFailed(gen, message)); return; }
            };
            let mut stdin = child.stdin.take().unwrap();
            tokio::spawn(async move {
                while let Some(line) = in_rx.recv().await {
                    if stdin.write_all(line.as_bytes()).await.is_err() { break; }
                    let _ = stdin.flush().await;
                }
            });
            for stream in [child.stdout.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
                           child.stderr.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>)].into_iter().flatten() {
                let tx = tx.clone();
                tokio::spawn(async move {
                    let mut stream = stream;
                    let mut buf = vec![0u8; 4096];
                    while let Ok(n) = stream.read(&mut buf).await {
                        if n == 0 { break; }
                        let _ = tx.send(Ev::AuthOutput(gen, String::from_utf8_lossy(&buf[..n]).into_owned()));
                    }
                });
            }
            let code = tokio::select! {
                s = child.wait() => s.ok().and_then(|s| s.code()),
                _ = kill_rx => { let _ = child.kill().await; Some(-9) }
            };
            let _ = tx.send(Ev::AuthExit(gen, code));
        });
    }

    fn auth_output(&mut self, text: String) {
        self.auth_buf.push_str(&text);
        let Some((id, grok)) = self.auth.as_ref().map(|a| (a.id.clone(), a.grok)) else { return };
        if grok {
            // The link already carries the code; the card shows it so the user can match it.
            if !self.auth_url_sent {
                if let Some((url, code)) = acp::device_link(&self.auth_buf) {
                    self.auth_url_sent = true;
                    self.send(json!({ "type": "authUrl", "id": id, "url": url, "code": code }));
                }
            }
            return;
        }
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
        let Some(Auth { id, grok, .. }) = self.auth.take() else { return };
        let ok = code == Some(0);
        if grok {
            // Same as a saved key: an idle Grok process restarts with the new sign-in.
            if ok && self.sessions.get(&id).is_some_and(|s| s.agent == "grok" && !s.running) {
                self.kill(&id);
            }
            let message = if ok { "Signed in.".to_owned() } else if code == Some(-9) { "Sign-in canceled".to_owned() } else { grok_failure(&self.auth_buf) };
            self.send(json!({ "type": "authDone", "id": id, "ok": ok, "message": message }));
            return;
        }
        let tail: String = self.auth_buf.trim().chars().rev().take(300).collect::<Vec<_>>().into_iter().rev().collect();
        let message = if ok { String::new() } else { self.auth_rejected.take().unwrap_or(if tail.is_empty() { format!("login exited with code {code:?}") } else { tail }) };
        self.send(json!({ "type": "authDone", "id": id, "ok": ok, "message": message }));
    }

    fn auth_failed(&mut self, message: String) {
        let Some(Auth { id, .. }) = self.auth.take() else { return };
        self.send(json!({ "type": "authDone", "id": id, "ok": false, "message": message }));
    }

    // ---- the sandbox's life ------------------------------------------------------------------

    fn config(&self) -> Value {
        let v = read_json(&self.opts.state.join("config.json"));
        if v.is_object() { v } else { json!({}) }
    }

    fn idle_minutes(&self) -> u64 {
        let cfg = self.config();
        if cfg["stayUp"] == true { 0 } else { cfg.get("idleMinutes").and_then(Value::as_u64).unwrap_or(30) }
    }

    /// Pause after the idle time with nothing running, no user at an app that is open, and no app
    /// that needs the host while it is open; keep a "pause, never delete" lifetime two hours ahead
    /// so a stuck box still stops.
    fn tick(&mut self) {
        let now = now_ms();
        // The computer slept and woke with this host still running: its idle time starts now.
        if now.saturating_sub(self.ticked_at) > PAUSE_MS {
            self.last_activity = now;
        }
        self.ticked_at = now;
        self.uploads.sweep();
        self.tick_bots();
        self.upkeep();
        self.end_incognito();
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
        if idle == 0 || !self.clients.values().all(|c| c.sleeps) || now.saturating_sub(self.pause_at) < PAUSE_MS || now < self.awake_until {
            return;
        }
        if self.bash.live() > 0 {
            return;
        }
        let since = self.last_activity.max(self.client_gone_at).max(self.bash.last_activity()).max(self.codex.last_busy_at());
        let quiet = now.saturating_sub(since);
        // It woke for a routine and nobody has come: no reason to wait for someone.
        let wait = if self.bots.alone { ALONE_MS.min(idle * 60_000) } else { idle * 60_000 };
        if self.bots_need_me() || quiet < test_idle_ms().unwrap_or(wait) {
            return;
        }
        if let Err(e) = session_key() {
            log!("cannot sleep: {e}");
            self.awake_until = now + 3_600_000;
            return;
        }
        // Work a chat left in the background, or a time it waits for: not for longer than this, a
        // server nobody uses must not keep the computer up for good.
        if quiet < BACKGROUND_MS && self.sessions.values().any(|s| s.tasks || s.timers) {
            return;
        }
        // A turn waiting for an answer nobody can give is stopped; its question stays in the chat.
        let stuck: Vec<String> = self.sessions.values().filter(|s| s.running && !s.perm_pending.is_empty()).map(|s| s.id.clone()).collect();
        for id in stuck {
            log!("stopping a turn that waits for an answer: {id}");
            self.respawn(&id);
        }
        self.codex.interrupt_waiting();
        if self.sessions.values().any(|s| s.running) || self.codex.running() || self.codex_router.running() {
            return;
        }
        self.pause(&format!("idle for {idle} min"));
    }

    fn pause(&mut self, why: &str) {
        if now_ms().saturating_sub(self.pause_at) < PAUSE_MS {
            return;
        }
        self.pause_at = now_ms();
        log!("pausing the sandbox: {why}");
        self.end_incognito();
        let cfg = self.config();
        if let Err(e) = session_key() {
            log!("pause failed: {e}");
            let _ = self.tx.send(Ev::PauseFailed);
            return;
        }
        // The apps hear it first: a line that only dies looks like a bad network, and they would
        // wake the computer again.
        for c in self.clients.values() {
            c.out.close(4010, "Asleep");
        }
        let tx = self.tx.clone();
        let (cloud, state, due) = (self.bots.book.cloud.clone(), self.opts.state.clone(), self.next_due());
        let alarmed = due.is_some() || cloud.alarm_state() != "none";
        tokio::spawn(async move {
            // Who wakes it for the next routine is settled before it sleeps.
            if alarmed {
                let cloud = crate::bots::cloud::set_alarm(cloud, &cfg, &state, due).await;
                let (kept, wait) = oneshot::channel();
                let _ = tx.send(Ev::Bots(BotEv::Cloud(Box::new(cloud), Some(kept))));
                let _ = tokio::time::timeout(Duration::from_secs(5), wait).await;
            }
            if let Err(e) = lizard_call(&cfg, "pause", json!({})).await {
                log!("pause failed: {e}");
                let _ = tx.send(Ev::PauseFailed);
            }
        });
    }
}

// ---- helpers ----------------------------------------------------------------------------------



/// claude names its folder by the real path, and the app gives that name back.
fn same_folder(a: &str, b: &str) -> bool {
    let real = |p: &str| crate::cloud_files::real_path(p).canonicalize().ok();
    a == b || real(a).is_some_and(|a| Some(a) == real(b))
}

/// How long a chat's session file is, None without one: whether claude wrote to it.
fn session_len(s: &Session) -> Option<u64> {
    let cwd = crate::cloud_files::real_path(&s.cwd);
    transcript::find(s.session_id.as_deref()?, Some(&cwd.to_string_lossy())).and_then(|p| std::fs::metadata(p).ok()).map(|m| m.len())
}

/// Why `grok login` gave up, from its last line ("Authorization denied…"), without the color codes.
fn grok_failure(out: &str) -> String {
    let plain: String = {
        let mut text = String::new();
        let mut chars = out.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '\u{1b}' {
                if chars.peek() == Some(&'[') { while let Some(n) = chars.next() { if n.is_ascii_alphabetic() { break; } } }
            } else { text.push(c); }
        }
        text
    };
    let line = plain.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("Waiting for")).last().unwrap_or("");
    let line: String = line.trim_end_matches('.').chars().take(200).collect();
    if line.is_empty() { "Grok sign-in did not finish".into() } else { line }
}

fn which(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|paths| std::env::split_paths(&paths).map(|p| p.join(name)).find(|p| p.is_file()))
}

async fn probe_models(cwd: PathBuf) -> Result<Value, String> {
    let mut cmd = Command::new("claude");
    cmd.args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
               "--no-session-persistence", "--strict-mcp-config", "--mcp-config", r#"{"mcpServers":{}}"#,
               "--settings", r#"{"disableAllHooks":true}"#]).current_dir(cwd);
    crate::briefing::apply_env(&mut cmd);
    let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn()
        .map_err(|_| "Couldn’t start Claude Code to load models.".to_owned())?;
    let mut stdin = child.stdin.take().ok_or("Couldn’t request the Claude Code model list. Try again.")?;
    let req = json!({ "type": "control_request", "request_id": "model-catalog", "request": { "subtype": "initialize" } });
    stdin.write_all((req.to_string() + "\n").as_bytes()).await.map_err(|_| "Couldn’t request the Claude Code model list. Try again.".to_owned())?;
    let mut lines = BufReader::new(child.stdout.take().ok_or("Couldn’t start Claude Code to load models.")?).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        if str_of(&v, "type") != Some("control_response") || v.pointer("/response/request_id").and_then(Value::as_str) != Some("model-catalog") {
            continue;
        }
        let _ = child.kill().await;
        let fail = || "Claude Code did not return a model list. Update Claude Code and try again.".to_owned();
        if v.pointer("/response/subtype").and_then(Value::as_str) != Some("success") {
            return Err(fail());
        }
        return models_frame(v.pointer("/response/response").unwrap_or(&Value::Null)).ok_or_else(fail);
    }
    Err("Claude Code stopped before returning its model list. Try again.".into())
}

/// Models out before the installed Claude Code lists them: (id, label, alias row they go above).
/// claude runs them with --model all the same and only warns on stderr (QUIET_STDERR). An entry
/// drops out once the CLI lists the id itself or points an alias at it.
const NEWER_MODELS: &[(&str, &str, &str)] = &[
    ("claude-opus-5-6", "Opus 5.6", "opus"),
    ("claude-sonnet-5-6", "Sonnet 5.6", "sonnet"),
];

/// The newest model of a family, for work of the host's own (tidy.rs).
pub fn newest_claude(family: &'static str) -> &'static str {
    NEWER_MODELS.iter().find(|m| m.2 == family).map_or(family, |m| m.0)
}

/// "claude-haiku-4-5-20251001" → "claude-haiku-4-5": the id the panel keeps in its chats, and
/// claude takes both.
fn undated(id: &str) -> &str {
    id.rsplit_once('-').filter(|(name, date)| name.starts_with("claude-") && date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()))
        .map_or(id, |(name, _)| name)
}

/// The models claude runs with a million tokens of context (get_context_usage, 2.1.346): all from
/// Opus 4.7 on. For the ring until a reply brings the real number.
fn million(model: &str) -> bool {
    let model = model.to_lowercase();
    if model.ends_with("[1m]") { return true; }
    let mut parts = undated(&model).split('-');
    if parts.next() != Some("claude") { return false; }
    let (family, mut version) = (parts.next(), parts.map(|p| p.parse::<u32>().unwrap_or(0)));
    match (version.next().unwrap_or(0), version.next().unwrap_or(0)) {
        (4, minor) => family == Some("opus") && minor >= 7,
        (major, _) => major >= 5,
    }
}

/// claude's `initialize` answer as the panel's `models` frame (claude-host.mjs normalizeClaudeModels).
fn models_frame(payload: &Value) -> Option<Value> {
    let mut seen = std::collections::HashSet::new();
    let mut models = Vec::new();
    let rows = payload.get("models").and_then(Value::as_array).cloned().unwrap_or_default();
    // A Claude Code from before these fields says nothing about any model's levels.
    let levels = rows.iter().any(|r| r["supportsEffort"].is_boolean());
    for r in rows {
        let (Some(id), Some(label)) = (str_of(&r, "value").map(|v| undated(v.trim())), str_of(&r, "displayName").map(str::trim)) else { continue };
        if id.is_empty() || label.is_empty() || !seen.insert(id.to_owned()) { continue; }
        let resolved = str_of(&r, "resolvedModel").unwrap_or("");
        let mut m = json!({ "id": id, "label": label, "resolvedModel": resolved, "description": str_of(&r, "description").unwrap_or("") });
        if million(id) || million(resolved) { m["contextLimit"] = json!(1_000_000); }
        // The levels the model has. Asked for another, claude takes one below and does not say so.
        if levels { m["efforts"] = if r["supportsEffort"] == true { r["supportedEffortLevels"].clone() } else { json!([]) }; }
        models.push(m);
    }
    if models.is_empty() {
        return None;
    }
    let bare = |v: &Value| v.as_str().unwrap_or("").to_lowercase().trim_end_matches("[1m]").to_owned();
    for (id, label, alias) in NEWER_MODELS {
        if models.iter().any(|m| bare(&m["id"]) == *id || bare(&m["resolvedModel"]) == *id) { continue; }
        let at = models.iter().position(|m| m["id"] == *alias);
        let description = at.and_then(|i| models[i]["description"].as_str()).unwrap_or("").to_owned();
        let mut row = json!({ "id": id, "label": label, "resolvedModel": id, "description": description, "contextLimit": 1_000_000 });
        if let Some(e) = at.and_then(|i| models[i].get("efforts")) { row["efforts"] = e.clone(); }
        match at { Some(i) => models.insert(i, row), None => models.push(row) }
    }
    let default = if models.iter().any(|m| m["id"] == "default") { json!("default") } else { models[0]["id"].clone() };
    Some(json!({ "type": "models", "agent": "claude", "models": models, "defaultModel": default }))
}

/// Lines claude writes to stderr that are no failure: the warning a model from NEWER_MODELS
/// brings, which would otherwise show as an error card when the chat closes.
const QUIET_STDERR: &[&str] = &["[claude-code:unrecognized_model]"];

fn quiet_stderr(text: &str) -> String {
    text.lines().filter(|l| !QUIET_STDERR.iter().any(|q| l.trim_start().starts_with(q)))
        .collect::<Vec<_>>().join("\n").trim().to_owned()
}

/// The tests' idle time (Web/test/pwa.mjs sleep), in place of the minutes in the settings.
fn test_idle_ms() -> Option<u64> {
    std::env::var("LIZARD_BOT_IDLE_MS").ok()?.parse().ok()
}

/// The sandbox's own Lizard key (created with withSessionKey): it may pause the sandbox and
/// set its lifetime. Without one the app handles both.
fn session_key() -> Result<String> {
    Ok(read_json(&home().join(".lizard").join("config.json")).pointer("/credentials/accessToken")
        .and_then(Value::as_str).filter(|k| !k.is_empty()).context("no sandbox session key")?.to_owned())
}

async fn lizard_call(cfg: &Value, action: &str, body: Value) -> Result<()> {
    let sandbox = str_of(cfg, "sandboxId").filter(|s| !s.is_empty()).context("no sandbox id")?.to_owned();
    let api = str_of(cfg, "api").filter(|a| a.starts_with("https://")).unwrap_or("https://lizard.build").trim_end_matches('/').to_owned();
    let key = session_key()?;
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

/// Every push reads "Lizard Crew – Claude" over what Claude said or asks.
const NOTE_TITLE: &str = "Lizard Crew – Claude";

/// The push for a turn that ended: its last words, or that it failed.
fn done_note(id: &str, result: &Value) -> crate::push::Note {
    let failed = result.get("is_error").and_then(Value::as_bool).unwrap_or(false);
    let text = str_of(result, "result").map(|t| t.split_whitespace().collect::<Vec<_>>().join(" ")).unwrap_or_default();
    let body = if text.is_empty() { "Open the chat to see the reply.".to_owned() } else { crate::util::clip(&text, 160) };
    crate::push::Note {
        title: NOTE_TITLE.into(),
        body: if failed { format!("Stopped: {body}") } else { body },
        chat: id.to_owned(),
    }
}

/// An incognito Claude chat as live.json has the others.
fn resumable(c: &crate::incognito::Chat) -> Option<Value> {
    let mut v = c.spec.clone();
    if !v.is_object() || c.agent != "claude" { return None; }
    for (k, x) in [("id", json!(c.id)), ("cwd", json!(c.cwd)), ("sessionId", json!(c.sid()?)), ("title", json!(c.title)),
        ("usedAt", json!(c.last_at)), ("pid", json!(c.pid)), ("born", json!(c.born)), ("promptIds", json!(c.prompt_ids))] { v[k] = x; }
    Some(v)
}

/// Of a chat in live.json.
fn saved_prompt_ids(chat: &Value) -> Vec<String> {
    chat.get("promptIds").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default()
}

/// A message's token frames leave the journal once it ends (message_stop): its `assistant`
/// events, which stay, hold every block of it whole. An app that connects reads the journal of
/// each running turn before it shows any chat's state, and a long turn's held thousands of
/// deltas (one 13-minute turn: 6,700 frames, 4.7 MB). message_delta and message_stop stay, as
/// the panel counts the turn's tokens from them; message_start goes too, or the panel would take
/// the message as streamed and skip its `assistant` events. `frames`: where the streaming
/// message's frames are, `stream`: the frame just added's stream type.
fn compact_message<T>(journal: &mut Vec<T>, frames: &mut Vec<usize>, stream: Option<&str>, thinking_tokens: bool) {
    let last = journal.len().saturating_sub(1);
    match stream {
        // A message that never ended (interrupted) keeps its frames.
        Some("message_start") => *frames = vec![last],
        // A delta may have joined the frame before it, which is listed.
        Some("content_block_start" | "content_block_delta" | "content_block_stop") => if frames.last() != Some(&last) { frames.push(last) },
        Some("message_stop") if !frames.is_empty() => {
            let drop: std::collections::HashSet<usize> = frames.drain(..).collect();
            let mut i = 0;
            journal.retain(|_| {
                let keep = !drop.contains(&i);
                i += 1;
                keep
            });
        }
        // Thinking's running token estimate: no app shows it.
        _ if thinking_tokens && !frames.is_empty() => frames.push(last),
        _ => {}
    }
}

/// The push for a tool Claude may not use without the user's yes.
fn ask_note(id: &str, req: &Value) -> crate::push::Note {
    let tool = str_of(req, "tool_name").unwrap_or("a tool");
    let input = req.get("input").cloned().unwrap_or(Value::Null);
    let note = |body: String| crate::push::Note { title: NOTE_TITLE.into(), body: crate::util::clip(&body, 160), chat: id.to_owned() };
    match tool {
        "ExitPlanMode" => return note("The plan is ready. Open the chat to approve it or ask for changes.".into()),
        "AskUserQuestion" => if let Some(q) = input.pointer("/questions/0/question").and_then(Value::as_str) {
            return note(format!("Asks: {q}"));
        },
        _ => {}
    }
    let what = str_of(&input, "command").or_else(|| str_of(&input, "file_path")).or_else(|| str_of(&input, "url"))
        .or_else(|| str_of(req, "description")).unwrap_or("");
    let tool = tool.strip_prefix("mcp__").map(|t| t.replace("__", " ")).unwrap_or_else(|| tool.to_owned());
    note(if what.is_empty() { format!("Asks to use {tool}. Open the chat to allow or deny.") } else { format!("Asks to use {tool}: {what}") })
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        use std::io::Read;
        let _ = f.read_exact(&mut buf);
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::{compact_message, models_frame, quiet_stderr};
    use serde_json::json;

    fn row(value: &str, label: &str, resolved: &str) -> serde_json::Value {
        json!({ "value": value, "displayName": label, "resolvedModel": resolved, "description": format!("{label} line") })
    }

    #[test]
    fn a_new_model_the_cli_does_not_list_goes_above_its_alias() {
        let frame = models_frame(&json!({ "models": [
            row("default", "Default (recommended)", "claude-opus-5-5"),
            row("opus", "Opus 5.5", "claude-opus-5-5"),
            row("sonnet", "Sonnet 5.5", "claude-sonnet-5-5"),
        ] })).unwrap();
        let ids: Vec<&str> = frame["models"].as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["default", "claude-opus-5-6", "opus", "claude-sonnet-5-6", "sonnet"]);
        let opus = &frame["models"][1];
        assert_eq!(opus["label"], "Opus 5.6");
        assert_eq!(opus["resolvedModel"], "claude-opus-5-6");
        assert_eq!(opus["description"], "Opus 5.5 line");
        assert_eq!(opus["contextLimit"], 1_000_000);
        assert_eq!(frame["defaultModel"], "default");
    }

    #[test]
    fn a_cli_that_knows_the_model_keeps_its_own_row() {
        let frame = models_frame(&json!({ "models": [
            row("opus", "Opus 5.6", "claude-opus-5-6[1m]"),
            row("claude-sonnet-5-6", "Sonnet 5.6", "claude-sonnet-5-6"),
        ] })).unwrap();
        let ids: Vec<&str> = frame["models"].as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["opus", "claude-sonnet-5-6"]);
    }

    #[test]
    fn a_model_brings_its_levels_and_its_window() {
        let all = json!(["low", "medium", "high", "xhigh", "max"]);
        let with = |value: &str, resolved: &str, levels: serde_json::Value| {
            let mut r = row(value, value, resolved);
            if !levels.is_null() { (r["supportsEffort"], r["supportedEffortLevels"]) = (json!(true), levels); }
            r
        };
        let frame = models_frame(&json!({ "models": [
            with("opus", "claude-opus-5-5", all.clone()),
            with("haiku", "claude-haiku-5-5", all.clone()),
            with("claude-opus-4-7", "claude-opus-4-7", all.clone()),
            with("claude-opus-4-6", "claude-opus-4-6", json!(["low", "medium", "high", "max"])),
            with("claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001", serde_json::Value::Null),
        ] })).unwrap();
        let got: Vec<(&str, usize, bool)> = frame["models"].as_array().unwrap().iter()
            .map(|m| (m["id"].as_str().unwrap(), m["efforts"].as_array().map_or(0, Vec::len), m["contextLimit"] == 1_000_000)).collect();
        assert_eq!(got, [("claude-opus-5-6", 5, true), ("opus", 5, true), ("haiku", 5, true), ("claude-opus-4-7", 5, true),
            ("claude-opus-4-6", 4, false), ("claude-haiku-4-5", 0, false), ("claude-sonnet-5-6", 0, true)]);
        // Sonnet 5.6 has no row to take its levels from here, and a CLI from before them names none.
        assert!(frame["models"][6].get("efforts").is_none());
        assert!(models_frame(&json!({ "models": [row("opus", "Opus", "claude-opus-5-5")] })).unwrap()["models"][1].get("efforts").is_none());
    }

    #[test]
    fn the_unknown_model_warning_is_no_error() {
        let err = "[claude-code:unrecognized_model] {\"model\":\"claude-opus-5-6\",\"query_source\":\"sdk\"}\n";
        assert_eq!(quiet_stderr(err), "");
        assert_eq!(quiet_stderr(&format!("{err}Error: something broke\n")), "Error: something broke");
    }

    #[test]
    fn a_finished_message_keeps_its_assistant_events_and_token_count() {
        let mut journal = Vec::new();
        let mut frames = Vec::new();
        let mut add = |name: &str, stream: Option<&str>, thinking: bool, journal: &mut Vec<String>, frames: &mut Vec<usize>| {
            journal.push(name.to_owned());
            compact_message(journal, frames, stream, thinking);
        };
        add("init", None, false, &mut journal, &mut frames);
        add("start", Some("message_start"), false, &mut journal, &mut frames);
        add("thinking-tokens", None, true, &mut journal, &mut frames);
        add("block-start", Some("content_block_start"), false, &mut journal, &mut frames);
        add("delta1", Some("content_block_delta"), false, &mut journal, &mut frames);
        add("delta2", Some("content_block_delta"), false, &mut journal, &mut frames);
        add("assistant", None, false, &mut journal, &mut frames);
        add("block-stop", Some("content_block_stop"), false, &mut journal, &mut frames);
        add("usage", Some("message_delta"), false, &mut journal, &mut frames);
        add("stop", Some("message_stop"), false, &mut journal, &mut frames);
        assert_eq!(journal, ["init", "assistant", "usage", "stop"]);
        // The next message streams: its frames stay until it ends.
        add("tool-result", None, false, &mut journal, &mut frames);
        add("start2", Some("message_start"), false, &mut journal, &mut frames);
        add("delta3", Some("content_block_delta"), false, &mut journal, &mut frames);
        assert_eq!(journal, ["init", "assistant", "usage", "stop", "tool-result", "start2", "delta3"]);
        // One that never ended keeps its frames when another starts.
        add("start3", Some("message_start"), false, &mut journal, &mut frames);
        add("delta4", Some("content_block_delta"), false, &mut journal, &mut frames);
        add("stop3", Some("message_stop"), false, &mut journal, &mut frames);
        assert_eq!(journal, ["init", "assistant", "usage", "stop", "tool-result", "start2", "delta3", "stop3"]);
    }
}

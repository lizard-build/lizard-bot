//! ChatGPT chats through the `codex` CLI: a port of Lizard Studio's codex-host.mjs.
//!
//! One `codex app-server` (JSON-RPC 2.0, one JSON object per line on stdio) serves every Codex
//! chat. The panel already renders Claude Code's stream-json, so Codex's notifications are
//! translated into the closest honest equivalent instead of teaching the panel a second
//! language, and its approval requests become `permission` frames.
//!
//! The daemon owns a [`Codex`] and gives it the client messages a [`Router`] says belong to
//! Codex. Frames go out on the channel handed to [`Codex::new`]. Tool calls reach the Mac and
//! its browser through the daemon's relay socket, the same MCP server claude runs; each chat
//! registers it under a random session name, and [`Codex::browser_owner`] tells the relay which
//! chat that name belongs to.
//!
//! All state sits behind one lock. A handler does the part Node ran before its first `await`
//! (writing its request to the app-server included) under the lock, so messages keep their
//! order; the wait for the reply runs in a task and takes the lock again.

#![allow(dead_code)] // until daemon.rs routes Codex chats here

use crate::log;
use crate::util::{home, obj};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};

/// The translator's view of the state a session's frames need: where frames go, the
/// app-server (to refuse its asks), the fallback model name and the busy clock.
macro_rules! io {
    ($st:expr) => {
        $crate::codex::turns::Io { out: &$st.out, app: &$st.app, model: &$st.default_model, busy_at: &mut $st.last_busy_at }
    };
}

mod account;
mod app;
mod flows;
mod history;
mod router;
#[cfg(test)]
mod tests;
mod translate;
mod turns;

#[allow(unused_imports)] // the daemon's, once wired
pub use router::Router;
use translate::AskKind;

/// Reported in `agentReady`; Node's CODEX_HOST_VERSION, bumped when the panel needs to know.
pub const VERSION: u64 = 12;

/// A spare thread is worth keeping this long before we assume the user changed their mind.
const PREWARM_TTL: Duration = Duration::from_secs(10 * 60);
/// Opening a thread costs the server seconds; the spare waits for a quiet moment.
const PREWARM_DELAY: Duration = Duration::from_secs(8);
/// A quiet turn can still be working: warn once, never end it.
const TURN_SILENCE: Duration = Duration::from_secs(5 * 60);
const STALE_CHECK: Duration = Duration::from_secs(30);
/// A finished turn can be followed at once by a queued prompt.
const SETTLE_MS: u64 = 5000;
/// The panel's cap for one message (Chrome native messaging takes 1 MB).
const MAX_MSG: usize = 900 * 1024;
const RPC_MS: u64 = 120_000;

/// The daemon's relay: the `lizard-bot-host mcp` server each chat registers for its tools.
#[derive(Clone)]
pub struct Relay {
    pub exe: PathBuf,
    pub socket: PathBuf,
    pub token: String,
}

pub struct Options {
    /// The `codex` binary; looked up on PATH and in the usual install places when unset or gone.
    pub codex: Option<PathBuf>,
    /// The Mac and browser tools, as for claude. Without it Codex chats have none.
    pub relay: Option<Relay>,
    /// The folder holding the bundled `lizard` skill (`<root>/lizard/SKILL.md`).
    pub skill_root: Option<PathBuf>,
    /// Where Codex keeps its files (~/.codex) until the app-server names its own.
    pub codex_home: PathBuf,
    /// More environment for the app-server.
    pub env: Vec<(String, String)>,
}

impl Default for Options {
    fn default() -> Self {
        Options { codex: None, relay: None, skill_root: None, codex_home: home().join(".codex"), env: Vec::new() }
    }
}

/// Frames for the client. Each is shrunk rather than dropped when it is over the panel's cap.
#[derive(Clone)]
struct Out(mpsc::UnboundedSender<Value>);

impl Out {
    fn send(&self, frame: Value) {
        let _ = self.0.send(fit(frame));
    }
}

fn fit(frame: Value) -> Value {
    if frame.to_string().len() <= MAX_MSG {
        return frame;
    }
    let cut = translate::truncate_deep(&frame, 60_000);
    if cut.to_string().len() <= MAX_MSG {
        return cut;
    }
    obj(vec![("type", json!("error")), ("id", frame.get("id").cloned().unwrap_or(Value::Null)), ("message", json!("[message too large to display]"))])
}

/// The one app-server process and its JSON-RPC bookkeeping.
#[derive(Default)]
struct App {
    /// Which process this is; output and exits of an older one are ignored.
    gen: u64,
    stdin: Option<mpsc::UnboundedSender<String>>,
    kill: Option<oneshot::Sender<()>>,
    pid: Option<u32>,
    alive: bool,
    ready: bool,
    next_id: u64,
    pending: HashMap<u64, oneshot::Sender<Result<Value, String>>>,
    codex_home: Option<PathBuf>,
    /// The binary and auth.json the server started from (see app::stale_reason).
    stamp: Option<(String, String)>,
    /// A restart we asked for: its exit is not news for the panel.
    stopping: Option<u64>,
    exit_waiters: Vec<oneshot::Sender<()>>,
}

/// An approval Codex is waiting on.
struct Ask {
    id: Value,
    kind: AskKind,
    params: Value,
}

/// A prewarmed thread, opened before anyone asked for it.
struct Spare {
    thread_id: String,
    browser_session: String,
    at: Instant,
}

/// One Codex chat.
struct Session {
    /// Tells this session from a later one with the same chat id.
    serial: u64,
    id: String,
    cwd: String,
    model: Option<String>,
    provider: Option<Value>,
    effort: Option<String>,
    mode: String,
    thread_id: Option<String>,
    resume_id: Option<String>,
    has_submitted_turn: bool,
    /// An incognito chat: its thread takes no memory with it, and is not a spare that was ready.
    incognito: bool,
    /// MCP servers of the chat's own (a bot's, bots/hub.rs), as Codex's config has them.
    servers: Value,
    /// The relay session name its tools carry (see Codex::browser_owner).
    browser_session: String,
    turn_id: Option<String>,
    started: bool,
    running: bool,
    // The translator's state.
    seq: u64,
    stream_msg_id: Option<String>,
    stream_text: String,
    exec_out: HashMap<String, String>,
    open_tools: Vec<String>,
    usage: Option<Value>,
    context_window: Option<Value>,
    /// Asks by the request id's JSON text, in arrival order.
    asks: Vec<(String, Ask)>,
    touched: Instant,
    /// The silence warning is armed (a running turn not waiting on the user).
    silence: bool,
    /// Opening a thread takes seconds; prompts typed meanwhile wait in `pending`.
    opening: bool,
    pending: Vec<Value>,
    rewinding: bool,
    rewind_stop: Option<oneshot::Sender<Result<(), String>>>,
    discarded_turns: HashSet<String>,
    /// Turns already over: a late turn/start reply must not mark one running again.
    ended_turns: VecDeque<String>,
    interrupting: Option<String>,
    failed: bool,
    last_result_at: u64,
}

impl Session {
    fn new(serial: u64, id: &str, cwd: &str) -> Session {
        Session {
            serial, id: id.to_owned(), cwd: cwd.to_owned(), model: None, provider: None, effort: None, mode: "default".into(),
            thread_id: None, resume_id: None, has_submitted_turn: false, incognito: false, servers: Value::Null, browser_session: browser_session(), turn_id: None,
            started: false, running: false, seq: 0, stream_msg_id: None, stream_text: String::new(), exec_out: HashMap::new(),
            open_tools: Vec::new(), usage: None, context_window: None, asks: Vec::new(), touched: Instant::now(), silence: false,
            opening: true, pending: Vec::new(), rewinding: false, rewind_stop: None, discarded_turns: HashSet::new(),
            ended_turns: VecDeque::new(), interrupting: None, failed: false, last_result_at: 0,
        }
    }
}

fn browser_session() -> String {
    format!("codex-{}", crate::daemon::random_hex(16))
}

struct State {
    out: Out,
    configured: Option<PathBuf>,
    codex: Option<PathBuf>,
    relay: Option<Relay>,
    skill_root: Option<PathBuf>,
    codex_home: PathBuf,
    env: Vec<(String, String)>,
    /// Custom providers' keys (LZS_KEY_*), in the app-server's environment.
    keys: HashMap<String, String>,
    app: App,
    sessions: HashMap<String, Session>,
    by_thread: HashMap<String, String>,
    prewarmed: HashMap<String, Spare>,
    prewarming: HashSet<String>,
    prewarm_due: Option<(Instant, String)>,
    models: Vec<Value>,
    default_model: String,
    default_effort: Value,
    models_loading: bool,
    rate_limits: Vec<(String, Value)>,
    login_id: Option<Value>,
    /// Folders opened as a chat this run: the only ones project settings may be written in.
    opened_cwds: HashSet<String>,
    last_busy_at: u64,
    next_serial: u64,
    replacing: bool,
}

impl State {
    fn any_running(&self) -> bool {
        self.sessions.values().any(|s| s.running)
    }
}

struct Inner {
    state: Mutex<State>,
    /// Serialises starting and replacing the app-server.
    gate: tokio::sync::Mutex<()>,
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The chat still has the session `serial` names (not closed or started again).
    fn current(&self, id: &str, serial: u64) -> bool {
        self.lock().sessions.get(id).map(|s| s.serial == serial).unwrap_or(false)
    }

    fn housekeep(self: &Arc<Self>) {
        let mut g = self.lock();
        let st = &mut *g;
        let now = Instant::now();
        for s in st.sessions.values_mut() {
            if s.silence && s.running && now.duration_since(s.touched) >= TURN_SILENCE {
                s.silence = false;
                log!("codex: turn went silent for five minutes, still awaiting completion");
                st.out.send(json!({ "type": "error", "id": s.id, "message": "ChatGPT hasn't sent an update for five minutes. The turn is still running." }));
            }
        }
        if let Some((due, cwd)) = st.prewarm_due.clone() {
            if now >= due {
                if st.any_running() {
                    st.prewarm_due = Some((now + PREWARM_DELAY, cwd));
                } else {
                    st.prewarm_due = None;
                    tokio::spawn(self.clone().run_prewarm(cwd));
                }
            }
        }
    }

    fn shutdown(&self) {
        let mut st = self.lock();
        st.app.stdin = None;
        if let Some(kill) = st.app.kill.take() {
            let _ = kill.send(());
        }
    }
}

/// The Codex harness the daemon owns.
pub struct Codex {
    inner: Arc<Inner>,
}

impl Codex {
    /// Announces itself (`agentReady`) and starts its housekeeping; the app-server starts on
    /// first use. Must be called inside the tokio runtime.
    pub fn new(opts: Options, out: mpsc::UnboundedSender<Value>) -> Codex {
        let codex = app::resolve_codex(opts.codex.as_deref());
        let state = State {
            out: Out(out), configured: opts.codex, codex, relay: opts.relay, skill_root: opts.skill_root, codex_home: opts.codex_home,
            env: opts.env, keys: HashMap::new(), app: App { next_id: 1, ..App::default() }, sessions: HashMap::new(),
            by_thread: HashMap::new(), prewarmed: HashMap::new(), prewarming: HashSet::new(), prewarm_due: None, models: Vec::new(),
            default_model: String::new(), default_effort: Value::Null, models_loading: false, rate_limits: Vec::new(), login_id: None,
            opened_cwds: HashSet::new(), last_busy_at: 0, next_serial: 1, replacing: false,
        };
        let inner = Arc::new(Inner { state: Mutex::new(state), gate: tokio::sync::Mutex::new(()) });
        {
            let st = inner.lock();
            log!("codex host v{VERSION} starting, codex={}", st.codex.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "(not found)".into()));
            app::announce(&st);
        }
        let weak = Arc::downgrade(&inner);
        tokio::spawn(async move {
            let mut every = tokio::time::interval(Duration::from_secs(1));
            let mut stale_at = Instant::now();
            loop {
                every.tick().await;
                let Some(inner) = weak.upgrade() else { break };
                inner.housekeep();
                if stale_at.elapsed() >= STALE_CHECK {
                    stale_at = Instant::now();
                    tokio::spawn(async move { inner.retire_stale().await });
                }
            }
        });
        Codex { inner }
    }

    /// A client message the router gave Codex.
    pub fn handle(&mut self, msg: &Value) {
        self.inner.handle(msg);
    }

    /// The chat a relay session name belongs to, or None when that chat is gone (or the
    /// thread is a prewarmed spare nobody took): the relay then refuses the call.
    pub fn browser_owner(&self, session: &str) -> Option<String> {
        let st = self.inner.lock();
        st.sessions.values().find(|s| s.browser_session == session).map(|s| s.id.clone())
    }

    /// A Codex turn is running: the sandbox must not pause.
    pub fn running(&self) -> bool {
        self.inner.lock().any_running()
    }

    /// When a Codex turn last ended (ms): idle time counts from here.
    pub fn last_busy_at(&self) -> u64 {
        self.inner.lock().last_busy_at
    }

    /// Each chat for cloudHello: running, waiting on the user, when its last turn ended, failed.
    pub fn chats(&self) -> Vec<(String, Value)> {
        let st = self.inner.lock();
        st.sessions.values().map(|s| (s.id.clone(), json!({ "running": s.running, "waiting": !s.asks.is_empty(),
            "lastResultAt": s.last_result_at, "failed": s.failed }))).collect()
    }

    /// Deletes threads (an incognito chat's), with a turn that runs in one. `done` is told
    /// whether Codex deleted them all.
    pub fn forget(&self, threads: Vec<String>, done: impl FnOnce(bool) + Send + 'static) {
        let me = self.inner.clone();
        tokio::spawn(async move {
            let mut ok = true;
            if !threads.is_empty() {
                if let Err(e) = me.start_app_server().await {
                    log!("codex: no server to delete a thread with: {e}");
                    ok = false;
                }
            }
            for thread in &threads {
                if !ok { break; }
                // A chat nobody wrote in has no thread on disk.
                if let Err(e) = me.rpc("thread/delete", json!({ "threadId": thread }), 30_000).await {
                    if !e.contains("no rollout found") {
                        log!("codex: could not delete a thread: {e}");
                        ok = false;
                    }
                }
            }
            done(ok);
        });
    }

    /// Stops the turns that wait for an answer nobody can give (the client is gone and the
    /// sandbox wants to pause); their questions stay in the chat.
    pub fn interrupt_waiting(&mut self) {
        let ids: Vec<String> = self.inner.lock().sessions.values().filter(|s| s.running && !s.asks.is_empty()).map(|s| s.id.clone()).collect();
        for id in ids {
            log!("codex: stopping a turn that waits for an answer: {id}");
            self.inner.handle(&json!({ "type": "interrupt", "id": id }));
        }
    }
}

impl Drop for Codex {
    fn drop(&mut self) {
        self.inner.shutdown();
    }
}

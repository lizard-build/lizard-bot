//! The panel's messages for Codex chats: dispatch, then a chat's life (start, prompt, steer,
//! interrupt, close, restart, prewarm). Each is a port of its codex-host.mjs function; the part
//! Node ran before its first `await` runs under the lock, so messages keep their order, and the
//! rest is a task that takes the lock again after each answer. History and rewind live in
//! history.rs, the catalog, usage, sign-in and settings files in account.rs.

use super::app::Pending;
use super::translate::*;
use super::turns::{self, emit, end_turn, reject_pending, touch};
use super::{Inner, Out, Session, Spare, State, PREWARM_DELAY, PREWARM_TTL, RPC_MS};
use crate::log;
use crate::util::{home, obj, string_of};
use serde_json::{json, Value};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Instant;

type Task = Pin<Box<dyn Future<Output = ()> + Send>>;

/// The chat a message is for ("default" when it names none, as the daemon does).
pub(super) fn chat_id(msg: &Value) -> String {
    match msg.get("id") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => "default".into(),
    }
}

/// A chat folder as the panel names it (/workspace/...) on this machine; LIZARD_BOT_ROOT stands
/// in for /workspace where there is none, as for claude.
pub(super) fn real_path(p: &str) -> String {
    match std::env::var_os("LIZARD_BOT_ROOT") {
        Some(root) if p == "/workspace" || p.starts_with("/workspace/") => {
            PathBuf::from(root).join(p.trim_start_matches("/workspace").trim_start_matches('/')).to_string_lossy().into_owned()
        }
        _ => p.to_owned(),
    }
}

/// `exit` for a chat whose session could not go on; quiet, the error said why.
fn exit_quiet(id: &str) -> Value {
    json!({ "type": "exit", "agent": "codex", "id": id, "code": 1, "quiet": true })
}

/// Codex no longer has this chat's thread loaded: nothing more comes for its turn, so the turn
/// ends rather than spin for ever. The thread's id stays, for a resume.
pub(super) fn thread_gone(st: &mut State, id: &str) {
    let Some(s) = st.sessions.get_mut(id) else { return };
    let Some(thread) = s.thread_id.clone() else { return };
    s.resume_id = Some(thread.clone());
    if s.running || s.turn_id.is_some() {
        end_turn(&mut io!(st), s, true, "ChatGPT no longer has this chat loaded. Send a message to resume its saved history.");
    }
    s.thread_id = None;
    s.started = false;
    s.opening = false;
    st.by_thread.remove(&thread);
    st.out.send(exit_quiet(id));
}

/// Answers a prompt that carried a promptRequestId.
struct Ack {
    out: Out,
    id: String,
    request: Option<Value>,
}

impl Ack {
    fn send(&self, ok: bool, error: Option<&str>, started_turn: bool) {
        let Some(rid) = &self.request else { return };
        self.out.send(obj(vec![("type", json!("promptResult")), ("id", json!(self.id)), ("requestId", rid.clone()), ("ok", json!(ok)),
            ("error", error.map(Value::from).unwrap_or(Value::Null)), ("startedTurn", json!(started_turn))]));
    }
}

fn developer_instructions(st: &State) -> String {
    let skill = st.skill_root.as_ref().map(|r| r.join("lizard").join("SKILL.md").exists()).unwrap_or(false);
    // ChatGPT's own habits (files in /mnt/data, sandbox: links) don't hold in this sandbox.
    format!("{}\n\n{}", crate::briefing::system_prompt(skill, false), include_str!("../hints/codex-files.txt").trim())
}

/// The Mac and browser tools for one relay session: the daemon's own MCP server, as claude has
/// it. The relay token rides in the request, never on argv.
fn mcp_servers(st: &State, session: &str) -> Option<Value> {
    let relay = st.relay.as_ref()?;
    let server = |toolset: &str| json!({
        "command": relay.exe,
        "args": ["mcp", "--toolset", toolset, "--session", session, "--socket", relay.socket],
        "env": { "LIZARD_BOT_RELAY_TOKEN": relay.token },
    });
    Some(json!({ "mac": server("mac"), "browser": server("browser") }))
}

/// The servers every chat has, and the chat's own.
fn with_own(all: Option<Value>, s: Option<&Session>) -> Option<Value> {
    let Some(own) = s.map(|s| s.servers.clone()).filter(Value::is_object) else { return all };
    let mut all = all.unwrap_or_else(|| json!({}));
    merge(&mut all, own);
    Some(all)
}

/// Sets `key` on an object unless the value is null (Node's `undefined`).
pub(super) fn put(target: &mut Value, key: &str, v: Value) {
    if !v.is_null() {
        target[key] = v;
    }
}

pub(super) fn merge(target: &mut Value, extra: Value) {
    if let (Some(t), Value::Object(e)) = (target.as_object_mut(), extra) {
        t.extend(e);
    }
}

fn opt(v: &Option<String>) -> Value {
    v.clone().map(Value::from).unwrap_or(Value::Null)
}

fn take_prewarmed(st: &mut State, cwd: &str) -> Option<Spare> {
    let spare = st.prewarmed.remove(cwd)?;
    (spare.at.elapsed() <= PREWARM_TTL && !st.by_thread.contains_key(&spare.thread_id)).then_some(spare)
}

/// A custom provider's key lives in the app-server's environment; a server that predates the
/// key has to be replaced. Ok(true) means replace it now.
fn ensure_provider_key(st: &mut State, provider: Option<&Value>) -> Result<bool, String> {
    let Some(p) = provider else { return Ok(false) };
    let name = provider_env_key(&provider_id(p));
    let key = text(p, "apiKey").unwrap_or("").to_owned();
    if st.keys.get(&name) == Some(&key) {
        return Ok(false);
    }
    if st.app.alive && st.any_running() {
        return Err("Wait for the running ChatGPT turns to finish before changing a provider key.".into());
    }
    st.keys.insert(name, key);
    Ok(st.app.alive)
}

impl Inner {
    pub(super) fn handle(self: &Arc<Self>, msg: &Value) {
        let kind = msg.get("type").and_then(Value::as_str).unwrap_or("");
        let id = chat_id(msg);
        match kind {
            "start" => self.start_session(msg.clone()),
            "prompt" => {
                let task = {
                    let mut g = self.lock();
                    self.prompt_locked(&mut g, msg.clone())
                };
                if let Some(t) = task {
                    tokio::spawn(t);
                }
            }
            "interrupt" => self.interrupt(&id),
            "stop" => self.close_session(&id, false),
            "close" => self.close_session(&id, true),
            "restartSession" => self.restart_session(msg),
            "loadTranscript" => {
                tokio::spawn(self.clone().load_transcript(msg.clone()));
            }
            "permissionResult" => turns::answer_permission(&mut self.lock(), &id, msg),
            // The daemon's relay numbers and answers every browser op, Codex chats' included.
            "browserResult" => log!("codex: ignoring a browserResult, the daemon's relay owns it"),
            "configRead" => self.config_read(&id, msg),
            "configWrite" => self.config_write(&id, msg),
            "listSkills" => {
                let me = self.clone();
                let cwd = string_of(msg, "cwd");
                tokio::spawn(async move {
                    match me.start_app_server().await {
                        Ok(()) => me.load_skills(&id, &cwd.unwrap_or_else(|| home().to_string_lossy().into_owned())).await,
                        Err(e) => me.lock().out.send(json!({ "type": "commands", "id": id, "agent": "codex", "cwd": cwd,
                            "list": [], "skills": [], "error": e })),
                    }
                });
            }
            "rewind" => self.rewind(msg),
            "remoteControl" => self.lock().out.send(json!({ "type": "remoteControl", "id": id, "ok": false,
                "error": "Remote Control is only available in Claude Code chats." })),
            // ChatGPT's sign-in ends on Codex's own page in the sandbox (127.0.0.1:1455), which the
            // user's browser can't reach: the app pastes that page's address and it is opened here.
            "authCode" => {
                let code = string_of(msg, "code").unwrap_or_default();
                match login_callback(&code) {
                    Some((port, path)) => {
                        let me = self.clone();
                        tokio::spawn(async move {
                            if let Err(e) = open_local(port, &path).await {
                                me.lock().out.send(json!({ "type": "authDone", "id": id, "ok": false,
                                    "message": format!("Couldn't finish the sign-in in the sandbox ({e}). Start it again.") }));
                            }
                            // Success: Codex says account/login/completed, which answers the chat.
                        });
                    }
                    None => self.lock().out.send(json!({ "type": "authDone", "id": id, "ok": false,
                        "message": "Paste the whole address of the page the sign-in ended on (it starts with http://localhost:1455/auth/callback)." })),
                }
            }
            "authLogin" => {
                tokio::spawn(self.clone().start_login(id));
            }
            "authCancel" => {
                tokio::spawn(self.clone().cancel_login(id));
            }
            "prewarm" => {
                let me = self.clone();
                let cwd = string_of(msg, "cwd");
                tokio::spawn(async move {
                    me.retire_stale().await;
                    match me.start_app_server().await {
                        Ok(()) => {
                            if let Some(cwd) = cwd {
                                me.run_prewarm(cwd).await;
                            }
                        }
                        Err(e) => log!("codex: prewarm start failed: {e}"),
                    }
                });
            }
            "refreshModels" => {
                let me = self.clone();
                tokio::spawn(async move {
                    me.retire_stale().await;
                    match me.start_app_server().await {
                        Ok(()) => me.load_models(),
                        Err(_) => me.lock().out.send(json!({ "type": "modelsError", "agent": "codex", "error": "Couldn’t connect to ChatGPT. Try again." })),
                    }
                });
            }
            "planUsage" => {
                tokio::spawn(self.clone().refresh_plan_usage());
            }
            // Folder pickers, git, shell mode and the like live with the daemon; the router
            // never sends them here.
            other => log!("codex: ignoring message type {other}"),
        }
    }

    // ---- sessions ------------------------------------------------------------------------

    pub(super) fn start_session(self: &Arc<Self>, msg: Value) {
        let id = chat_id(&msg);
        let cwd = string_of(&msg, "cwd");
        let resume = string_of(&msg, "resume");
        let serial = {
            let mut g = self.lock();
            let st = &mut *g;
            // A panel that reconnected without knowing this chat is mid-turn asks to start the
            // same thread again; closing it would end the turn, so it is answered as started.
            if let Some(live) = st.sessions.get(&id) {
                if live.running && live.thread_id.is_some() && (resume.is_none() || resume == live.thread_id)
                    && (cwd.is_none() || cwd.as_deref() == Some(live.cwd.as_str())) {
                    log!("codex: start for a turn already running on the same thread: keeping it, id={id}");
                    st.out.send(json!({ "type": "started", "id": id, "agent": "codex", "cwd": live.cwd, "model": live.model,
                        "effort": live.effort, "permissionMode": live.mode }));
                    return;
                }
            }
            let Some(cwd) = cwd.filter(|c| Path::new(&real_path(c)).exists()) else {
                st.out.send(json!({ "type": "needsFolder", "id": id, "message": "Choose a project folder to start a session." }));
                return;
            };
            // The same thread opened again keeps its relay name: Codex may answer the resume with
            // the thread it has loaded, whose tools still carry that name.
            let browser = st.sessions.get(&id).filter(|s| resume.is_some() && s.resume_id == resume).map(|s| s.browser_session.clone());
            self.close_locked(st, &id, true);
            st.opened_cwds.insert(cwd.clone());
            let serial = st.next_serial;
            st.next_serial += 1;
            let mut s = Session::new(serial, &id, &cwd);
            if let Some(browser) = browser {
                s.browser_session = browser;
            }
            s.resume_id = resume.clone();
            s.has_submitted_turn = resume.is_some();
            // A custom model brings its own provider, declared inline on thread/start.
            s.provider = msg.get("provider").filter(|p| field(p, "baseUrl").is_some()).cloned();
            s.model = match &s.provider {
                Some(p) => text(p, "model").map(str::to_owned),
                None => string_of(&msg, "model"),
            };
            // An explicit effort is kept before the catalog arrives; the server validates it.
            s.effort = string_of(&msg, "effort");
            s.mode = mode(text(&msg, "permissionMode")).to_owned();
            s.incognito = truthy(msg.get("incognito").unwrap_or(&Value::Null));
            s.servers = msg.get("servers").cloned().unwrap_or(Value::Null);
            st.sessions.insert(id.clone(), s);
            serial
        };
        tokio::spawn(self.clone().open_session(id, serial, resume));
    }

    pub(super) async fn open_session(self: Arc<Self>, id: String, serial: u64, resume: Option<String>) {
        let restart = {
            let mut g = self.lock();
            let st = &mut *g;
            let Some(provider) = st.sessions.get(&id).filter(|s| s.serial == serial).map(|s| s.provider.clone()) else { return };
            ensure_provider_key(st, provider.as_ref())
        };
        let ready = match restart {
            Err(e) => Err(e),
            Ok(true) => self.restart_app_server("to pick up a custom provider key").await,
            Ok(false) => {
                self.retire_stale().await;
                self.start_app_server().await
            }
        };
        if let Err(e) = ready {
            log!("codex: app-server start failed: {e}");
            let mut g = self.lock();
            let st = &mut *g;
            if let Some(s) = st.sessions.get_mut(&id).filter(|s| s.serial == serial) {
                s.opening = false;
                reject_pending(&st.out, s, "Couldn't start ChatGPT.");
                st.out.send(json!({ "type": "error", "id": id, "message": format!("Couldn't start ChatGPT: {e}") }));
                end_turn(&mut io!(st), s, true, "Couldn't start ChatGPT.");
                st.out.send(exit_quiet(&id));
            }
            return;
        }

        let (cwd, model, provider, mode, browser, incognito) = {
            let st = self.lock();
            let Some(s) = st.sessions.get(&id).filter(|s| s.serial == serial) else { return };
            (s.cwd.clone(), s.model.clone(), s.provider.clone(), s.mode.clone(), s.browser_session.clone(), s.incognito)
        };
        let opened: Result<String, (String, Option<&str>)> = async {
            let mut thread = Value::Null;
            if let Some(r) = &resume {
                let mut p = thread_profile(&mode);
                p["threadId"] = json!(r);
                p["cwd"] = json!(real_path(&cwd));
                put(&mut p, "model", opt(&model));
                put(&mut p, "modelProvider", provider.as_ref().map(|p| json!(provider_id(p))).unwrap_or(Value::Null));
                let config = { let st = self.lock(); thread_config(provider.as_ref(), with_own(mcp_servers(&st, &browser), st.sessions.get(&id)), incognito) };
                put(&mut p, "config", config);
                // A failed resume must not discard the conversation: the saved id stays.
                thread = self.rpc("thread/resume", p, RPC_MS).await
                    .map_err(|e| (format!("Couldn't resume this chat: {e}"), is_missing_rollout(&e).then_some("CHAT_HISTORY_MISSING")))?;
            }
            if !truthy(&thread) {
                // A spare was opened on the default model and provider: no use to a custom one.
                let spare = if resume.is_none() && provider.is_none() && !incognito { take_prewarmed(&mut self.lock(), &cwd) } else { None };
                if let Some(spare) = spare {
                    if let Some(s) = self.lock().sessions.get_mut(&id).filter(|s| s.serial == serial) {
                        s.browser_session = spare.browser_session.clone();
                    }
                    log!("codex: used a prewarmed thread for {cwd}");
                    thread = json!({ "thread": { "id": spare.thread_id } });
                } else {
                    let p = {
                        let st = self.lock();
                        let mut p = json!({ "cwd": real_path(&cwd) });
                        put(&mut p, "model", opt(&model));
                        put(&mut p, "modelProvider", provider.as_ref().map(|p| json!(provider_id(p))).unwrap_or(Value::Null));
                        merge(&mut p, thread_profile(&mode));
                        p["developerInstructions"] = json!(developer_instructions(&st));
                        put(&mut p, "config", thread_config(provider.as_ref(), with_own(mcp_servers(&st, &browser), st.sessions.get(&id)), incognito));
                        p
                    };
                    thread = self.rpc("thread/start", p, RPC_MS).await.map_err(|e| (e, None))?;
                }
            }
            thread.pointer("/thread/id").and_then(Value::as_str).filter(|t| !t.is_empty()).map(str::to_owned)
                .ok_or_else(|| ("ChatGPT didn't return a thread id".to_owned(), None))
        }.await;

        let tasks = {
            let mut g = self.lock();
            let st = &mut *g;
            let current = st.sessions.get(&id).map(|s| s.serial == serial).unwrap_or(false);
            match opened {
                Err((e, code)) => {
                    log!("codex: thread start failed: {e}");
                    let Some(s) = st.sessions.get_mut(&id).filter(|_| current) else { return };
                    s.opening = false;
                    st.out.send(obj(vec![("type", json!("error")), ("id", json!(id)), ("code", code.map(Value::from).unwrap_or(Value::Null)),
                        ("message", json!(format!("Couldn't open a ChatGPT session: {e}")))]));
                    reject_pending(&st.out, s, "The session couldn't be opened.");
                    end_turn(&mut io!(st), s, true, "The session couldn't be opened.");
                    st.out.send(exit_quiet(&id));
                    return;
                }
                Ok(thread_id) if !current => {
                    self.leave_thread(st, &thread_id);
                    return;
                }
                Ok(thread_id) => {
                    st.by_thread.insert(thread_id.clone(), id.clone());
                    let pid = st.app.pid;
                    let default_model = st.default_model.clone();
                    let s = st.sessions.get_mut(&id).expect("current");
                    s.thread_id = Some(thread_id.clone());
                    s.resume_id = Some(thread_id.clone());
                    s.started = true;
                    s.opening = false;
                    if s.model.is_none() && !default_model.is_empty() {
                        s.model = Some(default_model);
                    }
                    st.out.send(json!({ "type": "started", "id": id, "pid": pid, "cwd": cwd, "model": s.model, "effort": s.effort,
                        "permissionMode": s.mode }));
                    // The panel's own init: the session is live, in this folder, on this model.
                    let mut init = json!({ "type": "system", "subtype": "init", "cwd": cwd, "session_id": thread_id, "permissionMode": s.mode,
                        "tools": [], "slash_commands": [], "skills": [], "plugins": [], "agent": "codex" });
                    put(&mut init, "model", opt(&s.model));
                    emit(&io!(st), s, init);
                    // What the user typed while the thread opened goes out now, in order.
                    let queued = std::mem::take(&mut s.pending);
                    let tasks: Vec<Task> = queued.into_iter().filter_map(|q| self.prompt_locked(st, q)).collect();
                    // The next chat is likely in the same folder: have a thread waiting for it.
                    if !st.prewarmed.contains_key(&cwd) {
                        st.prewarm_due = Some((Instant::now() + PREWARM_DELAY, cwd.clone()));
                    }
                    tasks
                }
            }
        };
        for t in tasks {
            tokio::spawn(t);
        }
        self.load_skills(&id, &cwd).await;
    }

    /// The prompt, up to sending it: queued while the thread opens, a steer while a turn runs,
    /// else a new turn. Returns the wait for Codex's answer.
    pub(super) fn prompt_locked(self: &Arc<Self>, st: &mut State, msg: Value) -> Option<Task> {
        let id = chat_id(&msg);
        let ack = Ack { out: st.out.clone(), id: id.clone(), request: field(&msg, "promptRequestId").cloned() };
        let message_id = field(&msg, "messageId").cloned();
        let Some(s) = st.sessions.get_mut(&id) else {
            // Nothing is coming, so the turn ends as well as the error being said.
            ack.send(false, Some("This chat has no session. Reopen it and try again."), false);
            st.out.send(json!({ "type": "error", "id": id, "message": "This ChatGPT chat has no session. Reopen it to start one." }));
            st.out.send(json!({ "type": "event", "id": id, "data": { "type": "result", "subtype": "error_during_execution", "is_error": true,
                "result": "No session.", "num_turns": 0 } }));
            return None;
        };
        if s.thread_id.is_none() {
            if s.opening {
                log!("codex: queued a prompt for {id}, the thread is still opening");
                s.pending.push(msg);
                return None;
            }
            ack.send(false, Some("This session isn't running. Reopen it and try again."), false);
            st.out.send(json!({ "type": "error", "id": id, "message": "This ChatGPT session isn't running." }));
            end_turn(&mut io!(st), s, true, "The session isn't running.");
            return None;
        }
        if s.rewinding {
            return None;
        }
        let mut input: Vec<Value> = msg.get("rewindInput").and_then(Value::as_array).cloned().unwrap_or_default();
        let prompt = match msg.get("text") {
            Some(Value::String(t)) => t.clone(),
            Some(v) if truthy(v) => v.to_string(),
            _ => String::new(),
        };
        if !prompt.is_empty() {
            input.push(json!({ "type": "text", "text": prompt }));
        }
        for img in array(&msg, "images") {
            if let Some(path) = field(img, "path") {
                input.push(json!({ "type": "localImage", "path": path }));
            } else if let Some(data) = text(img, "data") {
                input.push(json!({ "type": "image", "url": format!("data:{};base64,{data}", text(img, "mediaType").unwrap_or("image/png")) }));
            }
        }
        if input.is_empty() {
            ack.send(false, Some("Enter an answer."), false);
            return None;
        }
        // A prompt during a turn is a correction, not a queue entry: Codex takes it mid-flight.
        if let (true, Some(expected)) = (s.running, s.turn_id.clone()) {
            let pending = st.app.request("turn/steer", json!({ "threadId": s.thread_id, "expectedTurnId": expected, "input": input }));
            let (me, serial) = (self.clone(), s.serial);
            return Some(Box::pin(async move { me.after_steer(ack, id, serial, pending, expected, input, message_id).await }));
        }
        Some(self.start_turn(st, ack, id, input, message_id))
    }

    fn start_turn(self: &Arc<Self>, st: &mut State, ack: Ack, id: String, input: Vec<Value>, message_id: Option<Value>) -> Task {
        let Some(s) = st.sessions.get_mut(&id) else {
            ack.send(false, Some("This chat has no session. Reopen it and try again."), false);
            return Box::pin(async {});
        };
        // Once submitted, even an uncertain reply must not let a restart drop the history.
        s.has_submitted_turn = true;
        let mut p = json!({ "threadId": s.thread_id, "input": input });
        put(&mut p, "model", opt(&s.model));
        put(&mut p, "effort", effort_for_model(&st.models, s.model.as_deref(), s.effort.as_deref()).map(Value::from).unwrap_or(Value::Null));
        merge(&mut p, turn_profile(&s.mode));
        let pending = st.app.request("turn/start", p);
        let (me, serial) = (self.clone(), s.serial);
        Box::pin(async move { me.after_turn_start(ack, id, serial, pending, message_id).await })
    }

    async fn after_turn_start(self: Arc<Self>, ack: Ack, id: String, serial: u64, pending: Pending, message_id: Option<Value>) {
        match self.wait(pending, "turn/start", RPC_MS).await {
            Ok(res) => {
                let turn_id = res.pointer("/turn/id").and_then(Value::as_str).filter(|t| !t.is_empty()).map(str::to_owned);
                {
                    let mut g = self.lock();
                    let st = &mut *g;
                    if let Some(s) = st.sessions.get_mut(&id).filter(|s| s.serial == serial) {
                        // turn/started and even turn/completed can be read before this reply.
                        let over = turn_id.as_ref().map(|t| s.ended_turns.contains(t)).unwrap_or(false);
                        if !over {
                            if turn_id.is_some() {
                                s.turn_id = turn_id.clone();
                            }
                            s.running = true;
                        }
                        if let (Some(m), Some(t)) = (&message_id, &turn_id) {
                            st.out.send(json!({ "type": "promptAccepted", "id": id, "messageId": m, "turnId": t }));
                        }
                        touch(s);
                    }
                }
                ack.send(true, None, true);
            }
            Err(e) => {
                ack.send(false, Some(&e), false);
                log!("codex: turn/start failed: {e}");
                let mut g = self.lock();
                let st = &mut *g;
                st.out.send(json!({ "type": "error", "id": id, "message": e }));
                if let Some(s) = st.sessions.get_mut(&id).filter(|s| s.serial == serial) {
                    let gone = s.thread_id.as_deref().map(|t| is_thread_not_found(&e, t)).unwrap_or(false);
                    end_turn(&mut io!(st), s, true, &e);
                    if gone {
                        thread_gone(st, &id);
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn after_steer(self: Arc<Self>, ack: Ack, id: String, serial: u64, pending: Pending, expected: String, input: Vec<Value>, message_id: Option<Value>) {
        let Err(e) = self.wait(pending, "turn/steer", RPC_MS).await else {
            ack.send(true, None, false);
            return;
        };
        log!("codex: steer failed: {e}");
        let task = {
            let mut g = self.lock();
            let st = &mut *g;
            let s = st.sessions.get(&id).filter(|s| s.serial == serial);
            let moved_on = s.map(|s| s.running && s.turn_id.as_deref() != Some(expected.as_str())).unwrap_or(false);
            if !moved_on && s.and_then(|s| s.thread_id.as_deref()).map(|t| is_thread_not_found(&e, t)).unwrap_or(false) {
                ack.send(false, Some("ChatGPT had closed this chat."), false);
                thread_gone(st, &id);
                return;
            }
            // The completion can reach us after the rejection. Only a definite "no active turn"
            // permits a new turn; an uncertain failure must not send the prompt twice.
            if s.is_none() || !is_no_active_turn(&e) || moved_on {
                ack.send(false, Some(&e), false);
                if ack.request.is_none() {
                    st.out.send(json!({ "type": "error", "id": id, "message": format!("Couldn't send this correction: {e}") }));
                }
                return;
            }
            self.start_turn(st, ack, id, input, message_id)
        };
        task.await;
    }

    /// Stop. The thread survives an interrupt (`respawn: false`), so the panel must not wait for
    /// a restart that never comes.
    pub(super) fn interrupt(self: &Arc<Self>, id: &str) {
        let mut g = self.lock();
        let st = &mut *g;
        let Some(s) = st.sessions.get_mut(id) else { return };
        let Some(thread) = s.thread_id.clone() else { return };
        let Some(turn) = s.turn_id.clone() else {
            st.out.send(json!({ "type": "interrupted", "id": id, "respawn": false }));
            end_turn(&mut io!(st), s, false, "Stopped.");
            return;
        };
        if s.interrupting.as_deref() == Some(turn.as_str()) {
            return;
        }
        s.interrupting = Some(turn.clone());
        let serial = s.serial;
        let pending = st.app.request("turn/interrupt", json!({ "threadId": thread, "turnId": turn }));
        let (me, id) = (self.clone(), id.to_owned());
        tokio::spawn(async move {
            let r = me.wait(pending, "turn/interrupt", 15_000).await;
            let mut g = me.lock();
            let st = &mut *g;
            let Some(s) = st.sessions.get_mut(&id).filter(|s| s.serial == serial) else { return };
            if s.interrupting.as_deref() == Some(turn.as_str()) {
                s.interrupting = None;
            }
            let still = s.thread_id.as_deref() == Some(thread.as_str()) && s.turn_id.as_deref() == Some(turn.as_str());
            if !still {
                return;
            }
            match r {
                Ok(_) => {
                    st.out.send(json!({ "type": "interrupted", "id": id, "respawn": false }));
                    end_turn(&mut io!(st), s, false, "Stopped.");
                }
                Err(e) if is_thread_not_found(&e, &thread) => {
                    log!("codex: interrupt failed: {e}");
                    thread_gone(st, &id);
                }
                Err(e) => {
                    log!("codex: interrupt failed: {e}");
                    st.out.send(json!({ "type": "error", "id": id,
                        "message": format!("Couldn't confirm that ChatGPT stopped. The turn may still be running. {e}") }));
                }
            }
        });
    }

    pub(super) fn close_session(self: &Arc<Self>, id: &str, quiet: bool) {
        let mut g = self.lock();
        self.close_locked(&mut g, id, quiet);
    }

    /// Ends a chat. The thread stays on disk for a later resume; the server only drops its
    /// subscription.
    pub(super) fn close_locked(self: &Arc<Self>, st: &mut State, id: &str, quiet: bool) {
        let Some(mut s) = st.sessions.remove(id) else { return };
        reject_pending(&st.out, &mut s, "This session was closed before your message was sent.");
        if let Some(stop) = s.rewind_stop.take() {
            let _ = stop.send(Err("The chat was closed.".into()));
        }
        turns::cancel_asks(&st.out, &st.app, &mut s, "session closed");
        if let Some(thread) = &s.thread_id {
            st.by_thread.remove(thread);
            self.leave_thread(st, thread);
        } else if let Some(thread) = s.resume_id.as_ref().filter(|_| s.opening) {
            // Its resume may be on the way. Codex answers one thread's requests in order, so this
            // lands after that resume and before the next one, which then takes its own settings.
            self.leave_thread(st, thread);
        }
        if !quiet {
            st.out.send(json!({ "type": "exit", "id": id, "code": 0 }));
        }
    }

    /// Stops hearing a thread, unless a chat is on it. The app-server knows one subscription per
    /// connection, all chats' together: dropping it for a session that is over would leave the
    /// one that took its place deaf, and Codex unloads a thread nobody hears.
    fn leave_thread(self: &Arc<Self>, st: &mut State, thread: &str) {
        let on_it = |s: &Session| s.thread_id.as_deref() == Some(thread) || (s.opening && s.resume_id.as_deref() == Some(thread));
        if !st.sessions.values().any(on_it) {
            self.fire(st, "thread/unsubscribe", json!({ "threadId": thread }), 8000);
        }
    }

    /// A new model, effort, mode or provider: the chat starts again on its own thread.
    pub(super) fn restart_session(self: &Arc<Self>, msg: &Value) {
        let id = chat_id(msg);
        let start = {
            let st = self.lock();
            let Some(s) = st.sessions.get(&id) else { return };
            // Codex can't resume a thread before its first message creates storage; a known
            // empty thread starts fresh, a saved or submitted chat keeps its id.
            let resume = if s.has_submitted_turn { s.thread_id.clone().or_else(|| s.resume_id.clone()) } else { None };
            // A restart naming a model is the panel's whole choice, provider included: it sends
            // the two together and leaves `provider` out for one of Codex's own models.
            let provider = field(msg, "provider").cloned()
                .or_else(|| if field(msg, "model").is_some() { None } else { s.provider.clone() }).unwrap_or(Value::Null);
            let mut m = json!({ "type": "start", "id": id, "cwd": s.cwd,
                "model": field(msg, "model").cloned().unwrap_or_else(|| opt(&s.model)),
                "effort": field(msg, "effort").cloned().unwrap_or_else(|| opt(&s.effort)),
                "permissionMode": field(msg, "permissionMode").cloned().unwrap_or_else(|| json!(s.mode)) });
            put(&mut m, "provider", provider);
            put(&mut m, "resume", opt(&resume));
            if s.incognito { m["incognito"] = json!(true); }
            put(&mut m, "servers", s.servers.clone());
            m
        };
        self.start_session(start);
    }

    // ---- prewarm ----------------------------------------------------------------------------

    /// A spare thread for a folder, so the next chat there opens at once.
    pub(super) async fn run_prewarm(self: Arc<Self>, cwd: String) {
        {
            let mut st = self.lock();
            if st.codex.is_none() || st.prewarmed.contains_key(&cwd) || st.prewarming.contains(&cwd) || st.any_running() {
                return;
            }
            st.prewarming.insert(cwd.clone());
        }
        let result = async {
            self.start_app_server().await?;
            let browser = super::browser_session();
            let p = {
                let st = self.lock();
                let mut p = json!({ "cwd": real_path(&cwd), "developerInstructions": developer_instructions(&st) });
                merge(&mut p, thread_profile("full-access"));
                put(&mut p, "model", if st.default_model.is_empty() { Value::Null } else { json!(st.default_model) });
                put(&mut p, "config", mcp_servers(&st, &browser).map(|m| json!({ "mcp_servers": m })).unwrap_or(Value::Null));
                p
            };
            let res = self.rpc("thread/start", p, 90_000).await?;
            Ok::<_, String>((browser, res.pointer("/thread/id").and_then(Value::as_str).map(str::to_owned)))
        }.await;
        let mut st = self.lock();
        st.prewarming.remove(&cwd);
        match result {
            Ok((browser_session, Some(thread_id))) => {
                log!("codex: prewarmed a thread for {cwd}");
                st.prewarmed.insert(cwd, Spare { thread_id, browser_session, at: Instant::now() });
            }
            Ok(_) => {}
            Err(e) => log!("codex: prewarm failed: {e}"),
        }
    }
}

/// The address ChatGPT's sign-in ended on, when it is Codex's callback in this sandbox: its port
/// and path. Only the loopback host and the callback path: nothing else is fetched.
pub(super) fn login_callback(text: &str) -> Option<(u16, String)> {
    let t = text.trim();
    let rest = t.strip_prefix("http://")?;
    let (host, path) = rest.split_once('/')?;
    let (name, port) = host.rsplit_once(':')?;
    if !matches!(name, "localhost" | "127.0.0.1") { return None; }
    let port: u16 = port.parse().ok()?;
    let path = format!("/{path}");
    if !path.starts_with("/auth/callback?") || path.contains(char::is_whitespace) { return None; }
    Some((port, path))
}

/// GET on 127.0.0.1:port: Codex's login server takes the code from it.
async fn open_local(port: u16, path: &str) -> Result<(), String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let go = async {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.map_err(|e| format!("no sign-in waits there: {e}"))?;
        s.write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n").as_bytes()).await.map_err(|e| e.to_string())?;
        let mut head = [0u8; 64];
        let n = s.read(&mut head).await.map_err(|e| e.to_string())?;
        let line = String::from_utf8_lossy(&head[..n]).to_string();
        let code = line.split_whitespace().nth(1).unwrap_or("");
        if code.starts_with('2') || code.starts_with('3') { Ok(()) } else { Err(format!("it answered {code}")) }
    };
    tokio::time::timeout(std::time::Duration::from_secs(30), go).await.map_err(|_| "no answer".to_string())?
}

#[cfg(test)]
mod callback_tests {
    use super::login_callback;
    #[test]
    fn only_codex_callbacks_on_this_machine() {
        assert_eq!(login_callback(" http://localhost:1455/auth/callback?code=a&state=b "), Some((1455, "/auth/callback?code=a&state=b".into())));
        assert_eq!(login_callback("http://127.0.0.1:1455/auth/callback?code=a"), Some((1455, "/auth/callback?code=a".into())));
        assert_eq!(login_callback("http://evil.com:1455/auth/callback?code=a"), None);
        assert_eq!(login_callback("http://127.0.0.1:1455/admin"), None);
        assert_eq!(login_callback("https://127.0.0.1:1455/auth/callback?code=a"), None);
        assert_eq!(login_callback("123456"), None);
    }
}

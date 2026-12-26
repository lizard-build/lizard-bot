//! The one `codex app-server` behind every Codex chat: spawning it, JSON-RPC both ways, and
//! replacing it when it went stale.

use super::{turns, Inner, State, SETTLE_MS, VERSION};
use crate::log;
use crate::util::{home, now_ms};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};

/// A request on its way: its id and where the answer lands, or why it never left.
pub(super) type Pending = Result<(u64, oneshot::Receiver<Result<Value, String>>), String>;

impl super::App {
    fn write(&self, v: &Value) -> bool {
        match &self.stdin {
            Some(tx) => tx.send(v.to_string()).is_ok(),
            None => false,
        }
    }

    /// Writes a request now; the answer is awaited with Inner::wait. Writing under the lock
    /// keeps requests in the order the panel's messages came.
    pub(super) fn request(&mut self, method: &str, params: Value) -> Pending {
        if self.stdin.is_none() {
            return Err("ChatGPT connection is not running".into());
        }
        let id = self.next_id;
        self.next_id += 1;
        let (tx, rx) = oneshot::channel();
        self.pending.insert(id, tx);
        let params = if params.is_null() { json!({}) } else { params };
        if !self.write(&json!({ "id": id, "method": method, "params": params })) {
            self.pending.remove(&id);
            return Err("ChatGPT connection is not accepting requests".into());
        }
        Ok((id, rx))
    }

    /// Answers a request the server made of us.
    pub(super) fn reply(&self, id: &Value, result: Value) {
        self.write(&json!({ "id": id, "result": result }));
    }

    pub(super) fn reply_error(&self, id: &Value, message: &str) {
        self.write(&json!({ "id": id, "error": { "code": -32000, "message": message } }));
    }
}

impl Inner {
    /// The answer to a request; an error reply, a dead server or the timeout is an Err.
    pub(super) async fn wait(&self, pending: Pending, method: &str, ms: u64) -> Result<Value, String> {
        let (id, rx) = pending?;
        match tokio::time::timeout(Duration::from_millis(ms), rx).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => Err("ChatGPT connection closed".into()),
            Err(_) => {
                self.lock().app.pending.remove(&id);
                Err(format!("{method} timed out after {}s", (ms as f64 / 1000.0).round()))
            }
        }
    }

    pub(super) async fn rpc(&self, method: &str, params: Value, ms: u64) -> Result<Value, String> {
        let pending = self.lock().app.request(method, params);
        self.wait(pending, method, ms).await
    }

    /// A request whose answer nobody needs (thread/unsubscribe).
    pub(super) fn fire(self: &Arc<Self>, st: &mut State, method: &'static str, params: Value, ms: u64) {
        let pending = st.app.request(method, params);
        let me = self.clone();
        tokio::spawn(async move {
            let _ = me.wait(pending, method, ms).await;
        });
    }

    /// The app-server, started (and handshaken) if it isn't.
    pub(super) async fn start_app_server(self: &Arc<Self>) -> Result<(), String> {
        if self.lock().app.ready {
            return Ok(());
        }
        let _gate = self.gate.lock().await;
        self.start_locked().await
    }

    /// start_app_server's body; the caller holds the gate.
    async fn start_locked(self: &Arc<Self>) -> Result<(), String> {
        let pending = {
            let mut g = self.lock();
            let st = &mut *g;
            if st.app.ready {
                return Ok(());
            }
            // Codex may have been installed since the host started.
            if st.codex.is_none() {
                st.codex = resolve_codex(st.configured.as_deref());
                if st.codex.is_some() {
                    announce(st);
                }
            }
            let Some(codex) = st.codex.clone() else {
                return Err("ChatGPT connection is not set up. Run the host installer.".into());
            };
            self.spawn_app(st, &codex)?;
            st.app.request("initialize", json!({ "clientInfo": { "name": "lizard-studio", "title": "Lizard Studio", "version": VERSION.to_string() } }))
        };
        match self.wait(pending, "initialize", 30_000).await {
            Ok(info) => {
                {
                    let mut g = self.lock();
                    let st = &mut *g;
                    st.app.write(&json!({ "method": "initialized", "params": {} }));
                    st.app.ready = true;
                    st.app.codex_home = info.get("codexHome").and_then(Value::as_str).filter(|h| !h.is_empty()).map(PathBuf::from);
                    st.app.stamp = Some(disk_stamp(st));
                    log!("codex: app-server ready, codexHome={:?}", st.app.codex_home);
                }
                self.load_models();
                self.ship_skills();
                Ok(())
            }
            Err(e) => {
                // A server that never shook hands is no use, and a later start would leave it
                // running beside the next one.
                let mut st = self.lock();
                st.app.stdin = None;
                if let Some(kill) = st.app.kill.take() {
                    let _ = kill.send(());
                }
                Err(e)
            }
        }
    }

    fn spawn_app(self: &Arc<Self>, st: &mut State, codex: &Path) -> Result<(), String> {
        let mut cmd = Command::new(codex);
        cmd.arg("app-server").current_dir(home());
        for (k, v) in crate::briefing::child_env() {
            if k != "CLAUDE_CODE_ENTRYPOINT" {
                cmd.env(k, v);
            }
        }
        cmd.env("CLAUDE_CODE_ENTRYPOINT", crate::briefing::TOOL_ENTRYPOINT);
        cmd.env_remove("CODEX_MANAGED_BY_NPM");
        for (k, v) in st.keys.iter().chain(st.env.iter().map(|(k, v)| (k, v))) {
            cmd.env(k, v);
        }
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        let mut child = cmd.spawn().map_err(|e| format!("couldn't start {}: {e}", codex.display()))?;
        let gen = st.app.gen + 1;
        let pid = child.id();
        log!("codex: app-server spawned pid={pid:?} from {}", codex.display());

        let (in_tx, mut in_rx) = mpsc::unbounded_channel::<String>();
        let mut stdin = child.stdin.take().expect("piped");
        tokio::spawn(async move {
            while let Some(line) = in_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.write_all(b"\n").await.is_err() {
                    break;
                }
                let _ = stdin.flush().await;
            }
        });
        let weak = Arc::downgrade(self);
        let stdout = child.stdout.take().expect("piped");
        let reader = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                let Some(inner) = weak.upgrade() else { break };
                inner.on_line(gen, msg);
            }
        });
        // Codex is chatty on stderr even when all is well; it goes to the log, never the chat.
        let mut stderr = child.stderr.take().expect("piped");
        tokio::spawn(async move {
            let mut buf = vec![0u8; 4096];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let text = String::from_utf8_lossy(&buf[..n]);
                if !text.trim().is_empty() {
                    log!("codex: app-server stderr: {}", crate::util::clip(text.trim(), 1000));
                }
            }
        });
        let (kill_tx, kill_rx) = oneshot::channel::<()>();
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            // A dropped sender (the harness is gone) kills too.
            let code = tokio::select! {
                status = child.wait() => status.ok().and_then(|s| s.code()),
                _ = kill_rx => {
                    let _ = child.start_kill();
                    child.wait().await.ok().and_then(|s| s.code())
                }
            };
            // What it wrote before it died is handled before its exit.
            let _ = tokio::time::timeout(Duration::from_secs(2), reader).await;
            if let Some(inner) = weak.upgrade() {
                inner.on_exit(gen, code);
            }
        });

        let next_id = st.app.next_id;
        st.app = super::App { gen, stdin: Some(in_tx), kill: Some(kill_tx), pid, alive: true, next_id, ..super::App::default() };
        Ok(())
    }

    fn on_line(&self, gen: u64, msg: Value) {
        let mut g = self.lock();
        if g.app.gen == gen {
            on_message(&mut g, msg);
        }
    }

    /// The server went away. Every chat keeps its thread id for a resume; the panel hears
    /// `exit` (quietly for a restart we asked for) and the next prompt starts over.
    fn on_exit(&self, gen: u64, code: Option<i32>) {
        let mut g = self.lock();
        let st = &mut *g;
        log!("codex: app-server exited code={code:?}");
        if st.app.gen != gen {
            return;
        }
        for w in st.app.exit_waiters.drain(..) {
            let _ = w.send(());
        }
        let planned = st.app.stopping == Some(gen);
        st.app.stopping = None;
        st.app.ready = false;
        st.app.alive = false;
        st.app.stdin = None;
        st.app.kill = None;
        st.app.pid = None;
        for (_, p) in st.app.pending.drain() {
            let _ = p.send(Err("ChatGPT connection closed".into()));
        }
        st.prewarmed.clear();
        st.login_id = None;
        let ids: Vec<String> = st.sessions.keys().cloned().collect();
        for id in ids {
            let s = st.sessions.get_mut(&id).expect("listed");
            // Still waiting for a server to open its thread on: the new one will do.
            if planned && s.opening {
                continue;
            }
            if s.running {
                turns::end_turn(&mut io!(st), s, true, "ChatGPT stopped unexpectedly.");
            }
            if let Some(t) = s.thread_id.take() {
                st.by_thread.remove(&t);
            }
            s.started = false;
            let mut frame = json!({ "type": "exit", "agent": "codex", "id": id, "code": code.unwrap_or(1) });
            if planned {
                frame["quiet"] = json!(true);
            }
            st.out.send(frame);
        }
    }

    /// Replaces the server: asks it to stop (stdin closed), kills it after 3 s, starts anew.
    pub(super) async fn restart_app_server(self: &Arc<Self>, reason: &str) -> Result<(), String> {
        let _gate = self.gate.lock().await;
        let exited = {
            let mut g = self.lock();
            let st = &mut *g;
            if st.app.alive {
                log!("codex: restarting app-server: {reason}");
                st.app.stopping = Some(st.app.gen);
                st.app.ready = false;
                st.app.stdin = None;
                let (tx, rx) = oneshot::channel();
                st.app.exit_waiters.push(tx);
                Some(rx)
            } else {
                None
            }
        };
        if let Some(mut rx) = exited {
            if tokio::time::timeout(Duration::from_secs(3), &mut rx).await.is_err() {
                if let Some(kill) = self.lock().app.kill.take() {
                    let _ = kill.send(());
                }
                let _ = tokio::time::timeout(Duration::from_secs(2), rx).await;
            }
        }
        self.start_locked().await
    }

    /// The host keeps one server for days, but Codex reads its binary and auth.json only at
    /// start: after an update or a new sign-in elsewhere the old server keeps a stale build and
    /// a revoked token, and model/list quietly falls back to a stale catalog. Replace it once
    /// either changed and nothing needs it. Never fails.
    pub(super) async fn retire_stale(self: &Arc<Self>) {
        let why = {
            let mut g = self.lock();
            let st = &mut *g;
            if st.replacing {
                return;
            }
            // An update may put the first one of our own before the image's (agents.rs).
            st.codex = resolve_codex(st.configured.as_deref()).or(st.codex.take());
            match stale_reason(st) {
                Some(why) if !busy(st) => {
                    st.replacing = true;
                    why
                }
                _ => return,
            }
        };
        if let Err(e) = self.restart_app_server(&why).await {
            log!("codex: app-server restart failed: {e}");
        }
        self.lock().replacing = false;
    }

    /// The bundled lizard skill goes to Codex as an extra place to look, never into the user's
    /// own skills folder.
    pub(super) fn ship_skills(self: &Arc<Self>) {
        let root = self.lock().skill_root.clone();
        let Some(root) = root.filter(|r| r.join("lizard").join("SKILL.md").exists()) else { return };
        let me = self.clone();
        tokio::spawn(async move {
            match me.rpc("skills/extraRoots/set", json!({ "extraRoots": [root] }), 15_000).await {
                Ok(_) => log!("codex: skills: handed {} to codex", root.display()),
                Err(e) => log!("codex: skills/extraRoots/set failed: {e}"),
            }
        });
    }
}

/// One line from the app-server: a reply to us, a request of us, or a notification.
pub(super) fn on_message(st: &mut State, msg: Value) {
    let has_id = msg.get("id").map(|v| !v.is_null()).unwrap_or(false);
    let method = msg.get("method").and_then(Value::as_str).map(str::to_owned);
    let params = msg.get("params").filter(|p| !p.is_null()).cloned().unwrap_or(json!({}));
    if has_id && method.is_none() && (msg.get("result").is_some() || msg.get("error").is_some()) {
        let Some(id) = msg["id"].as_u64() else { return };
        if let Some(tx) = st.app.pending.remove(&id) {
            let answer = match msg.get("error").filter(|e| super::translate::truthy(e)) {
                Some(e) => Err(e.get("message").and_then(Value::as_str).filter(|m| !m.is_empty()).unwrap_or("ChatGPT error").to_owned()),
                None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
            };
            let _ = tx.send(answer);
        }
        return;
    }
    match (method, has_id) {
        (Some(m), true) => turns::server_request(st, msg["id"].clone(), &m, &params),
        (Some(m), false) => turns::notification(st, &m, &params),
        _ => {}
    }
}

pub(super) fn announce(st: &State) {
    st.out.send(json!({ "type": "agentReady", "agent": "codex", "version": VERSION, "ok": st.codex.is_some(),
        "codexPath": st.codex, "home": home() }));
}

/// The configured binary, else `codex` on the children's PATH, else where installers put it.
pub(super) fn resolve_codex(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = configured.filter(|p| p.exists()) {
        return Some(p.to_owned());
    }
    let path = crate::briefing::child_env().into_iter().find(|(k, _)| k == "PATH").map(|(_, v)| v).unwrap_or_default();
    if let Some(found) = std::env::split_paths(&path).map(|d| d.join("codex")).find(|p| p.is_file()) {
        return Some(found);
    }
    let h = home();
    [h.join(".local/bin/codex"), "/opt/homebrew/bin/codex".into(), "/usr/local/bin/codex".into(), h.join(".codex/bin/codex"), "/usr/bin/codex".into()]
        .into_iter()
        .find(|p: &PathBuf| p.exists())
}

fn file_stamp(path: &Path) -> String {
    let Ok(real) = std::fs::canonicalize(path) else { return "missing".into() };
    match std::fs::metadata(&real) {
        Ok(m) => {
            let mtime = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
            format!("{}:{}:{}", real.display(), m.len(), mtime)
        }
        Err(_) => "missing".into(),
    }
}

/// The binary and auth.json as they are on disk now.
pub(super) fn disk_stamp(st: &State) -> (String, String) {
    let codex = st.codex.as_deref().map(file_stamp).unwrap_or_else(|| "missing".into());
    let home = st.app.codex_home.clone().unwrap_or_else(|| st.codex_home.clone());
    (codex, file_stamp(&home.join("auth.json")))
}

fn stale_reason(st: &State) -> Option<String> {
    let stamp = st.app.stamp.as_ref().filter(|_| st.app.ready)?;
    let now = disk_stamp(st);
    if now.0 != stamp.0 {
        return Some("the codex binary changed".into());
    }
    (now.1 != stamp.1).then(|| "auth.json changed".into())
}

/// Something needs the server now, or did a moment ago.
pub(super) fn busy(st: &mut State) -> bool {
    let busy = st.any_running() || !st.app.pending.is_empty() || st.login_id.is_some() || st.sessions.values().any(|s| s.rewinding);
    if busy {
        st.last_busy_at = now_ms();
    }
    busy || now_ms().saturating_sub(st.last_busy_at) < SETTLE_MS
}

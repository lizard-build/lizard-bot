//! What Lizard Studio's router.mjs keeps for Codex chats, for the daemon to own: which agent a
//! chat id belongs to, each Codex chat's frames since its last prompt (replayed to a client
//! that attaches mid-turn), and the host-wide frames a new client needs first.
//!
//! The daemon calls [`Router::claims`] on every client message and [`Router::record`] on every
//! frame [`super::Codex`] sends, in the same loop step it forwards the frame, so a replay can
//! never repeat or miss one.

use crate::util::now_ms;
use crate::wire::{Block, Frame};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

/// Messages that have nothing to do with which agent runs a chat; the daemon answers them.
const SHARED_OPS: [&str; 15] = [
    "pickFolder", "openPath", "stashFile", "gitBranches", "checkoutBranch", "gitDiff", "bashExec", "bashKill",
    "killShell", "probeShellPort", "probeShells", "selfUpdate", "exportChat", "exportChatRead", "exportChatDone",
];

const MAX_JOURNAL_BYTES: usize = 32 * 1024 * 1024;

/// One Codex chat as the router sees it.
struct Chat {
    id: String,
    spec: Value,
    started: bool,
    running: bool,
    turn_started_at: u64,
    failed: bool,
    submitted: bool,
    session_id: Option<String>,
    turn_ids: Vec<String>,
    journal: VecDeque<Frame>,
    journal_bytes: usize,
    /// The block of a message that streams now: its deltas grow into one frame (wire.rs).
    block: Option<Arc<Block>>,
    /// The journalled prompt for each promptRequestId, removed if Codex turns the prompt down.
    prompts: HashMap<String, String>,
    /// The first words of the chat's first prompt here: its name in the list until the disk has one.
    title: Option<String>,
    /// A prompt went out in this chat since it started here: opening a past chat (a resume,
    /// which also reports the conversation's id) is no news, and must not move it up the list.
    asked: bool,
}

#[derive(Default)]
pub struct Router {
    agents: HashMap<String, String>,
    chats: Vec<Chat>,
    ready: Vec<(String, String)>,
    /// Chats whose line in the host's chat list moved (Router::take_moves).
    moves: Vec<Value>,
}

fn id_of(v: &Value) -> Option<String> {
    match v.get("id") {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

impl Chat {
    // Only a submitted, finished turn with a durable thread can come from
    // history. Running turns (including pending approvals) still need replay.
    fn replay_on_attach(&self, active: Option<&str>) -> bool {
        active.is_none() || active == Some(self.id.as_str()) || self.running || self.failed
            || !self.submitted || self.session_id.as_deref().unwrap_or("").is_empty()
            || self.turn_ids.is_empty() || !self.prompts.is_empty()
    }

    fn journal(&mut self, body: Frame) {
        if let Some(last) = self.journal.back_mut() {
            let before = last.len();
            if last.join(&body) {
                self.journal_bytes += last.len() - before;
                return;
            }
        }
        if body.len() > MAX_JOURNAL_BYTES {
            return;
        }
        while !self.journal.is_empty() && self.journal_bytes + body.len() > MAX_JOURNAL_BYTES {
            if let Some(old) = self.journal.pop_front() {
                self.journal_bytes -= old.len();
            }
        }
        self.journal_bytes += body.len();
        self.journal.push_back(body);
    }
}

impl Router {
    pub fn new() -> Router {
        Router::default()
    }

    /// True when the message is a Codex chat's: its `agent` field says so, or its chat was
    /// started (or prewarmed) as one. Shared ops, the relay's browserResults and the daemon's
    /// own messages never are. A claimed message is also recorded for replay.
    pub fn claims(&mut self, msg: &Value) -> bool {
        let kind = msg.get("type").and_then(Value::as_str).unwrap_or("");
        if kind == "browserResult" || kind == "runtimeAttach" || kind.starts_with("cloud") || SHARED_OPS.contains(&kind) {
            return false;
        }
        let id = id_of(msg);
        let agent = match msg.get("agent").and_then(Value::as_str) {
            Some(a @ ("claude" | "codex" | "grok" | "gemini")) => a.to_owned(),
            _ => id.as_ref().and_then(|i| self.agents.get(i)).cloned().unwrap_or_else(|| "claude".into()),
        };
        if let Some(i) = &id {
            // `start` and `prewarm` bind a chat to its agent; later messages may omit `agent`.
            if kind == "start" || kind == "prewarm" {
                self.agents.insert(i.clone(), agent.clone());
            }
        }
        let mine = agent == "codex";
        if mine {
            self.record_client(msg);
        }
        if kind == "close" {
            if let Some(i) = &id {
                self.agents.remove(i);
            }
        }
        mine
    }

    fn chat(&mut self, id: &str) -> Option<&mut Chat> {
        self.chats.iter_mut().find(|c| c.id == id)
    }

    fn record_client(&mut self, msg: &Value) {
        let Some(id) = id_of(msg) else { return };
        let kind = msg.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "close" | "stop" => self.chats.retain(|c| c.id != id),
            "start" | "restartSession" => {
                let mut spec = msg.clone();
                spec["permissionMode"] = json!(super::translate::mode(msg.get("permissionMode").and_then(Value::as_str)));
                // A restart names no folder; the chat's is still the one it had.
                if spec.get("cwd").is_none() {
                    if let Some(old) = self.chat(&id).and_then(|c| c.spec.get("cwd").cloned()) {
                        spec["cwd"] = old;
                    }
                }
                let resume = msg.get("resume").and_then(Value::as_str).filter(|r| !r.is_empty()).map(str::to_owned);
                self.chats.retain(|c| c.id != id);
                self.chats.push(Chat { id, spec, started: true, running: false, turn_started_at: 0, failed: false,
                    submitted: resume.is_some(), session_id: resume, turn_ids: Vec::new(), journal: VecDeque::new(),
                    journal_bytes: 0, block: None, prompts: HashMap::new(), title: None, asked: false });
            }
            "prompt" => {
                let Some(i) = self.chats.iter().position(|c| c.id == id) else { return };
                let chat = &mut self.chats[i];
                if !chat.running {
                    chat.journal.clear();
                    chat.journal_bytes = 0;
                    chat.turn_ids.clear();
                    chat.prompts.clear();
                    chat.turn_started_at = now_ms();
                }
                chat.running = true;
                chat.failed = false;
                chat.submitted = true;
                chat.asked = true;
                if chat.title.is_none() && msg.get("questionReplyId").map_or(true, Value::is_null) {
                    let t = crate::transcript::prompt_title(msg.get("text").and_then(Value::as_str).unwrap_or(""));
                    if !t.is_empty() { chat.title = Some(t); }
                }
                if let Some(line) = Self::line(chat) { self.moves.push(line); }
                // The host never echoes a prompt, so the journal would replay the turn without
                // its question; a Codex panel rebuilds the turn from this.
                let mut body = json!({ "type": "backgroundPrompt", "id": msg["id"] });
                for k in ["text", "images", "questionReplyId"] {
                    if let Some(v) = msg.get(k) {
                        body[k] = v.clone();
                    }
                }
                let body = body.to_string();
                chat.journal(Frame::text(body.clone()));
                if let Some(rid) = msg.get("promptRequestId").filter(|r| !r.is_null()) {
                    chat.prompts.insert(rid.to_string(), body);
                }
            }
            _ => {}
        }
    }

    /// Notes a frame Codex sent and returns it for the apps.
    pub fn record(&mut self, frame: Value) -> Frame {
        let kind = frame.get("type").and_then(Value::as_str).unwrap_or("");
        if ["ready", "agentReady", "models", "planUsage"].contains(&kind) {
            let key = format!("{kind}{}", frame.get("agent").and_then(Value::as_str).unwrap_or(""));
            match self.ready.iter_mut().find(|(k, _)| *k == key) {
                Some(slot) => slot.1 = frame.to_string(),
                None => self.ready.push((key, frame.to_string())),
            }
        }
        let chat = id_of(&frame).and_then(|id| self.chats.iter().position(|c| c.id == id));
        let Some(i) = chat else { return Frame::text(frame.to_string()) };
        let chat = &mut self.chats[i];
        let data = frame.get("data");
        if kind == "started" {
            chat.started = true;
        }
        if kind == "event" && data.and_then(|d| d.get("subtype")).and_then(Value::as_str) == Some("init") {
            chat.started = true;
            if let Some(sid) = data.and_then(|d| d.get("session_id")).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                chat.session_id = Some(sid.to_owned());
            }
            if chat.asked {
                if let Some(line) = Self::line(chat) { self.moves.push(line); }
            }
        }
        if kind == "turnStarted" {
            if !chat.running {
                chat.turn_started_at = now_ms();
            }
            chat.running = true;
            if let Some(t) = frame.get("turnId").and_then(Value::as_str) {
                if !chat.turn_ids.iter().any(|x| x == t) {
                    chat.turn_ids.push(t.to_owned());
                }
            }
        }
        let result = kind == "event" && data.and_then(|d| d.get("type")).and_then(Value::as_str) == Some("result");
        if result || kind == "interrupted" || kind == "exit" {
            chat.running = false;
            chat.failed = data.and_then(|d| d.get("is_error")).and_then(Value::as_bool).unwrap_or(false) || kind != "event";
            if result && chat.asked {
                if let Some(line) = Self::line(chat) { self.moves.push(line); }
            }
            if kind == "exit" {
                chat.started = false;
            }
        }
        if kind == "promptResult" {
            if let Some(prompt) = frame.get("requestId").and_then(|r| chat.prompts.remove(&r.to_string())) {
                // A prompt Codex turned down never started a turn: don't replay it.
                if frame.get("ok").and_then(Value::as_bool) != Some(true) {
                    if let Some(i) = chat.journal.iter().position(|b| b.to_text().as_str() == prompt) {
                        chat.journal.remove(i);
                        chat.journal_bytes -= prompt.len();
                    }
                }
            }
        }
        let replayed = !["browser", "transcript", "transcriptPart"].contains(&kind);
        let frame = if kind == "event" { Frame::event(frame, &mut chat.block) } else { Frame::text(frame.to_string()) };
        if replayed {
            chat.journal(frame.clone());
        }
        frame
    }

    /// A chat's line for the host's chat list (chat_book.rs), once its conversation has an id.
    fn line(c: &Chat) -> Option<Value> {
        let sid = c.session_id.as_ref()?;
        Some(json!({ "agent": "codex", "sessionId": sid, "cwd": c.spec.get("cwd"), "title": c.title.clone().unwrap_or_default(),
            "updatedAt": now_ms(), "tab": c.id }))
    }

    /// The lines that moved since the last call: a prompt went out, a reply landed, the
    /// conversation got its id. Without them ChatGPT chats reached other apps without a name.
    pub fn take_moves(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.moves)
    }

    /// The chat that holds each conversation here, by conversation id.
    pub fn tabs(&self) -> impl Iterator<Item = (&String, &String)> {
        self.chats.iter().filter_map(|c| c.session_id.as_ref().map(|sid| (sid, &c.id)))
    }

    /// A chat's settings, as chatList's `spec` carries them.
    pub fn spec(&self, id: &str) -> Option<Value> {
        self.chats.iter().find(|c| c.id == id).map(|c| json!({ "model": c.spec.get("model"), "effort": c.spec.get("effort"),
            "permissionMode": c.spec.get("permissionMode") }))
    }

    /// The Codex chats for the daemonSnapshot frame.
    pub fn snapshot(&self, active: Option<&str>) -> Vec<Value> {
        self.chats.iter().map(|c| json!({
            "id": c.id, "agent": "codex",
            "spec": { "cwd": c.spec.get("cwd"), "model": c.spec.get("model"), "effort": c.spec.get("effort"),
                      "permissionMode": c.spec.get("permissionMode") },
            "started": c.started, "running": c.running, "submitted": c.submitted, "sessionId": c.session_id,
            // The panel excludes only turns we actually send. Opening a deferred
            // tab must read its latest answer too.
            "turnIds": if c.replay_on_attach(active) { c.turn_ids.as_slice() } else { &[] }, "turnStartedAt": c.turn_started_at, "failed": c.failed,
        })).collect()
    }

    /// The host-wide frames (agentReady, models, planUsage), newest of each. An attaching client
    /// gets every host's ready frames before any chat's journal.
    pub fn ready(&self) -> Vec<String> {
        self.ready.iter().map(|(_, t)| t.clone()).collect()
    }

    /// Every Codex chat's frames since its last prompt, the prompt first.
    /// `hears`: the chats the app may know of (incognito.rs).
    pub fn journals(&self, active: Option<&str>, hears: impl Fn(&str) -> bool) -> Vec<Frame> {
        self.chats.iter().filter(|c| c.replay_on_attach(active) && hears(&c.id)).flat_map(|c| c.journal.iter().cloned()).collect()
    }

    /// `ready` then `journals`.
    #[cfg(test)]
    pub fn replay(&self) -> Vec<String> {
        let mut all = self.ready();
        all.extend(self.journals(None, |_| true).iter().map(|f| f.to_text().to_string()));
        all
    }

    /// A Codex chat's turn is running, as the client was last told.
    pub fn running(&self) -> bool {
        self.chats.iter().any(|c| c.running)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_by_agent_then_binding() {
        let mut r = Router::new();
        assert!(!r.claims(&json!({ "type": "prompt", "id": "a", "text": "hi" })));
        assert!(r.claims(&json!({ "type": "start", "id": "a", "agent": "codex", "cwd": "/w" })));
        // Bound at start: later messages may leave `agent` out.
        assert!(r.claims(&json!({ "type": "interrupt", "id": "a" })));
        // An explicit agent wins over the binding.
        assert!(!r.claims(&json!({ "type": "prompt", "id": "a", "agent": "claude" })));
        assert!(!r.claims(&json!({ "type": "gitDiff", "id": "a", "agent": "codex" })));
        assert!(!r.claims(&json!({ "type": "browserResult", "bid": 1_000_000_001u64 })));
        assert!(r.claims(&json!({ "type": "prewarm", "agent": "codex", "cwd": "/w" })));
        assert!(r.claims(&json!({ "type": "close", "id": "a" })));
        assert!(!r.claims(&json!({ "type": "prompt", "id": "a" })));
    }

    #[test]
    fn journals_a_turn_and_replays_it() {
        let mut r = Router::new();
        r.record(json!({ "type": "agentReady", "agent": "codex", "ok": true }));
        r.record(json!({ "type": "planUsage", "agent": "codex", "limits": [] }));
        r.record(json!({ "type": "planUsage", "agent": "codex", "limits": [1] }));
        r.claims(&json!({ "type": "start", "id": "c", "agent": "codex", "cwd": "/w", "model": "m", "permissionMode": "default" }));
        r.record(json!({ "type": "started", "id": "c" }));
        r.record(json!({ "type": "event", "id": "c", "data": { "type": "system", "subtype": "init", "session_id": "thr" } }));
        r.claims(&json!({ "type": "prompt", "id": "c", "agent": "codex", "text": "hi", "promptRequestId": "p1" }));
        r.record(json!({ "type": "turnStarted", "id": "c", "turnId": "t1" }));
        r.record(json!({ "type": "promptResult", "id": "c", "requestId": "p1", "ok": true }));
        r.record(json!({ "type": "transcript", "id": "c", "events": [] }));
        r.record(json!({ "type": "event", "id": "c", "turnId": "t1", "data": { "type": "result", "is_error": false } }));
        let snap = r.snapshot(None);
        assert_eq!(snap[0]["sessionId"], "thr");
        assert_eq!(snap[0]["turnIds"], json!(["t1"]));
        assert_eq!(snap[0]["running"], false);
        assert_eq!(snap[0]["submitted"], true);
        assert_eq!(snap[0]["spec"]["model"], "m");
        let replay = r.replay();
        // Two ready frames (the newer planUsage), then the turn: the prompt first, no transcript.
        assert_eq!(replay.len(), 2 + 4);
        assert!(replay[1].contains("[1]"));
        assert!(replay[2].contains("backgroundPrompt"));
        assert!(!replay.iter().any(|t| t.contains("\"transcript\"")));
        // An older client and the active tab still get the full turn.
        assert_eq!(r.journals(Some("c"), |_| true).len(), r.journals(None, |_| true).len());
        assert_eq!(r.snapshot(Some("c")), snap);
        assert!(r.journals(Some("other"), |_| true).is_empty());
        assert_eq!(r.snapshot(Some("other"))[0]["turnIds"], json!([]));
        assert_eq!(r.snapshot(Some("other"))[0]["sessionId"], "thr");
        // The next prompt starts a fresh journal.
        r.claims(&json!({ "type": "prompt", "id": "c", "text": "again", "promptRequestId": "p2" }));
        assert!(r.running());
        r.record(json!({ "type": "turnStarted", "id": "c", "turnId": "t2" }));
        r.record(json!({ "type": "permission", "id": "c", "requestId": "q" }));
        assert!(r.journals(Some("other"), |_| true).iter().any(|f| f.to_text().contains("permission")));
        r.record(json!({ "type": "promptResult", "id": "c", "requestId": "p2", "ok": false, "error": "no" }));
        let replay = r.replay();
        assert!(!replay.iter().any(|t| t.contains("again")));
        r.record(json!({ "type": "exit", "id": "c", "agent": "codex", "code": 1 }));
        assert_eq!(r.snapshot(None)[0]["failed"], true);
        assert_eq!(r.snapshot(None)[0]["started"], false);
    }

    #[test]
    fn restart_keeps_the_folder() {
        let mut r = Router::new();
        r.claims(&json!({ "type": "start", "id": "c", "agent": "codex", "cwd": "/w" }));
        r.claims(&json!({ "type": "restartSession", "id": "c", "agent": "codex", "model": "x" }));
        assert_eq!(r.snapshot(None)[0]["spec"]["cwd"], "/w");
        r.claims(&json!({ "type": "stop", "id": "c", "agent": "codex" }));
        assert!(r.snapshot(None).is_empty());
    }

    #[test]
    fn opening_a_past_chat_does_not_move_it() {
        let mut r = Router::new();
        assert!(r.claims(&json!({ "type": "start", "id": "a", "agent": "codex", "cwd": "/w", "resume": "t1" })));
        r.record(json!({ "type": "event", "id": "a", "data": { "type": "system", "subtype": "init", "session_id": "t1" } }));
        r.record(json!({ "type": "event", "id": "a", "data": { "type": "result" } }));
        assert!(r.take_moves().is_empty());
        r.claims(&json!({ "type": "prompt", "id": "a", "text": "go on" }));
        let moves = r.take_moves();
        assert_eq!(moves.len(), 1);
        assert_eq!((moves[0]["sessionId"].as_str(), moves[0]["tab"].as_str(), moves[0]["title"].as_str()), (Some("t1"), Some("a"), Some("go on")));
    }
}

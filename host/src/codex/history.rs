//! Past turns: history pages for the panel, and editing a sent message (rewind), which cuts
//! the thread back to before that turn and sends the edited text as a new one.

use super::app::Pending;
use super::flows::{chat_id, merge, put};
use super::translate::*;
use super::turns::{self, touch};
use super::{Inner, Out};
use crate::log;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::oneshot;

impl Inner {
    // ---- editing a sent message -------------------------------------------------------------

    pub(super) fn rewind(self: &Arc<Self>, msg: &Value) {
        let id = chat_id(msg);
        let request = msg.get("requestId").cloned().unwrap_or(Value::Null);
        let turn_id = field(msg, "turnId").cloned();
        let item_id = field(msg, "itemId").cloned();
        let edited = msg.get("text").and_then(Value::as_str).map(str::to_owned);
        let mut g = self.lock();
        let st = &mut *g;
        let ready = st.sessions.get(&id).map(|s| s.thread_id.is_some() && !s.opening && !s.rewinding).unwrap_or(false);
        let (Some(turn_id), Some(edited), true) = (turn_id, edited, ready) else {
            let running = st.sessions.get(&id).map(|s| s.running).unwrap_or(false);
            rewind_reply(&st.out, &id, &request, json!({ "ok": false, "running": running,
                "error": "This chat isn't ready to edit. Wait for it to open, then try again." }));
            return;
        };
        let s = st.sessions.get_mut(&id).expect("ready");
        s.rewinding = true;
        s.silence = false;
        let serial = s.serial;
        // Stop before changing stored history; an interrupt reply alone doesn't mean the turn
        // has written its last items, so this also waits for its turn/completed.
        let stop = if !s.running {
            Ok(None)
        } else if let Some(turn) = s.turn_id.clone() {
            let (tx, rx) = oneshot::channel();
            s.rewind_stop = Some(tx);
            Ok(Some((st.app.request("turn/interrupt", json!({ "threadId": s.thread_id, "turnId": turn })), rx)))
        } else {
            Err("Wait for ChatGPT to start, then try again.".to_owned())
        };
        drop(g);
        let me = self.clone();
        tokio::spawn(async move {
            let result = me.rewind_steps(&id, serial, &request, &turn_id, item_id.as_ref(), &edited, stop).await;
            let mut g = me.lock();
            let st = &mut *g;
            if let Err(e) = &result {
                let running = st.sessions.get(&id).filter(|s| s.serial == serial).map(|s| s.running).unwrap_or(false);
                rewind_reply(&st.out, &id, &request, json!({ "ok": false, "running": running, "error": format!("Couldn't edit this message: {e}") }));
            }
            let Some(s) = st.sessions.get_mut(&id).filter(|s| s.serial == serial) else { return };
            s.rewinding = false;
            if s.running {
                touch(s);
            } else {
                // A failed rollback can still follow a successful stop: retire that turn's asks
                // and stream before another prompt arrives.
                turns::cancel_asks(&st.out, &st.app, s, "turn ended");
                turns::reset_turn(s);
            }
        });
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn rewind_steps(self: &Arc<Self>, id: &str, serial: u64, request: &Value, turn_id: &Value, item_id: Option<&Value>, edited: &str,
        stop: Result<Option<(Pending, oneshot::Receiver<Result<(), String>>)>, String>) -> Result<(), String> {
        const CHANGED: &str = "The session changed. Reopen the chat before editing again.";
        if let Some((pending, stopped)) = stop? {
            let interrupt = self.wait(pending, "turn/interrupt", 15_000);
            let stopped = async {
                match tokio::time::timeout(Duration::from_secs(20), stopped).await {
                    Ok(Ok(r)) => r,
                    Ok(Err(_)) => Err("The chat was closed.".to_owned()),
                    Err(_) => Err("Couldn't confirm that ChatGPT stopped. Try again once it finishes.".to_owned()),
                }
            };
            let r = tokio::try_join!(interrupt, stopped);
            if let Some(s) = self.lock().sessions.get_mut(id).filter(|s| s.serial == serial) {
                s.rewind_stop = None;
            }
            r?;
        }
        let thread = {
            let st = self.lock();
            st.sessions.get(id).filter(|s| s.serial == serial).and_then(|s| s.thread_id.clone()).ok_or(CHANGED)?
        };
        // Count back by stable turn ids, through pages not loaded yet: the panel's row index is
        // no Codex turn index.
        let (mut cursor, mut removed, mut target, mut seen) = (Value::Null, Vec::<Value>::new(), None, HashSet::new());
        loop {
            let (turns, next) = self.transcript_page(&thread, &cursor, 5).await?;
            for turn in turns.iter().rev() {
                removed.push(turn.get("id").cloned().unwrap_or(Value::Null));
                if turn.get("id") == Some(turn_id) {
                    target = Some(turn.clone());
                    break;
                }
            }
            if target.is_some() {
                break;
            }
            cursor = next;
            if cursor.is_null() {
                break;
            }
            if !seen.insert(cursor.to_string()) {
                return Err("Couldn't read the chat history. Reopen the chat and try again.".into());
            }
        }
        let target = target.ok_or("This message is no longer in the chat. Reopen the chat and try again.")?;
        let original = array(&target, "items").iter().find(|i| text(i, "type") == Some("userMessage"))
            .filter(|o| item_id.map(|want| o.get("id") == Some(want)).unwrap_or(true))
            .ok_or("Edit the first message in this turn to restart it.")?;
        // Keep the original page and file context and the attachments.
        let content = array(original, "content");
        let original_text = content.iter().filter(|p| text(p, "type") == Some("text"))
            .map(|p| p.get("text").and_then(Value::as_str).unwrap_or("")).collect::<Vec<_>>().join("\n");
        let context = rewind_context(&original_text);
        let input: Vec<Value> = content.iter().filter(|p| text(p, "type") != Some("text")).cloned().collect();
        if edited.trim().is_empty() && input.is_empty() {
            return Err("Enter a message before sending.".into());
        }
        if !self.current(id, serial) {
            return Err(CHANGED.into());
        }
        let reverted = match self.rpc("thread/revert", json!({ "threadId": thread, "beforeTurnId": target["id"] }), 60_000).await {
            Ok(r) => r,
            // Retry only when the server refused the method before changing anything: a timeout
            // or a storage error may follow a successful edit.
            Err(e) if is_unknown_method(&e) => match self.rpc("thread/rollback", json!({ "threadId": thread, "numTurns": removed.len() }), 60_000).await {
                Ok(r) => r,
                Err(e) if is_unknown_method(&e) => return Err("This Codex version can't edit messages. Update Codex and try again.".into()),
                Err(e) => return Err(e),
            },
            Err(e) => return Err(e),
        };
        let task = {
            let mut g = self.lock();
            let st = &mut *g;
            let s = st.sessions.get_mut(id).filter(|s| s.serial == serial).ok_or(CHANGED)?;
            for t in removed.iter().filter_map(Value::as_str) {
                s.discarded_turns.insert(t.to_owned());
            }
            turns::cancel_asks(&st.out, &st.app, s, "turn was edited");
            turns::reset_turn(s);
            s.usage = None;
            s.running = false;
            // The panel removes the old rows only once the edit is confirmed.
            let previous = reverted.pointer("/thread/turns").and_then(Value::as_array).and_then(|t| t.last())
                .and_then(|t| field(t, "id")).cloned().unwrap_or(Value::Null);
            let cursor = field(&reverted, "turnsBackwardsCursor").map(|c| json!({ "kind": "turns", "value": c })).unwrap_or(Value::Null);
            rewind_reply(&st.out, id, request, json!({ "ok": true, "previousTurnId": previous, "historyCursor": cursor }));
            s.rewinding = false;
            self.prompt_locked(st, json!({ "id": id, "text": context + edited, "rewindInput": input, "messageId": request }))
        };
        if let Some(t) = task {
            t.await;
        }
        Ok(())
    }

    // ---- history -------------------------------------------------------------------------------

    /// One page of a thread, newest turns first by the server's own cursor (so a new turn can't
    /// shift an older page), oldest first within the page.
    async fn transcript_page(&self, thread: &str, cursor: &Value, limit: usize) -> Result<(Vec<Value>, Value), String> {
        let legacy = text(cursor, "kind") == Some("legacy");
        if !legacy {
            let mut p = json!({ "threadId": thread, "limit": limit, "sortDirection": "desc", "itemsView": "full" });
            put(&mut p, "cursor", field(cursor, "value").cloned().unwrap_or(Value::Null));
            match self.rpc("thread/turns/list", p, 60_000).await {
                Ok(res) => {
                    let Some(data) = res.get("data").and_then(Value::as_array) else { return Err("Invalid history page".into()) };
                    let mut turns = data.clone();
                    turns.reverse();
                    let next = field(&res, "nextCursor").map(|c| json!({ "kind": "turns", "value": c })).unwrap_or(Value::Null);
                    return Ok((turns, next));
                }
                // Older CLIs have no paged read.
                Err(e) if is_unknown_method(&e) => {}
                Err(e) => return Err(e),
            }
        }
        let res = self.rpc("thread/read", json!({ "threadId": thread, "includeTurns": true }), 60_000).await?;
        let turns = res.pointer("/thread/turns").and_then(Value::as_array).cloned().unwrap_or_default();
        let boundary = if legacy {
            let want = field(cursor, "through").or_else(|| field(cursor, "before"));
            turns.iter().position(|t| t.get("id") == want).ok_or("History changed. Reopen the chat to reload it.")?
        } else {
            turns.len()
        };
        let end = if field(cursor, "through").is_some() { boundary + 1 } else { boundary }.min(turns.len());
        let start = end.saturating_sub(limit);
        let next = if start > 0 { json!({ "kind": "legacy", "before": turns[start]["id"] }) } else { Value::Null };
        Ok((turns[start..end].to_vec(), next))
    }

    pub(super) async fn load_transcript(self: Arc<Self>, msg: Value) {
        let Some(session) = field(&msg, "sessionId").cloned() else { return };
        let id = chat_id(&msg);
        let meta = json!({ "type": "transcript", "id": id, "sessionId": session, "requestId": msg.get("requestId"), "paged": true, "done": true });
        let cursor = msg.get("cursor").cloned().unwrap_or(Value::Null);
        let thread = session.as_str().map(str::to_owned).unwrap_or_else(|| session.to_string());
        let page = async {
            self.start_app_server().await?;
            // Leave room for turns already replayed from the live journal.
            let excluded = msg.get("excludeTurnIds").and_then(Value::as_array).map_or(0, Vec::len);
            let recent = msg.get("recent").and_then(Value::as_bool) == Some(true) && cursor.is_null();
            let limit = if recent { (3 + excluded).min(5) } else { 5 };
            self.transcript_page(&thread, &cursor, limit).await
        }.await;
        let (turns, next) = match page {
            Ok(p) => p,
            Err(e) => {
                log!("codex: history read failed: {e}");
                let mut f = meta;
                f["events"] = json!([]);
                f["error"] = json!(e);
                self.lock().out.send(f);
                return;
            }
        };
        let model = {
            let st = self.lock();
            st.sessions.get(&id).and_then(|s| s.model.clone()).filter(|m| !m.is_empty())
                .or_else(|| (!st.default_model.is_empty()).then(|| st.default_model.clone())).unwrap_or_else(|| "codex".into())
        };
        let exclude = array(&msg, "excludeTurnIds");
        let mut events = Vec::new();
        for turn in &turns {
            if exclude.iter().any(|x| Some(x) == turn.get("id")) {
                continue;
            }
            let stamp = turn.get("startedAt").and_then(Value::as_f64).filter(|t| *t != 0.0).map(|t| iso_ms((t * 1000.0) as i64));
            for item in array(turn, "items") {
                for mut ev in replay_item(&model, item).unwrap_or_default() {
                    ev["historyItemId"] = item.get("id").cloned().unwrap_or(Value::Null);
                    ev["historyTurnId"] = turn.get("id").cloned().unwrap_or(Value::Null);
                    if let Some(s) = &stamp {
                        ev["timestamp"] = json!(s);
                    }
                    events.push(ev);
                }
            }
        }
        // Only an unanswered question on the newest page can still take an answer.
        let mut later = truthy(&cursor);
        for ev in events.iter_mut().rev() {
            let has_text = ev.pointer("/message/content").and_then(Value::as_array)
                .map(|c| c.iter().any(|b| text(b, "type") == Some("text"))).unwrap_or(false);
            if text(ev, "type") == Some("user") && has_text {
                later = true;
            }
            if text(ev, "type") == Some("async_question") {
                ev["readOnly"] = json!(later);
            }
        }
        let mut frame = meta;
        frame["events"] = json!(events);
        frame["nextCursor"] = next;
        send_transcript_page(&self.lock().out, frame);
    }
}

fn rewind_reply(out: &Out, id: &str, request: &Value, extra: Value) {
    let mut f = json!({ "type": "rewindResult", "id": id, "requestId": request });
    merge(&mut f, extra);
    out.send(f);
}

/// A history page over the panel's cap goes in parts it joins back, never truncated.
pub(super) fn send_transcript_page(out: &Out, frame: Value) {
    let json = frame.to_string();
    if json.len() <= super::MAX_MSG {
        out.send(frame);
        return;
    }
    let chars: Vec<char> = json.chars().collect();
    let chunks: Vec<String> = chars.chunks(100_000).map(|c| c.iter().collect()).collect();
    let total = chunks.len();
    for (index, text) in chunks.into_iter().enumerate() {
        let mut part = Map::new();
        part.insert("type".into(), json!("transcriptPart"));
        for k in ["id", "sessionId", "requestId"] {
            part.insert(k.into(), frame.get(k).cloned().unwrap_or(Value::Null));
        }
        part.insert("index".into(), json!(index));
        part.insert("total".into(), json!(total));
        part.insert("text".into(), json!(text));
        out.send(Value::Object(part));
    }
}

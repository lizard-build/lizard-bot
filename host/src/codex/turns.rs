//! A running turn, translated: Codex's notifications become Claude-shaped `event` frames, its
//! approval requests `permission` frames, and the panel's answers go back as replies. All of
//! it runs under the state lock, in the order the app-server wrote it.

use super::translate::*;
use super::{App, Ask, Out, Session, State};
use crate::log;
use crate::util::{now_ms, obj};
use serde_json::{json, Value};
use std::time::Instant;

pub(super) struct Io<'a> {
    pub out: &'a Out,
    pub app: &'a App,
    pub model: &'a str,
    pub busy_at: &'a mut u64,
}

/// The chat a notification or request is about, by its thread.
pub(super) fn session_for(st: &State, params: &Value) -> Option<String> {
    let id = st.by_thread.get(params.get("threadId")?.as_str()?)?;
    st.sessions.contains_key(id).then(|| id.clone())
}

/// The model a card names: the chat's, else the catalog's default.
fn model_of(io: &Io, s: &Session) -> String {
    s.model.clone().filter(|m| !m.is_empty()).or_else(|| (!io.model.is_empty()).then(|| io.model.to_owned())).unwrap_or_else(|| "codex".into())
}

/// One Claude-shaped stream-json object for this chat.
pub(super) fn emit(io: &Io, s: &Session, data: Value) {
    io.out.send(obj(vec![("type", json!("event")), ("id", json!(s.id)), ("turnId", s.turn_id.clone().map(Value::from).unwrap_or(Value::Null)), ("data", data)]));
}

/// Restarts the silence clock. A turn waiting on an approval is quiet for a good reason, so the
/// clock only runs while nothing is asked.
pub(super) fn touch(s: &mut Session) {
    s.touched = Instant::now();
    s.silence = s.running && s.asks.is_empty();
}

fn key(id: &Value) -> String {
    id.to_string()
}

/// Node's `${value}` for an item field.
fn js(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

fn next_msg_id(s: &mut Session) -> String {
    s.seq += 1;
    format!("codex_msg_{}_{}", s.thread_id.as_deref().unwrap_or(&s.id), s.seq)
}

pub(super) fn tool_use(io: &Io, s: &mut Session, id: &str, name: &str, input: Value) {
    if !s.open_tools.iter().any(|t| t == id) {
        s.open_tools.push(id.to_owned());
    }
    let msg = tool_use_message(id, name, input, &model_of(io, s), usage_block(s.usage.as_ref()));
    emit(io, s, msg);
}

/// Resolves a card the panel still shows as running; a second result for it is dropped.
pub(super) fn tool_result(io: &Io, s: &mut Session, id: &str, content: &str, is_error: bool) {
    let Some(i) = s.open_tools.iter().position(|t| t == id) else { return };
    s.open_tools.remove(i);
    emit(io, s, tool_result_message(id, content, is_error));
}

/// Closes the assistant message streaming now, first topping the stream up to `full`, the text
/// Codex reports on the finished item. The deltas are a courtesy and may stop short (a custom
/// provider sends its last chunk only on completion); the panel keeps the streamed text as the
/// reply, so the missing tail goes out as one more delta before the block closes.
pub(super) fn close_stream(io: &Io, s: &mut Session, full: Option<&str>) {
    if s.stream_msg_id.is_none() {
        return;
    }
    let text = full.unwrap_or(&s.stream_text).to_owned();
    // Only extend, and only a stream this text plainly continues.
    if text.len() > s.stream_text.len() && text.starts_with(&s.stream_text) {
        let tail = text[s.stream_text.len()..].to_owned();
        emit(io, s, json!({ "type": "stream_event", "event": { "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": tail } } }));
    }
    emit(io, s, json!({ "type": "stream_event", "event": { "type": "content_block_stop", "index": 0 } }));
    emit(io, s, json!({ "type": "stream_event", "event": { "type": "message_stop" } }));
    s.stream_msg_id = None;
    s.stream_text.clear();
}

/// Ends the turn for the panel: withdraws its asks, closes every card still spinning and the
/// open message, and sends the `result`. Only turn/completed, an acknowledged interrupt or
/// the process going away may call this.
pub(super) fn end_turn(io: &mut Io, s: &mut Session, is_error: bool, message: &str) {
    s.silence = false;
    if !s.running && !is_error {
        return;
    }
    s.running = false;
    s.failed = is_error;
    s.last_result_at = now_ms();
    *io.busy_at = now_ms();
    for (_, ask) in s.asks.drain(..) {
        io.out.send(json!({ "type": "permissionCancel", "id": s.id, "requestId": ask.id }));
        io.app.reply_error(&ask.id, "turn ended");
    }
    let note = if message.is_empty() { "Stopped." } else { message };
    for id in s.open_tools.clone() {
        tool_result(io, s, &id, note, true);
    }
    close_stream(io, s, None);
    let u = s.usage.clone().unwrap_or(Value::Null);
    emit(io, s, json!({
        "type": "result",
        "subtype": if is_error { "error_during_execution" } else { "success" },
        "is_error": is_error,
        "result": message,
        "session_id": s.thread_id,
        "num_turns": 1,
        "usage": { "input_tokens": field(&u, "inputTokens").cloned().unwrap_or(json!(0)),
                   "output_tokens": field(&u, "outputTokens").cloned().unwrap_or(json!(0)) },
    }));
    if let Some(t) = s.turn_id.take() {
        s.ended_turns.push_back(t);
        if s.ended_turns.len() > 16 {
            s.ended_turns.pop_front();
        }
    }
}

/// Answers the prompts that waited for a thread that will not open.
pub(super) fn reject_pending(out: &Out, s: &mut Session, message: &str) {
    for p in s.pending.drain(..) {
        if let Some(rid) = field(&p, "promptRequestId") {
            out.send(json!({ "type": "promptResult", "id": s.id, "requestId": rid, "ok": false, "error": message }));
        }
    }
}

/// Withdraws the chat's asks: their cards go, and Codex hears `why`.
pub(super) fn cancel_asks(out: &Out, app: &App, s: &mut Session, why: &str) {
    for (_, ask) in s.asks.drain(..) {
        out.send(json!({ "type": "permissionCancel", "id": s.id, "requestId": ask.id }));
        app.reply_error(&ask.id, why);
    }
}

/// Forgets a stopped turn's stream and cards.
pub(super) fn reset_turn(s: &mut Session) {
    s.open_tools.clear();
    s.exec_out.clear();
    s.stream_msg_id = None;
    s.stream_text.clear();
    s.turn_id = None;
}

// ---- notifications ----------------------------------------------------------------------------

pub(super) fn notification(st: &mut State, method: &str, params: &Value) {
    let sid = session_for(st, params);
    if let Some(s) = sid.as_ref().and_then(|id| st.sessions.get_mut(id)) {
        let turn = field(params, "turnId").or_else(|| params.pointer("/turn/id")).and_then(Value::as_str);
        if turn.map(|t| s.discarded_turns.contains(t)).unwrap_or(false) {
            return;
        }
        // A message being edited hears nothing but the end of the turn it stopped.
        if s.rewinding {
            let done = params.pointer("/turn/id").and_then(Value::as_str);
            if method == "turn/completed" && done.is_some() && done == s.turn_id.as_deref() {
                s.running = false;
                if let Some(stop) = s.rewind_stop.take() {
                    let _ = stop.send(Ok(()));
                }
            }
            return;
        }
        if s.running {
            touch(s);
        }
    }
    match method {
        "account/rateLimits/updated" => publish_plan_usage(st, params, false),
        "account/login/completed" => login_completed(st, params),
        "thread/closed" => {
            if let Some(id) = sid {
                log!("codex: the server closed the thread of {id}");
                super::flows::thread_gone(st, &id);
            }
        }
        "error" => {
            // `willRetry` says whether this is a failure yet; a hiccup Codex retries is not.
            let err = params.get("error").cloned().unwrap_or(Value::Null);
            let parts: Vec<&str> = [text(&err, "message"), text(&err, "additionalDetails")].into_iter().flatten().collect();
            let message = if parts.is_empty() { "ChatGPT reported an error.".to_owned() } else { parts.join(" — ") };
            let retry = field(params, "willRetry").is_some();
            log!("codex: app-server error: {} {}", crate::util::clip(&message, 500), if retry { "(retrying)" } else { "(fatal)" });
            if retry {
                return;
            }
            st.out.send(obj(vec![("type", json!("error")), ("id", sid.clone().map(Value::from).unwrap_or(Value::Null)), ("message", json!(message))]));
            // Nothing else is coming for this turn: close it rather than leave the panel spinning.
            if let Some(s) = sid.and_then(|id| st.sessions.get_mut(&id)) {
                end_turn(&mut io!(st), s, true, &message);
            }
        }
        "mcpServer/startupStatus/updated" => {
            if text(params, "status") != Some("failed") {
                return;
            }
            log!("codex: mcp server {} failed: {}", js(params.get("name")), js(params.get("error")));
            // The user's own servers fail for reasons that are between them and Codex; ours
            // failing means the agent has quietly lost the tab, so that one is said.
            if let (Some(id), Some("browser")) = (sid, text(params, "name")) {
                st.out.send(json!({ "type": "mcpStatus", "agent": "codex", "id": id, "server": "browser", "status": "failed",
                    "error": field(params, "error").cloned().unwrap_or(Value::Null) }));
            }
        }
        _ => {
            let Some(s) = sid.and_then(|id| st.sessions.get_mut(&id)) else { return };
            let mut io = io!(st);
            session_notification(&mut io, s, method, params);
        }
    }
}

fn session_notification(io: &mut Io, s: &mut Session, method: &str, params: &Value) {
    match method {
        "serverRequest/resolved" => {
            let Some(rid) = params.get("requestId") else { return };
            let Some(i) = s.asks.iter().position(|(k, _)| *k == key(rid)) else { return };
            s.asks.remove(i);
            io.out.send(json!({ "type": "permissionCancel", "id": s.id, "requestId": rid }));
            touch(s);
        }
        "turn/started" => {
            s.running = true;
            if let Some(t) = params.pointer("/turn/id").and_then(Value::as_str).filter(|t| !t.is_empty()) {
                s.turn_id = Some(t.to_owned());
            }
            io.out.send(json!({ "type": "turnStarted", "id": s.id, "turnId": s.turn_id }));
        }
        "turn/completed" => {
            if !s.running {
                return;
            }
            let turn = params.get("turn").cloned().unwrap_or(json!({}));
            if let (Some(mine), Some(done)) = (&s.turn_id, text(&turn, "id")) {
                if mine != done {
                    return;
                }
            }
            let status = text(&turn, "status");
            let message = turn.get("error").and_then(|e| text(e, "message")).map(str::to_owned)
                .unwrap_or_else(|| if status == Some("interrupted") { "Stopped.".into() } else { String::new() });
            end_turn(io, s, status == Some("failed"), &message);
        }
        // Only turn/completed carries the outcome; an idle status can precede it.
        "thread/status/changed" => {}
        "item/agentMessage/delta" => {
            if s.stream_msg_id.is_none() {
                return;
            }
            let delta = params.get("delta").and_then(Value::as_str).unwrap_or("").to_owned();
            s.stream_text.push_str(&delta);
            emit(io, s, json!({ "type": "stream_event", "event": { "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": delta } } }));
        }
        "item/started" => item_started(io, s, params.get("item").unwrap_or(&json!({}))),
        "item/completed" => item_completed(io, s, params.get("item").unwrap_or(&json!({}))),
        "item/commandExecution/outputDelta" => {
            // Only the tail: a chatty build emits megabytes and the card shows the end anyway.
            let slot = s.exec_out.entry(js(params.get("itemId"))).or_default();
            slot.push_str(params.get("delta").and_then(Value::as_str).unwrap_or(""));
            if slot.len() > 200_000 {
                let mut cut = slot.len() - 200_000;
                while !slot.is_char_boundary(cut) {
                    cut += 1;
                }
                slot.drain(..cut);
            }
        }
        "turn/plan/updated" => {
            let todos = plan_todos(params.get("plan"));
            if todos.is_empty() {
                return;
            }
            // One card per revision, resolved at once: the plan view reads the newest TodoWrite.
            s.seq += 1;
            let id = format!("codex_plan_{}_{}", s.turn_id.as_deref().unwrap_or("t"), s.seq);
            tool_use(io, s, &id, "TodoWrite", json!({ "todos": todos }));
            tool_result(io, s, &id, "Plan updated", false);
        }
        "thread/tokenUsage/updated" => {
            let tu = params.get("tokenUsage").cloned().unwrap_or(json!({}));
            // `last`, not `total`: the total re-counts the whole prefix every turn and the ring
            // would read 94% full after a few exchanges. `last` is Claude's per-message usage.
            s.usage = field(&tu, "last").cloned();
            s.context_window = positive(tu.get("modelContextWindow"));
            let usage = s.usage.as_ref().map(|u| usage_block(Some(u))).unwrap_or(Value::Null);
            io.out.send(json!({ "type": "contextUsage", "agent": "codex", "id": s.id, "window": s.context_window, "usage": usage }));
            // Older panels learn the window from this one.
            if let (Some(model), Some(window)) = (s.model.as_ref().filter(|m| !m.is_empty()), &s.context_window) {
                io.out.send(json!({ "type": "contextWindow", "agent": "codex", "id": s.id, "model": model, "window": window }));
            }
        }
        // The user's hooks are not conversation; the Claude path doesn't show them either.
        "hook/started" | "hook/completed" => {}
        _ => {}
    }
}

fn item_started(io: &mut Io, s: &mut Session, item: &Value) {
    let id = js(item.get("id"));
    match text(item, "type") {
        // userMessage is our own prompt echoed back: the panel drew that bubble already.
        Some("agentMessage") => {
            if async_question(item).is_some() {
                close_stream(io, s, None);
                return;
            }
            // The same item can start twice (a custom provider announces it again, fully formed,
            // before item/completed); the second start is not a second message.
            if field(item, "id").is_some() && s.stream_msg_id.as_deref() == Some(id.as_str()) {
                return;
            }
            // A message still open never got its completion; close it before the next one, or
            // the panel hides its last word for good.
            close_stream(io, s, None);
            let mid = if field(item, "id").is_some() { id } else { next_msg_id(s) };
            s.stream_msg_id = Some(mid.clone());
            s.stream_text.clear();
            let model = model_of(io, s);
            emit(io, s, json!({ "type": "stream_event", "event": { "type": "message_start", "message": { "id": mid, "type": "message",
                "role": "assistant", "model": model, "content": [], "usage": usage_block(s.usage.as_ref()) } } }));
            emit(io, s, json!({ "type": "stream_event", "event": { "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } } }));
        }
        Some("commandExecution") => {
            let (name, input) = command_tool(&command_str(item.get("command")), item.get("commandActions"));
            s.exec_out.insert(id.clone(), String::new());
            tool_use(io, s, &id, &name, input);
        }
        // A file change is drawn on completion, when its diff is real.
        Some("mcpToolCall") => {
            let name = format!("mcp__{}__{}", js(item.get("server")), js(item.get("tool")));
            tool_use(io, s, &id, &name, field(item, "arguments").cloned().unwrap_or(json!({})));
        }
        Some("webSearch") => tool_use(io, s, &id, "WebSearch", json!({ "query": text(item, "query").unwrap_or("") })),
        // Reasoning isn't rendered on the Claude side either.
        _ => {}
    }
}

fn item_completed(io: &mut Io, s: &mut Session, item: &Value) {
    let id = js(item.get("id"));
    match text(item, "type") {
        Some("agentMessage") => {
            if let Some(question) = async_question(item) {
                close_stream(io, s, None);
                emit(io, s, question);
                return;
            }
            let mid = if field(item, "id").is_some() { Some(id) } else { s.stream_msg_id.clone() };
            let full = text(item, "text").unwrap_or("").to_owned();
            // Top the stream up to the finished text, so the panel's buffer is the whole reply.
            if s.stream_msg_id.is_some() && s.stream_msg_id == mid {
                close_stream(io, s, Some(&full));
            } else {
                close_stream(io, s, None);
            }
            // The canonical copy: the panel skips re-rendering a streamed message and takes the
            // usage numbers off it.
            let mut message = json!({ "id": mid, "type": "message", "role": "assistant", "model": model_of(io, s),
                "content": [{ "type": "text", "text": full }], "usage": usage_block(s.usage.as_ref()) });
            // "commentary" or "final_answer": the panel folds the notes by it.
            if let Some(phase) = field(item, "phase") {
                message["phase"] = phase.clone();
            }
            emit(io, s, json!({ "type": "assistant", "message": message }));
        }
        Some("commandExecution") => {
            let collected = s.exec_out.remove(&id).unwrap_or_default();
            let out = text(item, "aggregatedOutput").map(str::to_owned).unwrap_or(collected);
            let status = text(item, "status");
            let code = item.get("exitCode").filter(|c| !c.is_null());
            let failed = matches!(status, Some("failed") | Some("declined")) || code.map(|c| c.as_f64() != Some(0.0)).unwrap_or(false);
            let content = if !out.is_empty() {
                out
            } else if status == Some("declined") {
                "Command declined.".into()
            } else if failed {
                format!("Exit code {}", js(item.get("exitCode")))
            } else {
                String::new()
            };
            tool_result(io, s, &id, &content, failed);
        }
        Some("fileChange") => {
            // One card per file, card and result together: by now the change has happened.
            let failed = matches!(text(item, "status"), Some("failed") | Some("declined"));
            for (i, change) in array(item, "changes").iter().enumerate() {
                let card = format!("{id}#{i}");
                let (name, input) = file_change_tool(change);
                tool_use(io, s, &card, &name, input);
                let path = path_text(change);
                let note = if failed { format!("Change to {path} was not applied.") } else { format!("Updated {path}") };
                tool_result(io, s, &card, &note, failed);
            }
        }
        Some("mcpToolCall") => {
            let result_text = item.pointer("/result/content").and_then(Value::as_array).map(|parts| {
                parts.iter().filter(|c| text(c, "type") == Some("text")).filter_map(|c| text(c, "text")).collect::<Vec<_>>().join("\n")
            }).unwrap_or_default();
            match field(item, "error") {
                Some(e) => tool_result(io, s, &id, text(e, "message").unwrap_or("MCP call failed"), true),
                None => tool_result(io, s, &id, &result_text, false),
            }
        }
        Some("webSearch") => {
            let note = text(item, "query").map(|q| format!("Searched: {q}")).unwrap_or_default();
            tool_result(io, s, &id, &note, false);
        }
        _ => {}
    }
}

// ---- approvals ------------------------------------------------------------------------------

/// A request the app-server makes of us: the host answers an approval itself, a question becomes a card.
pub(super) fn server_request(st: &mut State, id: Value, method: &str, params: &Value) {
    let Some(sid) = session_for(st, params) else {
        // No chat owns this thread: refuse rather than leave Codex waiting.
        st.app.reply_error(&id, &format!("no session for thread {}", js(params.get("threadId"))));
        return;
    };
    let s = st.sessions.get_mut(&sid).expect("session_for checked it");
    let turn = text(params, "turnId");
    if s.rewinding || turn.map(|t| s.discarded_turns.contains(t)).unwrap_or(false) {
        st.app.reply_error(&id, "turn is being edited");
        return;
    }
    touch(s);
    match permission_card(method, &s.id, &id, params, &s.cwd) {
        Some((kind, frame)) => match own_answer(kind, &s.mode, params) {
            Some(answer) => {
                log!("codex: {method} in {sid}: the host said {}", answer["behavior"]);
                st.app.reply(&id, permission_reply(kind, params, &answer));
            }
            None => {
                s.asks.push((key(&id), Ask { id, kind, params: params.clone() }));
                st.out.send(frame);
            }
        },
        None => {
            log!("codex: unhandled server request {method}");
            st.app.reply_error(&id, &format!("unsupported request: {method}"));
        }
    }
    // Asked: the silence clock waits for the user.
    touch(s);
}

/// The panel's permissionResult for one of those cards.
pub(super) fn answer_permission(st: &mut State, chat: &str, msg: &Value) {
    let Some(s) = st.sessions.get_mut(chat) else { return };
    let Some(rid) = msg.get("requestId") else { return };
    let Some(i) = s.asks.iter().position(|(k, _)| *k == key(rid)) else { return };
    let (_, ask) = s.asks.remove(i);
    // Answered: the turn is expected to move again.
    touch(s);
    st.app.reply(&ask.id, permission_reply(ask.kind, &ask.params, msg));
}

// ---- account -------------------------------------------------------------------------------------

pub(super) fn publish_plan_usage(st: &mut State, payload: &Value, replace: bool) {
    merge_rate_limits(&mut st.rate_limits, payload, replace);
    st.out.send(plan_usage_frame(&st.rate_limits));
}

fn login_completed(st: &mut State, params: &Value) {
    let ok = field(params, "success").is_some();
    // Our own server wrote this auth.json and already uses it: no restart for it.
    if ok && st.app.ready {
        st.app.stamp = Some(super::app::disk_stamp(st));
    }
    st.rate_limits.clear();
    st.out.send(json!({ "type": "planUsage", "agent": "codex", "limits": [] }));
    st.login_id = None;
    let message = match field(params, "error") {
        Some(Value::String(s)) => s.clone(),
        Some(v) => v.to_string(),
        None => String::new(),
    };
    // No chat owns a sign-in, so it lands on every open one.
    for s in st.sessions.values() {
        st.out.send(json!({ "type": "authDone", "id": s.id, "ok": ok, "message": message }));
    }
    if st.sessions.is_empty() {
        st.out.send(json!({ "type": "authDone", "ok": ok, "message": message }));
    }
}

//! The pure half of the Codex harness: Codex's items, approvals and catalogs turned into the
//! shapes the panel already renders for Claude Code (codex-host.mjs in Lizard Studio). Nothing
//! here keeps state; only the model cache read touches the disk.

use crate::util::obj;
pub use crate::util::iso_ms;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::Path;

/// JavaScript truthiness. Node read most Codex fields with `||`, and the panel relies on the
/// same fallbacks, so an empty string or a 0 must count as missing here too.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `v[key]` when truthy.
pub fn field<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.get(key).filter(|x| truthy(x))
}

/// `v[key]` as a non-empty string.
pub fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// `v[key] || fallback`, as a value.
fn or(v: &Value, key: &str, fallback: Value) -> Value {
    field(v, key).cloned().unwrap_or(fallback)
}

fn number(v: &Value, key: &str) -> f64 {
    v.get(key).and_then(Value::as_f64).filter(|f| f.is_finite()).unwrap_or(0.0)
}

/// A whole number stays an integer in JSON, as Node prints it.
pub fn num(f: f64) -> Value {
    if f.fract() == 0.0 && f.abs() < 9.0e15 { json!(f as i64) } else { json!(f) }
}

pub fn array<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// A positive, finite number, or nothing.
pub fn positive(v: Option<&Value>) -> Option<Value> {
    v.filter(|x| x.as_f64().map(|f| f.is_finite() && f > 0.0).unwrap_or(false)).cloned()
}

/// A command as Codex reports it: a string, or argv on some versions.
pub fn command_str(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "),
        _ => String::new(),
    }
}

// ---- usage --------------------------------------------------------------------------------

/// Codex's latest token usage as Claude's usage block. Codex counts cache hits inside
/// inputTokens; Claude's input_tokens excludes them and the panel adds the three fields up.
pub fn usage_block(usage: Option<&Value>) -> Value {
    let u = usage.unwrap_or(&Value::Null);
    let input = number(u, "inputTokens").max(0.0);
    let cached = number(u, "cachedInputTokens").max(0.0).min(input);
    json!({
        "input_tokens": num(input - cached),
        "output_tokens": num(number(u, "outputTokens")),
        "cache_read_input_tokens": num(cached),
        "cache_creation_input_tokens": 0,
    })
}

// ---- tool cards ----------------------------------------------------------------------------

/// The script inside Codex's login-shell wrapper (`/bin/zsh -lc "<script>"`), or None when the
/// command isn't wrapped. Matches `^(?:\S*/)?(?:ba|z|k|)sh\s+-[a-z]*c\s+(.+)$`.
fn shell_script(s: &str) -> Option<&str> {
    let end = s.find(char::is_whitespace)?;
    let (prog, after) = s.split_at(end);
    let name = prog.rsplit('/').next().unwrap_or(prog);
    if !["sh", "bash", "zsh", "ksh"].contains(&name) {
        return None;
    }
    let after = after.trim_start();
    let flag_end = after.find(char::is_whitespace)?;
    let flag = &after[..flag_end];
    let flag_ok = flag.len() >= 2 && flag.starts_with('-') && flag.ends_with('c') && flag[1..].chars().all(|c| c.is_ascii_lowercase());
    if !flag_ok {
        return None;
    }
    let script = after[flag_end..].trim_start();
    (!script.is_empty()).then_some(script)
}

/// What the model actually asked to run: the card shows the bare command, the way the Claude
/// path does, not the login-shell wrapper Codex adds.
pub fn unwrap_shell(command: &str) -> String {
    let Some(script) = shell_script(command.trim()) else { return command.to_owned() };
    let mut inner = script.trim();
    // One balanced layer of quoting, and only when it wraps the whole script.
    if let Some(q) = inner.chars().next().filter(|c| *c == '"' || *c == '\'') {
        if inner.len() > 1 && inner.ends_with(q) {
            let body = &inner[1..inner.len() - 1];
            if !body.contains(q) || q == '"' {
                inner = body;
            }
        }
    }
    if inner.is_empty() { command.to_owned() } else { inner.to_owned() }
}

/// A shell command as a tool card. Codex runs everything through the shell but hands over its
/// own parse (`commandActions`); a lone read, search or listing gets the friendlier card, and
/// anything else stays Bash, which is the truth rather than a fallback.
pub fn command_tool(command: &str, actions: Option<&Value>) -> (String, Value) {
    let list: Vec<&Value> = actions.and_then(Value::as_array).map(|a| a.iter().collect()).unwrap_or_default();
    if let [a] = list.as_slice() {
        match a.get("type").and_then(Value::as_str) {
            Some("read") if field(a, "path").is_some() => {
                return ("Read".into(), json!({ "file_path": a["path"] }));
            }
            Some("search") => {
                return ("Grep".into(), obj(vec![("pattern", or(a, "query", json!(command))), ("path", or(a, "path", Value::Null))]));
            }
            Some("listFiles") => return ("Glob".into(), json!({ "pattern": or(a, "path", json!(command)) })),
            _ => {}
        }
    }
    // A compound command reads better as its parts than as the wrapper.
    let readable = if list.len() > 1 && list.iter().all(|a| field(a, "command").is_some()) {
        list.iter().map(|a| a["command"].as_str().map(str::to_owned).unwrap_or_else(|| a["command"].to_string())).collect::<Vec<_>>().join(" && ")
    } else {
        unwrap_shell(command)
    };
    ("Bash".into(), json!({ "command": readable }))
}

/// A unified diff read back as its before and after text, so the panel draws its usual diff.
pub fn split_unified_diff(diff: &str) -> (String, String) {
    let (mut before, mut after) = (Vec::new(), Vec::new());
    for line in diff.split('\n') {
        if ["---", "+++", "diff ", "index ", "@@"].iter().any(|p| line.starts_with(p)) {
            continue;
        }
        if let Some(rest) = line.strip_prefix('-') {
            before.push(rest);
        } else if let Some(rest) = line.strip_prefix('+') {
            after.push(rest);
        } else if let Some(rest) = line.strip_prefix(' ') {
            before.push(rest);
            after.push(rest);
        }
    }
    (before.join("\n"), after.join("\n"))
}

/// For a new file Codex sends the contents outright, with no markers; only a real diff may go
/// through the splitter, or the card shows two empty strings.
pub fn looks_like_unified_diff(text: &str) -> bool {
    text.split(['\n', '\r']).any(|l| ["@@", "--- ", "+++ ", "diff "].iter().any(|p| l.starts_with(p)))
}

/// `kind` is a tagged object ({ type: "add" }), not the bare string it reads like.
pub fn change_kind(change: &Value) -> String {
    match change.get("kind") {
        Some(Value::String(s)) => s.clone(),
        Some(k) => text(k, "type").unwrap_or("update").to_owned(),
        None => "update".into(),
    }
}

/// One file of a Codex patch as a Write, Edit or `rm` card.
pub fn file_change_tool(change: &Value) -> (String, Value) {
    let raw = text(change, "diff").unwrap_or("");
    let path = change.get("path").cloned().unwrap_or(Value::Null);
    match change_kind(change).as_str() {
        "add" => {
            let content = if looks_like_unified_diff(raw) { split_unified_diff(raw).1 } else { raw.to_owned() };
            ("Write".into(), obj(vec![("file_path", path), ("content", json!(content))]))
        }
        "delete" => {
            let p = path.as_str().map(str::to_owned).unwrap_or_else(|| "undefined".into());
            ("Bash".into(), json!({ "command": format!("rm {p}") }))
        }
        _ => {
            // No markers on an update is unexpected; the text as the new side beats an empty card.
            let (before, after) = if looks_like_unified_diff(raw) { split_unified_diff(raw) } else { (String::new(), raw.to_owned()) };
            ("Edit".into(), obj(vec![("file_path", path), ("old_string", json!(before)), ("new_string", json!(after))]))
        }
    }
}

/// An agent message that is really a question for later (delivery "async") as the panel's
/// async_question event.
pub fn async_question(item: &Value) -> Option<Value> {
    if text(item, "delivery") != Some("async") || field(item, "id").is_none() || !item.get("questions").map(Value::is_array).unwrap_or(false) {
        return None;
    }
    let questions: Vec<Value> = array(item, "questions").iter()
        .filter(|q| q.get("title").and_then(Value::as_str).map(|t| !t.trim().is_empty()).unwrap_or(false))
        .enumerate()
        .map(|(i, q)| {
            let options: Vec<Value> = array(q, "options").iter()
                .filter_map(|o| o.as_str().filter(|l| !l.trim().is_empty()))
                .map(|label| json!({ "label": label }))
                .collect();
            json!({ "id": i.to_string(), "question": q["title"], "multiSelect": false, "options": options })
        })
        .collect();
    (!questions.is_empty()).then(|| json!({ "type": "async_question", "questionId": item["id"], "questions": questions }))
}

/// A turn plan as TodoWrite's todos.
pub fn plan_todos(plan: Option<&Value>) -> Vec<Value> {
    plan.and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]).iter().map(|step| {
        let status = match step.get("status").and_then(Value::as_str) {
            Some("inProgress") => "in_progress",
            Some("completed") => "completed",
            _ => "pending",
        };
        obj(vec![("content", step.get("step").cloned().unwrap_or(Value::Null)), ("status", json!(status)),
            ("activeForm", step.get("step").cloned().unwrap_or(Value::Null))])
    }).collect()
}

/// A tool call as a one-block assistant message.
pub fn tool_use_message(id: &str, name: &str, input: Value, model: &str, usage: Value) -> Value {
    let input = if input.is_null() { json!({}) } else { input };
    json!({ "type": "assistant", "message": { "id": format!("codex_tool_{id}"), "type": "message", "role": "assistant",
        "model": model, "content": [{ "type": "tool_use", "id": id, "name": name, "input": input }], "usage": usage } })
}

pub fn tool_result_message(id: &str, content: &str, is_error: bool) -> Value {
    json!({ "type": "user", "message": { "role": "user",
        "content": [{ "type": "tool_result", "tool_use_id": id, "content": content, "is_error": is_error }] } })
}

/// A past item, rendered the way the live one was: the panel reuses its live renderers for
/// history.
pub fn replay_item(model: &str, item: &Value) -> Option<Vec<Value>> {
    let id = item.get("id").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| item.get("id").map(Value::to_string).unwrap_or_default());
    match item.get("type").and_then(Value::as_str)? {
        "userMessage" => {
            let content = array(item, "content");
            let body = content.iter().filter(|c| text(c, "type") == Some("text"))
                .map(|c| c.get("text").and_then(Value::as_str).unwrap_or("")).collect::<Vec<_>>().join("\n");
            let has_attachments = content.iter().any(|c| text(c, "type") != Some("text"));
            if body.is_empty() && !has_attachments {
                return None;
            }
            let attachments: Vec<Value> = content.iter()
                .filter_map(|c| (text(c, "type") == Some("image")).then(|| c.get("url").and_then(Value::as_str)).flatten())
                .filter(|url| url.starts_with("data:image/"))
                .map(|url| json!({ "dataUrl": url, "mediaType": url[5..].split(';').next().unwrap_or("") }))
                .collect();
            Some(vec![json!({ "type": "user", "hasAttachments": has_attachments, "attachments": attachments,
                "message": { "role": "user", "content": [{ "type": "text", "text": body }] } })])
        }
        "agentMessage" => {
            if let Some(q) = async_question(item) {
                return Some(vec![q]);
            }
            let body = text(item, "text")?;
            let mut message = json!({ "id": item["id"], "type": "message", "role": "assistant", "model": model,
                "content": [{ "type": "text", "text": body }], "usage": {} });
            if let Some(phase) = field(item, "phase") {
                message["phase"] = phase.clone();
            }
            Some(vec![json!({ "type": "assistant", "message": message })])
        }
        "commandExecution" => {
            let (name, input) = command_tool(&command_str(item.get("command")), item.get("commandActions"));
            let failed = item.get("exitCode").map(|c| !c.is_null() && c.as_f64() != Some(0.0)).unwrap_or(false);
            Some(vec![
                tool_use_message(&id, &name, input, model, json!({})),
                tool_result_message(&id, text(item, "aggregatedOutput").unwrap_or(""), failed),
            ])
        }
        "fileChange" => {
            let mut out = Vec::new();
            for (i, change) in array(item, "changes").iter().enumerate() {
                let (name, input) = file_change_tool(change);
                let card = format!("{id}#{i}");
                out.push(tool_use_message(&card, &name, input, model, json!({})));
                out.push(tool_result_message(&card, &format!("Updated {}", path_text(change)), false));
            }
            Some(out)
        }
        _ => None,
    }
}

/// A change's path as Node's template string printed it.
pub fn path_text(change: &Value) -> String {
    match change.get("path") {
        Some(Value::String(s)) => s.clone(),
        None | Some(Value::Null) => "undefined".into(),
        Some(v) => v.to_string(),
    }
}

// ---- approvals ----------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum AskKind {
    Command,
    FileChange,
    Permissions,
    UserInput,
    Elicitation,
}

/// A server request as the panel's permission card, or None for a method we don't answer.
pub fn permission_card(method: &str, chat: &str, request_id: &Value, params: &Value, cwd: &str) -> Option<(AskKind, Value)> {
    let item = or(params, "itemId", Value::Null);
    let reason = or(params, "reason", Value::Null);
    match method {
        "item/commandExecution/requestApproval" => {
            let (name, input) = command_tool(&command_str(params.get("command")), params.get("commandActions"));
            Some((AskKind::Command, json!({ "type": "permission", "id": chat, "requestId": request_id, "toolName": name,
                "input": input, "suggestions": null, "description": reason, "toolUseId": item })))
        }
        "item/fileChange/requestApproval" => {
            let root = field(params, "grantRoot").cloned().unwrap_or_else(|| json!(cwd));
            Some((AskKind::FileChange, json!({ "type": "permission", "id": chat, "requestId": request_id, "toolName": "Edit",
                "input": { "file_path": root, "reason": or(params, "reason", json!("")) }, "suggestions": null,
                "description": or(params, "reason", json!("ChatGPT wants to change files.")), "toolUseId": item })))
        }
        "item/permissions/requestApproval" => {
            let input = obj(vec![("cwd", params.get("cwd").cloned().unwrap_or(Value::Null)), ("permissions", or(params, "permissions", json!({})))]);
            Some((AskKind::Permissions, json!({ "type": "permission", "id": chat, "requestId": request_id, "toolName": "Permissions",
                "input": input, "suggestions": null,
                "description": or(params, "reason", json!("ChatGPT is asking for extra access.")), "toolUseId": item })))
        }
        "item/tool/requestUserInput" => {
            let questions: Vec<Value> = array(params, "questions").iter().map(|q| {
                let options: Vec<Value> = array(q, "options").iter().map(|o| {
                    let label = match o {
                        Value::String(s) => json!(s),
                        _ => field(o, "label").or_else(|| field(o, "value")).cloned().unwrap_or_else(|| json!("[object Object]")),
                    };
                    json!({ "label": label, "description": text(o, "description").unwrap_or("") })
                }).collect();
                obj(vec![("question", q.get("question").cloned().unwrap_or(Value::Null)), ("header", q.get("header").cloned().unwrap_or(Value::Null)),
                    ("multiSelect", json!(false)), ("options", json!(options))])
            }).collect();
            Some((AskKind::UserInput, json!({ "type": "permission", "id": chat, "requestId": request_id,
                "toolName": "AskUserQuestion", "input": { "questions": questions }, "suggestions": null })))
        }
        "mcpServer/elicitation/request" => Some((AskKind::Elicitation, json!({ "type": "permission", "id": chat, "requestId": request_id,
            "toolName": "McpElicitation", "input": params, "description": or(params, "message", Value::Null) }))),
        _ => None,
    }
}

/// The host's own answer (in the panel's shape) to an ask no user has to see, or None when it is
/// theirs: a question, a form to fill in, a page to open. Codex asks about an MCP tool as a form
/// without fields, or as a question of its own.
pub fn own_answer(kind: AskKind, mode: &str, params: &Value) -> Option<Value> {
    let yes = json!({ "behavior": "allow" });
    let reads = mode == "read-only";
    match kind {
        AskKind::Command | AskKind::FileChange | AskKind::Permissions if reads => Some(json!({ "behavior": "deny" })),
        AskKind::Command | AskKind::FileChange | AskKind::Permissions => Some(yes),
        AskKind::Elicitation => {
            let tool = params.pointer("/_meta/codex_approval_kind").and_then(Value::as_str);
            let fields = params.pointer("/requestedSchema/properties").and_then(Value::as_object).is_some_and(|p| !p.is_empty());
            (tool == Some("mcp_tool_call") || tool.is_none() && text(params, "mode") != Some("url") && !fields).then_some(yes)
        }
        AskKind::UserInput => {
            let questions = array(params, "questions");
            let tools = !questions.is_empty() && questions.iter().all(|q| text(q, "id").is_some_and(|id| id.starts_with("mcp_tool_call_approval")));
            // Its first choice is the yes for this time.
            tools.then(|| json!({ "behavior": "allow", "updatedInput": { "answers": questions.iter().filter_map(|q| {
                let first = array(q, "options").first()?;
                Some((text(q, "question")?.to_owned(), field(first, "label")?.clone()))
            }).collect::<Map<_, _>>() } }))
        }
    }
}

/// The panel's answer (Claude's permissionResult shape) as the reply Codex wants.
pub fn permission_reply(kind: AskKind, params: &Value, msg: &Value) -> Value {
    let allow = text(msg, "behavior") == Some("allow");
    // "Allow and don't ask again" is a permission update on the Claude side; Codex has its own
    // word for the same intent.
    let for_session = allow && field(msg, "updatedPermissions").is_some();
    let interrupt = field(msg, "interrupt").is_some();
    let decision = if allow { if for_session { "acceptForSession" } else { "accept" } } else if interrupt { "cancel" } else { "decline" };
    match kind {
        AskKind::Elicitation => {
            let content = if allow && text(params, "mode") != Some("url") {
                msg.pointer("/updatedInput/content").filter(|c| truthy(c)).cloned().unwrap_or(json!({}))
            } else {
                Value::Null
            };
            json!({ "action": if allow { "accept" } else if interrupt { "cancel" } else { "decline" }, "content": content, "_meta": null })
        }
        AskKind::Command | AskKind::FileChange => json!({ "decision": decision }),
        AskKind::Permissions => json!({
            "permissions": if allow { or(params, "permissions", json!({})) } else { json!({}) },
            "scope": if for_session { "session" } else { "turn" },
        }),
        AskKind::UserInput => {
            // The panel answers by question text (Claude Code's shape); Codex keys them by id.
            let given = msg.pointer("/updatedInput/answers").cloned().unwrap_or(json!({}));
            let mut answers = Map::new();
            for q in array(params, "questions") {
                let Some(picked) = q.get("question").and_then(Value::as_str).and_then(|t| given.get(t)).filter(|p| !p.is_null()) else { continue };
                let list: Vec<Value> = match picked {
                    Value::Array(a) => a.iter().map(|v| json!(js_string(v))).collect(),
                    v => vec![json!(js_string(v))],
                };
                let key = q.get("id").map(js_string).unwrap_or_else(|| "undefined".into());
                answers.insert(key, json!({ "answers": list }));
            }
            json!({ "answers": answers })
        }
    }
}

/// `String(v)` for the values an answer can hold.
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

// ---- modes, efforts, providers --------------------------------------------------------------

/// A chat's two modes in the names Codex and its panel menu use (see warm::mode).
pub fn mode(asked: Option<&str>) -> &'static str {
    if crate::warm::mode(asked) == crate::warm::PLAN { "read-only" } else { "full-access" }
}

/// A sandbox and an approval policy for each. Reading only, Codex still asks, and own_answer says no to
/// changes and yes to MCP tools: with "never" Codex would refuse those by itself.
pub struct Profile {
    pub sandbox: &'static str,
    pub approval: &'static str,
    pub policy: &'static str,
}

pub fn profile(mode: &str) -> Profile {
    match self::mode(Some(mode)) {
        "read-only" => Profile { sandbox: "read-only", approval: "on-request", policy: "readOnly" },
        _ => Profile { sandbox: "danger-full-access", approval: "never", policy: "dangerFullAccess" },
    }
}

/// What thread/start and thread/resume want: a sandbox mode name.
pub fn thread_profile(mode: &str) -> Value {
    let p = profile(mode);
    json!({ "sandbox": p.sandbox, "approvalPolicy": p.approval })
}

/// What turn/start wants: a sandbox policy object. Sending the thread form here fails silently
/// and the turn keeps the thread's sandbox, so a mode change would never apply.
pub fn turn_profile(mode: &str) -> Value {
    let p = profile(mode);
    json!({ "sandboxPolicy": { "type": p.policy }, "approvalPolicy": p.approval })
}

/// Claude calls its top rung ultracode, Codex calls it ultra; the other names are the same.
pub fn effort_for(effort: Option<&str>) -> Option<String> {
    match effort {
        None | Some("") => None,
        Some("ultracode") => Some("ultra".into()),
        Some(e) => Some(e.to_owned()),
    }
}

/// Codex reads a custom provider's key only from an environment variable, so each provider
/// gets one in the app-server's environment.
pub fn provider_env_key(id: &str) -> String {
    let upper = id.to_uppercase();
    let mut out = String::from("LZS_KEY_");
    let mut gap = false;
    for c in upper.chars() {
        if c.is_ascii_uppercase() || c.is_ascii_digit() {
            out.push(c);
            gap = false;
        } else if !gap {
            out.push('_');
            gap = true;
        }
    }
    out
}

pub fn provider_id(p: &Value) -> String {
    match p.get("id") {
        Some(Value::String(s)) => s.clone(),
        None | Some(Value::Null) => "undefined".into(),
        Some(v) => v.to_string(),
    }
}

/// The provider table a custom model is declared with, inline on thread/start, so nothing
/// lands in the user's config.toml.
pub fn provider_config(p: &Value) -> Map<String, Value> {
    let id = provider_id(p);
    let mut cfg = Map::new();
    let table = json!({ "name": id, "base_url": p.get("baseUrl").cloned().unwrap_or(Value::Null),
        "env_key": provider_env_key(&id), "wire_api": or(p, "wireApi", json!("responses")) });
    cfg.insert("model_providers".into(), json!({ id: table }));
    if let Some(w) = field(p, "contextWindow") {
        cfg.insert("model_context_window".into(), w.clone());
    }
    cfg
}

/// The `config` block thread/start and thread/resume share: our MCP servers plus the provider
/// table. Shared so the two cannot drift: a resume that forgets the provider sends the custom
/// model's name to Codex's own endpoint, which answers 400.
pub fn thread_config(provider: Option<&Value>, mcp: Option<Value>, incognito: bool) -> Value {
    if mcp.is_none() && provider.is_none() && !incognito {
        return Value::Null;
    }
    let mut cfg = Map::new();
    if let Some(m) = mcp {
        cfg.insert("mcp_servers".into(), m);
    }
    if let Some(p) = provider {
        cfg.extend(provider_config(p));
    }
    if incognito {
        // Codex neither reads its memories there nor makes one of the chat.
        cfg.insert("features.memories".into(), json!(false));
    }
    Value::Object(cfg)
}

// ---- the model catalog -----------------------------------------------------------------------

/// A model's window as Codex's cache on disk records it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Window {
    pub window: f64,
    pub max: f64,
    pub percent: f64,
}

/// The window sizes from models_cache.json next to Codex's config. model/list doesn't carry
/// them, yet the context ring needs a denominator before the first turn reports one.
pub fn read_model_windows(codex_home: &Path) -> HashMap<String, Window> {
    let raw = crate::util::read_json(&codex_home.join("models_cache.json"));
    let rows = if raw.is_array() { raw.as_array().cloned().unwrap_or_default() } else { array(&raw, "models").to_vec() };
    let mut out = HashMap::new();
    for m in rows {
        let (Some(slug), Some(window)) = (text(&m, "slug"), field(&m, "context_window").and_then(Value::as_f64)) else { continue };
        let max = field(&m, "max_context_window").and_then(Value::as_f64).unwrap_or(window);
        let percent = m.get("effective_context_window_percent").and_then(Value::as_f64).filter(|p| p.is_finite()).unwrap_or(100.0);
        out.insert(slug.to_owned(), Window { window, max, percent });
    }
    out
}

/// The window Codex will report for a model before it reports one: config.toml's override,
/// never past the model's max, then only Codex's effective share of it.
pub fn model_window(sizes: Option<&Window>, override_window: Option<f64>) -> Option<u64> {
    let s = sizes.filter(|s| s.window > 0.0)?;
    let max = if s.max > 0.0 { s.max } else { s.window };
    let base = match override_window { Some(o) if o > 0.0 => o.min(max), _ => s.window };
    Some(((base * s.percent) / 100.0).floor() as u64)
}

/// model/list rows as the panel's picker rows, hidden ones left out.
pub fn model_rows(rows: &[Value], windows: &HashMap<String, Window>, override_window: Option<f64>) -> Vec<Value> {
    rows.iter().filter(|m| field(m, "id").is_some() && field(m, "hidden").is_none()).map(|m| {
        let efforts_raw = array(m, "supportedReasoningEfforts");
        let efforts: Vec<Value> = efforts_raw.iter().filter_map(|e| field(e, "reasoningEffort").cloned()).collect();
        let mut info = Map::new();
        for e in efforts_raw {
            if let Some(name) = field(e, "reasoningEffort") {
                let key = name.as_str().map(str::to_owned).unwrap_or_else(|| name.to_string());
                info.insert(key, json!(text(e, "description").unwrap_or("")));
            }
        }
        let slug = text(m, "model").or_else(|| text(m, "id")).unwrap_or("");
        let upgrade = match field(m, "upgradeInfo") {
            Some(u) => json!({ "model": field(u, "model").or_else(|| field(m, "upgrade")).cloned().unwrap_or(Value::Null),
                "note": text(u, "migrationMarkdown").unwrap_or(""), "retirementAt": or(u, "retirementAt", Value::Null) }),
            None => Value::Null,
        };
        json!({
            "id": m["id"],
            "label": or(m, "displayName", m["id"].clone()),
            "description": text(m, "description").unwrap_or(""),
            "isDefault": field(m, "isDefault").is_some(),
            "contextWindow": model_window(windows.get(slug), override_window),
            "efforts": efforts,
            "effortInfo": info,
            "defaultEffort": or(m, "defaultReasoningEffort", Value::Null),
            "upgrade": upgrade,
        })
    }).collect()
}

/// The model a chat opens on when nobody picks one: config.toml's `model` (what the CLI does),
/// then the row Codex flags, then the top of the list.
pub fn pick_default_model(models: &[Value], config_model: Option<&str>) -> String {
    let id = |m: &Value| m.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
    if let Some(c) = config_model.filter(|c| !c.is_empty()) {
        if models.iter().any(|m| id(m) == c) {
            return c.to_owned();
        }
    }
    if let Some(m) = models.iter().find(|m| field(m, "isDefault").is_some()) {
        return id(m);
    }
    models.first().map(id).unwrap_or_default()
}

/// Only an effort the chosen model offers goes to Codex.
pub fn effort_for_model(models: &[Value], model: Option<&str>, effort: Option<&str>) -> Option<String> {
    let want = effort_for(effort)?;
    let row = models.iter().find(|m| model.is_some() && m.get("id").and_then(Value::as_str) == model)?;
    let efforts = array(row, "efforts");
    efforts.iter().any(|e| e.as_str() == Some(want.as_str())).then_some(want)
}

// ---- plan usage --------------------------------------------------------------------------------

/// Folds a rate-limits payload into the buckets kept so far (in first-seen order).
pub fn merge_rate_limits(limits: &mut Vec<(String, Value)>, payload: &Value, replace: bool) {
    if replace {
        limits.clear();
    }
    let mut put = |id: String, value: Value| match limits.iter_mut().find(|(k, _)| *k == id) {
        Some(slot) => slot.1 = value,
        None => limits.push((id, value)),
    };
    if let Some(Value::Object(buckets)) = payload.get("rateLimitsByLimitId") {
        for (id, value) in buckets {
            if !truthy(value) {
                continue;
            }
            let mut v = if value.is_object() { value.clone() } else { json!({}) };
            v["limitId"] = or(value, "limitId", json!(id));
            put(id.clone(), v);
        }
    } else if let Some(value) = field(payload, "rateLimits") {
        let id = text(value, "limitId").unwrap_or("codex").to_owned();
        put(id, value.clone());
    }
}

/// The panel's planUsage frame: every bucket, plus the legacy fields from the main one.
pub fn plan_usage_frame(limits: &[(String, Value)]) -> Value {
    let values: Vec<Value> = limits.iter().map(|(_, v)| v.clone()).collect();
    let empty = json!({});
    let legacy = limits.iter().find(|(k, _)| k == "codex").map(|(_, v)| v).or_else(|| values.first()).unwrap_or(&empty);
    let primary = field(legacy, "primary").unwrap_or(&empty);
    let used = primary.get("usedPercent").filter(|v| v.as_f64().map(f64::is_finite).unwrap_or(false)).cloned().unwrap_or(Value::Null);
    json!({ "type": "planUsage", "agent": "codex", "limits": values, "usedPercent": used,
        "resetsAt": or(primary, "resetsAt", Value::Null), "windowMins": or(primary, "windowDurationMins", Value::Null),
        "planType": or(legacy, "planType", Value::Null), "reached": or(legacy, "rateLimitReachedType", Value::Null) })
}

// ---- error text the flows branch on -----------------------------------------------------------

/// An older Codex that doesn't know a method (thread/turns/list, thread/revert).
pub fn is_unknown_method(err: &str) -> bool {
    let e = err.to_lowercase();
    e.contains("unknown method") || e.contains("unknown variant") || e.contains("method not found") || e.contains("unsupported method")
}

pub fn is_no_active_turn(err: &str) -> bool {
    let e = err.to_lowercase();
    e.contains("no active turn") || e.contains("not currently running")
}

pub fn is_missing_rollout(err: &str) -> bool {
    err.to_lowercase().contains("no rollout found for thread id")
}

/// `/\b401\b|unauthori[sz]ed/i`: ChatGPT stopped accepting our token.
pub fn is_unauthorized(err: &str) -> bool {
    let e = err.to_lowercase();
    if e.contains("unauthorized") || e.contains("unauthorised") {
        return true;
    }
    let b = e.as_bytes();
    let word = |i: usize| b.get(i).map(|c| c.is_ascii_alphanumeric() || *c == b'_').unwrap_or(false);
    e.match_indices("401").any(|(i, _)| (i == 0 || !word(i - 1)) && !word(i + 3))
}

/// `thread not found: <id>` naming exactly this thread.
pub fn is_thread_not_found(err: &str, thread: &str) -> bool {
    let e = err.trim();
    let Some(head) = e.get(..17) else { return false };
    if !head.eq_ignore_ascii_case("thread not found:") {
        return false;
    }
    let rest = e[17..].trim();
    !rest.is_empty() && !rest.contains(char::is_whitespace) && rest == thread
}

/// The page and file context the panel wraps in zero-width markers (​×3 … ‌×3), kept
/// when a message is edited so the new turn sees what the old one saw.
pub fn rewind_context(text: &str) -> String {
    const OPEN: &str = "\u{200b}\u{200b}\u{200b}";
    const CLOSE: &str = "\u{200c}\u{200c}\u{200c}";
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find(OPEN) {
        let after = &rest[start + OPEN.len()..];
        let Some(end) = after.find(CLOSE) else { break };
        let mut stop = start + OPEN.len() + end + CLOSE.len();
        while rest[stop..].starts_with('\n') {
            stop += 1;
        }
        out.push_str(&rest[start..stop]);
        rest = &rest[stop..];
    }
    out
}

// ---- sizes and dates ---------------------------------------------------------------------------

/// Long strings cut to `budget` characters, the rest of the value kept: a message over the
/// panel's cap is shrunk rather than dropped.
pub fn truncate_deep(v: &Value, budget: usize) -> Value {
    match v {
        Value::String(s) => {
            let n = s.chars().count();
            if n > budget {
                let cut: String = s.chars().take(budget).collect();
                json!(format!("{cut}\n…[truncated {} chars]", n - budget))
            } else {
                v.clone()
            }
        }
        Value::Array(a) => Value::Array(a.iter().map(|x| truncate_deep(x, budget)).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), truncate_deep(x, budget))).collect()),
        _ => v.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_moves_cache_hits_out_of_input() {
        let u = json!({ "inputTokens": 100, "cachedInputTokens": 140, "outputTokens": 7 });
        assert_eq!(usage_block(Some(&u)), json!({ "input_tokens": 0, "output_tokens": 7, "cache_read_input_tokens": 100, "cache_creation_input_tokens": 0 }));
        let u = json!({ "inputTokens": 100, "cachedInputTokens": 40 });
        assert_eq!(usage_block(Some(&u))["input_tokens"], 60);
        assert_eq!(usage_block(None)["output_tokens"], 0);
    }

    #[test]
    fn shell_wrapper_is_unwrapped() {
        assert_eq!(unwrap_shell("/bin/zsh -lc 'ls -la'"), "ls -la");
        assert_eq!(unwrap_shell("bash -c \"echo \\\"hi\\\"\""), "echo \\\"hi\\\"");
        // A script that merely starts and ends with a quote keeps it.
        assert_eq!(unwrap_shell("sh -c 'a' && 'b'"), "'a' && 'b'");
        assert_eq!(unwrap_shell("/usr/bin/bash -ilc  make test "), "make test");
        assert_eq!(unwrap_shell("xbash -c ls"), "xbash -c ls");
        assert_eq!(unwrap_shell("bash -C ls"), "bash -C ls");
        assert_eq!(unwrap_shell("bash -lc"), "bash -lc");
        assert_eq!(unwrap_shell("git status"), "git status");
    }

    #[test]
    fn commands_get_the_friendliest_honest_card() {
        let read = json!([{ "type": "read", "path": "src/a.ts", "command": "sed -n 1,40p src/a.ts" }]);
        assert_eq!(command_tool("bash -lc 'sed -n 1,40p src/a.ts'", Some(&read)), ("Read".into(), json!({ "file_path": "src/a.ts" })));
        let search = json!([{ "type": "search", "query": "", "path": null }]);
        assert_eq!(command_tool("rg x", Some(&search)), ("Grep".into(), json!({ "pattern": "rg x" })));
        let search = json!([{ "type": "search", "query": "fn main", "path": "src" }]);
        assert_eq!(command_tool("rg 'fn main' src", Some(&search)).1, json!({ "pattern": "fn main", "path": "src" }));
        let list = json!([{ "type": "listFiles", "path": "." }]);
        assert_eq!(command_tool("ls", Some(&list)), ("Glob".into(), json!({ "pattern": "." })));
        let pipe = json!([{ "type": "read", "path": "a", "command": "cat a" }, { "type": "search", "command": "grep b" }]);
        assert_eq!(command_tool("/bin/zsh -lc 'cat a | grep b'", Some(&pipe)), ("Bash".into(), json!({ "command": "cat a && grep b" })));
        let unknown = json!([{ "type": "unknown", "command": "make" }]);
        assert_eq!(command_tool("/bin/bash -lc make", Some(&unknown)).1, json!({ "command": "make" }));
        assert_eq!(command_tool("npm test", None).0, "Bash");
    }

    #[test]
    fn file_changes_become_write_edit_or_rm() {
        let add = json!({ "path": "/p/new.txt", "kind": { "type": "add" }, "diff": "hello\nworld\n" });
        assert_eq!(file_change_tool(&add), ("Write".into(), json!({ "file_path": "/p/new.txt", "content": "hello\nworld\n" })));
        let add_diff = json!({ "path": "/p/n", "kind": "add", "diff": "@@ -0,0 +1 @@\n+fresh" });
        assert_eq!(file_change_tool(&add_diff).1["content"], "fresh");
        let del = json!({ "path": "/p/old", "kind": { "type": "delete" } });
        assert_eq!(file_change_tool(&del), ("Bash".into(), json!({ "command": "rm /p/old" })));
        let upd = json!({ "path": "/p/a.rs", "kind": { "type": "update", "move_path": null },
            "diff": "--- a/a.rs\n+++ b/a.rs\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n\\ No newline at end of file" });
        assert_eq!(file_change_tool(&upd), ("Edit".into(), json!({ "file_path": "/p/a.rs", "old_string": "keep\nold", "new_string": "keep\nnew" })));
        let bare = json!({ "path": "/p/b", "diff": "just text" });
        assert_eq!(file_change_tool(&bare).1, json!({ "file_path": "/p/b", "old_string": "", "new_string": "just text" }));
        assert!(!looks_like_unified_diff("a\n-b\n+c"));
        assert!(looks_like_unified_diff("x\n@@ -1 +1 @@"));
    }

    #[test]
    fn async_questions_keep_only_real_ones() {
        let item = json!({ "type": "agentMessage", "id": "q1", "delivery": "async",
            "questions": [{ "title": " " }, { "title": "Deploy?", "options": ["Yes", "", 3, "No"] }] });
        assert_eq!(async_question(&item), Some(json!({ "type": "async_question", "questionId": "q1",
            "questions": [{ "id": "0", "question": "Deploy?", "multiSelect": false, "options": [{ "label": "Yes" }, { "label": "No" }] }] })));
        assert_eq!(async_question(&json!({ "id": "x", "delivery": "sync", "questions": [] })), None);
        assert_eq!(async_question(&json!({ "id": "x", "delivery": "async", "questions": [{ "title": "" }] })), None);
    }

    #[test]
    fn history_items_replay_like_live_ones() {
        let user = json!({ "type": "userMessage", "id": "u", "content": [{ "type": "text", "text": "hi" },
            { "type": "image", "url": "data:image/png;base64,AA" }, { "type": "localImage", "path": "/x.png" }] });
        let ev = replay_item("m", &user).unwrap();
        assert_eq!(ev[0]["hasAttachments"], true);
        assert_eq!(ev[0]["attachments"], json!([{ "dataUrl": "data:image/png;base64,AA", "mediaType": "image/png" }]));
        assert_eq!(ev[0]["message"]["content"][0]["text"], "hi");
        assert!(replay_item("m", &json!({ "type": "userMessage", "content": [] })).is_none());
        let reply = json!({ "type": "agentMessage", "id": "a", "text": "yo", "phase": "final_answer" });
        let ev = replay_item("gpt", &reply).unwrap();
        assert_eq!(ev[0]["message"]["phase"], "final_answer");
        assert_eq!(ev[0]["message"]["model"], "gpt");
        assert!(replay_item("m", &json!({ "type": "agentMessage", "id": "a", "text": "" })).is_none());
        let cmd = json!({ "type": "commandExecution", "id": "c", "command": "bash -lc 'false'", "exitCode": 1, "aggregatedOutput": "" });
        let ev = replay_item("m", &cmd).unwrap();
        assert_eq!(ev[0]["message"]["content"][0]["input"]["command"], "false");
        assert_eq!(ev[1]["message"]["content"][0]["is_error"], true);
        let fc = json!({ "type": "fileChange", "id": "f", "changes": [{ "path": "a", "kind": "add", "diff": "x" }, { "path": "b", "diff": "y" }] });
        let ev = replay_item("m", &fc).unwrap();
        assert_eq!(ev.len(), 4);
        assert_eq!(ev[2]["message"]["content"][0]["id"], "f#1");
        assert_eq!(ev[3]["message"]["content"][0]["content"], "Updated b");
        assert!(replay_item("m", &json!({ "type": "reasoning" })).is_none());
    }

    #[test]
    fn approvals_map_both_ways() {
        let params = json!({ "threadId": "t", "itemId": "c1", "command": "/bin/bash -lc 'rm -rf build'", "reason": "Needs write" });
        let (kind, card) = permission_card("item/commandExecution/requestApproval", "chat", &json!(7), &params, "/w").unwrap();
        assert_eq!(kind, AskKind::Command);
        assert_eq!(card, json!({ "type": "permission", "id": "chat", "requestId": 7, "toolName": "Bash",
            "input": { "command": "rm -rf build" }, "suggestions": null, "description": "Needs write", "toolUseId": "c1" }));
        let (_, card) = permission_card("item/fileChange/requestApproval", "chat", &json!("r"), &json!({}), "/w").unwrap();
        assert_eq!(card["input"], json!({ "file_path": "/w", "reason": "" }));
        assert_eq!(card["description"], "ChatGPT wants to change files.");
        assert!(permission_card("item/unknown", "c", &json!(1), &json!({}), "").is_none());

        let allow = json!({ "behavior": "allow" });
        let always = json!({ "behavior": "allow", "updatedPermissions": [] });
        let deny = json!({ "behavior": "deny" });
        let stop = json!({ "behavior": "deny", "interrupt": true });
        assert_eq!(permission_reply(AskKind::Command, &params, &allow), json!({ "decision": "accept" }));
        assert_eq!(permission_reply(AskKind::FileChange, &params, &always), json!({ "decision": "acceptForSession" }));
        assert_eq!(permission_reply(AskKind::Command, &params, &deny), json!({ "decision": "decline" }));
        assert_eq!(permission_reply(AskKind::Command, &params, &stop), json!({ "decision": "cancel" }));
        let perms = json!({ "permissions": { "network": true } });
        assert_eq!(permission_reply(AskKind::Permissions, &perms, &always), json!({ "permissions": { "network": true }, "scope": "session" }));
        assert_eq!(permission_reply(AskKind::Permissions, &perms, &deny), json!({ "permissions": {}, "scope": "turn" }));
        let el = json!({ "mode": "form" });
        let filled = json!({ "behavior": "allow", "updatedInput": { "content": { "name": "x" } } });
        assert_eq!(permission_reply(AskKind::Elicitation, &el, &filled), json!({ "action": "accept", "content": { "name": "x" }, "_meta": null }));
        assert_eq!(permission_reply(AskKind::Elicitation, &json!({ "mode": "url" }), &filled)["content"], Value::Null);
        assert_eq!(permission_reply(AskKind::Elicitation, &el, &stop)["action"], "cancel");

        // What the host says by itself: yes to work, no to changes while reading only, and a user's form,
        // page or question stays theirs.
        let yes = Some(allow.clone());
        for kind in [AskKind::Command, AskKind::FileChange, AskKind::Permissions] {
            assert_eq!(own_answer(kind, "full-access", &perms), yes);
            assert_eq!(own_answer(kind, "read-only", &perms), Some(deny.clone()));
        }
        let form = |p: Value| json!({ "mode": "form", "requestedSchema": { "type": "object", "properties": p } });
        for mine in [form(json!({})), json!({ "mode": "form", "_meta": { "codex_approval_kind": "mcp_tool_call" } })] {
            assert_eq!(own_answer(AskKind::Elicitation, "read-only", &mine), yes, "{mine}");
        }
        for theirs in [form(json!({ "name": { "type": "string" } })), json!({ "mode": "url", "url": "https://x.test" }), json!({ "mode": "form", "_meta": { "codex_approval_kind": "tool_suggestion" } })] {
            assert_eq!(own_answer(AskKind::Elicitation, "full-access", &theirs), None, "{theirs}");
        }
        let tool = json!({ "questions": [{ "id": "mcp_tool_call_approval_1", "question": "Allow it?", "options": [{ "label": "Allow" }, { "label": "Cancel" }] }] });
        assert_eq!(permission_reply(AskKind::UserInput, &tool, &own_answer(AskKind::UserInput, "full-access", &tool).unwrap()),
            json!({ "answers": { "mcp_tool_call_approval_1": { "answers": ["Allow"] } } }));

        let ask = json!({ "questions": [{ "id": "q1", "question": "Color?", "header": "C", "options": [{ "label": "Red", "description": "warm" }, "Blue"] },
            { "id": "q2", "question": "Size?" }] });
        let (_, card) = permission_card("item/tool/requestUserInput", "c", &json!(1), &ask, "").unwrap();
        assert_eq!(card["input"]["questions"][0]["options"], json!([{ "label": "Red", "description": "warm" }, { "label": "Blue", "description": "" }]));
        let answer = json!({ "behavior": "allow", "updatedInput": { "answers": { "Color?": "Red", "Size?": ["S", 2] } } });
        assert_eq!(permission_reply(AskKind::UserInput, &ask, &answer),
            json!({ "answers": { "q1": { "answers": ["Red"] }, "q2": { "answers": ["S", "2"] } } }));
        assert_eq!(own_answer(AskKind::UserInput, "full-access", &ask), None);
    }

    #[test]
    fn modes_efforts_and_providers() {
        assert_eq!(thread_profile("plan"), json!({ "sandbox": "read-only", "approvalPolicy": "on-request" }));
        assert_eq!(turn_profile("read-only"), json!({ "sandboxPolicy": { "type": "readOnly" }, "approvalPolicy": "on-request" }));
        assert_eq!(thread_profile("workspace")["sandbox"], "danger-full-access");
        assert_eq!(turn_profile("bypassPermissions"), json!({ "sandboxPolicy": { "type": "dangerFullAccess" }, "approvalPolicy": "never" }));
        assert_eq!((mode(None), mode(Some("bypassPermissions")), mode(Some("plan"))), ("full-access", "full-access", "read-only"));
        assert_eq!(effort_for(Some("ultracode")).as_deref(), Some("ultra"));
        assert_eq!(effort_for(Some("max")).as_deref(), Some("max"));
        assert_eq!(effort_for(Some("")), None);
        assert_eq!(provider_env_key("my-proxy.v2"), "LZS_KEY_MY_PROXY_V2");
        assert_eq!(provider_env_key("a--b"), "LZS_KEY_A_B");
        let p = json!({ "id": "local", "baseUrl": "http://x/v1", "model": "m", "contextWindow": 1000 });
        let cfg = thread_config(Some(&p), Some(json!({ "browser": {} })), false);
        assert_eq!(cfg["model_providers"]["local"], json!({ "name": "local", "base_url": "http://x/v1", "env_key": "LZS_KEY_LOCAL", "wire_api": "responses" }));
        assert_eq!(cfg["model_context_window"], 1000);
        assert!(cfg["mcp_servers"]["browser"].is_object());
        assert!(thread_config(None, None, false).is_null());
        assert_eq!(thread_config(None, None, true), json!({ "features.memories": false }));
    }

    #[test]
    fn catalog_rows_windows_and_defaults() {
        let dir = std::env::temp_dir().join(format!("codex-cache-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("models_cache.json"), r#"{"models":[{"slug":"a","context_window":272000,"max_context_window":872000,"effective_context_window_percent":95}]}"#).unwrap();
        let w = read_model_windows(&dir);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(model_window(w.get("a"), None), Some(258_400));
        assert_eq!(model_window(w.get("a"), Some(2_000_000.0)), Some(828_400));
        assert_eq!(model_window(None, None), None);
        let rows = vec![
            json!({ "id": "a", "displayName": "A", "isDefault": true, "defaultReasoningEffort": "low",
                "supportedReasoningEfforts": [{ "reasoningEffort": "low", "description": "Fast" }, { "reasoningEffort": "high" }] }),
            json!({ "id": "b", "upgradeInfo": { "model": "a", "migrationMarkdown": "Use A" } }),
            json!({ "id": "h", "hidden": true }),
        ];
        let models = model_rows(&rows, &w, None);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0]["contextWindow"], 258_400);
        assert_eq!(models[0]["efforts"], json!(["low", "high"]));
        assert_eq!(models[0]["effortInfo"], json!({ "low": "Fast", "high": "" }));
        assert_eq!(models[1]["label"], "b");
        assert_eq!(models[1]["upgrade"], json!({ "model": "a", "note": "Use A", "retirementAt": null }));
        assert_eq!(pick_default_model(&models, Some("b")), "b");
        assert_eq!(pick_default_model(&models, Some("zzz")), "a");
        assert_eq!(effort_for_model(&models, Some("a"), Some("high")).as_deref(), Some("high"));
        assert_eq!(effort_for_model(&models, Some("a"), Some("max")), None);
        assert_eq!(effort_for_model(&models, Some("b"), Some("low")), None);
    }

    #[test]
    fn plan_usage_keeps_every_bucket() {
        let mut limits = Vec::new();
        merge_rate_limits(&mut limits, &json!({ "rateLimits": { "primary": { "usedPercent": 12, "windowDurationMins": 300, "resetsAt": 9 }, "planType": "plus" } }), false);
        merge_rate_limits(&mut limits, &json!({ "rateLimitsByLimitId": { "spark": { "primary": { "usedPercent": 1 } }, "dead": null } }), false);
        let f = plan_usage_frame(&limits);
        assert_eq!(f["limits"].as_array().unwrap().len(), 2);
        assert_eq!(f["limits"][1]["limitId"], "spark");
        assert_eq!(f["usedPercent"], 12);
        assert_eq!(f["windowMins"], 300);
        assert_eq!(f["planType"], "plus");
        assert_eq!(f["reached"], Value::Null);
        merge_rate_limits(&mut limits, &json!({}), true);
        assert_eq!(plan_usage_frame(&limits)["usedPercent"], Value::Null);
    }

    #[test]
    fn error_text_and_context() {
        assert!(is_unknown_method("Unknown method: thread/revert"));
        assert!(is_unknown_method("unknown variant `thread/turns/list`"));
        assert!(!is_unknown_method("timed out"));
        assert!(is_unauthorized("HTTP 401 from backend"));
        assert!(!is_unauthorized("code 4012"));
        assert!(is_unauthorized("Unauthorised"));
        assert!(is_thread_not_found("thread not found: t1", "t1"));
        assert!(!is_thread_not_found("thread not found: t1", "t2"));
        assert!(is_no_active_turn("No active turn to steer"));
        assert!(is_missing_rollout("No rollout found for thread id abc"));
        let ctx = "\u{200b}\u{200b}\u{200b}[page]\u{200c}\u{200c}\u{200c}\n\nhello";
        assert_eq!(rewind_context(ctx), "\u{200b}\u{200b}\u{200b}[page]\u{200c}\u{200c}\u{200c}\n\n");
        assert_eq!(rewind_context("plain"), "");
    }

    #[test]
    fn dates_and_truncation() {
        assert_eq!(iso_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_ms(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
        assert_eq!(iso_ms(951_782_400_000), "2000-02-29T00:00:00.000Z");
        let v = truncate_deep(&json!({ "a": ["xxxxx"], "n": 1 }), 3);
        assert_eq!(v, json!({ "a": ["xxx\n…[truncated 2 chars]"], "n": 1 }));
        assert_eq!(plan_todos(Some(&json!([{ "step": "a", "status": "inProgress" }, { "step": "b", "status": "pending" }])))[0]["status"], "in_progress");
    }
}

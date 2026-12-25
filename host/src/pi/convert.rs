//! Between Pi's words and Claude Code's: tool names and inputs, messages, and a chat's history.
//!
//! A chat's history is one file in Claude Code's own format, whoever wrote it: the panel's
//! history, search, rewind and a switch to Claude read it as any other. Pi gets it as a session
//! file of its own, made anew each time it starts.

use crate::util::{ms_of_iso, str_of};
use serde_json::{json, Value};
use std::collections::HashMap;

/// A Pi tool call as Claude Code would name it: the panel draws those (diffs, file cards).
pub fn tool_out(name: &str, input: &Value, cwd: &str) -> (String, Value) {
    let path = |v: &Value| json!(absolute(str_of(v, "path").unwrap_or("."), cwd));
    match name {
        "bash" => {
            let mut o = json!({ "command": input["command"] });
            if let Some(s) = input["timeout"].as_f64() { o["timeout"] = json!((s * 1000.0) as u64); }
            ("Bash".into(), o)
        }
        "read" => {
            let mut o = json!({ "file_path": path(input) });
            for k in ["offset", "limit"] { if input[k].is_number() { o[k] = input[k].clone(); } }
            ("Read".into(), o)
        }
        "write" => ("Write".into(), json!({ "file_path": path(input), "content": input["content"] })),
        "edit" => {
            let edits: Vec<Value> = match input["edits"].as_array() {
                Some(a) => a.clone(),
                None => vec![json!({ "oldText": input["oldText"], "newText": input["newText"] })],
            };
            let side = |k: &str| edits.iter().map(|e| str_of(e, k).unwrap_or("")).collect::<Vec<_>>().join("\n");
            let mut o = json!({ "file_path": path(input), "old_string": side("oldText"), "new_string": side("newText") });
            if edits.len() > 1 { o["edits"] = json!(edits); }
            ("Edit".into(), o)
        }
        "tool_search" => ("ToolSearch".into(), input.clone()),
        _ => (name.into(), input.clone()),
    }
}

/// The way back, for a history Claude Code (or this module) wrote.
pub fn tool_in(name: &str, input: &Value) -> (String, Value) {
    match name {
        "Bash" => {
            let mut o = json!({ "command": input["command"] });
            if let Some(ms) = input["timeout"].as_f64() { o["timeout"] = json!(ms / 1000.0); }
            ("bash".into(), o)
        }
        "Read" => {
            let mut o = json!({ "path": input["file_path"] });
            for k in ["offset", "limit"] { if input[k].is_number() { o[k] = input[k].clone(); } }
            ("read".into(), o)
        }
        "Write" => ("write".into(), json!({ "path": input["file_path"], "content": input["content"] })),
        "Edit" => {
            let edits = if input["edits"].is_array() { input["edits"].clone() }
                else { json!([{ "oldText": input["old_string"], "newText": input["new_string"] }]) };
            ("edit".into(), json!({ "path": input["file_path"], "edits": edits }))
        }
        "ToolSearch" => ("tool_search".into(), input.clone()),
        _ => (name.into(), input.clone()),
    }
}

pub fn absolute(path: &str, cwd: &str) -> String {
    let path = path.strip_prefix('@').unwrap_or(path);
    if let Some(rest) = path.strip_prefix("~/") { return crate::util::home().join(rest).to_string_lossy().into_owned(); }
    if path.starts_with('/') { return path.into(); }
    std::path::Path::new(cwd).join(path).to_string_lossy().into_owned()
}

/// Claude's API takes only these in a tool call's id.
pub fn call_id(id: &str) -> String {
    id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect()
}

/// Pi's content blocks (text, image) as Claude's.
pub fn blocks_out(content: &Value) -> Vec<Value> {
    if let Some(s) = content.as_str() { return vec![json!({ "type": "text", "text": s })]; }
    content.as_array().into_iter().flatten().filter_map(|b| match str_of(b, "type")? {
        "text" => Some(json!({ "type": "text", "text": b["text"] })),
        "image" => Some(json!({ "type": "image", "source": { "type": "base64", "media_type": b["mimeType"], "data": b["data"] } })),
        _ => None,
    }).collect()
}

pub fn blocks_in(content: &Value) -> Vec<Value> {
    if let Some(s) = content.as_str() { return vec![json!({ "type": "text", "text": s })]; }
    content.as_array().into_iter().flatten().filter_map(|b| match str_of(b, "type")? {
        "text" => Some(json!({ "type": "text", "text": b["text"] })),
        "image" if b.pointer("/source/type") == Some(&json!("base64")) =>
            Some(json!({ "type": "image", "mimeType": b["source"]["media_type"], "data": b["source"]["data"] })),
        _ => None,
    }).collect()
}

/// A message of the conversation as Pi keeps it, and the history line it began on.
pub struct Past {
    pub uuid: String,
    pub message: Value,
}

pub struct History {
    pub messages: Vec<Past>,
    /// What an earlier compaction left of the part before.
    pub summary: Option<String>,
    /// The last line: the next one's parent.
    pub leaf: Option<String>,
}

/// The conversation in a history file: the chain that ends at its last message, from the last
/// compaction on (with what Pi kept from before it, when Pi compacted).
pub fn history(text: &str, model: &str) -> History {
    let lines: Vec<Value> = text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let by_id: HashMap<&str, usize> = lines.iter().enumerate().filter_map(|(i, l)| Some((str_of(l, "uuid")?, i))).collect();
    let main = |l: &Value| l["isSidechain"] != true && l["uuid"].is_string();
    let last = lines.iter().rposition(|l| main(l) && matches!(str_of(l, "type"), Some("user" | "assistant" | "system" | "attachment")));
    let (mut chain, mut at, mut seen) = (Vec::new(), last, std::collections::HashSet::new());
    while let Some(i) = at.filter(|i| seen.insert(*i)) {
        chain.push(i);
        // Across a compaction the chain goes on by its logical parent.
        let parent = str_of(&lines[i], "parentUuid").or_else(|| str_of(&lines[i], "logicalParentUuid"));
        at = match parent {
            Some(p) => by_id.get(p).copied(),
            // Lines without parents (an older writer): one after another.
            None if lines[i].get("parentUuid").is_none() => (0..i).rev().find(|j| main(&lines[*j])),
            None => None,
        };
    }
    chain.reverse();
    let cut = chain.iter().rposition(|i| str_of(&lines[*i], "subtype") == Some("compact_boundary"));
    let mut summary = None;
    let mut use_lines: Vec<usize> = Vec::new();
    if let Some(c) = cut {
        if let Some(from) = str_of(&lines[chain[c]], "piKeptFrom").and_then(|u| chain[..c].iter().position(|i| str_of(&lines[*i], "uuid") == Some(u))) {
            use_lines.extend(&chain[from..c]);
        }
        use_lines.extend(&chain[c + 1..]);
    } else {
        use_lines = chain.clone();
    }
    let (mut messages, mut names): (Vec<Past>, HashMap<String, String>) = (Vec::new(), HashMap::new());
    let mut open_id = String::new();
    for i in use_lines {
        let l = &lines[i];
        let (uuid, at) = (str_of(l, "uuid").unwrap_or("").to_owned(), str_of(l, "timestamp").and_then(ms_of_iso).unwrap_or(0));
        let content = &l["message"]["content"];
        if l["isCompactSummary"] == true {
            summary = Some(blocks_in(content).iter().filter_map(|b| str_of(b, "text")).collect::<Vec<_>>().join("\n"));
            continue;
        }
        if l["isApiErrorMessage"] == true || l["isVisibleInTranscriptOnly"] == true || str_of(&l["message"], "model") == Some("<synthetic>") { continue; }
        match str_of(l, "type") {
            Some("user") => {
                open_id.clear();
                for b in content.as_array().into_iter().flatten().filter(|b| b["type"] == "tool_result") {
                    let id = str_of(b, "tool_use_id").unwrap_or("").to_owned();
                    let Some(name) = names.remove(&id) else { continue };
                    messages.push(Past { uuid: uuid.clone(), message: json!({ "role": "toolResult", "toolCallId": id, "toolName": name,
                        "content": blocks_in(&b["content"]), "isError": b["is_error"] == true, "timestamp": at }) });
                }
                let said = blocks_in(content);
                if !said.is_empty() { messages.push(Past { uuid, message: json!({ "role": "user", "content": said, "timestamp": at }) }); }
            }
            Some("assistant") => {
                let blocks: Vec<Value> = content.as_array().into_iter().flatten().filter_map(|b| match str_of(b, "type")? {
                    "text" => Some(json!({ "type": "text", "text": b["text"] })),
                    "tool_use" => {
                        let (name, args) = tool_in(str_of(b, "name")?, &b["input"]);
                        names.insert(str_of(b, "id")?.to_owned(), name.clone());
                        Some(json!({ "type": "toolCall", "id": b["id"], "name": name, "arguments": args }))
                    }
                    _ => None,
                }).collect();
                if blocks.is_empty() { continue; }
                let calls = blocks.iter().any(|b| b["type"] == "toolCall");
                // One reply is several lines, a block each.
                let id = str_of(&l["message"], "id").unwrap_or(&uuid).to_owned();
                if open_id == id {
                    if let Some(m) = messages.iter_mut().rev().find(|m| m.message["role"] == "assistant") {
                        m.message["content"].as_array_mut().unwrap().extend(blocks);
                        if calls { m.message["stopReason"] = json!("toolUse"); }
                        continue;
                    }
                }
                open_id = id;
                messages.push(Past { uuid, message: json!({ "role": "assistant", "content": blocks, "api": "anthropic-messages", "provider": super::PROVIDER,
                    "model": model, "usage": usage(), "stopReason": if calls { "toolUse" } else { "stop" }, "timestamp": at }) });
            }
            _ => {}
        }
    }
    // A call whose result never came (a stop, a crash): models refuse a history with one.
    for (id, _) in names {
        for m in messages.iter_mut().filter(|m| m.message["role"] == "assistant") {
            m.message["content"].as_array_mut().unwrap().retain(|b| b["id"] != id.as_str());
        }
    }
    messages.retain(|m| m.message["role"] != "assistant" || !m.message["content"].as_array().unwrap().is_empty());
    let leaf = last.and_then(|i| str_of(&lines[i], "uuid")).map(str::to_owned);
    History { messages, summary, leaf }
}

fn usage() -> Value {
    json!({ "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0,
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 } })
}

/// The same conversation as a Pi session file.
pub fn session_file(h: &History, sid: &str, cwd: &str, now: &str) -> String {
    let mut out = vec![json!({ "type": "session", "version": 3, "id": sid, "timestamp": now, "cwd": cwd })];
    let (mut parent, mut n) = (Value::Null, 0);
    let mut add = |mut entry: Value| {
        n += 1;
        let id = format!("{n:08x}");
        (entry["id"], entry["parentId"], entry["timestamp"]) = (json!(id), parent.take(), json!(now));
        parent = json!(id);
        out.push(entry);
    };
    if let Some(s) = &h.summary {
        // The summary replaces all before it; what was kept follows as messages of their own.
        add(json!({ "type": "compaction", "summary": s, "firstKeptEntryId": "00000001", "tokensBefore": 0 }));
    }
    for m in &h.messages { add(json!({ "type": "message", "message": m.message })); }
    out.iter().map(|l| l.to_string() + "\n").collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tools_go_there_and_back() {
        for (name, input) in [
            ("bash", json!({ "command": "ls", "timeout": 5.0 })),
            ("read", json!({ "path": "/w/a.txt", "offset": 3 })),
            ("write", json!({ "path": "/w/a.txt", "content": "x" })),
            ("edit", json!({ "path": "/w/a.txt", "edits": [{ "oldText": "a", "newText": "b" }] })),
            ("edit", json!({ "path": "/w/a.txt", "edits": [{ "oldText": "a", "newText": "b" }, { "oldText": "c", "newText": "d" }] })),
            ("mcp__mac__shell", json!({ "command": "ls" })),
        ] {
            let (n, i) = tool_out(name, &input, "/w");
            assert_eq!(tool_in(&n, &i), (name.to_owned(), input));
        }
        assert_eq!(tool_out("read", &json!({ "path": "a.txt" }), "/w").1["file_path"], "/w/a.txt");
        assert_eq!(call_id("a:b/1"), "a_b_1");
    }

    fn line(kind: &str, uuid: &str, parent: Option<&str>, message: Value) -> String {
        json!({ "type": kind, "uuid": uuid, "parentUuid": parent, "isSidechain": false, "timestamp": "2026-12-25T10:00:00.000Z", "message": message }).to_string() + "\n"
    }

    #[test]
    fn reads_a_history_claude_wrote() {
        let text = line("user", "1", None, json!({ "role": "user", "content": "hi" }))
            + &line("assistant", "2", Some("1"), json!({ "id": "m1", "content": [{ "type": "thinking", "thinking": "h" }] }))
            + &line("assistant", "3", Some("2"), json!({ "id": "m1", "content": [{ "type": "text", "text": "Look." }] }))
            + &line("assistant", "4", Some("3"), json!({ "id": "m1", "content": [{ "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "ls" } }] }))
            + &line("user", "5", Some("4"), json!({ "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": "a.txt" }] }))
            // Another branch, and a call that never got its answer.
            + &line("user", "x", Some("1"), json!({ "content": "not this" }))
            + &line("assistant", "6", Some("5"), json!({ "id": "m2", "content": [{ "type": "tool_use", "id": "t2", "name": "Read", "input": { "file_path": "/a" } }] }));
        let h = history(&text, "own-x");
        let roles: Vec<_> = h.messages.iter().map(|m| m.message["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["user", "assistant", "toolResult"]);
        assert_eq!(h.messages[1].message["content"].as_array().unwrap().len(), 2);
        assert_eq!(h.messages[2].message["toolName"], "bash");
        assert_eq!(h.leaf.as_deref(), Some("6"));
    }

    #[test]
    fn a_compacted_history_keeps_what_pi_kept() {
        let text = line("user", "1", None, json!({ "content": "old" })) + &line("user", "2", Some("1"), json!({ "content": "kept" }))
            + &(json!({ "type": "system", "subtype": "compact_boundary", "uuid": "3", "parentUuid": null, "logicalParentUuid": "2", "piKeptFrom": "2" }).to_string() + "\n")
            + &(json!({ "type": "user", "uuid": "4", "parentUuid": "3", "isCompactSummary": true, "message": { "content": "so far" } }).to_string() + "\n")
            + &line("user", "5", Some("4"), json!({ "content": "new" }));
        let h = history(&text, "m");
        assert_eq!(h.summary.as_deref(), Some("so far"));
        assert_eq!(h.messages.iter().map(|m| m.message["content"][0]["text"].as_str().unwrap()).collect::<Vec<_>>(), ["kept", "new"]);
        let file = session_file(&h, "s", "/w", "2026-12-25T10:00:00.000Z");
        assert_eq!(file.lines().count(), 4);
        assert!(file.lines().nth(1).unwrap().contains("compaction"));
    }
}

//! Past conversations from Claude Code's own session files (~/.claude/projects/<dir>/<id>.jsonl).

use crate::util::home;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;

/// Claude names a project folder after its path: every character that is not a letter or a
/// digit becomes "-" (/workspace/app → -workspace-app). Session ids are unique, so any folder
/// holding the file will do when the path changed.
pub fn find(session_id: &str, cwd: Option<&str>) -> Option<PathBuf> {
    if session_id.is_empty() || session_id.contains('/') || session_id.contains("..") {
        return None;
    }
    let root = home().join(".claude").join("projects");
    if let Some(cwd) = cwd {
        let dir: String = cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
        let direct = root.join(dir).join(format!("{session_id}.jsonl"));
        if direct.exists() {
            return Some(direct);
        }
    }
    for entry in std::fs::read_dir(&root).ok()?.flatten() {
        let p = entry.path().join(format!("{session_id}.jsonl"));
        if p.exists() {
            return Some(p);
        }
    }
    None
}

/// The visible conversation, in batches small enough for one message each: real user and
/// assistant turns and local command output. Subagent chains, injected notes and the
/// post-compact summary stay out; tool screenshots are dropped (the model saw them).
pub fn read_batches(path: &PathBuf, batch_bytes: usize) -> std::io::Result<Vec<Vec<Value>>> {
    let file = std::fs::File::open(path)?;
    let mut batches: Vec<Vec<Value>> = vec![Vec::new()];
    let mut size = 0usize;
    for line in BufReader::new(file).lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let Ok(o) = serde_json::from_str::<Value>(&line) else { continue };
        let skip = ["isSidechain", "isMeta", "isCompactSummary", "isVisibleInTranscriptOnly"]
            .iter()
            .any(|k| o.get(*k).and_then(Value::as_bool).unwrap_or(false));
        if skip {
            continue;
        }
        let kind = o.get("type").and_then(Value::as_str).unwrap_or("");
        let ev = if kind == "system" && o.get("subtype").and_then(Value::as_str) == Some("local_command") {
            match o.get("content").and_then(Value::as_str) {
                Some(text) => json!({ "type": "local_command", "content": text, "timestamp": o.get("timestamp") }),
                None => continue,
            }
        } else if (kind == "user" || kind == "assistant") && o.get("message").is_some() {
            json!({ "type": kind, "message": drop_result_images(o["message"].clone()), "timestamp": o.get("timestamp") })
        } else {
            continue;
        };
        let n = ev.to_string().len();
        if size + n > batch_bytes && !batches.last().map(Vec::is_empty).unwrap_or(true) {
            batches.push(Vec::new());
            size = 0;
        }
        batches.last_mut().unwrap().push(ev);
        size += n;
    }
    Ok(batches)
}

/// Removes image parts from tool results: megabytes the app never shows.
pub fn drop_result_images(mut message: Value) -> Value {
    if let Some(content) = message.get_mut("content").and_then(Value::as_array_mut) {
        for block in content.iter_mut() {
            if block.get("type").and_then(Value::as_str) != Some("tool_result") {
                continue;
            }
            if let Some(parts) = block.get_mut("content").and_then(Value::as_array_mut) {
                parts.retain(|p| p.get("type").and_then(Value::as_str) != Some("image"));
            }
        }
    }
    message
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batches_keep_the_conversation_only() {
        let dir = std::env::temp_dir().join(format!("lizard-bot-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        let lines = [
            r#"{"type":"user","message":{"role":"user","content":"hi"},"timestamp":"t1"}"#,
            r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"reminder"}}"#,
            r#"{"type":"assistant","isSidechain":true,"message":{"content":[]}}"#,
            r#"{"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"yo"}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":[{"type":"text","text":"x"},{"type":"image","source":{}}]}]}}"#,
            r#"{"type":"queue-operation"}"#,
        ];
        std::fs::write(&path, lines.join("\n")).unwrap();
        let batches = read_batches(&path, 1_000_000).unwrap();
        assert_eq!(batches.len(), 1);
        let evs = &batches[0];
        assert_eq!(evs.len(), 3);
        assert_eq!(evs[2]["message"]["content"][0]["content"].as_array().unwrap().len(), 1);
        let small = read_batches(&path, 10).unwrap();
        assert_eq!(small.iter().map(Vec::len).sum::<usize>(), 3);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

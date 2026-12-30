//! What works in the background of a chat: claude's agents, and commands it left running or its
//! time limit moved there. claude says so only in `system` events (task_started, task_progress,
//! task_updated, task_notification); its session file gets a `<task-notification>` for each end.
//!
//!   chatTasks {id, sessionId, ids}          → chatTasks {id, live, jobs, ended}
//!   taskNews {id, sessionId, tasks}         → taskNews {id, now, cores, tasks}: what commands print and use (shells.rs)
//!   taskTranscript {id, sessionId, taskId}  → taskTranscript {id, taskId, events, cut}
//!   stopTask {id, sessionId, taskId}        → taskStopped {id, taskId, ok, error}, only when it could not

use crate::transcript;
use crate::util::{ms_of_iso, now_ms, str_of};
use serde_json::{json, Map, Value};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// The last steps of an agent an app gets, and how much of one result.
const MAX_EVENTS: usize = 400;
const MAX_TEXT: usize = 20_000;
/// The end of a command's output an app gets: so much of the file, so many lines, so long each.
const TAIL_BYTES: u64 = 48 * 1024;
const TAIL_LINES: usize = 200;
const TAIL_LINE: usize = 1_000;

/// The jobs that run now, oldest first.
#[derive(Default)]
pub struct Jobs(Vec<Value>);

impl Jobs {
    /// One `system` event of claude's.
    pub fn heard(&mut self, line: &Value) {
        let Some(id) = str_of(line, "task_id") else {
            // The whole list, after every start and end: what is not in it has ended.
            if let Some(now) = line.get("tasks").and_then(Value::as_array).filter(|_| str_of(line, "subtype") == Some("background_tasks_changed")) {
                self.0.retain(|j| j["foreground"] == true || now.iter().any(|t| t["task_id"] == j["task_id"]));
            }
            return;
        };
        let at = self.0.iter().position(|j| j["task_id"] == id);
        match (str_of(line, "subtype"), at) {
            // A command an agent runs for itself is a step of that agent, not a job of the chat.
            // Nor is claude's own upkeep (`skip_transcript`).
            (Some("task_started"), None) if line["owned_by_subagent"] != true && line["skip_transcript"] != true => {
                let mut job = json!({ "task_id": id, "start_time": now_ms(), "foreground": line["is_backgrounded"] == false });
                for key in ["tool_use_id", "task_type", "description", "subagent_type"] {
                    if let Some(v) = line.get(key) { job[key] = v.clone(); }
                }
                self.0.push(job);
            }
            (Some("task_progress"), Some(i)) => {
                self.0[i]["doing"] = line["description"].clone();
                self.0[i]["usage"] = line["usage"].clone();
            }
            (Some("task_updated"), Some(i)) => {
                if line.pointer("/patch/is_backgrounded") == Some(&json!(true)) { self.0[i]["foreground"] = json!(false); }
                if matches!(line.pointer("/patch/status").and_then(Value::as_str), Some("completed" | "failed" | "killed")) { self.0.remove(i); }
            }
            (Some("task_notification"), Some(i)) => { self.0.remove(i); }
            _ => {}
        }
    }

    /// For the apps: a command the reply waits for is a step of the reply, not a job, until its
    /// time limit moves it to the background.
    pub fn list(&self) -> Value {
        self.0.iter().filter(|j| !(j["foreground"] == true && j["task_type"] == "local_bash")).cloned().collect()
    }
}

/// How the named jobs ended last, from the chat's session file: by tool use or task id,
/// `{status, summary, at, usage}`. Run it off the daemon's thread: the file may be long.
pub fn ended(session: &Path, ids: &[String]) -> Value {
    let mut out = Map::new();
    let Ok(file) = std::fs::File::open(session) else { return Value::Object(out) };
    let mark = memchr::memmem::Finder::new("<task-notification>");
    let mut reader = BufReader::with_capacity(1 << 20, file);
    let mut line = Vec::new();
    while !ids.is_empty() && reader.read_until(b'\n', &mut line).is_ok_and(|n| n > 0) {
        if mark.find(&line).is_some() {
            if let Ok(o) = serde_json::from_slice::<Value>(&line) {
                for text in notes(&o) {
                    for note in text.split("<task-notification>").skip(1) {
                        let note = note.split("</task-notification>").next().unwrap_or("");
                        let Some(status) = tag(note, "status") else { continue };
                        // An agent's count is the last tag, after its report.
                        let usage = note.rsplit("<usage>").next().filter(|u| u.contains("</usage>")).unwrap_or("");
                        let count = |name| tag(usage, name).and_then(|n| n.parse::<u64>().ok());
                        let end = json!({ "status": status, "summary": tag(note, "summary"), "at": str_of(&o, "timestamp").and_then(ms_of_iso),
                            "usage": { "total_tokens": count("subagent_tokens"), "tool_uses": count("tool_uses") } });
                        for id in [tag(note, "tool-use-id"), tag(note, "task-id")].into_iter().flatten().filter(|id| ids.iter().any(|i| i == id)) {
                            out.insert(id.to_owned(), end.clone());
                        }
                    }
                }
            }
        }
        line.clear();
    }
    Value::Object(out)
}

/// The words claude itself wrote into a line: a prompt's text, or what it queued in the middle of
/// a turn. Never a tool's result or a reply, which may quote a notification.
fn notes(o: &Value) -> Vec<&str> {
    match str_of(o, "type") {
        Some("attachment") => o.pointer("/attachment/prompt").and_then(Value::as_str).into_iter().collect(),
        Some("user") => match o.pointer("/message/content") {
            Some(Value::Array(blocks)) => blocks.iter().filter(|b| b["type"] == "text").filter_map(|b| str_of(b, "text")).collect(),
            content => content.and_then(Value::as_str).into_iter().collect(),
        },
        _ => Vec::new(),
    }
    .into_iter().filter(|t| t.trim_start().starts_with("<task-notification>") || t.contains("\n<task-notification>")).collect()
}

fn tag<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let from = text.find(&format!("<{name}>"))? + name.len() + 2;
    let to = text[from..].find(&format!("</{name}>"))? + from;
    Some(text[from..to].trim())
}

/// An id that is one plain file name.
fn plain(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// An agent's own file, beside its chat's.
fn agent_file(session: &Path, task: &str) -> Option<PathBuf> {
    plain(task).then(|| session.with_extension("").join("subagents").join(format!("agent-{task}.jsonl")))
}

/// Where claude writes what a chat's background commands print: `<tmp>/claude-<uid>/<folder>/<session>/tasks`.
/// By the session alone: a chat that goes to another folder keeps the one it started with.
pub fn outputs(session: &str) -> Option<PathBuf> {
    let tmp = [std::env::var_os("CLAUDE_CODE_TMPDIR").map(PathBuf::from), Some("/tmp".into()), Some(std::env::temp_dir())];
    tmp.into_iter().flatten().find_map(|dir| outputs_under(&dir, session))
}

fn outputs_under(tmp: &Path, session: &str) -> Option<PathBuf> {
    if !plain(session) { return None; }
    let dirs = |at: &Path| std::fs::read_dir(at).into_iter().flatten().flatten().map(|e| e.path());
    dirs(tmp).filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("claude-")))
        .flat_map(|user| dirs(&user).collect::<Vec<_>>())
        .map(|folder| folder.join(session).join("tasks"))
        .find(|p| p.is_dir())
}

/// One command's output in there.
pub fn output_file(outputs: &Path, task: &str) -> Option<PathBuf> {
    plain(task).then(|| outputs.join(format!("{task}.output"))).filter(|p| p.is_file())
}

/// The end of a command's output: its lines as a terminal would leave them, whether there are more
/// before them, and when it last printed. None until it prints something.
pub fn tail(file: &Path) -> Option<(Vec<String>, bool, u64)> {
    let mut f = std::fs::File::open(file).ok()?;
    let meta = f.metadata().ok()?;
    let at = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
    let from = meta.len().saturating_sub(TAIL_BYTES);
    f.seek(SeekFrom::Start(from)).ok()?;
    let mut raw = Vec::new();
    f.take(TAIL_BYTES).read_to_end(&mut raw).ok()?;
    // Not from the middle of a line, unless it is all one line.
    let start = if from > 0 { raw.iter().position(|b| *b == b'\n').map_or(0, |i| i + 1) } else { 0 };
    let mut lines: Vec<String> = String::from_utf8_lossy(&raw[start..]).split('\n').map(printed).collect();
    let blank = |l: &String| l.trim().is_empty();
    while lines.last().is_some_and(blank) { lines.pop(); }
    // claude's own last word; the app has the status and the code.
    if lines.last().is_some_and(|l| l == "[killed]" || l.strip_prefix("[exited with code ").and_then(|c| c.strip_suffix(']')).is_some_and(|c| c.parse::<i32>().is_ok())) {
        lines.pop();
        while lines.last().is_some_and(blank) { lines.pop(); }
    }
    let more = lines.len().saturating_sub(TAIL_LINES);
    lines.drain(..more);
    (!lines.is_empty()).then_some((lines, from > 0 || more > 0, at))
}

/// One line without colors and cursor moves. Of a progress line, drawn over with \r, the last state.
fn printed(line: &str) -> String {
    let line = line.trim_end_matches('\r');
    let mut chars = line.rsplit('\r').next().unwrap_or("").chars().peekable();
    let (mut out, mut n) = (String::new(), 0);
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => match chars.next() {
                Some('[') => while chars.next().is_some_and(|c| !('@'..='~').contains(&c)) {},
                // A title or a link: up to BEL or ESC \.
                Some(']') => while let Some(c) = chars.next() {
                    if c == '\u{7}' { break; }
                    if c == '\u{1b}' { chars.next(); break; }
                },
                _ => {}
            },
            c if c.is_control() && c != '\t' => {}
            _ if n == TAIL_LINE => { out.push('…'); break; }
            c => { out.push(c); n += 1; }
        }
    }
    out
}

/// `taskTranscript`: what an agent wrote and ran, newest last, without its thinking and pictures.
pub fn agent_steps(session: &Path, task: &str) -> (Vec<Value>, bool) {
    let mut events = Vec::new();
    let Some(file) = agent_file(session, task).and_then(|p| std::fs::File::open(p).ok()) else { return (events, false) };
    for line in BufReader::new(file).split(b'\n').map_while(Result::ok) {
        let Ok(mut o) = serde_json::from_slice::<Value>(&line) else { continue };
        if !matches!(str_of(&o, "type"), Some("user" | "assistant")) || !o["message"].is_object() || o["isMeta"] == true { continue; }
        let mut message = transcript::drop_result_images(o["message"].take());
        for block in message.get_mut("content").and_then(Value::as_array_mut).into_iter().flatten() {
            shorten(block);
        }
        events.push(json!({ "type": o["type"], "message": message, "at": str_of(&o, "timestamp").and_then(ms_of_iso) }));
    }
    let cut = events.len() > MAX_EVENTS;
    if cut { events.drain(..events.len() - MAX_EVENTS); }
    (events, cut)
}

/// A long tool result or thinking weighs more than all an agent said.
fn shorten(block: &mut Value) {
    match str_of(block, "type") {
        Some("thinking" | "redacted_thinking") => *block = json!({ "type": "thinking" }),
        Some("tool_result") => match &mut block["content"] {
            Value::String(s) => clip(s),
            Value::Array(parts) => parts.iter_mut().for_each(|p| if let Some(Value::String(s)) = p.get_mut("text") { clip(s) }),
            _ => {}
        },
        _ => {}
    }
}

fn clip(s: &mut String) {
    if s.len() > MAX_TEXT {
        let mut at = MAX_TEXT;
        while !s.is_char_boundary(at) { at -= 1; }
        s.truncate(at);
        s.push_str("\n…");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sys(subtype: &str, more: Value) -> Value {
        let mut o = json!({ "type": "system", "subtype": subtype });
        o.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        o
    }

    fn ids(j: &Jobs) -> Vec<String> {
        j.0.iter().map(|j| j["task_id"].as_str().unwrap().to_owned()).collect()
    }

    // The events are claude 2.1.346's own, shortened.
    #[test]
    fn follows_jobs_from_start_to_end() {
        let mut j = Jobs::default();
        j.heard(&sys("task_started", json!({ "task_id": "a1", "tool_use_id": "t1", "description": "Count lines", "subagent_type": "general-purpose", "is_backgrounded": true, "task_type": "local_agent" })));
        j.heard(&sys("task_started", json!({ "task_id": "b1", "tool_use_id": "t2", "description": "Build", "is_backgrounded": true, "task_type": "local_bash" })));
        j.heard(&sys("task_started", json!({ "task_id": "b2", "owned_by_subagent": true, "tool_use_id": "t3", "task_type": "local_bash" })));
        j.heard(&sys("task_progress", json!({ "task_id": "a1", "description": "Reading a.txt", "usage": { "total_tokens": 10, "tool_uses": 1 } })));
        assert_eq!(ids(&j), ["a1", "b1"]);
        assert_eq!(j.0[0]["doing"], "Reading a.txt");
        assert_eq!(j.0[0]["usage"]["tool_uses"], 1);
        j.heard(&sys("task_updated", json!({ "task_id": "b1", "patch": { "status": "failed" } })));
        j.heard(&sys("task_notification", json!({ "task_id": "b1", "status": "failed" })));
        assert_eq!(ids(&j), ["a1"]);
        // An agent the reply waits for is not in claude's list of background jobs, and runs.
        j.heard(&sys("task_started", json!({ "task_id": "a2", "tool_use_id": "t4", "is_backgrounded": false, "task_type": "local_agent" })));
        j.heard(&sys("background_tasks_changed", json!({ "tasks": [] })));
        assert_eq!(ids(&j), ["a2"]);
        assert_eq!(j.list()[0]["task_id"], "a2");
        j.heard(&sys("task_notification", json!({ "task_id": "a2", "status": "completed" })));
        assert!(j.0.is_empty());
        // A command past its first seconds is a task already; past its limit it is a job.
        j.heard(&sys("task_started", json!({ "task_id": "b4", "tool_use_id": "t5", "is_backgrounded": false, "task_type": "local_bash" })));
        assert_eq!(j.list(), json!([]));
        j.heard(&sys("background_tasks_changed", json!({ "tasks": [{ "task_id": "b4" }] })));
        j.heard(&sys("task_updated", json!({ "task_id": "b4", "patch": { "is_backgrounded": true } })));
        assert_eq!(j.list()[0]["task_id"], "b4");
    }

    #[test]
    fn reads_the_end_of_what_a_command_printed() {
        let tmp = std::env::temp_dir().join(format!("lizard-bot-tail-{}", std::process::id()));
        let tasks = tmp.join("claude-0/-workspace/s-1/tasks");
        std::fs::create_dir_all(&tasks).unwrap();
        let read = |text: &str| { std::fs::write(tasks.join("b1.output"), text).unwrap(); tail(&output_file(&outputs_under(&tmp, "s-1").unwrap(), "b1").unwrap()).map(|(lines, more, _)| (lines, more)) };
        let some = |lines: &[&str]| Some((lines.iter().map(|l| (*l).to_owned()).collect::<Vec<_>>(), false));
        assert_eq!(read(""), None);
        assert_eq!(read("one\n\ntwo\n\n"), some(&["one", "", "two"]));
        assert_eq!(read("two\n\n[exited with code 144]\n"), some(&["two"]));
        assert_eq!(read("\n[killed]\n"), None);
        assert_eq!(read("[exited with code of conduct]"), some(&["[exited with code of conduct]"]));
        assert_eq!(read("\u{1b}[32m✓\u{1b}[0m ok\r\n 10%\r 50%\r100%\n\u{1b}]8;;http://a\u{1b}\\link\u{1b}]8;;\u{7}\u{8}"), some(&["✓ ok", "100%", "link"]));
        let (lines, more) = read(&(0..9000).map(|i| format!("line {i}\n")).collect::<String>()).unwrap();
        assert_eq!((lines.len(), lines[0].as_str(), lines[TAIL_LINES - 1].as_str(), more), (TAIL_LINES, "line 8800", "line 8999", true));
        let (lines, more) = read(&"x".repeat(TAIL_BYTES as usize * 2)).unwrap();
        assert_eq!((lines.len(), lines[0].chars().count(), more), (1, TAIL_LINE + 1, true));
        // Only a task of that chat, by plain names.
        assert_eq!(outputs_under(&tmp, "s-1"), Some(tasks.clone()));
        assert_eq!(outputs_under(&tmp, "s-2"), None);
        assert_eq!(outputs_under(&tmp, "../-workspace/s-1"), None);
        assert_eq!(output_file(&tasks, "b2"), None);
        assert_eq!(output_file(&tasks, "../tasks/b1"), None);
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn reads_how_jobs_ended_from_the_session_file() {
        let dir = std::env::temp_dir().join(format!("lizard-bot-jobs-{}", std::process::id()));
        let session = dir.join("s1.jsonl");
        std::fs::create_dir_all(dir.join("s1/subagents")).unwrap();
        let note = |tool: &str, task: &str, status: &str| format!("<task-notification>\n<task-id>{task}</task-id>\n<tool-use-id>{tool}</tool-use-id>\n<status>{status}</status>\n<summary>S {task}</summary>\n<result>It said <usage>.</result>\n<usage><subagent_tokens>1200</subagent_tokens><tool_uses>3</tool_uses></usage>\n</task-notification>");
        let lines = [
            json!({ "type": "attachment", "timestamp": "2026-12-25T13:04:57.735Z", "attachment": { "type": "queued_command", "prompt": note("t1", "a1", "completed") } }),
            json!({ "type": "user", "message": { "role": "user", "content": note("t2", "b1", "failed") } }),
            json!({ "type": "user", "message": { "role": "user", "content": "<task-notification>\n<task-id>a9</task-id>\n<status>stopped</status>\n</task-notification>" } }),
            // Quoted in a result and in a reply: no end of anything.
            json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "tool_result", "content": note("t3", "b3", "completed") }] } }),
            json!({ "type": "assistant", "message": { "role": "assistant", "content": [{ "type": "text", "text": note("t3", "b3", "completed") }] } }),
        ];
        std::fs::write(&session, lines.iter().map(|l| l.to_string() + "\n").collect::<String>()).unwrap();
        let got = ended(&session, &["t1", "t2", "t3", "a9"].map(str::to_owned));
        assert_eq!(got["t1"], json!({ "status": "completed", "summary": "S a1", "at": 1798203897735u64, "usage": { "total_tokens": 1200, "tool_uses": 3 } }));
        assert_eq!(got["t2"]["status"], "failed");
        assert_eq!(got["a9"]["status"], "stopped");
        assert_eq!(got.as_object().unwrap().len(), 3, "{got}");

        std::fs::write(dir.join("s1/subagents/agent-a1.jsonl"), [
            json!({ "type": "user", "isSidechain": true, "timestamp": "2026-12-25T13:04:57.735Z", "message": { "role": "user", "content": "Count the lines" } }),
            json!({ "type": "api-request", "message": { "role": "user", "content": "no" } }),
            json!({ "type": "assistant", "message": { "role": "assistant", "content": [{ "type": "thinking", "thinking": "hm", "signature": "s" }, { "type": "tool_use", "id": "x", "name": "Bash", "input": {} }] } }),
            json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "x", "content": "ü".repeat(MAX_TEXT) }] } }),
        ].iter().map(|l| l.to_string() + "\n").collect::<String>()).unwrap();
        let (steps, cut) = agent_steps(&session, "a1");
        assert_eq!((steps.len(), cut), (3, false));
        assert_eq!(steps[0]["at"], 1798203897735u64);
        assert_eq!(steps[1]["message"]["content"][0], json!({ "type": "thinking" }));
        assert!(steps[2]["message"]["content"][0]["content"].as_str().unwrap().len() < MAX_TEXT + 10);
        assert!(agent_steps(&session, "../s1").0.is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }
}

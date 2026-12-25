//! Which `claude` processes to have ready, and what they were started with (daemon.rs).
//!
//! A claude takes seconds to come up with a user's hooks, plugins and MCP servers, and answers
//! in milliseconds once it is up; idle, it holds 130 MB or more. So one is started when the
//! user is about to write, a spare waits for the next new chat, the chats in use come back
//! after a host restart, and the ones used least are ended when there are many.

use crate::util::{home, now_ms, read_json, str_of};
use serde_json::{json, Value};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Idle claudes kept, the spare not counted; with memory short, one.
const KEEP: usize = 6;
/// One used this lately is never ended.
const RECENT_MS: u64 = 60_000;
/// Chats used this lately come back after a host restart, at most this many.
const RESUME_MS: u64 = 30 * 60_000;
const RESUME: usize = 3;

/// A chat's model, effort and permission mode.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Spec {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mode: String,
}

impl Spec {
    /// "default" is claude's own default, as no model is.
    fn model(&self) -> Option<&str> {
        self.model.as_deref().filter(|m| *m != "default")
    }

    pub fn json(&self) -> Value {
        json!({ "model": self.model, "effort": self.effort, "permissionMode": self.mode })
    }

    pub fn from_json(v: &Value) -> Spec {
        let get = |k| str_of(v, k).map(str::to_owned);
        Spec { model: get("model"), effort: get("effort"), mode: get("permissionMode").unwrap_or_else(|| "default".into()) }
    }
}

/// The control requests that take a live claude from one spec to another, or None when only a
/// new process will do. `allow`: the tools the new mode allows without an ask.
/// - bypassPermissions must be asked for at the start, and a claude started with it keeps it
///   within reach, so any switch in or out is a new process;
/// - ultracode is a --settings file of its own;
/// - an effort can't be taken back to "none given".
pub fn changes(from: &Spec, to: &Spec, allow: &[String]) -> Option<Vec<Value>> {
    let bypass = |s: &Spec| s.mode == "bypassPermissions";
    // Another server, or back to Anthropic's: that is claude's environment.
    if from.model() != to.model() && (crate::own_models::is(from.model()) || crate::own_models::is(to.model())) { return None; }
    let ultra = |s: &Spec| s.effort.as_deref() == Some("ultracode");
    if from.mode != to.mode && (bypass(from) || bypass(to)) { return None; }
    if from.effort != to.effort && (ultra(from) || ultra(to) || to.effort.is_none()) { return None; }
    let mut out = Vec::new();
    if from.model() != to.model() {
        out.push(match to.model() {
            Some(m) => json!({ "subtype": "set_model", "model": m }),
            None => json!({ "subtype": "set_model" }),
        });
    }
    let mut settings = json!({});
    if from.effort != to.effort { settings["effortLevel"] = json!(to.effort); }
    if from.mode != to.mode { settings["permissions"] = json!({ "allow": allow }); }
    if settings != json!({}) { out.push(json!({ "subtype": "apply_flag_settings", "settings": settings })); }
    if from.mode != to.mode { out.push(json!({ "subtype": "set_permission_mode", "mode": crate::own_models::mode(to.model(), &to.mode) })); }
    Some(out)
}

/// The idle claudes to end, least used first. `idle`: each one's chat and when it was last used.
pub fn surplus(mut idle: Vec<(String, u64)>, now: u64, tight: bool) -> Vec<String> {
    idle.sort_by_key(|(_, at)| std::cmp::Reverse(*at));
    let mut out: Vec<String> = idle.into_iter().skip(if tight { 1 } else { KEEP })
        .filter(|(_, at)| now.saturating_sub(*at) > RECENT_MS).map(|(id, _)| id).collect();
    out.reverse();
    out
}

/// Less than an eighth of the memory is free (or 700 MB, on a small sandbox).
pub fn memory_tight() -> bool {
    std::fs::read_to_string("/proc/meminfo").is_ok_and(|t| tight(&t))
}

fn tight(meminfo: &str) -> bool {
    let kb = |name: &str| meminfo.lines().find_map(|l| l.strip_prefix(name)?.split_whitespace().next()?.parse::<u64>().ok());
    match (kb("MemAvailable:"), kb("MemTotal:")) {
        (Some(free), Some(all)) => free < (all / 8).max(700 * 1024),
        _ => false,
    }
}

// ---- what a claude read as it started -----------------------------------------------------

/// The sign-in a claude started with: the project's agent logins by value (Lizard writes that
/// file again on every connect), and when the CLI's own credentials last changed.
pub fn sign_in() -> u64 {
    let mut h = DefaultHasher::new();
    let home = home();
    crate::briefing::agent_env(&home).hash(&mut h);
    changed(&home.join(".claude/.credentials.json")).hash(&mut h);
    h.finish()
}

fn changed(path: &Path) -> Option<(std::time::SystemTime, u64)> {
    std::fs::metadata(path).ok().and_then(|m| Some((m.modified().ok()?, m.len())))
}

/// What a claude keeps from its start in a folder: instructions, settings, skills, MCP servers
/// and the git status it shows the model. One that has had no prompt yet is started again when
/// this changes, so a chat never begins with an older state than a fresh claude would.
/// Runs git and reads files: not on the daemon's loop.
pub fn folder_stamp(cwd: &Path) -> u64 {
    let mut h = DefaultHasher::new();
    let home = home();
    for name in ["CLAUDE.md", "settings.json", "settings.local.json", "skills", "agents", "commands", "rules", "plugins/installed_plugins.json"] {
        changed(&home.join(".claude").join(name)).hash(&mut h);
    }
    for dir in cwd.ancestors() {
        for name in ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".claude/CLAUDE.md"] {
            changed(&dir.join(name)).hash(&mut h);
        }
    }
    for name in ["settings.json", "settings.local.json", "skills", "agents", "commands", "rules"] {
        changed(&cwd.join(".claude").join(name)).hash(&mut h);
    }
    changed(&cwd.join(".mcp.json")).hash(&mut h);
    // claude rewrites this file all the time; only its servers count.
    let own = read_json(&home.join(".claude.json"));
    own.get("mcpServers").map(Value::to_string).hash(&mut h);
    if let Some(p) = own.get("projects").and_then(|p| p.get(cwd.to_string_lossy().as_ref())) {
        for key in ["mcpServers", "enabledMcpjsonServers", "disabledMcpjsonServers", "disabledMcpServers"] {
            p.get(key).map(Value::to_string).hash(&mut h);
        }
    }
    for args in [&["status", "--porcelain=v1", "--branch"][..], &["rev-parse", "HEAD"][..]] {
        git(cwd, args).hash(&mut h);
    }
    h.finish().max(1) // 0: not known yet
}

/// git's answer, or None when it takes too long (a huge or remote folder).
fn git(cwd: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let out = std::process::Command::new("timeout").arg("2").arg("git").arg("--no-optional-locks").args(args).current_dir(cwd)
        .stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).output().ok()?;
    out.status.success().then_some(out.stdout)
}

// ---- across a host restart (live.json) ------------------------------------------------------

/// When a process started, in the kernel's ticks: with its pid, this names one process.
pub fn born(pid: u32) -> Option<u64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // The name (in brackets) may hold spaces; the start time is the 20th field after it.
    stat.rsplit_once(')')?.1.split_whitespace().nth(19)?.parse().ok()
}

/// The claudes of a host that ended may still be going, one of them perhaps in a turn. Waits
/// for this one to end by itself (its stdin has closed), then ends it: a conversation has one writer.
pub fn end_orphan(chat: &Value, wait: Duration) {
    let Some(pid) = chat.get("pid").and_then(Value::as_u64).and_then(|p| u32::try_from(p).ok()).filter(|p| *p > 1) else { return };
    let ours = || born(pid).is_some() && born(pid) == chat.get("born").and_then(Value::as_u64);
    let until = std::time::Instant::now() + wait;
    while ours() {
        if std::time::Instant::now() >= until {
            unsafe { libc::kill(pid as i32, libc::SIGKILL); }
        }
        std::thread::sleep(Duration::from_millis(20));
        if std::time::Instant::now() > until + Duration::from_secs(2) { return; }
    }
}

/// The chats to bring back, last used first.
pub fn in_use(live: &Value) -> Vec<Value> {
    let now = now_ms();
    let used = |c: &Value| c.get("usedAt").and_then(Value::as_u64).unwrap_or(0);
    let mut list: Vec<Value> = live.get("chats").and_then(Value::as_array).cloned().unwrap_or_default();
    list.retain(|c| now.saturating_sub(used(c)) < RESUME_MS && ["id", "cwd", "sessionId"].iter().all(|k| str_of(c, k).is_some_and(|v| !v.is_empty())));
    list.sort_by_key(|c| std::cmp::Reverse(used(c)));
    list.truncate(RESUME);
    list
}

pub fn live_path(state: &Path) -> PathBuf {
    state.join("live.json")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(model: &str, effort: &str, mode: &str) -> Spec {
        let some = |s: &str| (!s.is_empty()).then(|| s.to_owned());
        Spec { model: some(model), effort: some(effort), mode: mode.into() }
    }

    #[test]
    fn a_live_claude_takes_new_settings() {
        let a = spec("opus", "high", "default");
        assert_eq!(changes(&a, &a, &[]), Some(vec![]));
        assert_eq!(changes(&spec("", "high", "default"), &spec("default", "high", "default"), &[]), Some(vec![]));
        assert_eq!(changes(&a, &spec("default", "high", "default"), &[]).unwrap(), vec![json!({ "subtype": "set_model" })]);
        // Every mode switch sends the whole list of allowed tools, so none outlives its mode.
        assert_eq!(changes(&a, &spec("sonnet", "low", "auto"), &["Read".into()]).unwrap(), vec![
            json!({ "subtype": "set_model", "model": "sonnet" }),
            json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": "low", "permissions": { "allow": ["Read"] } } }),
            json!({ "subtype": "set_permission_mode", "mode": "auto" }),
        ]);
        assert_eq!(changes(&spec("opus", "high", "auto"), &a, &[]).unwrap()[0]["settings"]["permissions"]["allow"], json!([]));
    }

    #[test]
    fn some_settings_need_a_new_claude() {
        let a = spec("opus", "high", "default");
        for b in [spec("opus", "high", "bypassPermissions"), spec("opus", "ultracode", "default"), spec("opus", "", "default")] {
            assert_eq!(changes(&a, &b, &[]), None, "{b:?}");
        }
        assert_eq!(changes(&spec("opus", "high", "bypassPermissions"), &spec("opus", "high", "plan"), &[]), None);
        // Another model on a claude that bypasses is no change of its mode.
        let by = spec("opus", "high", "bypassPermissions");
        assert_eq!(changes(&by, &Spec { model: Some("sonnet".into()), ..by.clone() }, &[]).unwrap().len(), 1);
    }

    #[test]
    fn the_least_used_go_first_and_the_recent_stay() {
        let now = 10_000_000;
        let idle: Vec<(String, u64)> = (0..9).map(|i| (format!("c{i}"), now - 100_000 - i * 1000)).collect();
        assert_eq!(surplus(idle.clone(), now, false), ["c8", "c7", "c6"]);
        assert_eq!(surplus(idle.clone(), now, true).len(), 8);
        assert!(surplus(idle[..6].to_vec(), now, false).is_empty());
        let recent: Vec<(String, u64)> = (0..9).map(|i| (format!("c{i}"), now - i * 1000)).collect();
        assert!(surplus(recent, now, true).is_empty());
    }

    #[test]
    fn memory() {
        assert!(tight("MemTotal: 16000000 kB\nMemFree: 1 kB\nMemAvailable: 1900000 kB\n"));
        assert!(!tight("MemTotal: 16000000 kB\nMemAvailable: 2100000 kB\n"));
        assert!(tight("MemTotal: 4000000 kB\nMemAvailable: 600000 kB\n"));
        assert!(!tight("nothing"));
    }

    #[test]
    fn the_folder_stamp_follows_what_claude_reads() {
        let dir = std::env::temp_dir().join(format!("lb-stamp-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = folder_stamp(&dir);
        assert_eq!(first, folder_stamp(&dir));
        std::fs::write(dir.join("CLAUDE.md"), "rule").unwrap();
        let second = folder_stamp(&dir);
        assert_ne!(first, second);
        let git = |args: &[&str]| assert!(std::process::Command::new("git").args(["-c", "user.name=a", "-c", "user.email=a@a"]).args(args).current_dir(&dir).output().unwrap().status.success());
        git(&["init", "-q"]);
        git(&["commit", "-q", "--allow-empty", "-m", "one"]);
        let third = folder_stamp(&dir);
        assert_ne!(second, third);
        std::fs::write(dir.join("new.txt"), "x").unwrap();
        assert_ne!(third, folder_stamp(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_orphan_ends_and_a_stranger_stays() {
        let mut child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let pid = child.id();
        end_orphan(&json!({ "pid": pid, "born": born(pid).unwrap() + 1 }), Duration::ZERO);
        assert!(child.try_wait().unwrap().is_none(), "another process with that pid is left alone");
        let reaper = std::thread::spawn(move || child.wait());
        end_orphan(&json!({ "pid": pid, "born": born(pid) }), Duration::ZERO);
        assert!(!reaper.join().unwrap().unwrap().success());
    }

    #[test]
    fn chats_in_use_come_back() {
        let now = now_ms();
        let chat = |id: &str, ago: u64| json!({ "id": id, "cwd": "/w", "sessionId": format!("s-{id}"), "usedAt": now - ago * 60_000 });
        let live = json!({ "chats": [chat("old", 45), chat("a", 9), chat("b", 1), chat("c", 5), chat("d", 7), json!({ "id": "x", "usedAt": now })] });
        let ids: Vec<Value> = in_use(&live).iter().map(|c| c["id"].clone()).collect();
        assert_eq!(ids, ["b", "c", "d"]);
        assert!(in_use(&Value::Null).is_empty());
    }
}

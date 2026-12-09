//! The composer's bash mode (`!` commands): a one-off shell command in the chat's folder, its
//! stdout and stderr streamed back to the panel. It never touches claude or the model.
//!
//!   bashExec {id, execId, command, cwd} → bashStart {id, execId, pid}, bashOut {id, execId,
//!   stream, chunk}…, bashExit {id, execId, code, signal} (or {id, execId, code, error})
//!   bashKill {id, execId}               → the run ends with bashExit, signal "SIGTERM"
//!
//! Port of claude-host.mjs (bashExec, bashKill, killBashForSession). Each run is `$SHELL -c` in
//! its own process group, so one group signal stops a whole `npm run … → node` tree.

#![allow(dead_code)]

use crate::util::{home, now_ms, string_of};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::mpsc::UnboundedSender;

/// The panel's limit for one bashOut chunk, in JavaScript string length (UTF-16 units).
pub const CHUNK: usize = 60_000;

/// Time a stopped run gets to exit on SIGTERM before SIGKILL.
const GRACE: Duration = Duration::from_millis(700);

/// Live `!` runs, owned by the daemon's loop. Frames go to the sender given to `new`.
pub struct BashRuns {
    out: UnboundedSender<Value>,
    runs: HashMap<u64, Run>,
    next: u64,
    last_activity: Arc<AtomicU64>,
}

struct Run {
    chat: String,
    /// The panel's execId, as a map key (see `exec_key`).
    key: String,
    /// The shell's pid, which is also its process group.
    pgid: i32,
    /// Set once the shell exited and every holder of its pipes closed them.
    done: Arc<AtomicBool>,
}

impl BashRuns {
    pub fn new(out: UnboundedSender<Value>) -> Self {
        BashRuns { out, runs: HashMap::new(), next: 1, last_activity: Arc::new(AtomicU64::new(0)) }
    }

    /// `bashExec`: starts `command` in `cwd` (home when empty) for chat `id`.
    pub fn exec(&mut self, id: &str, msg: &Value) {
        self.prune();
        let exec_id = msg.get("execId");
        let command = msg.get("command").and_then(Value::as_str).unwrap_or("");
        if !exec_id.is_some_and(truthy) || command.trim().is_empty() {
            self.send(frame("bashExit", id, exec_id, json!({ "code": 1, "error": "empty command" })));
            return;
        }
        let exec_id = exec_id.cloned().unwrap_or(Value::Null);
        let cwd = string_of(msg, "cwd").unwrap_or_else(|| home().to_string_lossy().into_owned());
        if !Path::new(&cwd).exists() {
            self.send(frame("bashExit", id, Some(&exec_id), json!({ "code": 1, "error": format!("folder not found: {cwd}") })));
            return;
        }
        let mut cmd = Command::new(shell());
        cmd.arg("-c").arg(command).current_dir(&cwd).envs(child_env())
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())
            // Its own group, so bashKill takes the whole tree with one signal.
            .process_group(0);
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                self.send(frame("bashExit", id, Some(&exec_id), json!({ "code": 127, "error": e.to_string() })));
                return;
            }
        };
        let pid = child.id().unwrap_or(0);
        let done = Arc::new(AtomicBool::new(false));
        self.runs.insert(self.next, Run { chat: id.to_owned(), key: exec_key(&exec_id), pgid: pid as i32, done: done.clone() });
        self.next += 1;
        self.last_activity.store(now_ms(), Ordering::Relaxed);
        self.send(frame("bashStart", id, Some(&exec_id), json!({ "pid": pid })));

        let (out, last, chat) = (self.out.clone(), self.last_activity.clone(), id.to_owned());
        let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
        tokio::spawn(async move {
            let so = pump(stdout, "stdout", &out, &chat, &exec_id);
            let se = pump(stderr, "stderr", &out, &chat, &exec_id);
            // Like Node's "close": the exit is reported after the output, once the pipes close.
            let (status, _, _) = tokio::join!(child.wait(), so, se);
            done.store(true, Ordering::Relaxed);
            last.store(now_ms(), Ordering::Relaxed);
            let tail = match status {
                Ok(s) => {
                    use std::os::unix::process::ExitStatusExt;
                    json!({ "code": s.code(), "signal": s.signal().map(signal_name) })
                }
                Err(e) => json!({ "code": 127, "error": e.to_string() }),
            };
            let _ = out.send(frame("bashExit", &chat, Some(&exec_id), tail));
        });
    }

    /// `bashKill`: stops the run with this execId; its bashExit follows.
    pub fn kill(&mut self, msg: &Value) {
        let Some(key) = msg.get("execId").map(exec_key) else { return };
        self.prune();
        for run in self.runs.values().filter(|r| r.key == key) {
            stop(run);
        }
    }

    /// Stops every run of a chat that is stopped or closed.
    pub fn kill_chat(&mut self, id: &str) {
        self.prune();
        for run in self.runs.values().filter(|r| r.chat == id) {
            stop(run);
        }
    }

    /// Stops every run, for a host that shuts down.
    pub fn kill_all(&mut self) {
        self.prune();
        for run in self.runs.values() {
            stop(run);
        }
    }

    /// Runs still going; the idle pause waits for them.
    pub fn live(&self) -> usize {
        self.runs.values().filter(|r| !r.done.load(Ordering::Relaxed)).count()
    }

    /// When a run last started or ended (ms), so the idle time counts from there.
    pub fn last_activity(&self) -> u64 {
        self.last_activity.load(Ordering::Relaxed)
    }

    fn prune(&mut self) {
        self.runs.retain(|_, r| !r.done.load(Ordering::Relaxed));
    }

    fn send(&self, msg: Value) {
        let _ = self.out.send(msg);
    }
}

/// SIGTERM to the group, then SIGKILL for whatever ignores it.
fn stop(run: &Run) {
    if run.done.load(Ordering::Relaxed) {
        return;
    }
    signal_group(run.pgid, libc::SIGTERM);
    let (pgid, done) = (run.pgid, run.done.clone());
    tokio::spawn(async move {
        tokio::time::sleep(GRACE).await;
        if !done.load(Ordering::Relaxed) {
            signal_group(pgid, libc::SIGKILL);
        }
    });
}

fn signal_group(pgid: i32, sig: i32) {
    // kill(-1) would reach every process, and group 1 is init's.
    if pgid <= 1 {
        return;
    }
    // SAFETY: plain kill(2) calls; a stale group only gives ESRCH.
    unsafe {
        if libc::kill(-pgid, sig) != 0 {
            libc::kill(pgid, sig);
        }
    }
}

/// Streams one pipe as bashOut frames. A character split between two reads waits for the next.
async fn pump(pipe: Option<impl AsyncRead + Unpin>, stream: &str, out: &UnboundedSender<Value>, id: &str, exec_id: &Value) {
    let Some(mut pipe) = pipe else { return };
    let mut buf = vec![0u8; 64 * 1024];
    let mut held: Vec<u8> = Vec::new();
    loop {
        let n = match pipe.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        held.extend_from_slice(&buf[..n]);
        let keep = incomplete_tail(&held);
        let text = String::from_utf8_lossy(&held[..held.len() - keep]).into_owned();
        held.drain(..held.len() - keep);
        send_text(out, id, exec_id, stream, &text);
    }
    if !held.is_empty() {
        send_text(out, id, exec_id, stream, &String::from_utf8_lossy(&held));
    }
}

fn send_text(out: &UnboundedSender<Value>, id: &str, exec_id: &Value, stream: &str, text: &str) {
    for chunk in chunks(text, CHUNK) {
        let _ = out.send(frame("bashOut", id, Some(exec_id), json!({ "stream": stream, "chunk": chunk })));
    }
}

/// Splits text into pieces of at most `max` UTF-16 units (the panel's string length), never
/// inside a character.
pub fn chunks(s: &str, max: usize) -> Vec<&str> {
    let mut out = Vec::new();
    let (mut start, mut units) = (0, 0);
    for (i, c) in s.char_indices() {
        let w = c.len_utf16();
        if units + w > max {
            out.push(&s[start..i]);
            start = i;
            units = 0;
        }
        units += w;
    }
    if start < s.len() {
        out.push(&s[start..]);
    }
    out
}

/// How many bytes at the end begin a UTF-8 character that the next read will finish.
fn incomplete_tail(b: &[u8]) -> usize {
    for back in 1..=b.len().min(3) {
        let c = b[b.len() - back];
        if c & 0xC0 == 0x80 {
            continue; // a continuation byte: look further back for the lead
        }
        let need = match c {
            0xF0..=0xF7 => 4,
            0xE0..=0xEF => 3,
            0xC0..=0xDF => 2,
            _ => 1,
        };
        return if need > back { back } else { 0 };
    }
    0
}

/// A frame like Node's: execId is left out when the request had none.
fn frame(kind: &str, id: &str, exec_id: Option<&Value>, rest: Value) -> Value {
    let mut m = Map::new();
    m.insert("type".into(), json!(kind));
    m.insert("id".into(), json!(id));
    if let Some(e) = exec_id {
        m.insert("execId".into(), e.clone());
    }
    if let Value::Object(rest) = rest {
        m.extend(rest);
    }
    Value::Object(m)
}

fn exec_key(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// JavaScript truthiness, for checks ported from `!value`.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// The user's shell; zsh (Node's default) is not on the sandbox, so bash, then sh.
fn shell() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|s| !s.is_empty() && Path::new(s).is_file())
        .or_else(|| ["/bin/bash", "/bin/sh"].into_iter().find(|p| Path::new(p).is_file()).map(String::from))
        .unwrap_or_else(|| "/bin/sh".into())
}

/// The host's environment plus what a terminal has: usual bin folders on PATH, HOME, TERM,
/// SHELL, and IS_SANDBOX like the daemon's claude, so `! claude …` behaves the same.
fn child_env() -> Vec<(String, String)> {
    let h = home().to_string_lossy().into_owned();
    let mut path: Vec<String> = std::env::var("PATH").unwrap_or_default().split(':').filter(|p| !p.is_empty()).map(String::from).collect();
    for extra in ["/usr/local/bin".to_owned(), "/usr/bin".into(), "/bin".into(), format!("{h}/.local/bin")] {
        if !path.contains(&extra) {
            path.push(extra);
        }
    }
    let mut env = vec![("PATH".to_owned(), path.join(":")), ("IS_SANDBOX".to_owned(), "1".to_owned())];
    let defaults = [("HOME", h), ("TERM", "xterm-256color".to_owned()), ("SHELL", shell())];
    for (k, v) in defaults {
        if std::env::var_os(k).is_none_or(|x| x.is_empty()) {
            env.push((k.to_owned(), v));
        }
    }
    env
}

/// Node's names for the signal that ended a run.
fn signal_name(sig: i32) -> String {
    const NAMES: &[(i32, &str)] = &[
        (libc::SIGHUP, "SIGHUP"), (libc::SIGINT, "SIGINT"), (libc::SIGQUIT, "SIGQUIT"), (libc::SIGILL, "SIGILL"),
        (libc::SIGTRAP, "SIGTRAP"), (libc::SIGABRT, "SIGABRT"), (libc::SIGBUS, "SIGBUS"), (libc::SIGFPE, "SIGFPE"),
        (libc::SIGKILL, "SIGKILL"), (libc::SIGUSR1, "SIGUSR1"), (libc::SIGSEGV, "SIGSEGV"), (libc::SIGUSR2, "SIGUSR2"),
        (libc::SIGPIPE, "SIGPIPE"), (libc::SIGALRM, "SIGALRM"), (libc::SIGTERM, "SIGTERM"), (libc::SIGCHLD, "SIGCHLD"),
        (libc::SIGCONT, "SIGCONT"), (libc::SIGSTOP, "SIGSTOP"), (libc::SIGTSTP, "SIGTSTP"), (libc::SIGTTIN, "SIGTTIN"),
        (libc::SIGTTOU, "SIGTTOU"), (libc::SIGURG, "SIGURG"), (libc::SIGXCPU, "SIGXCPU"), (libc::SIGXFSZ, "SIGXFSZ"),
        (libc::SIGVTALRM, "SIGVTALRM"), (libc::SIGPROF, "SIGPROF"), (libc::SIGWINCH, "SIGWINCH"), (libc::SIGIO, "SIGIO"),
        (libc::SIGSYS, "SIGSYS"),
    ];
    NAMES.iter().find(|(n, _)| *n == sig).map(|(_, s)| (*s).to_owned()).unwrap_or_else(|| format!("SIG{sig}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

    const WAIT: Duration = Duration::from_secs(10);

    fn runs() -> (BashRuns, UnboundedReceiver<Value>) {
        let (tx, rx) = unbounded_channel();
        (BashRuns::new(tx), rx)
    }

    fn exec(b: &mut BashRuns, chat: &str, exec_id: &str, command: &str) {
        b.exec(chat, &json!({ "type": "bashExec", "id": chat, "execId": exec_id, "command": command, "cwd": "/tmp" }));
    }

    async fn next(rx: &mut UnboundedReceiver<Value>) -> Value {
        tokio::time::timeout(WAIT, rx.recv()).await.expect("a frame in time").expect("channel open")
    }

    /// Frames up to and including this execId's bashExit.
    async fn until_exit(rx: &mut UnboundedReceiver<Value>, exec_id: &str) -> Vec<Value> {
        let mut got = Vec::new();
        loop {
            let f = next(rx).await;
            let end = f["type"] == "bashExit" && f["execId"] == exec_id;
            got.push(f);
            if end {
                return got;
            }
        }
    }

    fn output(frames: &[Value], stream: &str) -> String {
        frames.iter().filter(|f| f["type"] == "bashOut" && f["stream"] == stream).map(|f| f["chunk"].as_str().unwrap()).collect()
    }

    fn gone(pid: u32) -> bool {
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Err(_) => true,
            Ok(s) => s.rsplit_once(')').map(|(_, rest)| rest.trim_start().starts_with('Z')).unwrap_or(true),
        }
    }

    #[tokio::test]
    async fn streams_stdout_and_stderr() {
        let (mut b, mut rx) = runs();
        exec(&mut b, "c1", "e1", "echo out; echo err >&2; echo more");
        let start = next(&mut rx).await;
        assert_eq!(start["type"], "bashStart");
        assert_eq!(start["id"], "c1");
        assert_eq!(start["execId"], "e1");
        assert!(start["pid"].as_u64().unwrap() > 0);
        assert_eq!(b.live(), 1);
        let frames = until_exit(&mut rx, "e1").await;
        assert_eq!(output(&frames, "stdout"), "out\nmore\n");
        assert_eq!(output(&frames, "stderr"), "err\n");
        let exit = frames.last().unwrap();
        assert_eq!(exit, &json!({ "type": "bashExit", "id": "c1", "execId": "e1", "code": 0, "signal": null }));
        assert_eq!(b.live(), 0);
        assert!(b.last_activity() > 0);
    }

    #[tokio::test]
    async fn long_output_is_split_into_chunks() {
        let (mut b, mut rx) = runs();
        exec(&mut b, "c1", "big", "head -c 150000 /dev/zero | tr '\\0' a; printf 'é%.0s' $(seq 1 40000)");
        let frames = until_exit(&mut rx, "big").await;
        let pieces: Vec<&str> = frames.iter().filter(|f| f["type"] == "bashOut").map(|f| f["chunk"].as_str().unwrap()).collect();
        assert!(pieces.len() >= 4, "{} chunks", pieces.len());
        assert!(pieces.iter().all(|p| p.encode_utf16().count() <= CHUNK));
        let all = output(&frames, "stdout");
        assert_eq!(all, format!("{}{}", "a".repeat(150_000), "é".repeat(40_000)));
    }

    #[test]
    fn chunks_count_utf16_units() {
        let s = "a".repeat(150_000);
        assert_eq!(chunks(&s, CHUNK).iter().map(|c| c.len()).collect::<Vec<_>>(), vec![60_000, 60_000, 30_000]);
        // An emoji is two units in JavaScript and never cut in half.
        let e = "😀".repeat(30_001);
        let parts = chunks(&e, CHUNK);
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].encode_utf16().count(), 60_000);
        assert_eq!(parts[1], "😀");
        assert!(chunks("", CHUNK).is_empty());
    }

    #[test]
    fn split_characters_wait_for_the_next_read() {
        let e = "é".as_bytes(); // 2 bytes
        let smile = "😀".as_bytes(); // 4 bytes
        assert_eq!(incomplete_tail(b"abc"), 0);
        assert_eq!(incomplete_tail(&[b'a', e[0]]), 1);
        assert_eq!(incomplete_tail(e), 0);
        assert_eq!(incomplete_tail(&smile[..3]), 3);
        assert_eq!(incomplete_tail(smile), 0);
        assert_eq!(incomplete_tail(&[0xFF]), 0);
    }

    #[tokio::test]
    async fn exit_codes_and_signals() {
        let (mut b, mut rx) = runs();
        exec(&mut b, "c1", "three", "exit 3");
        let exit = until_exit(&mut rx, "three").await.pop().unwrap();
        assert_eq!(exit["code"], 3);
        assert_eq!(exit["signal"], Value::Null);
        exec(&mut b, "c1", "self", "kill -TERM $$");
        let exit = until_exit(&mut rx, "self").await.pop().unwrap();
        assert_eq!(exit["code"], Value::Null);
        assert_eq!(exit["signal"], "SIGTERM");
    }

    #[tokio::test]
    async fn bad_requests_end_at_once() {
        let (mut b, mut rx) = runs();
        b.exec("c1", &json!({ "execId": "e", "command": "   " }));
        assert_eq!(next(&mut rx).await, json!({ "type": "bashExit", "id": "c1", "execId": "e", "code": 1, "error": "empty command" }));
        b.exec("c1", &json!({ "command": "ls" }));
        assert_eq!(next(&mut rx).await, json!({ "type": "bashExit", "id": "c1", "code": 1, "error": "empty command" }));
        b.exec("c1", &json!({ "execId": "e2", "command": "ls", "cwd": "/no/such/folder" }));
        assert_eq!(next(&mut rx).await["error"], "folder not found: /no/such/folder");
        assert_eq!(b.live(), 0);
    }

    #[tokio::test]
    async fn bash_kill_stops_the_command_and_its_children() {
        let (mut b, mut rx) = runs();
        exec(&mut b, "c1", "k", "sleep 300 & echo $!; sleep 300");
        next(&mut rx).await; // bashStart
        let first = next(&mut rx).await;
        let child: u32 = first["chunk"].as_str().unwrap().trim().parse().unwrap();
        assert!(!gone(child));
        b.kill(&json!({ "type": "bashKill", "id": "c1", "execId": "other" }));
        assert_eq!(b.live(), 1);
        b.kill(&json!({ "type": "bashKill", "id": "c1", "execId": "k" }));
        let exit = until_exit(&mut rx, "k").await.pop().unwrap();
        assert_eq!(exit["signal"], "SIGTERM");
        assert_eq!(exit["code"], Value::Null);
        let t = std::time::Instant::now();
        while !gone(child) && t.elapsed() < WAIT {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(gone(child), "background child {child} still runs");
        assert_eq!(b.live(), 0);
    }

    #[tokio::test]
    async fn sigterm_is_followed_by_sigkill() {
        let (mut b, mut rx) = runs();
        exec(&mut b, "c1", "stubborn", "trap '' TERM; echo ready; while :; do sleep 0.05; done");
        next(&mut rx).await; // bashStart
        assert_eq!(next(&mut rx).await["chunk"], "ready\n");
        b.kill(&json!({ "execId": "stubborn" }));
        let exit = until_exit(&mut rx, "stubborn").await.pop().unwrap();
        assert_eq!(exit["signal"], "SIGKILL");
    }

    #[tokio::test]
    async fn closing_a_chat_stops_only_its_runs() {
        let (mut b, mut rx) = runs();
        exec(&mut b, "a", "a1", "sleep 300");
        exec(&mut b, "a", "a2", "sleep 300");
        exec(&mut b, "b", "b1", "sleep 300");
        for _ in 0..3 {
            assert_eq!(next(&mut rx).await["type"], "bashStart");
        }
        assert_eq!(b.live(), 3);
        b.kill_chat("a");
        let mut ended = Vec::new();
        for _ in 0..2 {
            let f = next(&mut rx).await;
            assert_eq!(f["type"], "bashExit");
            assert_eq!(f["signal"], "SIGTERM");
            ended.push(f["execId"].as_str().unwrap().to_owned());
        }
        ended.sort();
        assert_eq!(ended, ["a1", "a2"]);
        assert_eq!(b.live(), 1);
        b.kill_all();
        let f = next(&mut rx).await;
        assert_eq!((f["type"].as_str(), f["execId"].as_str()), (Some("bashExit"), Some("b1")));
        assert_eq!(b.live(), 0);
    }
}

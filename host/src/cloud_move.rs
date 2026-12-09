//! A chat moved in from the user's computer, as cloud-bridge.mjs takes it. The helper there
//! packs the chat's folder and saved session into one .tar.gz; the panel sends it in parts
//! (`cloudUploadStart`, then `cloudUploadPart`) into a temp file, and `cloudMoveIn` unpacks it:
//! the folder becomes /workspace/<name> (<name>-2, … when taken), and the session goes where
//! the agent looks for it with its working folder rewritten to the new place, so the chat
//! resumes here.

use crate::cloud_files::{code_text, dashes, decode_b64, free_name, fs_space, last_lines, private_dir, reply, root, write_file, WORKSPACE};
use crate::log;
use crate::util::{home, read_json, str_of};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

/// The biggest packed chat: 5 GB of files, which footage hardly shrinks.
const UPLOAD_MAX: u64 = 6 * 1024 * 1024 * 1024;
/// An upload with no new part for this long was abandoned.
const UPLOAD_KEEP: Duration = Duration::from_secs(3600);
/// Disk kept free on top of the archive and what it unpacks to.
const SPARE: f64 = 256.0 * 1024.0 * 1024.0;

/// Where a move puts things. `from_env` for the daemon; tests give their own.
#[derive(Clone, Debug)]
pub struct Places {
    /// The real /workspace.
    pub root: PathBuf,
    /// The home whose .claude/projects holds Claude Code's sessions.
    pub home: PathBuf,
    /// Codex's home: $CODEX_HOME, else ~/.codex.
    pub codex_home: PathBuf,
}

impl Places {
    pub fn from_env() -> Places {
        let home = home();
        let codex_home = std::env::var_os("CODEX_HOME").filter(|c| !c.is_empty()).map(PathBuf::from).unwrap_or_else(|| home.join(".codex"));
        Places { root: root(), home, codex_home }
    }
}

struct Upload {
    path: PathBuf,
    file: std::fs::File,
    size: u64,
    received: u64,
    touched: Instant,
}

/// The uploads in progress. The daemon's loop owns it and calls it for each message; parts are
/// written there as they come (a blocking write of one part, as Node does).
pub struct Uploads {
    dir: PathBuf,
    places: Places,
    live: HashMap<String, Upload>,
}

impl Uploads {
    /// `dir` is a folder of the uploads' own (`<id>.tar.gz`, unpacked in `<id>.tar.gz.d`); it
    /// is emptied here, since what is left there was cut off by a restart. Keep it on the
    /// /workspace disk (the state folder's `incoming`), so the folder moves in with a rename.
    pub fn new(dir: PathBuf) -> Uploads {
        Uploads::with_places(dir, Places::from_env())
    }

    fn with_places(dir: PathBuf, places: Places) -> Uploads {
        let _ = std::fs::remove_dir_all(&dir);
        if let Err(e) = private_dir(&dir) {
            log!("uploads folder {}: {e}", dir.display());
        }
        Uploads { dir, places, live: HashMap::new() }
    }

    /// `cloudUploadStart {reqId, size, bytes}` → `cloudDone {reqId, ok, uploadId|error}`. `size`
    /// is the archive's, `bytes` what it unpacks to: both must fit on the disk.
    pub fn start(&mut self, msg: &Value) -> Value {
        reply("cloudDone", msg.get("reqId"), self.start_fields(msg))
    }

    fn start_fields(&mut self, msg: &Value) -> Value {
        let size = match number(msg.get("size")) {
            Some(s) if s.fract() == 0.0 && s > 0.0 && s <= UPLOAD_MAX as f64 => s as u64,
            _ => return fail("The packed chat is over 6 GB, too big to move."),
        };
        let bytes = number(msg.get("bytes")).filter(|b| b.is_finite()).unwrap_or(0.0);
        if let Some(space) = fs_space(&self.places.root) {
            if (space.avail as f64) < size as f64 + bytes + SPARE {
                return fail("The cloud's disk is too full for this folder.");
            }
        }
        let id = random_id();
        let path = self.dir.join(format!("{id}.tar.gz"));
        let opened = private_dir(&self.dir).and_then(|_| open_new(&path));
        match opened {
            Ok(file) => {
                self.live.insert(id.clone(), Upload { path, file, size, received: 0, touched: Instant::now() });
                json!({ "ok": true, "uploadId": id })
            }
            Err(e) => fail(&e.to_string()),
        }
    }

    /// `cloudUploadPart {reqId, uploadId, offset, data}` → `cloudDone {reqId, ok, offset|error}`:
    /// base64 bytes written at `offset`.
    pub fn part(&mut self, msg: &Value) -> Value {
        reply("cloudDone", msg.get("reqId"), self.part_fields(msg))
    }

    fn part_fields(&mut self, msg: &Value) -> Value {
        use std::os::unix::fs::FileExt;
        let Some(u) = self.live.get_mut(str_of(msg, "uploadId").unwrap_or("")) else {
            return fail("No such upload in the cloud.");
        };
        let data = match decode_b64(str_of(msg, "data").unwrap_or("")) {
            Ok(d) => d,
            Err(e) => return fail(&e),
        };
        let offset = match number(msg.get("offset")) {
            Some(o) if o.fract() == 0.0 && o >= 0.0 && o + data.len() as f64 <= u.size as f64 => o as u64,
            _ => return fail("The upload went past its size."),
        };
        if let Err(e) = u.file.write_all_at(&data, offset) {
            let why = if e.raw_os_error() == Some(libc::ENOSPC) { "The cloud's disk is full.".to_owned() } else { e.to_string() };
            return fail(&why);
        }
        u.received += data.len() as u64;
        u.touched = Instant::now();
        json!({ "ok": true, "offset": offset })
    }

    /// `cloudUploadCancel {uploadId}`: drops the upload and its file. No reply.
    pub fn cancel(&mut self, msg: &Value) {
        if let Some(u) = self.live.remove(str_of(msg, "uploadId").unwrap_or("")) {
            drop_files(&u.path);
        }
    }

    /// Drops uploads with no new part for an hour; call it from the daemon's timer.
    pub fn sweep(&mut self) {
        self.sweep_idle(UPLOAD_KEEP);
    }

    fn sweep_idle(&mut self, keep: Duration) {
        self.live.retain(|_, u| {
            let fresh = u.touched.elapsed() < keep;
            if !fresh {
                drop_files(&u.path);
            }
            fresh
        });
    }

    /// `cloudMoveIn {reqId, uploadId}` → `cloudDone {reqId, ok, path, cwd}` or
    /// `{reqId, ok: false, error}`. A finished upload leaves the list at once (a second move or a
    /// cancel finds nothing); one still coming stays. Unpacking a big folder takes a while, so
    /// `run` the result on a task of its own and send its frame to whichever client holds the
    /// host by then.
    pub fn move_in(&mut self, msg: &Value) -> MoveIn {
        let id = str_of(msg, "uploadId").unwrap_or("");
        let job = match self.live.get(id).map(|u| u.received >= u.size) {
            None => Err("No such upload in the cloud."),
            Some(false) => Err("The upload isn't complete."),
            Some(true) => self.live.remove(id).map(|u| MoveJob { archive: u.path, places: self.places.clone() }).ok_or("No such upload in the cloud."),
        };
        MoveIn { req_id: msg.get("reqId").cloned(), job: job.map_err(str::to_owned) }
    }
}

/// A move on its way; `run` gives its reply frame.
pub struct MoveIn {
    req_id: Option<Value>,
    job: Result<MoveJob, String>,
}

struct MoveJob {
    archive: PathBuf,
    places: Places,
}

impl MoveIn {
    pub async fn run(self) -> Value {
        let fields = match self.job {
            Err(e) => fail(&e),
            Ok(job) => job.run().await,
        };
        reply("cloudDone", self.req_id.as_ref(), fields)
    }
}

impl MoveJob {
    async fn run(self) -> Value {
        let staging = staging_of(&self.archive);
        let result = match self.unpack(&staging).await {
            Ok(()) => {
                let (from, places) = (staging.clone(), self.places.clone());
                tokio::task::spawn_blocking(move || place_move(&from, &places)).await.unwrap_or_else(|e| Err(e.to_string()))
            }
            Err(e) => Err(e),
        };
        let archive = self.archive.clone();
        let _ = tokio::task::spawn_blocking(move || drop_files(&archive)).await;
        match result {
            Ok((path, cwd)) => json!({ "ok": true, "path": path, "cwd": cwd }),
            Err(e) => {
                log!("move in failed: {e}");
                fail(&e)
            }
        }
    }

    async fn unpack(&self, staging: &Path) -> Result<(), String> {
        private_dir(staging).map_err(|e| e.to_string())?;
        let out = tokio::process::Command::new("tar")
            .arg("--no-same-owner")
            .arg("-xzf")
            .arg(&self.archive)
            .arg("-C")
            .arg(staging)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .await
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            return Ok(());
        }
        let err = String::from_utf8_lossy(&out.stderr);
        Err(last_lines(&err, 2).unwrap_or_else(|| format!("tar exited with code {}", code_text(out.status.code()))))
    }
}

/// Puts an unpacked move in its places; gives the folder and the chat's working folder as the
/// panel names them. Blocking.
fn place_move(staging: &Path, places: &Places) -> Result<(String, String), String> {
    let m = read_json(&staging.join("studio-move.json"));
    if m.get("v").and_then(Value::as_f64) != Some(1.0) {
        return Err("This upload isn't a moved chat.".into());
    }
    let rel = js_string(m.get("cwdRel"));
    let session_id = js_string(m.get("sessionId"));
    if rel.split('/').any(|p| p == ".." || p == ".") {
        return Err("Bad folder in the moved chat.".into());
    }
    if !(8..=80).contains(&session_id.len()) || !session_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Bad session in the moved chat.".into());
    }
    let roots: Vec<String> = m.get("roots").and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).filter(|r| r.encode_utf16().count() > 1).map(str::to_owned).collect())
        .unwrap_or_default();
    let name = dashes(&js_string(m.get("name")), |c| c.is_ascii_alphanumeric() || "._-".contains(c));
    let name: String = name.trim_start_matches(['.', '-']).chars().take(80).collect();
    let name = free_name(&places.root, if name.is_empty() { "project" } else { name.as_str() });
    let dest = places.root.join(&name);
    let rel_parts: Vec<&str> = rel.split('/').filter(|p| !p.is_empty()).collect();
    let cwd = rel_parts.iter().fold(dest.clone(), |p, part| p.join(part));
    let panel_dest = format!("{WORKSPACE}/{name}");
    let panel_cwd = if rel_parts.is_empty() { panel_dest.clone() } else { format!("{panel_dest}/{}", rel_parts.join("/")) };
    // The session names the real folder: that is where the agent runs.
    let dest_text = dest.to_string_lossy().into_owned();
    let session = staging.join("session");
    let io = |e: std::io::Error| e.to_string();

    if m.pointer("/session/kind").and_then(Value::as_str) == Some("codex") {
        let path = js_string(m.pointer("/session/path"));
        if !codex_path_ok(&path, &session_id) {
            return Err("Bad Codex session in the moved chat.".into());
        }
        let file = places.codex_home.join("sessions").join(&path);
        let text = read_text(&session.join(&path))?;
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(io)?;
        }
        write_file(&file, rewrite_cwd(&text, &roots, &dest_text).as_bytes(), 0o600).map_err(io)?;
    } else {
        // Claude Code looks for <id>.jsonl in the folder named after the working directory.
        let dir = places.home.join(".claude").join("projects").join(dashes(&cwd.to_string_lossy(), |c| c.is_ascii_alphanumeric()));
        std::fs::create_dir_all(&dir).map_err(io)?;
        let text = read_text(&session.join(format!("{session_id}.jsonl")))?;
        write_file(&dir.join(format!("{session_id}.jsonl")), rewrite_cwd(&text, &roots, &dest_text).as_bytes(), 0o600).map_err(io)?;
        let extra = session.join(&session_id);
        if extra.exists() {
            let to = dir.join(&session_id);
            let _ = remove_any(&to);
            move_to(&extra, &to).map_err(io)?;
            rewrite_tree(&to, &roots, &dest_text).map_err(io)?;
        }
        // The folder's auto memory comes along, unless the cloud already keeps one for it.
        if session.join("memory").exists() && !dir.join("memory").exists() {
            move_to(&session.join("memory"), &dir.join("memory")).map_err(io)?;
        }
    }
    // The folder last: a session that can't be placed leaves no half-moved folder behind.
    let project = staging.join("project");
    if project.exists() {
        move_to(&project, &dest).map_err(io)?;
    }
    std::fs::create_dir_all(&cwd).map_err(io)?;
    log!("moved in: {} session {session_id}", dest.display());
    Ok((panel_dest, panel_cwd))
}

/// Node's /^\d{4}\/\d{2}\/\d{2}\/rollout-[\w.-]+\.jsonl$/, ending in -<session id>.jsonl.
fn codex_path_ok(path: &str, session_id: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    let digits = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_digit());
    let file_ok = |f: &str| {
        f.strip_prefix("rollout-").and_then(|r| r.strip_suffix(".jsonl"))
            .is_some_and(|mid| !mid.is_empty() && mid.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c)))
    };
    parts.len() == 4 && digits(parts[0], 4) && digits(parts[1], 2) && digits(parts[2], 2) && file_ok(parts[3])
        && path.ends_with(&format!("-{session_id}.jsonl"))
}

/// The session's `cwd` fields name the folder on the user's computer (or one under it, after a
/// `cd`): point them at `dest`. Lines stay one for one, so history cursors still hold.
fn rewrite_cwd(text: &str, roots: &[String], dest: &str) -> String {
    let mut sorted: Vec<&str> = roots.iter().map(String::as_str).collect();
    sorted.sort_by_key(|r| std::cmp::Reverse(r.encode_utf16().count()));
    let to = |v: &str| -> Option<String> {
        for r in sorted.iter().copied() {
            if v == r {
                return Some(dest.to_owned());
            }
            if let Some(rest) = v.strip_prefix(r).and_then(|x| x.strip_prefix('/').or_else(|| x.strip_prefix('\\'))) {
                return Some(format!("{dest}/{}", rest.replace('\\', "/")));
            }
        }
        None
    };
    text.split('\n')
        .map(|line| if line.contains("\"cwd\"") { rewrite_line(line, &to).unwrap_or_else(|| line.to_owned()) } else { line.to_owned() })
        .collect::<Vec<_>>()
        .join("\n")
}

/// One JSON line with the string value of each "cwd" key, at any depth, passed through `to`.
/// The rest of the line stays byte for byte (Node writes the whole object again, which Claude
/// Code wrote the same way). None when the line is not JSON or nothing changed.
fn rewrite_line(line: &str, to: &dyn Fn(&str) -> Option<String>) -> Option<String> {
    serde_json::from_str::<Value>(line).ok()?;
    let b = line.as_bytes();
    let (mut out, mut copied, mut i) = (String::new(), 0, 0);
    while i < b.len() {
        if b[i] != b'"' {
            i += 1;
            continue;
        }
        let end = string_end(b, i);
        let colon = skip_space(b, end);
        let cwd_key = b.get(colon) == Some(&b':') && serde_json::from_str::<String>(&line[i..end]).ok().as_deref() == Some("cwd");
        if !cwd_key {
            i = end;
            continue;
        }
        let start = skip_space(b, colon + 1);
        if b.get(start) != Some(&b'"') {
            i = start;
            continue;
        }
        let stop = string_end(b, start);
        let new = serde_json::from_str::<String>(&line[start..stop]).ok().and_then(|v| to(v.as_str()).filter(|n| *n != v));
        if let Some(new) = new {
            out.push_str(&line[copied..start]);
            out.push_str(&Value::String(new).to_string());
            copied = stop;
        }
        i = stop;
    }
    if copied == 0 {
        return None;
    }
    out.push_str(&line[copied..]);
    Some(out)
}

/// The index just past the JSON string that opens at `start`.
fn string_end(b: &[u8], start: usize) -> usize {
    let mut i = start + 1;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'"' => return i + 1,
            _ => i += 1,
        }
    }
    b.len()
}

fn skip_space(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\n' | b'\r') {
        i += 1;
    }
    i
}

/// Rewrites every .jsonl under `path` (subagent chains and the like). Links are left alone, so
/// a link in the archive can't send the rewrite elsewhere.
fn rewrite_tree(path: &Path, roots: &[String], dest: &str) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(path)?;
    if meta.is_dir() {
        for entry in std::fs::read_dir(path)? {
            rewrite_tree(&entry?.path(), roots, dest)?;
        }
    } else if meta.is_file() && path.to_string_lossy().ends_with(".jsonl") {
        let text = String::from_utf8_lossy(&std::fs::read(path)?).into_owned();
        let new = rewrite_cwd(&text, roots, dest);
        if new != text {
            std::fs::write(path, new)?;
        }
    }
    Ok(())
}

/// A folder's or file's new home: a rename where it can, a copy across disks.
fn move_to(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)?;
    }
    match std::fs::rename(from, to) {
        Err(e) if e.raw_os_error() == Some(libc::EXDEV) => {
            let copied = std::process::Command::new("cp").arg("-a").arg(from).arg(to).stdin(Stdio::null()).status()?;
            if !copied.success() {
                return Err(std::io::Error::new(std::io::ErrorKind::Other, format!("could not copy {} to {}", from.display(), to.display())));
            }
            remove_any(from)
        }
        other => other,
    }
}

fn remove_any(path: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(e) => Err(e),
    }
}

fn read_text(path: &Path) -> Result<String, String> {
    std::fs::read(path).map(|b| String::from_utf8_lossy(&b).into_owned()).map_err(|e| e.to_string())
}

fn staging_of(archive: &Path) -> PathBuf {
    let mut s = archive.as_os_str().to_owned();
    s.push(".d");
    PathBuf::from(s)
}

fn drop_files(archive: &Path) {
    let _ = std::fs::remove_file(archive);
    let _ = std::fs::remove_dir_all(staging_of(archive));
}

fn open_new(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).open(path)
}

fn fail(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}

/// A number as JavaScript's `Number(x)` reads one from JSON: numbers and numeric strings.
fn number(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

/// JavaScript's `String(x || "")` for the manifest's fields.
fn js_string(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) if n.as_f64() != Some(0.0) => n.to_string(),
        Some(Value::Bool(true)) => "true".into(),
        _ => String::new(),
    }
}

/// 16 hex characters from /dev/urandom, with the clock behind it so ids still differ.
fn random_id() -> String {
    use std::io::Read;
    let mut buf = [0u8; 8];
    let read = std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf));
    if read.is_err() {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        buf = (t as u64).to_le_bytes();
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud_files::test_dir;
    use base64::Engine;

    fn places(base: &Path) -> Places {
        let p = Places { root: base.join("ws"), home: base.join("home"), codex_home: base.join("home/.codex") };
        std::fs::create_dir_all(&p.root).unwrap();
        p
    }

    fn b64(data: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(data)
    }

    fn json_str(s: &str) -> String {
        Value::String(s.to_owned()).to_string()
    }

    #[tokio::test]
    async fn uploads_start_take_parts_and_cancel() {
        let base = test_dir("upload");
        let incoming = base.join("incoming");
        std::fs::create_dir_all(&incoming).unwrap();
        std::fs::write(incoming.join("old.tar.gz"), "cut off by a restart").unwrap();
        let mut ups = Uploads::with_places(incoming.clone(), places(&base));
        assert!(!incoming.join("old.tar.gz").exists());

        for size in [json!(0), json!(-1), json!(1.5), json!(7_000_000_000u64), json!("x"), Value::Null] {
            let out = ups.start(&json!({ "reqId": 1, "size": size }));
            assert_eq!(out, json!({ "type": "cloudDone", "reqId": 1, "ok": false, "error": "The packed chat is over 6 GB, too big to move." }));
        }
        assert_eq!(ups.start(&json!({ "size": 10, "bytes": 1e18 }))["error"], "The cloud's disk is too full for this folder.");
        let out = ups.start(&json!({ "reqId": 2, "size": 10, "bytes": 20 }));
        assert_eq!(out["ok"], true);
        let id = out["uploadId"].as_str().unwrap().to_owned();
        assert_eq!(id.len(), 16);
        let file = incoming.join(format!("{id}.tar.gz"));
        assert!(file.is_file());

        let part = |ups: &mut Uploads, offset: Value, data: &[u8]| ups.part(&json!({ "reqId": 3, "uploadId": id, "offset": offset, "data": b64(data) }));
        assert_eq!(part(&mut ups, json!(4), b"world!"), json!({ "type": "cloudDone", "reqId": 3, "ok": true, "offset": 4 }));
        assert_eq!(part(&mut ups, json!(8), b"abc")["error"], "The upload went past its size.");
        assert_eq!(part(&mut ups, json!(-1), b"a")["error"], "The upload went past its size.");
        assert_eq!(ups.part(&json!({ "uploadId": "nope", "offset": 0, "data": "" }))["error"], "No such upload in the cloud.");
        // Not all there yet: the move waits, and the upload stays.
        let early = ups.move_in(&json!({ "reqId": 4, "uploadId": id })).run().await;
        assert_eq!(early, json!({ "type": "cloudDone", "reqId": 4, "ok": false, "error": "The upload isn't complete." }));
        assert_eq!(part(&mut ups, json!("0"), b"hell")["ok"], true);
        assert_eq!(std::fs::read(&file).unwrap(), b"hellworld!");
        ups.cancel(&json!({ "type": "cloudUploadCancel", "uploadId": id }));
        assert!(!file.exists());
        assert_eq!(part(&mut ups, json!(0), b"h")["error"], "No such upload in the cloud.");

        // An upload nobody finishes goes after an hour.
        let id2 = ups.start(&json!({ "size": 5 }))["uploadId"].as_str().unwrap().to_owned();
        ups.sweep();
        assert!(ups.live.contains_key(&id2));
        ups.sweep_idle(Duration::ZERO);
        assert!(ups.live.is_empty());
        assert_eq!(std::fs::read_dir(&incoming).unwrap().count(), 0);
        std::fs::remove_dir_all(base).unwrap();
    }

    const SID: &str = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
    const LINES: [&str; 5] = [
        r#"{"type":"user","cwd":"/Users/me/proj/sub/dir","message":{"content":"hi"}}"#,
        r#"{"type":"system","data":{"cwd":"/Users/me/proj"},"note":"cwd"}"#,
        r#"{"type":"x","a":"cwd","cwd":"/elsewhere"}"#,
        r#"{"broken "cwd": "/Users/me/proj""#,
        "",
    ];

    /// A packed chat as the helper on the user's computer makes one.
    fn pack(base: &Path) -> Vec<u8> {
        let src = base.join("pack");
        let session = src.join("session");
        std::fs::create_dir_all(session.join(SID).join("subagents")).unwrap();
        std::fs::create_dir_all(session.join("memory")).unwrap();
        std::fs::create_dir_all(src.join("project/sub/dir")).unwrap();
        let manifest = json!({ "v": 1, "name": "My Proj", "cwdRel": "sub/dir", "sessionId": SID, "roots": ["/Users/me/proj", "/"] });
        std::fs::write(src.join("studio-move.json"), manifest.to_string()).unwrap();
        std::fs::write(session.join(format!("{SID}.jsonl")), LINES.join("\n")).unwrap();
        std::fs::write(session.join(SID).join("subagents/agent-1.jsonl"), r#"{"cwd":"/Users/me/proj"}"#).unwrap();
        std::fs::write(session.join("memory/MEMORY.md"), "remember").unwrap();
        std::fs::write(src.join("project/sub/dir/file.txt"), "code").unwrap();
        std::fs::write(src.join("project/README"), "hello").unwrap();
        let archive = base.join("chat.tar.gz");
        let packed = std::process::Command::new("tar").env("COPYFILE_DISABLE", "1")
            .arg("-czf").arg(&archive).arg("-C").arg(&src).arg(".").status().unwrap();
        assert!(packed.success());
        std::fs::read(&archive).unwrap()
    }

    async fn upload_and_move(ups: &mut Uploads, packed: &[u8]) -> Value {
        let id = ups.start(&json!({ "size": packed.len(), "bytes": 100 }))["uploadId"].as_str().unwrap().to_owned();
        // Parts may come in any order.
        let half = packed.len() / 2;
        assert_eq!(ups.part(&json!({ "uploadId": id, "offset": half, "data": b64(&packed[half..]) }))["ok"], true);
        assert_eq!(ups.part(&json!({ "uploadId": id, "offset": 0, "data": b64(&packed[..half]) }))["ok"], true);
        ups.move_in(&json!({ "type": "cloudMoveIn", "reqId": 8, "uploadId": id })).run().await
    }

    #[tokio::test]
    async fn a_moved_chat_lands_in_the_workspace_and_resumes() {
        let base = test_dir("move");
        let pl = places(&base);
        let packed = pack(&base);
        let mut ups = Uploads::with_places(base.join("incoming"), pl.clone());
        let out = upload_and_move(&mut ups, &packed).await;
        assert_eq!(out, json!({ "type": "cloudDone", "reqId": 8, "ok": true, "path": "/workspace/My-Proj", "cwd": "/workspace/My-Proj/sub/dir" }));

        let dest = pl.root.join("My-Proj");
        let d = dest.to_string_lossy().into_owned();
        assert_eq!(std::fs::read_to_string(dest.join("sub/dir/file.txt")).unwrap(), "code");
        assert_eq!(std::fs::read_to_string(dest.join("README")).unwrap(), "hello");
        let project = pl.home.join(".claude/projects").join(dashes(&format!("{d}/sub/dir"), |c| c.is_ascii_alphanumeric()));
        let text = std::fs::read_to_string(project.join(format!("{SID}.jsonl"))).unwrap();
        let want = [
            LINES[0].replace(r#""/Users/me/proj/sub/dir""#, &json_str(&format!("{d}/sub/dir"))),
            LINES[1].replace(r#""/Users/me/proj""#, &json_str(&d)),
            LINES[2].to_owned(),
            LINES[3].to_owned(),
            String::new(),
        ];
        assert_eq!(text, want.join("\n"));
        let sub = std::fs::read_to_string(project.join(SID).join("subagents/agent-1.jsonl")).unwrap();
        assert_eq!(sub, format!(r#"{{"cwd":{}}}"#, json_str(&d)));
        assert_eq!(std::fs::read_to_string(project.join("memory/MEMORY.md")).unwrap(), "remember");
        assert!(ups.live.is_empty());
        assert_eq!(std::fs::read_dir(base.join("incoming")).unwrap().count(), 0);

        // The same chat again takes the next free name.
        let again = upload_and_move(&mut ups, &packed).await;
        assert_eq!(again["path"], "/workspace/My-Proj-2");
        assert_eq!(again["cwd"], "/workspace/My-Proj-2/sub/dir");
        std::fs::remove_dir_all(base).unwrap();
    }

    #[tokio::test]
    async fn a_broken_archive_fails_and_is_cleaned_up() {
        let base = test_dir("move-tar");
        let mut ups = Uploads::with_places(base.join("incoming"), places(&base));
        let junk = b"not a tar.gz at all";
        let id = ups.start(&json!({ "size": junk.len() }))["uploadId"].as_str().unwrap().to_owned();
        assert_eq!(ups.part(&json!({ "uploadId": id, "offset": 0, "data": b64(junk) }))["ok"], true);
        let out = ups.move_in(&json!({ "reqId": 1, "uploadId": id })).run().await;
        assert_eq!(out["ok"], false);
        assert!(!out["error"].as_str().unwrap().is_empty());
        assert_eq!(std::fs::read_dir(base.join("incoming")).unwrap().count(), 0);
        let twice = ups.move_in(&json!({ "reqId": 2, "uploadId": id })).run().await;
        assert_eq!(twice, json!({ "type": "cloudDone", "reqId": 2, "ok": false, "error": "No such upload in the cloud." }));
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn moves_with_bad_parts_are_refused() {
        let base = test_dir("move-bad");
        let pl = places(&base);
        let staging = base.join("staging");
        std::fs::create_dir_all(staging.join("session")).unwrap();
        let sid = "abcdef12-3456";
        let try_move = |m: Value| {
            std::fs::write(staging.join("studio-move.json"), m.to_string()).unwrap();
            place_move(&staging, &pl)
        };
        let refused = |why: &str| -> Result<(String, String), String> { Err(why.to_owned()) };
        assert_eq!(place_move(&base.join("nothing"), &pl), refused("This upload isn't a moved chat."));
        assert_eq!(try_move(json!({ "v": 2, "sessionId": sid })), refused("This upload isn't a moved chat."));
        for rel in ["..", "../x", "a/../../b", "./a", "a/."] {
            assert_eq!(try_move(json!({ "v": 1, "sessionId": sid, "cwdRel": rel })), refused("Bad folder in the moved chat."), "{rel}");
        }
        let long = "a".repeat(81);
        for bad in ["", "short", "../../../etc/x", "abc/defghij", "abcdefgh.jsonl", long.as_str()] {
            assert_eq!(try_move(json!({ "v": 1, "sessionId": bad })), refused("Bad session in the moved chat."), "{bad}");
        }
        for path in ["../../x.jsonl", "2026/01/02/../../../../x-abcdef12-3456.jsonl", "2026/01/02/rollout-x.jsonl", "/etc/rollout-abcdef12-3456.jsonl", "2026/01/02/rollout-.jsonl"] {
            let codex = json!({ "v": 1, "sessionId": sid, "session": { "kind": "codex", "path": path } });
            assert_eq!(try_move(codex), refused("Bad Codex session in the moved chat."), "{path}");
        }
        assert!(std::fs::read_dir(&pl.root).unwrap().next().is_none());

        // A name can't climb out either: "../../etc" becomes "etc" in the root, and an absolute
        // cwdRel stays under the folder.
        std::fs::write(staging.join("session").join(format!("{sid}.jsonl")), "{}\n").unwrap();
        let ok = try_move(json!({ "v": 1, "sessionId": sid, "name": "../../etc", "cwdRel": "/abs/x" })).unwrap();
        assert_eq!(ok, ("/workspace/etc".to_owned(), "/workspace/etc/abs/x".to_owned()));
        let cwd = pl.root.join("etc/abs/x");
        assert!(cwd.is_dir());
        let project = pl.home.join(".claude/projects").join(dashes(&cwd.to_string_lossy(), |c| c.is_ascii_alphanumeric()));
        assert_eq!(std::fs::read_to_string(project.join(format!("{sid}.jsonl"))).unwrap(), "{}\n");
        // No name at all is "project".
        assert_eq!(try_move(json!({ "v": 1, "sessionId": sid, "name": "..." })).unwrap().0, "/workspace/project");

        // A Codex chat goes to Codex's sessions folder.
        let cpath = format!("2026/01/02/rollout-2026-01-02T10-00-00-{sid}.jsonl");
        std::fs::create_dir_all(staging.join("session/2026/01/02")).unwrap();
        std::fs::write(staging.join("session").join(&cpath), r#"{"payload":{"cwd":"/Users/me/x"}}"#).unwrap();
        let codex = json!({ "v": 1, "sessionId": sid, "name": "codex", "roots": ["/Users/me/x"], "session": { "kind": "codex", "path": cpath } });
        assert_eq!(try_move(codex).unwrap().0, "/workspace/codex");
        let placed = std::fs::read_to_string(pl.codex_home.join("sessions").join(&cpath)).unwrap();
        assert_eq!(placed, format!(r#"{{"payload":{{"cwd":{}}}}}"#, json_str(&pl.root.join("codex").to_string_lossy())));
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn cwd_rewrites_touch_only_cwd_strings() {
        let roots = vec!["/Users/me".to_owned(), "/Users/me/proj".to_owned(), "C:\\Users\\me\\win".to_owned()];
        let text = [
            r#"{"cwd":"/Users/me/proj/a","x":1}"#,
            r#"{"cwd": "/Users/me/other"}"#,
            r#"{"cwd":"/Users/meme"}"#,
            r#"{"cwd":"C:\\Users\\me\\win\\src\\x"}"#,
            r#"{"list":[{"cwd":"/Users/me"}],"cwd":null,"text":"cwd"}"#,
            r#"{"a":{"c\u0077d":"/Users/me/proj"},"b":{"cwd":0}}"#,
            "not json \"cwd\"",
        ]
        .join("\n");
        let want = [
            r#"{"cwd":"/w/dest/a","x":1}"#,
            r#"{"cwd": "/w/dest/other"}"#,
            r#"{"cwd":"/Users/meme"}"#,
            r#"{"cwd":"/w/dest/src/x"}"#,
            r#"{"list":[{"cwd":"/w/dest"}],"cwd":null,"text":"cwd"}"#,
            r#"{"a":{"c\u0077d":"/w/dest"},"b":{"cwd":0}}"#,
            "not json \"cwd\"",
        ]
        .join("\n");
        assert_eq!(rewrite_cwd(&text, &roots, "/w/dest"), want);
    }

    #[test]
    fn manifest_values_read_like_javascript() {
        assert_eq!(number(Some(&json!("12"))), Some(12.0));
        assert_eq!(number(Some(&json!(true))), None);
        assert_eq!(number(None), None);
        assert_eq!(js_string(Some(&json!(0))), "");
        assert_eq!(js_string(Some(&json!(12))), "12");
        assert_eq!(js_string(Some(&Value::Null)), "");
        assert!(codex_path_ok("2026/01/02/rollout-a.b_c-abcdef12-3456.jsonl", "abcdef12-3456"));
        assert_eq!(random_id().len(), 16);
        assert_ne!(random_id(), random_id());
    }
}

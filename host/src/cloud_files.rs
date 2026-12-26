//! The cloud's folders, files and load, as the Node Studio host serves them (cloud-bridge.mjs,
//! and claude-host.mjs for attachments): the folder picker, new folders and clones, downloads,
//! attachments and the panel's usage popover. Chats moved in from the user's computer are in
//! cloud_move.rs.
//!
//! The panel always says /workspace. The real folder is `root()`, so tests can run the host on
//! a Mac (where /workspace cannot exist) with LIZARD_BOT_ROOT; replies still say /workspace.
//! Each message has a thin public function that reads the environment and an inner one that
//! is given its folders, for the tests.

use crate::util::str_of;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

/// The folder the panel names; `root()` is where it really is.
pub const WORKSPACE: &str = "/workspace";
/// Bytes per `cloudFile` frame, before base64.
const FILE_CHUNK: usize = 64 * 1024;
/// The most one `cloudReadRange` brings (Web/pwa/sw.js asks for this much).
const RANGE_MAX: u64 = 512 * 1024;
const FILE_MAX: u64 = 1024 * 1024 * 1024;
const CLONE_LIMIT: Duration = Duration::from_secs(10 * 60);

// ---- paths ------------------------------------------------------------------------------

/// The real workspace folder: LIZARD_BOT_ROOT, else /workspace.
pub fn root() -> PathBuf {
    std::env::var_os("LIZARD_BOT_ROOT").filter(|r| !r.is_empty()).map(PathBuf::from).unwrap_or_else(|| PathBuf::from(WORKSPACE))
}

/// The real file behind a path from the panel: one under /workspace moves under `root()`, any
/// other stays where it is. Without LIZARD_BOT_ROOT this only works out `.` and `..`.
pub fn real_path(p: &str) -> PathBuf {
    map_path(&root(), p)
}

/// `p` made absolute with its `.` and `..` worked out, as Node's `path.resolve` does. A `..`
/// is spent before the mapping, so it can never climb out of the root. Relative paths start at
/// /workspace.
fn absolute(p: &str) -> String {
    let full = if p.starts_with('/') { p.to_owned() } else { format!("{WORKSPACE}/{p}") };
    let mut parts: Vec<&str> = Vec::new();
    for part in full.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            name => parts.push(name),
        }
    }
    format!("/{}", parts.join("/"))
}

fn map_path(root: &Path, p: &str) -> PathBuf {
    let abs = absolute(p);
    if abs == WORKSPACE {
        return root.to_path_buf();
    }
    match abs.strip_prefix(WORKSPACE).and_then(|rest| rest.strip_prefix('/')) {
        Some(rest) => root.join(rest),
        None => PathBuf::from(abs),
    }
}

/// A name for a new folder in the root: `name`, else `name-2`, `name-3`, … A dangling link
/// counts as taken, and so do "." and "..", which name the root and its parent.
pub(crate) fn free_name(root: &Path, name: &str) -> String {
    let taken = |n: &str| n == "." || n == ".." || root.join(n).symlink_metadata().is_ok();
    let mut pick = name.to_owned();
    let mut i = 2;
    while taken(pick.as_str()) {
        pick = format!("{name}-{i}");
        i += 1;
    }
    pick
}

/// Node's `s.replace(/[^…]/g, "-")`: every other character becomes "-", one per UTF-16 unit
/// as JavaScript counts them.
pub(crate) fn dashes(s: &str, keep: impl Fn(char) -> bool) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if keep(c) {
            out.push(c);
        } else {
            for _ in 0..c.len_utf16() {
                out.push('-');
            }
        }
    }
    out
}

/// An owner-only folder, with any missing parents.
pub(crate) fn private_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

/// Writes a whole file; `mode` applies when it is new.
pub(crate) fn write_file(path: &Path, data: &[u8], mode: u32) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().create(true).write(true).truncate(true).mode(mode).open(path)?.write_all(data)
}

// ---- frames -----------------------------------------------------------------------------

/// A reply frame: its type, the request's `reqId` when it had one (Node leaves it out when
/// missing), then the fields.
pub(crate) fn reply(kind: &str, req_id: Option<&Value>, fields: Value) -> Value {
    let mut out = json!({ "type": kind });
    if let Some(r) = req_id {
        out["reqId"] = r.clone();
    }
    if let (Some(o), Value::Object(f)) = (out.as_object_mut(), fields) {
        for (k, v) in f {
            o.insert(k, v);
        }
    }
    out
}

/// Base64 as Node's `Buffer.from(s, "base64")` takes it: either alphabet, with or without
/// padding, whitespace ignored.
pub(crate) fn decode_b64(s: &str) -> Result<Vec<u8>, String> {
    use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
    use base64::engine::DecodePaddingMode;
    let clean: String = s.chars().filter(|c| !c.is_ascii_whitespace()).map(|c| match c {
        '-' => '+',
        '_' => '/',
        c => c,
    }).collect();
    let config = GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::RequireNone).with_decode_allow_trailing_bits(true);
    GeneralPurpose::new(&base64::alphabet::STANDARD, config).decode(clean.trim_end_matches('=')).map_err(|e| format!("Bad base64: {e}"))
}

/// The last `n` lines of a child's error output, on one line, as Node reports a failed git or
/// tar; None when it said nothing.
pub(crate) fn last_lines(text: &str, n: usize) -> Option<String> {
    let lines: Vec<&str> = text.trim().split('\n').collect();
    let s = lines[lines.len().saturating_sub(n)..].join(" ");
    (!s.trim().is_empty()).then_some(s)
}

/// An exit code as Node prints it: a killed child has none ("null").
pub(crate) fn code_text(code: Option<i32>) -> String {
    code.map(|c| c.to_string()).unwrap_or_else(|| "null".into())
}

// ---- the folder picker ------------------------------------------------------------------

/// `cloudListDirs {reqId}` → `cloudDirs {reqId, root: "/workspace", dirs: [{name, path, git}]}`:
/// the folders in /workspace, hidden ones and lost+found left out, in `localeCompare` order.
pub fn list_dirs(msg: &Value) -> Value {
    list_dirs_in(&root(), msg)
}

fn list_dirs_in(root: &Path, msg: &Value) -> Value {
    let mut dirs: Vec<(String, bool)> = std::fs::read_dir(root)
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| !n.starts_with('.') && n != "lost+found")
                .map(|n| {
                    let git = root.join(&n).join(".git").exists();
                    (n, git)
                })
                .collect()
        })
        .unwrap_or_default();
    dirs.sort_by(|a, b| locale_cmp(&a.0, &b.0));
    let dirs: Vec<Value> = dirs.into_iter().map(|(name, git)| json!({ "name": name, "path": format!("{WORKSPACE}/{name}"), "git": git })).collect();
    reply("cloudDirs", msg.get("reqId"), json!({ "root": WORKSPACE, "dirs": dirs }))
}

/// Close to JavaScript's `localeCompare`, which Node sorts the folders with: punctuation, then
/// digits, then letters whatever their case, lower case first on a tie.
fn locale_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    fn key(c: char) -> (u8, u32) {
        const PUNCT: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
        if let Some(i) = PUNCT.find(c) {
            (0, i as u32)
        } else if c.is_ascii_digit() {
            (1, c as u32)
        } else if c.is_alphabetic() {
            (2, c.to_lowercase().next().unwrap_or(c) as u32)
        } else {
            (3, c as u32)
        }
    }
    a.chars().map(key).cmp(b.chars().map(key)).then_with(|| b.cmp(a))
}

/// `cloudMkdir {reqId, name}` → `cloudDone {reqId, ok, path|error}`: a new folder in /workspace
/// (one that is there already is fine). The name is one plain folder name, never a path.
pub fn make_dir(msg: &Value) -> Value {
    make_dir_in(&root(), msg)
}

fn make_dir_in(root: &Path, msg: &Value) -> Value {
    let name = str_of(msg, "name").unwrap_or("").trim();
    let result = if !plain_name(name) {
        json!({ "ok": false, "error": "Use letters, digits, dots, dashes and underscores." })
    } else {
        match std::fs::create_dir_all(root.join(name)) {
            Ok(()) => json!({ "ok": true, "path": format!("{WORKSPACE}/{name}") }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        }
    };
    reply("cloudDone", msg.get("reqId"), result)
}

/// Node's rule, /^[A-Za-z0-9._-][A-Za-z0-9 ._-]{0,99}$/, and neither "." nor "..".
fn plain_name(name: &str) -> bool {
    let ok = |c: char, space: bool| c.is_ascii_alphanumeric() || "._-".contains(c) || (space && c == ' ');
    let mut chars = name.chars();
    match chars.next() {
        Some(first) if ok(first, false) => {}
        _ => return false,
    }
    name.len() <= 100 && chars.all(|c| ok(c, true)) && name != "." && name != ".."
}

/// `cloudClone {reqId, url}` → `cloudDone {reqId, ok, path|error}`: `git clone` of an https://
/// or git@ address into a new folder in /workspace named after the repository. Git may not
/// ask for a password, and gets 10 minutes.
pub async fn clone_repo(msg: &Value) -> Value {
    clone_in(&root(), msg).await
}

async fn clone_in(root: &Path, msg: &Value) -> Value {
    let url = str_of(msg, "url").unwrap_or("").trim();
    let result = if clone_url_ok(url) {
        let name = free_name(root, &clone_name(url));
        git_clone(root, url, &name).await
    } else {
        json!({ "ok": false, "error": "Paste an https:// or git@ repository URL." })
    };
    reply("cloudDone", msg.get("reqId"), result)
}

/// Node's /^(https:\/\/|git@)[^\s]+$/.
fn clone_url_ok(url: &str) -> bool {
    let rest = url.strip_prefix("https://").or_else(|| url.strip_prefix("git@"));
    matches!(rest, Some(r) if !r.is_empty() && !r.chars().any(char::is_whitespace))
}

/// The clone's folder, as Node names it: the address's last part without `.git`, any other
/// character made "-", or "repo".
fn clone_name(url: &str) -> String {
    let u = url.strip_suffix(".git").unwrap_or(url).trim_end_matches('/');
    let name = dashes(u.rsplit('/').next().unwrap_or(""), |c| c.is_ascii_alphanumeric() || "._-".contains(c));
    if name.is_empty() { "repo".into() } else { name }
}

async fn git_clone(root: &Path, url: &str, name: &str) -> Value {
    let spawned = Command::new("git")
        .args(["clone", "--", url])
        .arg(root.join(name))
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn();
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "error": e.to_string() }),
    };
    let err = Tail::read(child.stderr.take());
    let waited = tokio::time::timeout(CLONE_LIMIT, child.wait()).await;
    let code = match waited {
        Ok(status) => status.ok().and_then(|s| s.code()),
        Err(_) => {
            let _ = child.kill().await;
            None
        }
    };
    if code == Some(0) {
        return json!({ "ok": true, "path": format!("{WORKSPACE}/{name}") });
    }
    let err = err.text().await;
    json!({ "ok": false, "error": last_lines(&err, 2).unwrap_or_else(|| format!("git exited with code {}", code_text(code))) })
}

/// The last 2000 bytes a child writes to a pipe, which Node keeps for its error messages.
struct Tail {
    buf: Arc<Mutex<Vec<u8>>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl Tail {
    fn read<R: tokio::io::AsyncRead + Unpin + Send + 'static>(pipe: Option<R>) -> Tail {
        let buf = Arc::new(Mutex::new(Vec::new()));
        let task = pipe.map(|mut pipe| {
            let buf = buf.clone();
            tokio::spawn(async move {
                let mut chunk = [0u8; 4096];
                while let Ok(n) = pipe.read(&mut chunk).await {
                    if n == 0 {
                        break;
                    }
                    let mut b = buf.lock().unwrap_or_else(|e| e.into_inner());
                    b.extend_from_slice(&chunk[..n]);
                    let cut = b.len().saturating_sub(2000);
                    b.drain(..cut);
                }
            })
        });
        Tail { buf, task }
    }

    /// What came so far, after a short wait for the pipe to close: a killed git leaves
    /// helpers behind that may hold it open.
    async fn text(self) -> String {
        if let Some(task) = self.task {
            let _ = tokio::time::timeout(Duration::from_secs(2), task).await;
        }
        let text = String::from_utf8_lossy(&self.buf.lock().unwrap_or_else(|e| e.into_inner())).into_owned();
        text
    }
}

// ---- downloads --------------------------------------------------------------------------

/// Read a bounded slice for the connected viewer. Pin each slice to the
/// identity returned by Files so a replacement cannot splice two previews.
pub fn preview_range(msg: &Value) -> Value {
    let fields = match range_in(&root(), msg) {
        Some(data) => json!({ "data": base64::engine::general_purpose::STANDARD.encode(data) }),
        None => json!({ "error": "Preview unavailable" }),
    };
    reply("cloudRange", msg.get("reqId"), fields)
}

fn range_in(root: &Path, msg: &Value) -> Option<Vec<u8>> {
    use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
    let rel = Path::new(str_of(msg, "path")?).strip_prefix(WORKSPACE).ok()?;
    if rel.starts_with(".lizard-bot") || !rel.components().all(|p| matches!(p, std::path::Component::Normal(_))) {
        return None;
    }
    let root = root.canonicalize().ok()?;
    let path = root.join(rel);
    if path.canonicalize().ok()? != path { return None; }
    let file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path).ok()?;
    let offset = msg.get("offset")?.as_u64()?;
    let length = msg.get("length")?.as_u64()?;
    if length == 0 || length > RANGE_MAX { return None; }
    let expected = str_of(msg, "identity")?;
    let valid = || {
        let m = file.metadata().ok()?;
        let key = format!("{}:{}:{}.{:09}:{}", m.dev(), m.ino(), m.ctime(), m.ctime_nsec(), m.len());
        (m.is_file() && key == expected && offset.checked_add(length)? <= m.len()).then_some(())
    };
    valid()?;
    let mut data = vec![0; length as usize];
    file.read_exact_at(&mut data, offset).ok()?;
    valid()?;
    Some(data)
}

/// `cloudReadFile {reqId, path}` → `cloudFile` frames `{reqId, seq, data, done, size, name}`,
/// up to 64 KB (before base64) in each, the last with `done: true`; or one
/// `{reqId, done: true, error}`. As in Node, any file the host can read, up to 1 GB.
///
/// The reads block: iterate it in `spawn_blocking`, and stop when the client that asked is gone.
pub fn read_file(msg: &Value) -> FileFrames {
    read_file_in(&root(), msg)
}

/// The `cloudFile` frames of one download, read as they are taken.
pub struct FileFrames {
    req_id: Option<Value>,
    state: Reading,
}

enum Reading {
    Failed(String),
    Open { file: std::fs::File, size: u64, offset: u64, seq: u64, name: String, buf: Vec<u8> },
    Done,
}

fn read_file_in(root: &Path, msg: &Value) -> FileFrames {
    let panel = absolute(str_of(msg, "path").unwrap_or(""));
    let path = map_path(root, &panel);
    let name = panel.rsplit('/').next().unwrap_or("").to_owned();
    let state = match std::fs::metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Reading::Failed("No such file in the cloud".into()),
        Err(e) => Reading::Failed(e.to_string()),
        Ok(m) if !m.is_file() => Reading::Failed("Not a file".into()),
        Ok(m) if m.len() > FILE_MAX => Reading::Failed("The file is larger than 1 GB".into()),
        Ok(m) => match std::fs::File::open(&path) {
            Ok(file) => Reading::Open { file, size: m.len(), offset: 0, seq: 0, name, buf: vec![0; FILE_CHUNK] },
            Err(e) => Reading::Failed(e.to_string()),
        },
    };
    FileFrames { req_id: msg.get("reqId").cloned(), state }
}

impl Iterator for FileFrames {
    type Item = Value;

    fn next(&mut self) -> Option<Value> {
        let fields = match std::mem::replace(&mut self.state, Reading::Done) {
            Reading::Done => return None,
            Reading::Failed(error) => json!({ "done": true, "error": error }),
            Reading::Open { mut file, size, offset, seq, name, mut buf } => match fill(&mut file, &mut buf) {
                Err(e) => json!({ "done": true, "error": e.to_string() }),
                Ok(n) => {
                    // A file that grew is read to its size at the start; one that shrank ends early.
                    let offset = offset + n as u64;
                    let done = n == 0 || offset >= size;
                    let data = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    let fields = json!({ "seq": seq, "data": data, "done": done, "size": size, "name": name });
                    if !done {
                        self.state = Reading::Open { file, size, offset, seq: seq + 1, name, buf };
                    }
                    fields
                }
            },
        };
        Some(reply("cloudFile", self.req_id.as_ref(), fields))
    }
}

/// Reads until `buf` is full or the file ends.
fn fill(file: &mut std::fs::File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match file.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(n)
}

// ---- attachments ------------------------------------------------------------------------

static STASH_SEQ: AtomicU64 = AtomicU64::new(0);

/// Where attachments go: this process's own folder in the temp dir, as Node's
/// `lizard-studio-files-<pid>`. Claude starts with `--add-dir` on it, so reading a file the user
/// attached by hand asks no permission; nothing else is written there.
pub fn stash_dir() -> PathBuf {
    std::env::temp_dir().join(format!("lizard-studio-files-{}", std::process::id()))
}

/// Makes the stash folder (owner-only) for `--add-dir`; on an error, start claude without it.
pub fn make_stash_dir() -> std::io::Result<PathBuf> {
    let dir = stash_dir();
    private_dir(&dir)?;
    Ok(dir)
}

/// `stashFile {id, reqId, name, data}` → `fileStashed {id, reqId, ok, name, path|error}`: an
/// attached file's bytes (base64) saved where claude can read them, since a browser never
/// hands out a real path. Each file gets its own numbered folder, so two of one name can both
/// stay. The write blocks: big files belong in `spawn_blocking`.
pub fn stash_file(msg: &Value) -> Value {
    stash_in(&stash_dir(), STASH_SEQ.fetch_add(1, Ordering::Relaxed) + 1, msg)
}

fn stash_in(dir: &Path, seq: u64, msg: &Value) -> Value {
    let name = attach_name(str_of(msg, "name").unwrap_or(""));
    let saved = (|| -> std::io::Result<PathBuf> {
        let folder = dir.join(seq.to_string());
        private_dir(&folder)?;
        let path = folder.join(&name);
        let data = decode_b64(str_of(msg, "data").unwrap_or("")).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        write_file(&path, &data, 0o600)?;
        Ok(path)
    })();
    let mut fields = json!({ "id": chat_id(msg), "ok": saved.is_ok(), "name": name });
    match saved {
        Ok(path) => fields["path"] = Value::String(path.to_string_lossy().into_owned()),
        Err(e) => fields["error"] = Value::String(e.to_string()),
    }
    reply("fileStashed", msg.get("reqId"), fields)
}

/// The user's own file name (claude sees it in the path, the panel's chip shows it) with
/// anything that could climb out of the folder taken off. A long one keeps its extension,
/// which Read goes by.
fn attach_name(name: &str) -> String {
    let base: String = name.rsplit(['/', '\\']).next().unwrap_or("").chars().filter(|c| (*c as u32) > 0x1f).collect();
    let base = base.trim();
    if base.is_empty() || base == "." || base == ".." {
        return "file".into();
    }
    let units = |s: &str| s.encode_utf16().count();
    if units(base) <= 120 {
        return base.to_owned();
    }
    let ext = match base.rfind('.') {
        Some(i) if i > 0 && units(&base[i..]) <= 12 => &base[i..],
        _ => "",
    };
    let room = 120 - units(ext);
    let mut stem = String::new();
    let mut used = 0;
    for c in base.chars() {
        if used + c.len_utf16() > room {
            break;
        }
        used += c.len_utf16();
        stem.push(c);
    }
    stem + ext
}

/// The chat a message is for, as Node's `msg.id || "default"`.
fn chat_id(msg: &Value) -> Value {
    match msg.get("id") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => json!("default"),
        Some(Value::String(s)) if s.is_empty() => json!("default"),
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => json!("default"),
        Some(v) => v.clone(),
    }
}

// ---- the sandbox's load -----------------------------------------------------------------

/// `cloudStats {reqId}` → `cloudStats {reqId, cores, cpu, load, mem: {used, total, pct},
/// disk: {path, used, total, pct}}` for the panel's usage popover. The sandbox is its own VM,
/// so /proc speaks for it alone. `cpu` is the busy share over the meter's last two seconds.
/// `history: {every, cpu, mem}` has the last minute's shares for the panel's graph, oldest first,
/// `every` ms apart.
pub async fn stats(msg: &Value) -> Value {
    stats_in(&root(), msg).await
}

async fn stats_in(root: &Path, msg: &Value) -> Value {
    let stat = std::fs::read_to_string("/proc/stat").unwrap_or_default();
    // Node's os.cpus() counts the cpuN lines too.
    let cores = stat.lines().filter(|l| l.starts_with("cpu") && l[3..].starts_with(|c: char| c.is_ascii_digit())).count();
    let cores = if cores > 0 { cores } else { std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) };
    let load = std::fs::read_to_string("/proc/loadavg").ok().and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok()).unwrap_or(0.0);
    let mem = memory(&std::fs::read_to_string("/proc/meminfo").unwrap_or_default());
    let cpu = cpu_busy().await;
    let (past_cpu, past_mem): (Vec<u64>, Vec<u64>) = CPU.lock().unwrap_or_else(|e| e.into_inner()).past.iter().copied().unzip();
    let history = json!({ "every": METER_EVERY.as_millis() as u64, "cpu": past_cpu, "mem": past_mem });
    reply("cloudStats", msg.get("reqId"), json!({ "cores": cores, "cpu": cpu, "load": load, "mem": mem, "disk": disk(root), "history": history }))
}

struct CpuMeter {
    /// (idle, total, when) at the last reading.
    last: Option<(u64, u64, Instant)>,
    pct: Option<u64>,
    /// The last minute, oldest first: (CPU, memory) in percent.
    past: VecDeque<(u64, u64)>,
}

static CPU: Mutex<CpuMeter> = Mutex::new(CpuMeter { last: None, pct: None, past: VecDeque::new() });

/// (idle, total) from /proc/stat's first line: user nice system idle iowait irq softirq steal.
fn cpu_times(stat: &str) -> Option<(u64, u64)> {
    let mut fields = stat.lines().next()?.split_whitespace();
    if fields.next()? != "cpu" {
        return None;
    }
    let t: Vec<u64> = fields.take(8).map(|f| f.parse().unwrap_or(0)).collect();
    if t.len() < 5 {
        return None;
    }
    Some((t[3] + t[4], t.iter().sum()))
}

fn read_cpu() -> Option<(u64, u64, Instant)> {
    let (idle, total) = cpu_times(&std::fs::read_to_string("/proc/stat").ok()?)?;
    Some((idle, total, Instant::now()))
}

/// The busy share between two readings, 0–100; None when no time passed.
fn busy_pct(before: (u64, u64), now: (u64, u64)) -> Option<u64> {
    let total = now.1.saturating_sub(before.1);
    if total == 0 {
        return None;
    }
    let idle = now.0.saturating_sub(before.0) as f64;
    Some((100.0 * (1.0 - idle / total as f64).clamp(0.0, 1.0)).round() as u64)
}

/// How often `keep_cpu_meter` reads, and how old its number may be when a client asks.
const METER_EVERY: Duration = Duration::from_secs(2);
const METER_FRESH: Duration = Duration::from_secs(5);
/// A minute of readings, both ends counted.
const METER_KEEPS: usize = 31;

/// Reads the CPU and the memory for as long as the host runs, so `cloudStats` has its numbers and
/// the minute before them at once: two short files every two seconds. Without it the first answer
/// took half a second.
pub async fn keep_meter() {
    let mut wait = Duration::from_millis(500); // a number soon after the start
    while let Some(now) = read_cpu() {
        if let Some(cpu) = note_cpu(now) {
            let mem = memory(&std::fs::read_to_string("/proc/meminfo").unwrap_or_default());
            keep_past(&mut CPU.lock().unwrap_or_else(|e| e.into_inner()).past, (cpu, mem["pct"].as_u64().unwrap_or(0)));
        }
        tokio::time::sleep(wait).await;
        wait = METER_EVERY;
    }
}

fn keep_past(past: &mut VecDeque<(u64, u64)>, reading: (u64, u64)) {
    while past.len() >= METER_KEEPS {
        past.pop_front();
    }
    past.push_back(reading);
}

/// Takes a reading into the meter and gives the busy share since the one before.
fn note_cpu(now: (u64, u64, Instant)) -> Option<u64> {
    let mut m = CPU.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(p) = m.last.and_then(|last| busy_pct((last.0, last.1), (now.0, now.1))) {
        m.pct = Some(p);
    }
    m.last = Some(now);
    m.pct
}

async fn cpu_busy() -> Option<u64> {
    {
        let m = CPU.lock().unwrap_or_else(|e| e.into_inner());
        if m.pct.is_some() && m.last.is_some_and(|last| last.2.elapsed() <= METER_FRESH) {
            return m.pct;
        }
    }
    // The meter has not run yet: two readings, half a second apart.
    note_cpu(read_cpu()?);
    tokio::time::sleep(Duration::from_millis(500)).await;
    note_cpu(read_cpu()?)
}

/// In use: MemTotal − MemAvailable, so the page cache the kernel gives back counts as free.
fn memory(meminfo: &str) -> Value {
    let kb = |key: &str| {
        meminfo.lines().find_map(|l| l.strip_prefix(key)?.strip_prefix(':')?.split_whitespace().next()?.parse::<u64>().ok()).map(|k| k * 1024)
    };
    let (total, free) = match (kb("MemTotal"), kb("MemAvailable")) {
        (Some(t), Some(a)) if t > 0 => (t, a),
        _ => (0, 0),
    };
    let used = total.saturating_sub(free);
    let pct = if total > 0 { (100.0 * used as f64 / total as f64).round() as u64 } else { 0 };
    json!({ "used": used, "total": total, "pct": pct })
}

/// Like df: the share is of what a user can fill, so blocks kept for root do not count.
fn disk(root: &Path) -> Value {
    let Some(s) = fs_space(root) else { return Value::Null };
    let used = s.total.saturating_sub(s.free);
    let room = used + s.avail;
    let pct = if room > 0 { (100.0 * used as f64 / room as f64).round() as u64 } else { 0 };
    json!({ "path": WORKSPACE, "used": used, "total": s.total, "pct": pct })
}

/// A disk's size and free space, in bytes; `avail` is what a user who is not root may fill.
pub(crate) struct Space {
    pub total: u64,
    pub free: u64,
    pub avail: u64,
}

/// statvfs(3) of the disk that holds `path`.
pub(crate) fn fs_space(path: &Path) -> Option<Space> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: a valid C string and a zeroed plain-data struct that the call fills in.
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut s) } != 0 {
        return None;
    }
    let unit = if s.f_frsize > 0 { s.f_frsize as u64 } else { s.f_bsize as u64 };
    Some(Space { total: s.f_blocks as u64 * unit, free: s.f_bfree as u64 * unit, avail: s.f_bavail as u64 * unit })
}

// ---- tests --------------------------------------------------------------------------------

/// A fresh folder of the test's own under the temp dir.
#[cfg(test)]
pub(crate) fn test_dir(tag: &str) -> PathBuf {
    static N: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!("lizard-bot-cf-{}-{tag}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panel_paths_map_under_the_root_and_dots_never_climb_out() {
        let root = Path::new("/tmp/lb-root");
        assert_eq!(map_path(root, "/workspace"), PathBuf::from("/tmp/lb-root"));
        assert_eq!(map_path(root, "/workspace/"), PathBuf::from("/tmp/lb-root"));
        assert_eq!(map_path(root, "/workspace/app/src/main.rs"), PathBuf::from("/tmp/lb-root/app/src/main.rs"));
        assert_eq!(map_path(root, "/workspace/app/./../b"), PathBuf::from("/tmp/lb-root/b"));
        assert_eq!(map_path(root, "/workspace/../etc/passwd"), PathBuf::from("/etc/passwd"));
        assert_eq!(map_path(root, "/workspace/a/../../../x"), PathBuf::from("/x"));
        assert_eq!(map_path(root, "../x"), PathBuf::from("/x"));
        assert_eq!(map_path(root, "app/x"), PathBuf::from("/tmp/lb-root/app/x"));
        assert_eq!(map_path(root, "/workspacefoo/x"), PathBuf::from("/workspacefoo/x"));
        assert_eq!(map_path(root, "/tmp/f.png"), PathBuf::from("/tmp/f.png"));
        assert_eq!(map_path(Path::new(WORKSPACE), "/workspace/a"), PathBuf::from("/workspace/a"));
    }

    #[test]
    fn preview_slices_check_bounds_and_file_identity() {
        use std::os::unix::fs::MetadataExt;
        let root = test_dir("range");
        let file = root.join("clip");
        std::fs::write(&file, b"abcdef").unwrap();
        let m = file.metadata().unwrap();
        let key = format!("{}:{}:{}.{:09}:{}", m.dev(), m.ino(), m.ctime(), m.ctime_nsec(), m.len());
        let mut req = json!({"path":"/workspace/clip","offset":1,"length":3,"identity":key});
        assert_eq!(range_in(&root, &req).unwrap(), b"bcd");
        req["offset"] = json!(4);
        assert!(range_in(&root, &req).is_none());
        req["offset"] = json!(1);
        req["path"] = json!("/workspace/../clip");
        assert!(range_in(&root, &req).is_none());
        req["path"] = json!("/workspace/clip");
        std::fs::write(file, b"another clip").unwrap();
        assert!(range_in(&root, &req).is_none());
    }

    #[test]
    fn the_root_comes_from_lizard_bot_root() {
        // The only test that sets the variable; every other one passes its root.
        let dir = test_dir("env");
        let before = std::env::var_os("LIZARD_BOT_ROOT");
        std::env::set_var("LIZARD_BOT_ROOT", &dir);
        let (r, p) = (root(), real_path("/workspace/x/../y"));
        match before {
            Some(v) => std::env::set_var("LIZARD_BOT_ROOT", v),
            None => std::env::remove_var("LIZARD_BOT_ROOT"),
        }
        assert_eq!(r, dir);
        assert_eq!(p, dir.join("y"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn folders_list_with_git_marks_and_without_hidden_ones() {
        let root = test_dir("dirs");
        for d in ["b", "Zed", "apple", "1st", ".hidden", "lost+found", "repo/.git"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        std::fs::write(root.join("file.txt"), "x").unwrap();
        let out = list_dirs_in(&root, &json!({ "type": "cloudListDirs", "reqId": 7 }));
        assert_eq!(out["type"], "cloudDirs");
        assert_eq!(out["reqId"], 7);
        assert_eq!(out["root"], "/workspace");
        let names: Vec<&str> = out["dirs"].as_array().unwrap().iter().map(|d| d["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["1st", "apple", "b", "repo", "Zed"]);
        assert_eq!(out["dirs"][3], json!({ "name": "repo", "path": "/workspace/repo", "git": true }));
        assert_eq!(out["dirs"][0]["git"], false);
        let gone = list_dirs_in(&root.join("missing"), &json!({}));
        assert_eq!(gone["dirs"], json!([]));
        assert!(gone.get("reqId").is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn mkdir_takes_one_plain_name() {
        let root = test_dir("mkdir");
        let ok = make_dir_in(&root, &json!({ "reqId": "r1", "name": " my app " }));
        assert_eq!(ok, json!({ "type": "cloudDone", "reqId": "r1", "ok": true, "path": "/workspace/my app" }));
        assert!(root.join("my app").is_dir());
        assert_eq!(make_dir_in(&root, &json!({ "name": "my app" }))["ok"], true);
        let long = "n".repeat(101);
        for bad in ["", ".", "..", " .. ", "../x", "a/b", "/etc", "x\\y", "ünï", " lead/../../x", long.as_str()] {
            let out = make_dir_in(&root, &json!({ "reqId": 1, "name": bad }));
            assert_eq!(out["ok"], false, "{bad:?}");
            assert_eq!(out["error"], "Use letters, digits, dots, dashes and underscores.");
        }
        assert!(!root.join("x").exists() && !root.join("a").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn clone_names_and_addresses() {
        assert_eq!(clone_name("https://github.com/owner/repo.git"), "repo");
        assert_eq!(clone_name("https://github.com/owner/repo/"), "repo");
        assert_eq!(clone_name("git@github.com:owner/my.repo.git"), "my.repo");
        assert_eq!(clone_name("git@host:repo.git"), "git-host-repo");
        assert_eq!(clone_name("https://h/a b%c"), "a-b-c");
        assert_eq!(clone_name("https://h/.."), "..");
        assert!(clone_url_ok("https://x/y") && clone_url_ok("git@h:o/r.git"));
        for bad in ["", "http://x/y", "file:///etc", "https://", "https://a b", "--upload-pack=x", "ssh://h/r"] {
            assert!(!clone_url_ok(bad), "{bad}");
        }
    }

    #[tokio::test]
    async fn clone_refuses_bad_urls_and_stays_in_the_root() {
        let root = test_dir("clone");
        let out = clone_in(&root, &json!({ "reqId": 3, "url": "file:///etc" })).await;
        assert_eq!(out, json!({ "type": "cloudDone", "reqId": 3, "ok": false, "error": "Paste an https:// or git@ repository URL." }));
        // "https://h/.." names its folder "..": it becomes "..-2" inside the root, as in Node.
        assert_eq!(free_name(&root, &clone_name("https://h/..")), "..-2");
        assert_eq!(free_name(&root, "."), ".-2");
        std::fs::create_dir_all(root.join("repo")).unwrap();
        assert_eq!(free_name(&root, "repo"), "repo-2");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn clone_runs_git_into_a_new_folder() {
        let root = test_dir("git");
        let src = test_dir("git-src");
        let made = std::process::Command::new("git").args(["init", "-q"]).arg(&src).status();
        if !made.map(|s| s.success()).unwrap_or(false) {
            eprintln!("no git here: skipped");
            return;
        }
        let ok = git_clone(&root, &src.to_string_lossy(), "src").await;
        assert_eq!(ok, json!({ "ok": true, "path": "/workspace/src" }));
        assert!(root.join("src/.git").is_dir());
        // A failed clone answers with git's own words and leaves no folder.
        let bad = git_clone(&root, &root.join("nope").to_string_lossy(), "nope").await;
        assert_eq!(bad["ok"], false);
        assert!(!bad["error"].as_str().unwrap().is_empty());
        assert!(!root.join("nope").exists());
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(src).unwrap();
    }

    #[test]
    fn files_go_out_in_512k_pieces() {
        let root = test_dir("read");
        let data: Vec<u8> = (0..FILE_CHUNK * 2 + 1000).map(|i| (i % 251) as u8).collect();
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::write(root.join("app/out.bin"), &data).unwrap();
        let frames: Vec<Value> = read_file_in(&root, &json!({ "reqId": 9, "path": "/workspace/app/./out.bin" })).collect();
        assert_eq!(frames.len(), 3);
        let mut got = Vec::new();
        for (i, f) in frames.iter().enumerate() {
            assert_eq!(f["type"], "cloudFile");
            assert_eq!(f["reqId"], 9);
            assert_eq!(f["seq"], i as u64);
            assert_eq!(f["done"], i == 2);
            assert_eq!(f["size"], data.len() as u64);
            assert_eq!(f["name"], "out.bin");
            got.extend(base64::engine::general_purpose::STANDARD.decode(f["data"].as_str().unwrap()).unwrap());
        }
        assert_eq!(got, data);
        std::fs::write(root.join("empty"), b"").unwrap();
        let empty: Vec<Value> = read_file_in(&root, &json!({ "reqId": 1, "path": "/workspace/empty" })).collect();
        assert_eq!(empty, vec![json!({ "type": "cloudFile", "reqId": 1, "seq": 0, "data": "", "done": true, "size": 0, "name": "empty" })]);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn file_reads_refuse_folders_missing_files_escapes_and_giants() {
        let base = test_dir("read-bad");
        let ws = base.join("ws");
        std::fs::create_dir_all(ws.join("dir")).unwrap();
        std::fs::write(base.join("outside.txt"), "not the panel's").unwrap();
        let one = |path: &str| {
            let f: Vec<Value> = read_file_in(&ws, &json!({ "reqId": 2, "path": path })).collect();
            assert_eq!(f.len(), 1, "{path}");
            f[0].clone()
        };
        assert_eq!(one("/workspace/dir"), json!({ "type": "cloudFile", "reqId": 2, "done": true, "error": "Not a file" }));
        assert_eq!(one(""), json!({ "type": "cloudFile", "reqId": 2, "done": true, "error": "Not a file" }));
        assert_eq!(one("/workspace/missing")["error"], "No such file in the cloud");
        // The ".." is spent on the panel's path: /workspace/../outside.txt is /outside.txt, not
        // the file next to the root.
        assert_eq!(one("/workspace/../outside.txt")["error"], "No such file in the cloud");
        let big = std::fs::File::create(ws.join("big")).unwrap();
        big.set_len(FILE_MAX + 1).unwrap();
        assert_eq!(one("/workspace/big")["error"], "The file is larger than 1 GB");
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn proc_numbers_parse() {
        assert_eq!(cpu_times("cpu  10 0 10 70 10 0 0 0 0 0\ncpu0 1 2 3 4\n"), Some((80, 100)));
        assert_eq!(cpu_times("intr 1\n"), None);
        assert_eq!(busy_pct((80, 100), (130, 200)), Some(50));
        assert_eq!(busy_pct((80, 100), (80, 100)), None);
        assert_eq!(busy_pct((80, 100), (300, 200)), Some(0));
        let info = "MemTotal:       1000 kB\nMemFree:          10 kB\nMemAvailable:    250 kB\n";
        assert_eq!(memory(info), json!({ "used": 768000, "total": 1024000, "pct": 75 }));
        assert_eq!(memory(""), json!({ "used": 0, "total": 0, "pct": 0 }));
    }

    #[test]
    fn the_meter_keeps_one_minute() {
        let mut past = VecDeque::new();
        for i in 0..100 {
            keep_past(&mut past, (i, 100 - i));
        }
        assert_eq!((past.len(), past.front(), past.back()), (METER_KEEPS, Some(&(69, 31)), Some(&(99, 1))));
        assert_eq!(METER_EVERY * (METER_KEEPS as u32 - 1), Duration::from_secs(60));
    }

    #[tokio::test]
    async fn stats_report_the_root_disk_as_workspace() {
        let root = test_dir("stats");
        let out = stats_in(&root, &json!({ "type": "cloudStats", "reqId": 5 })).await;
        assert_eq!(out["type"], "cloudStats");
        assert_eq!(out["reqId"], 5);
        assert!(out["cores"].as_u64().unwrap() >= 1);
        assert!(out["load"].is_number());
        assert!(out["mem"]["total"].is_u64() && out["mem"]["pct"].as_u64().unwrap() <= 100);
        assert_eq!(out["disk"]["path"], "/workspace");
        assert!(out["disk"]["total"].as_u64().unwrap() > 0);
        assert!(out["disk"]["pct"].as_u64().unwrap() <= 100);
        assert_eq!(out["history"]["every"], 2000);
        assert_eq!(out["history"]["cpu"].as_array().unwrap().len(), out["history"]["mem"].as_array().unwrap().len());
        if Path::new("/proc/stat").exists() {
            assert!(out["cpu"].as_u64().unwrap() <= 100);
        } else {
            assert!(out["cpu"].is_null());
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn attachment_names_stay_inside_their_folder() {
        assert_eq!(attach_name("../../etc/passwd"), "passwd");
        assert_eq!(attach_name("C:\\Users\\me\\report.pdf"), "report.pdf");
        assert_eq!(attach_name(""), "file");
        assert_eq!(attach_name(".."), "file");
        assert_eq!(attach_name("a/.."), "file");
        assert_eq!(attach_name("x/"), "file");
        assert_eq!(attach_name(" ta\u{1}b.txt "), "tab.txt");
        let short = attach_name(&format!("{}.pdf", "n".repeat(200)));
        assert_eq!(short.len(), 120);
        assert!(short.ends_with("n.pdf"));
    }

    #[test]
    fn base64_reads_like_node() {
        assert_eq!(decode_b64("aGk=").unwrap(), b"hi");
        assert_eq!(decode_b64("aGk").unwrap(), b"hi");
        assert_eq!(decode_b64(" aG\nk= ").unwrap(), b"hi");
        assert_eq!(decode_b64("-_8").unwrap(), vec![0xfb, 0xff]);
        assert_eq!(decode_b64("").unwrap(), b"");
        assert!(decode_b64("a!b").is_err());
    }

    #[test]
    fn stash_saves_each_file_in_its_own_folder() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_dir("stash");
        let b64 = base64::engine::general_purpose::STANDARD.encode(b"%PDF-1.4");
        let a = stash_in(&dir, 1, &json!({ "type": "stashFile", "id": "chat1", "reqId": 4, "name": "../../r.pdf", "data": b64 }));
        let path = dir.join("1").join("r.pdf");
        assert_eq!(a, json!({ "type": "fileStashed", "id": "chat1", "reqId": 4, "ok": true, "name": "r.pdf", "path": path.to_string_lossy() }));
        assert_eq!(std::fs::read(&path).unwrap(), b"%PDF-1.4");
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(dir.join("1")).unwrap().permissions().mode() & 0o777, 0o700);
        let b = stash_in(&dir, 2, &json!({ "name": "r.pdf", "data": b64 }));
        assert_eq!(b["id"], "default");
        assert_ne!(b["path"], a["path"]);
        // A failure still names the file.
        std::fs::write(dir.join("3"), "in the way").unwrap();
        let c = stash_in(&dir, 3, &json!({ "id": "c", "reqId": 5, "name": "x.txt", "data": "" }));
        assert_eq!(c["ok"], false);
        assert_eq!(c["name"], "x.txt");
        assert!(c["error"].is_string() && c.get("path").is_none());
        assert!(stash_dir().ends_with(format!("lizard-studio-files-{}", std::process::id())));
        std::fs::remove_dir_all(dir).unwrap();
    }
}

//! Past conversations from Claude Code's own session files (~/.claude/projects/<dir>/<id>.jsonl):
//! the panel's history pages, newest first, and rewind's cut of the file. Ported from the Node
//! host (claude-host.mjs: "transcript replay", "paged transcript", "rewind"); frames and field
//! names match it, since the panel speaks that protocol.

use crate::log;
use crate::util::home;
use serde::de::{DeserializeSeed, IgnoredAny, MapAccess, Visitor};
use serde_json::value::RawValue;
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

/// Real user turns per page; a page also stops at the first turn past PAGE_BYTES.
const PAGE_TURNS: u64 = 30;
const PAGE_BYTES: u64 = 1_500_000;
/// The least a page with a byte budget asks for.
const MIN_PAGE_BYTES: u64 = 4_000;
/// An index is a few numbers per event, so many fit; the least recently read goes first.
const INDEX_MAX: usize = 32;
/// The bytes just before the indexed end, checked on every read to notice a file rewritten in
/// place (rewind cuts it, then the session appends again). Enough to hold a line's own id and
/// time: the last fields of every line are the same.
const SIG_BYTES: u64 = 1024;
/// A file is scanned in pieces of this size, a few at a time.
const SCAN_BYTES: u64 = if cfg!(test) { 64 << 10 } else { 1 << 20 };
const SCAN_THREADS: usize = 4;
/// An index is kept on disk once this much of its file would have to be scanned again without
/// it: a few ms of work. Most chats are smaller and have none.
const KEEP_BYTES: u64 = if cfg!(test) { 128 << 10 } else { 2 << 20 };
/// The most indexes kept on disk (the newest chats').
const KEEP_MAX: usize = 500;
/// A bigger page goes as `transcriptPart` pieces: the Node host's cap, under Chrome's 1 MB
/// limit for one native message.
const MAX_FRAME: usize = 900 * 1024;
const PART_BYTES: usize = 100_000;
/// The old unpaged replay's batch size.
const BATCH_BYTES: usize = 700_000;
/// Wrappers Claude Code puts around text it adds to a user line. A line with nothing else
/// shows as a note in the panel, not a bubble, so it is not a turn.
const SYNTH_TAGS: [&str; 5] =
    ["task-notification", "system-reminder", "local-command-stdout", "local-command-stderr", "local-command-caveat"];

/// Claude names a project folder after its path: every character that is not a letter or a
/// digit becomes "-" (/workspace/app → -workspace-app). Session ids are unique, so any folder
/// holding the file will do when the path changed.
pub fn find(session_id: &str, cwd: Option<&str>) -> Option<PathBuf> {
    if session_id.is_empty() || session_id.contains('/') || session_id.contains("..") {
        return None;
    }
    if let Some(path) = crate::acp::transcript(session_id) {
        return path.is_file().then_some(path);
    }
    if let Some(path) = crate::incognito::transcript(session_id) {
        return Some(path);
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

// ---- history pages ------------------------------------------------------------------------

/// A `loadTranscript` message, as the panel sends it.
pub struct HistoryRequest {
    /// The chat (`msg.id`, or "default").
    pub id: String,
    pub session_id: String,
    pub cwd: Option<String>,
    /// Echoed back so the panel can match the reply to its request.
    pub request_id: Value,
    /// The previous page's `nextCursor` ({kind:"claude", end}); empty for the newest page.
    pub cursor: Value,
    /// Every panel today asks for pages; without it the whole file goes, oldest first.
    pub paged: bool,
    /// A small opening page. Older clients and scrollback keep the full page.
    pub recent: bool,
    /// The page's byte budget (`pageBytes`): past it, the page opens at the nearest step of a
    /// turn, not only at a turn, so the newest messages come first and fast however long the
    /// turn. None: whole turns, as before.
    pub bytes: Option<u64>,
    /// The last snapshot the reader displayed, only on a live refresh.
    pub after: Option<String>,
    /// The `revision` of the newest page the app kept (`ifRevision`): when the file is still that
    /// one, the answer is `unchanged` with no events, and the app shows its own copy.
    pub kept: Option<String>,
}

impl HistoryRequest {
    /// The panel also sends `excludeTurnIds` and `backgroundRestore`; only Codex history uses
    /// them, and the Node Claude host never reads them, so neither does this.
    pub fn from_msg(id: &str, msg: &Value) -> Self {
        HistoryRequest {
            id: id.to_owned(),
            session_id: msg.get("sessionId").and_then(Value::as_str).unwrap_or("").to_owned(),
            cwd: msg.get("cwd").and_then(Value::as_str).filter(|c| !c.is_empty()).map(str::to_owned),
            request_id: msg.get("requestId").cloned().unwrap_or(Value::Null),
            cursor: msg.get("cursor").cloned().unwrap_or(Value::Null),
            paged: truthy(msg.get("paged")),
            recent: msg.get("recent").and_then(Value::as_bool) == Some(true),
            bytes: msg.get("pageBytes").and_then(Value::as_u64).map(|b| b.clamp(MIN_PAGE_BYTES, PAGE_BYTES)),
            after: msg.get("afterRevision").and_then(Value::as_str).filter(|s| s.len() <= 100).map(str::to_owned),
            kept: msg.get("ifRevision").and_then(Value::as_str).filter(|s| s.len() <= 100).map(str::to_owned),
        }
    }
}

fn revision(meta: &std::fs::Metadata) -> String {
    format!("{}-{}-{}-{}", meta.ino(), meta.len(), meta.mtime(), meta.mtime_nsec())
}

/// A result can precede the writer flushing its journal. Wait on metadata,
/// without locking the history index or tying up a runtime thread.
pub async fn wait_for_write(path: &Path, previous: &str) {
    for ms in [20, 30, 45, 65, 95, 140, 200, 280, 300, 325] {
        let Ok(meta) = tokio::fs::metadata(path).await else { return };
        if revision(&meta) != previous { return; }
        tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
    }
}

/// The frames that answer a `loadTranscript`, in order. Paged: one `transcript` page (or its
/// `transcriptPart` pieces), or one `missing`/`error` reply. It reads files and may wait for
/// another read of the same chat, so call it from `spawn_blocking`.
pub fn history_page(req: &HistoryRequest) -> Vec<Value> {
    let file = find(&req.session_id, req.cwd.as_deref());
    if req.paged {
        page(&INDEXES, req, file)
    } else {
        whole(req, file)
    }
}

/// Where each visible event sits in a session file, so a page parses only its own lines and a
/// file that grew is indexed from where the last read stopped. A live session appends after
/// every message, and reading a 100 MB file for each page is slow.
struct Index {
    ino: u64,
    /// Bytes indexed so far: just past the last complete line.
    offset: u64,
    /// The bytes before `offset`, to notice a rewrite.
    sig: Vec<u8>,
    turn_count: u32,
    /// The first event that is a turn.
    first_turn: Option<usize>,
    /// The last line indexed is Claude's (an assistant line).
    last_assistant: bool,
    lines: Vec<Line>,
    /// `offset` of the copy on disk; 0 without one.
    kept: u64,
}

struct Line {
    start: u64,
    /// Its length, without the newline.
    len: u32,
    /// Its bytes less the screenshots it won't send: the page budget's measure.
    size: u32,
    /// Its turn number, or 0 for an event that is not a turn.
    turn: u32,
    /// A page may open here: a turn, or the first of Claude's lines after anything else (a tool
    /// result, say). Never between a tool call and its result, or between the blocks of one
    /// message, so every result on a page has its call on the page.
    cut: bool,
}

impl Index {
    fn empty(ino: u64) -> Self {
        Index { ino, offset: 0, sig: Vec::new(), turn_count: 0, first_turn: None, last_assistant: false, lines: Vec::new(), kept: 0 }
    }

    fn push(&mut self, start: u64, len: u32, seen: Seen) {
        let turn = if seen.turn { self.turn_count += 1; self.turn_count } else { 0 };
        if seen.turn && self.first_turn.is_none() {
            self.first_turn = Some(self.lines.len());
        }
        let cut = seen.turn || (seen.assistant && !self.last_assistant);
        self.last_assistant = seen.assistant;
        self.lines.push(Line { start, len, size: u64::from(len).saturating_sub(seen.unsent) as u32, turn, cut });
    }

    // The copy on disk: KEPT_MARK, inode, offset, last_assistant, the signature's length and
    // bytes, then 17 bytes a line, then a checksum. Numbers and bytes of the file's last line,
    // no more of its words. Anything odd about it, and the file is scanned as if it were not there.
    fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(48 + self.sig.len() + self.lines.len() * 17);
        out.extend(KEPT_MARK);
        out.extend(self.ino.to_le_bytes());
        out.extend(self.offset.to_le_bytes());
        out.push(self.last_assistant as u8);
        out.extend((self.sig.len() as u32).to_le_bytes());
        out.extend(&self.sig);
        for l in &self.lines {
            out.extend(l.start.to_le_bytes());
            out.extend(l.len.to_le_bytes());
            out.extend(l.size.to_le_bytes());
            out.push((l.turn > 0) as u8 | (l.cut as u8) << 1);
        }
        out.extend(checksum(&out).to_le_bytes());
        out
    }

    fn decode(data: &[u8]) -> Option<Index> {
        let (body, sum) = data.split_at_checked(data.len().checked_sub(8)?)?;
        if checksum(body).to_le_bytes() != sum { return None; }
        let (ino, offset) = kept_head(body)?;
        let rest = &body[KEPT_HEAD..];
        let (last, rest) = rest.split_first()?;
        let (n, rest) = rest.split_first_chunk::<4>()?;
        let (sig, rest) = rest.split_at_checked(u32::from_le_bytes(*n) as usize)?;
        let mut ix = Index { offset, sig: sig.to_vec(), last_assistant: *last != 0, kept: offset, ..Index::empty(ino) };
        ix.lines.reserve_exact(rest.len() / 17);
        for r in rest.chunks_exact(17) {
            let four = |at: usize| u32::from_le_bytes([r[at], r[at + 1], r[at + 2], r[at + 3]]);
            let turn = if r[16] & 1 != 0 { ix.turn_count += 1; ix.turn_count } else { 0 };
            if turn == 1 { ix.first_turn = Some(ix.lines.len()); }
            ix.lines.push(Line { start: four(0) as u64 | (four(4) as u64) << 32, len: four(8), size: four(12), turn, cut: r[16] & 2 != 0 });
        }
        Some(ix)
    }
}

/// Changes whenever the format does, or what counts as a turn or an event.
const KEPT_MARK: &[u8; 8] = b"LBINDEX1";
const KEPT_HEAD: usize = 24;

/// The inode and the offset a kept index is for.
fn kept_head(data: &[u8]) -> Option<(u64, u64)> {
    let rest = data.strip_prefix(KEPT_MARK)?;
    let (ino, rest) = rest.split_first_chunk::<8>()?;
    Some((u64::from_le_bytes(*ino), u64::from_le_bytes(*rest.first_chunk::<8>()?)))
}

fn checksum(data: &[u8]) -> u64 {
    data.chunks(8).fold(0xcbf2_9ce4_8422_2325 ^ data.len() as u64, |h, c| {
        let mut word = [0; 8];
        word[..c.len()].copy_from_slice(c);
        (h ^ u64::from_le_bytes(word)).wrapping_mul(0x0100_0000_01b3).rotate_left(29)
    })
}

/// A chat's index, behind its own lock: it is held for a whole read, so rewind never cuts the
/// file in the middle of one, and no chat waits for another.
type Slot = Arc<Mutex<Option<Index>>>;

/// Indexes of recently read files, least recently read first, and the folder that keeps the big
/// ones across restarts (a release restarts the host, many times a day).
struct Indexes {
    slots: Mutex<Vec<(PathBuf, Slot)>>,
    dir: OnceLock<PathBuf>,
    /// Files whose copy on disk is missing or old (keep_indexes).
    grown: Mutex<Vec<PathBuf>>,
}

impl Indexes {
    const fn new() -> Self {
        Indexes { slots: Mutex::new(Vec::new()), dir: OnceLock::new(), grown: Mutex::new(Vec::new()) }
    }

    fn slot(&self, file: &Path) -> Slot {
        let mut slots = lock(&self.slots);
        let entry = match slots.iter().position(|(p, _)| p == file) {
            Some(i) => slots.remove(i),
            None => (file.to_owned(), Slot::default()),
        };
        let slot = entry.1.clone();
        slots.push(entry);
        // One in use stays: a second lock for the same file would let rewind cut it mid-read.
        while slots.len() > INDEX_MAX {
            let Some(i) = slots.iter().position(|(_, s)| Arc::strong_count(s) == 1) else { break };
            slots.remove(i);
        }
        slot
    }

    fn kept_path(&self, file: &Path) -> Option<PathBuf> {
        use sha2::Digest;
        use std::os::unix::ffi::OsStrExt;
        let name = sha2::Sha256::digest(file.as_os_str().as_bytes());
        Some(self.dir.get()?.join(name[..16].iter().map(|b| format!("{b:02x}")).collect::<String>()))
    }

    fn load(&self, file: &Path) -> Option<Index> {
        Index::decode(&std::fs::read(self.kept_path(file)?).ok()?)
    }

    fn store(&self, file: &Path, index: &mut Index) {
        static WRITING: Mutex<()> = Mutex::new(());
        let Some(path) = self.kept_path(file) else { return };
        let _one = lock(&WRITING);
        if crate::util::write_private(&path, &index.encode()).is_ok() {
            index.kept = index.offset;
        }
    }

    /// Keeps the file's index on disk when it covers much more than the copy there.
    fn keep(&self, file: &Path) {
        let Some(slot) = lock(&self.slots).iter().find(|(p, _)| p == file).map(|(_, s)| s.clone()) else { return };
        let mut index = lock(&slot);
        if let Some(ix) = index.as_mut().filter(|ix| ix.offset >= ix.kept + KEEP_BYTES) {
            self.store(file, ix);
        }
    }

    fn forget(&self, file: &Path) {
        if let Some(path) = self.kept_path(file) {
            let _ = std::fs::remove_file(path);
        }
    }

    /// Indexes the big files that have none on disk, or an old one, newest first, so the first
    /// look at any chat is quick. Works on its own copies: a chat being read waits for nothing.
    fn warm(&self, mut files: Vec<PathBuf>) {
        let Some(dir) = self.dir.get() else { return };
        files.retain(|f| f.metadata().is_ok_and(|m| m.len() >= KEEP_BYTES));
        files.sort_by_cached_key(|f| std::cmp::Reverse(f.metadata().and_then(|m| m.modified()).ok()));
        files.truncate(KEEP_MAX);
        let wanted: std::collections::HashSet<PathBuf> = files.iter().filter_map(|f| self.kept_path(f)).collect();
        for old in std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()) {
            if !wanted.contains(&old) {
                let _ = std::fs::remove_file(old);
            }
        }
        for file in files {
            let began = std::time::Instant::now();
            let Ok(meta) = file.metadata() else { continue };
            let mut head = [0; KEPT_HEAD];
            let kept = self.kept_path(&file).and_then(|p| File::open(p).ok()?.read_exact(&mut head).ok()).and_then(|()| kept_head(&head));
            if kept.is_some_and(|(ino, offset)| ino == meta.ino() && meta.len() >= offset && meta.len() - offset < KEEP_BYTES) { continue; }
            let index = File::open(&file).and_then(|f| refresh(&f, self.load(&file), 1));
            if let Ok(mut ix) = index {
                if ix.offset > ix.kept { self.store(&file, &mut ix); }
            }
            // Half the time at most, so the disk and a core stay free for the chats.
            std::thread::sleep(began.elapsed());
        }
    }
}

static INDEXES: Indexes = Indexes::new();

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Where the host keeps what it learned about the session files. Call it before anything reads
/// one; without it nothing is kept.
pub fn keep_in(state: &Path) {
    let dir = state.join("chat-index");
    if std::fs::create_dir_all(&dir).is_ok() {
        let _ = INDEXES.dir.set(dir);
    }
    let _ = PAST_FILE.set(state.join("past-chats.json"));
}

/// Writes down what the pages read so far learned, after they went out.
pub fn keep_indexes() {
    let grown = std::mem::take(&mut *lock(&INDEXES.grown));
    for file in grown.iter().filter(|f| !crate::incognito::owns(f)) { INDEXES.keep(file); }
}

/// See Indexes::warm. For a thread of its own: it lowers the thread's priority.
pub fn warm_indexes() {
    // On Linux this is the calling thread's, not the process's.
    unsafe { libc::setpriority(libc::PRIO_PROCESS, 0, 19) };
    let mut files = message_files(&home().join(".claude").join("projects"));
    for agent in crate::acp::AGENTS {
        files.extend(message_files(&crate::acp::root(agent)));
    }
    INDEXES.warm(files);
}

/// One page: its events, where the page before it ends, and (newest page only) the turn count
/// that the panel's next live turn continues from.
struct Page {
    events: Vec<Value>,
    next: Option<usize>,
    total_turns: Option<u64>,
    /// It opens in the middle of a turn: the turn's start is on the page before it.
    continues: bool,
}

fn page(indexes: &Indexes, req: &HistoryRequest, file: Option<PathBuf>) -> Vec<Value> {
    let mut reply = json!({ "type": "transcript", "id": req.id, "sessionId": req.session_id,
        "requestId": req.request_id, "paged": true, "done": true });
    let Some(file) = file else {
        reply["events"] = json!([]);
        reply["missing"] = json!(true);
        return vec![reply];
    };
    let turns = if req.recent && req.cursor.is_null() { 3 } else { PAGE_TURNS };
    // Capture before reading. An append during the read should trigger an
    // extra read at worst, never suppress a newer version.
    if req.cursor.is_null() {
        if let Ok(meta) = file.metadata() {
            let now = revision(&meta);
            let same = req.kept.as_deref() == Some(now.as_str());
            reply["revision"] = json!(now);
            if same {
                reply["events"] = json!([]);
                reply["unchanged"] = json!(true);
                return vec![reply];
            }
        }
    }
    match read_page_with_limit(indexes, &file, &req.cursor, turns, req.bytes) {
        Ok(page) => {
            reply["events"] = Value::Array(page.events);
            if page.continues {
                reply["continues"] = json!(true);
            }
            reply["nextCursor"] = page.next.map_or(Value::Null, |end| json!({ "kind": "claude", "end": end }));
            if let Some(n) = page.total_turns {
                reply["totalTurns"] = json!(n);
            }
            split_page(reply, req)
        }
        Err(e) => {
            log!("transcript page failed {}: {e}", file.display());
            reply["events"] = json!([]);
            reply["error"] = json!(e.to_string());
            vec![reply]
        }
    }
}

/// Pages go newest first: the last turns now, earlier ones when the panel scrolls up. Each
/// real user turn carries `historyTurnIndex`, counted as rewind counts, so editing an old
/// message cuts the right line.
fn read_page_with_limit(indexes: &Indexes, file: &Path, cursor: &Value, limit: u64, budget: Option<u64>) -> io::Result<Page> {
    let slot = indexes.slot(file);
    let mut slot = lock(&slot);
    let f = File::open(file)?;
    // Put back only after a good read, so a failed one starts from scratch next time.
    let old = slot.take().or_else(|| (f.metadata().ok()?.len() >= KEEP_BYTES).then(|| indexes.load(file)).flatten());
    let mut index = refresh(&f, old, SCAN_THREADS)?;
    let page = match cut_page(&f, &index, cursor, limit, budget) {
        // The index does not fit the file: rewritten under it, or a line glance() took wrong.
        Err(e) if e.kind() != io::ErrorKind::NotFound => {
            log!("transcript index rebuilt {}: {e}", file.display());
            index = Index::empty(f.metadata()?.ino());
            index_lines(&f, &mut index, f.metadata()?.len(), SCAN_THREADS, look)?;
            cut_page(&f, &index, cursor, limit, budget)?
        }
        page => page?,
    };
    if index.offset >= index.kept + KEEP_BYTES {
        let mut grown = lock(&indexes.grown);
        if !grown.iter().any(|f| f == file) { grown.push(file.to_owned()); }
    }
    *slot = Some(index);
    Ok(page)
}

fn cut_page(f: &File, index: &Index, cursor: &Value, limit: u64, budget: Option<u64>) -> io::Result<Page> {
    let asked = cursor_end(cursor);
    let total = index.lines.len();
    let end = asked.map_or(total, |e| e.min(total));
    let (mut start, mut turns, mut bytes) = (end, 0u64, 0u64);
    while start > 0 {
        start -= 1;
        // The line's size on disk less its screenshots stands in for its event's: close
        // enough for a soft budget, and no parse.
        bytes += u64::from(index.lines[start].size);
        if index.lines[start].turn > 0 {
            turns += 1;
            if turns >= limit || bytes > PAGE_BYTES {
                break;
            }
        }
        if budget.is_some_and(|b| bytes >= b) && index.lines[start].cut {
            break;
        }
    }
    // A page opens on a user turn; events before the first turn go with the file's first page.
    if start > 0 && index.first_turn.map_or(true, |t| t >= start) {
        start = 0;
    }
    let events = read_events(f, &index.lines[start..end])?;
    let continues = start > 0 && start < end && index.lines[start].turn == 0;
    Ok(Page { events, next: (start > 0).then_some(start), total_turns: asked.is_none().then_some(index.turn_count.into()), continues })
}

/// `cursor.end` as the Node host reads it: no cursor means the newest page; a cursor without a
/// usable number means the very start.
fn cursor_end(cursor: &Value) -> Option<usize> {
    if !truthy(Some(cursor)) {
        return None;
    }
    let end = match cursor.get("end") {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(0.0),
        _ => 0.0,
    };
    // Negative and NaN become 0, fractions round down.
    Some(end as usize)
}

/// The file's index brought up to date: built again if the file was replaced or rewritten under
/// the indexed part, extended if it only grew.
fn refresh(f: &File, old: Option<Index>, threads: usize) -> io::Result<Index> {
    let meta = f.metadata()?;
    let (ino, size) = (meta.ino(), meta.len());
    let fresh = |ix: &Index| {
        ix.ino == ino
            && size >= ix.offset
            && (ix.sig.is_empty()
                || read_span(f, ix.offset - ix.sig.len() as u64, ix.offset).ok().as_deref() == Some(&ix.sig[..]))
    };
    let mut index = old.filter(fresh).unwrap_or_else(|| Index::empty(ino));
    if size > index.offset {
        index_lines(f, &mut index, size, threads, seen)?;
    }
    Ok(index)
}

/// Indexes the complete lines from `index.offset` to `to`. A line still being written (no
/// newline yet) waits for the next read. `look_at` says what a line is (seen, or look).
fn index_lines(f: &File, index: &mut Index, to: u64, threads: usize, look_at: fn(&[u8]) -> Option<Seen>) -> io::Result<()> {
    let from = index.offset;
    let pieces = (to - from).div_ceil(SCAN_BYTES);
    let threads = threads.min(pieces as usize).min(std::thread::available_parallelism().map_or(1, usize::from)).max(1);
    let next = AtomicU64::new(0);
    let work = || {
        let (mut done, mut buf) = (Vec::new(), Vec::new());
        loop {
            let k = next.fetch_add(1, Ordering::Relaxed);
            if k >= pieces { return done; }
            done.push((k, scan_piece(f, from, k, to, look_at, &mut buf)));
        }
    };
    let mut done = if threads == 1 { work() } else {
        std::thread::scope(|s| {
            let others: Vec<_> = (1..threads).map(|_| s.spawn(work)).collect();
            let mut done = work();
            for t in others { done.extend(t.join().unwrap_or_else(|e| std::panic::resume_unwind(e))); }
            done
        })
    };
    done.sort_unstable_by_key(|(k, _)| *k);
    let mut pos = from;
    for (_, piece) in done {
        let (lines, end) = piece?;
        index.lines.reserve(lines.len());
        for (start, len, seen) in lines { index.push(start, len, seen); }
        pos = pos.max(end);
    }
    if pos > from {
        index.sig = read_span(f, pos.saturating_sub(SIG_BYTES), pos)?;
        index.offset = pos;
    }
    Ok(())
}

/// The visible lines that start in piece `k` of the file from `base` (a line's start) on, and
/// where the last complete line that starts there ends (0: none does). The piece that holds a
/// line's start reads on to its end, however far. `buf` is only room to work in.
fn scan_piece(f: &File, base: u64, k: u64, to: u64, look_at: fn(&[u8]) -> Option<Seen>, buf: &mut Vec<u8>) -> io::Result<(Vec<(u64, u32, Seen)>, u64)> {
    let from = base + k * SCAN_BYTES;
    let until = (from + SCAN_BYTES).min(to);
    // From one byte before: when that is a newline, a line starts right at `from`.
    let first = from - u64::from(k > 0);
    buf.resize((until - first) as usize, 0);
    f.read_exact_at(buf, first)?;
    let mut at = if k == 0 { 0 } else {
        match memchr::memchr(b'\n', buf) { Some(i) => i + 1, None => return Ok((Vec::new(), 0)) }
    };
    let (mut lines, mut end, mut searched) = (Vec::new(), 0, at);
    while first + (at as u64) < until {
        let Some(i) = memchr::memchr(b'\n', &buf[searched..]) else {
            let have = first + buf.len() as u64;
            if have >= to { break; }
            // Twice as much each time: a line of many megabytes is still read once or so.
            searched = buf.len();
            buf.resize((have + buf.len() as u64).min(to).saturating_sub(first) as usize, 0);
            f.read_exact_at(&mut buf[searched..], have)?;
            continue;
        };
        let line = &buf[at..searched + i];
        let start = first + at as u64;
        if let Some(seen) = look_at(line) {
            lines.push((start, u32::try_from(line.len()).map_err(io::Error::other)?, seen));
        }
        at = searched + i + 1;
        searched = at;
        end = first + at as u64;
    }
    Ok((lines, end))
}

/// These lines' events.
fn read_events(f: &File, lines: &[Line]) -> io::Result<Vec<Value>> {
    let mut events = Vec::with_capacity(lines.len());
    for line in lines {
        let text = read_span(f, line.start, line.start + u64::from(line.len))?;
        let o = parse_shown(&text).ok_or_else(changed)?;
        if is_turn(&o) != (line.turn > 0) {
            return Err(changed());
        }
        let mut ev = event(o).ok_or_else(changed)?;
        if line.turn > 0 {
            ev["historyTurnIndex"] = json!(line.turn);
        }
        events.push(ev);
    }
    Ok(events)
}

fn changed() -> io::Error {
    io::Error::other("transcript changed while reading")
}

fn read_span(f: &File, from: u64, to: u64) -> io::Result<Vec<u8>> {
    let mut buf = vec![0; (to - from) as usize];
    f.read_exact_at(&mut buf, from)?;
    Ok(buf)
}

/// A page as frames: whole when it fits one message, else pieces of its JSON that the panel
/// joins and parses.
fn split_page(page: Value, req: &HistoryRequest) -> Vec<Value> {
    let text = page.to_string();
    if text.len() <= MAX_FRAME {
        return vec![page];
    }
    let parts = pieces(&text, PART_BYTES);
    let total = parts.len();
    parts
        .iter()
        .enumerate()
        .map(|(index, part)| json!({ "type": "transcriptPart", "id": req.id, "sessionId": req.session_id,
            "requestId": req.request_id, "index": index, "total": total, "text": part }))
        .collect()
}

/// Pieces of at most `max` bytes, cut on character boundaries.
fn pieces(s: &str, max: usize) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = s;
    while !rest.is_empty() {
        let mut cut = max.min(rest.len());
        while !rest.is_char_boundary(cut) {
            cut -= 1;
        }
        out.push(&rest[..cut]);
        rest = &rest[cut..];
    }
    out
}

/// The old reply, for a panel that does not ask for pages: the whole file oldest first, in
/// `transcript` frames of about 700 KB.
fn whole(req: &HistoryRequest, file: Option<PathBuf>) -> Vec<Value> {
    let frame = |events: Vec<Value>, done: bool| {
        let mut f = json!({ "type": "transcript", "id": req.id, "requestId": req.request_id, "done": done });
        f["events"] = Value::Array(events);
        f
    };
    let Some(file) = file else {
        let mut f = frame(Vec::new(), true);
        f["missing"] = json!(true);
        return vec![f];
    };
    match read_batches(&file, BATCH_BYTES) {
        Ok(batches) => {
            let n = batches.len();
            batches.into_iter().enumerate().map(|(i, events)| frame(events, i + 1 == n)).collect()
        }
        Err(e) => {
            log!("transcript read failed {}: {e}", file.display());
            vec![frame(Vec::new(), true)]
        }
    }
}

/// The visible conversation, in batches small enough for one message each.
pub fn read_batches(path: &Path, batch_bytes: usize) -> io::Result<Vec<Vec<Value>>> {
    let mut batches: Vec<Vec<Value>> = vec![Vec::new()];
    let mut size = 0usize;
    for line in BufReader::new(File::open(path)?).split(b'\n') {
        let Some(ev) = parse(&line?).and_then(event) else { continue };
        let n = ev.to_string().len();
        if size + n > batch_bytes && !batches.last().map_or(true, Vec::is_empty) {
            batches.push(Vec::new());
            size = 0;
        }
        batches.last_mut().unwrap().push(ev);
        size += n;
    }
    Ok(batches)
}

// ---- what a line is -----------------------------------------------------------------------

/// One JSONL line, read as JSON.parse reads a Buffer decoded as UTF-8.
fn parse(line: &[u8]) -> Option<Value> {
    serde_json::from_str(&String::from_utf8_lossy(line)).ok()
}

/// The fields of a line that say what it is and that a page sends.
const FIELDS: [&str; 10] = ["type", "subtype", "content", "message", "timestamp", "isSidechain", "isMeta", "isCompactSummary",
    "isVisibleInTranscriptOnly", "toolUseResult"];

/// A line for a page: as parse(), without the fields no page sends (a second copy of every
/// tool's output, above all).
fn parse_shown(line: &[u8]) -> Option<Value> {
    let quick = || {
        let raw = fields(std::str::from_utf8(line).ok()?, &FIELDS)?;
        let mut o = Map::new();
        for (name, v) in FIELDS.iter().zip(raw).take(FIELDS.len() - 1) {
            if let Some(v) = v { o.insert((*name).into(), serde_json::from_str(v.get()).ok()?); }
        }
        Some(Value::Object(o))
    };
    quick().or_else(|| parse(line))
}

/// What the index needs to know of a visible line.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Seen {
    turn: bool,
    assistant: bool,
    /// Bytes no page sends of it: its screenshots, thinking and toolUseResult (event()).
    unsent: u64,
}

/// What a line is; None when it does not show. Tool results are most of a file and nothing in
/// them matters here, so they are skipped over, not parsed: glance() says so when it can't tell.
fn seen(line: &[u8]) -> Option<Seen> {
    match std::str::from_utf8(line).ok().and_then(glance) {
        Some(answer) => answer,
        None => look(line),
    }
}

/// seen(), from the parsed line.
fn look(line: &[u8]) -> Option<Seen> {
    let o = parse(line).filter(visible)?;
    let unsent = image_bytes(o.get("message")) + thinking_bytes(o.get("message"))
        + o.get("toolUseResult").map_or(0, |v| v.to_string().len() as u64);
    Some(Seen { turn: is_turn(&o), assistant: o.get("type").and_then(Value::as_str) == Some("assistant"), unsent })
}

/// seen() without building the line's values. The outer None: anything unusual, look() decides.
fn glance(text: &str) -> Option<Option<Seen>> {
    // Half of an escaped surrogate pair makes a line unreadable to parse(), but not to a skip.
    if memchr::memmem::find_iter(text.as_bytes(), b"\\u").any(|i| matches!(text.as_bytes().get(i + 2), Some(b'd' | b'D'))) {
        return None;
    }
    let [kind, subtype, content, message, _, flags @ .., result] = fields(text, &FIELDS)?;
    for flag in flags.into_iter().flatten() {
        if truthy(Some(&serde_json::from_str(flag.get()).ok()?)) { return Some(None); }
    }
    let unsent = result.map_or(0, |r| r.get().len() as u64);
    let assistant = match kind.map(RawValue::get) {
        Some("\"user\"") => false,
        Some("\"assistant\"") => true,
        Some("\"system\"") => {
            let shows = subtype.map(RawValue::get) == Some("\"local_command\"") && content.is_some_and(|c| c.get().starts_with('"'));
            return Some(shows.then_some(Seen { turn: false, assistant: false, unsent }));
        }
        Some(k) if k.contains('\\') => return None,
        _ => return Some(None),
    };
    let message = message.map(RawValue::get).filter(|m| m.starts_with('{'))?;
    let mut s = Seen { turn: false, assistant, unsent };
    let [Some(content)] = fields(message, &["content"])? else { return Some(Some(s)) };
    let has = |word: &str| memchr::memmem::find(content.get().as_bytes(), word.as_bytes()).is_some();
    let words = content.get().starts_with('"') || has("\"text\"");
    if content.get().starts_with('[') && (has("thinking\"") || has("\"image\"") || (words && !assistant)) {
        let mut said = false;
        for block in serde_json::from_str::<Vec<&RawValue>>(content.get()).ok()? {
            if !block.get().starts_with('{') { continue; }
            let [kind, parts] = fields(block.get(), &["type", "content"])?;
            match kind.map(RawValue::get) {
                Some("\"text\"") => said = true,
                Some("\"thinking\"" | "\"redacted_thinking\"") => s.unsent += block.get().len() as u64,
                Some("\"tool_result\"") if parts.is_some_and(|p| p.get().starts_with('[') && p.get().contains("\"image\"")) => {
                    s.unsent += image_bytes(Some(&json!({ "content": [serde_json::from_str::<Value>(block.get()).ok()?] })));
                }
                _ => {}
            }
        }
        if !said { return Some(Some(s)); }
    }
    if words && !assistant {
        // Maybe is_note.
        if has("[Request interrupted by user") || has("<local-command-stdout>Set model to ") { return None; }
        s.turn = is_turn_content(Some(&serde_json::from_str(content.get()).ok()?));
    }
    Some(Some(s))
}

/// The named fields of a JSON object, each as its own text; the rest is skipped. None when the
/// text is not one whole object.
fn fields<'a, const N: usize>(text: &'a str, names: &[&str; N]) -> Option<[Option<&'a RawValue>; N]> {
    struct Name<'n>(&'n [&'n str]);
    impl<'de> DeserializeSeed<'de> for Name<'_> {
        type Value = Option<usize>;
        fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
            d.deserialize_str(self)
        }
    }
    impl Visitor<'_> for Name<'_> {
        type Value = Option<usize>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("a name") }
        fn visit_str<E>(self, s: &str) -> Result<Self::Value, E> { Ok(self.0.iter().position(|n| *n == s)) }
    }
    struct Pick<'n, const N: usize>(&'n [&'n str; N]);
    impl<'de, const N: usize> Visitor<'de> for Pick<'_, N> {
        type Value = [Option<&'de RawValue>; N];
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("an object") }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut out = [None; N];
            while let Some(name) = map.next_key_seed(Name(self.0))? {
                match name {
                    Some(i) => out[i] = Some(map.next_value()?),
                    None => { map.next_value::<IgnoredAny>()?; }
                }
            }
            Ok(out)
        }
    }
    let mut d = serde_json::Deserializer::from_str(text);
    let out = serde::Deserializer::deserialize_map(&mut d, Pick(names)).ok()?;
    d.end().ok()?;
    Some(out)
}

/// JavaScript's truthiness, which the Node host's tests rely on.
fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map_or(false, |x| x != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// Whether a line shows in the chat: user and assistant messages and local command output.
/// Subagent chains, injected notes and the post-compact summary stay out.
fn visible(o: &Value) -> bool {
    if ["isSidechain", "isMeta", "isCompactSummary", "isVisibleInTranscriptOnly"].iter().any(|k| truthy(o.get(*k))) {
        return false;
    }
    match o.get("type").and_then(Value::as_str) {
        Some("system") => {
            o.get("subtype").and_then(Value::as_str) == Some("local_command") && o.get("content").is_some_and(Value::is_string)
        }
        Some("user") => truthy(o.get("message")) && !is_note(o),
        Some("assistant") => truthy(o.get("message")),
        _ => false,
    }
}

/// A line claude writes for what the host asked of it, a Stop or another model: no one's words.
pub fn is_note(o: &Value) -> bool {
    let text = match o.pointer("/message/content") {
        Some(Value::Array(blocks)) if blocks.len() == 1 => blocks[0].get("text").and_then(Value::as_str),
        other => other.and_then(Value::as_str),
    };
    matches!(text, Some("[Request interrupted by user]" | "[Request interrupted by user for tool use]"))
        || text.is_some_and(|t| t.starts_with("<local-command-stdout>Set model to "))
}

/// The panel's copy of a visible line; tool screenshots are dropped (the model saw them).
fn event(mut o: Value) -> Option<Value> {
    if !visible(&o) {
        return None;
    }
    let mut ev = Map::new();
    if o["type"] == "system" {
        ev.insert("type".into(), json!("local_command"));
        ev.insert("content".into(), o["content"].take());
    } else {
        ev.insert("type".into(), o["type"].take());
        ev.insert("message".into(), drop_thinking(drop_result_images(o["message"].take())));
    }
    if let Some(t) = o.get_mut("timestamp") {
        ev.insert("timestamp".into(), t.take());
    }
    Some(Value::Object(ev))
}

/// A real user turn: a user line with text of its own (not only wrappers Claude Code adds) that
/// is not a bare /usage command. The panel shows one bubble for each, and pages number them as
/// rewind counts them.
fn is_turn(o: &Value) -> bool {
    if o.get("type").and_then(Value::as_str) != Some("user") || is_note(o) {
        return false;
    }
    is_turn_content(o.get("message").and_then(|m| m.get("content")))
}

fn is_turn_content(content: Option<&Value>) -> bool {
    let has_text = match content {
        Some(Value::String(s)) => !strip_synthetic(s).trim().is_empty(),
        Some(Value::Array(blocks)) => {
            blocks.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("text") && truthy(b.get("text")))
        }
        _ => false,
    };
    has_text && !is_usage_command(content)
}

/// The text with Claude Code's wrappers (`<system-reminder>…</system-reminder>` and the like,
/// with the newlines after them) taken out. An unclosed wrapper stays.
fn strip_synthetic(s: &str) -> String {
    let mut out = String::new();
    let mut i = 0;
    'scan: while let Some(off) = s[i..].find('<') {
        let p = i + off;
        let after = &s[p + 1..];
        for tag in SYNTH_TAGS {
            if after.starts_with(tag) && after[tag.len()..].starts_with('>') {
                let body = p + tag.len() + 2;
                if let Some(c) = s[body..].find(&format!("</{tag}>")) {
                    let mut end = body + c + tag.len() + 3;
                    while s[end..].starts_with('\n') {
                        end += 1;
                    }
                    out.push_str(&s[i..p]);
                    i = end;
                    continue 'scan;
                }
            }
        }
        out.push_str(&s[i..=p]);
        i = p + 1;
    }
    out.push_str(&s[i..]);
    out
}

/// A bare /usage, /usage-credits or /extra-usage command, saved as
/// `<command-name>/usage</command-name>…`. The panel shows a usage card for it, never an
/// editable bubble, so it must not take a turn number.
fn is_usage_command(content: Option<&Value>) -> bool {
    let text: Cow<str> = match content {
        Some(Value::String(s)) => Cow::Borrowed(s.as_str()),
        Some(Value::Array(blocks)) => Cow::Owned(
            blocks
                .iter()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .filter(|t| !t.is_empty())
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        _ => return false,
    };
    let Some(name) = command_name(&text) else { return false };
    // /usage-credits passes as /usage followed by a non-word character.
    name.strip_prefix("/usage")
        .or_else(|| name.strip_prefix("/extra-usage"))
        .is_some_and(|rest| !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
}

/// The name in the first `<command-name>…</command-name>` with no other tag inside, trimmed.
fn command_name(s: &str) -> Option<&str> {
    const OPEN: &str = "<command-name>";
    let mut from = 0;
    while let Some(i) = s[from..].find(OPEN) {
        let body = &s[from + i + OPEN.len()..];
        let j = body.find('<')?;
        if body[j..].starts_with("</command-name>") {
            return Some(body[..j].trim());
        }
        from += i + OPEN.len();
    }
    None
}

/// Bytes of Claude's thinking in a line's message, which pages send empty (drop_thinking).
fn thinking_bytes(message: Option<&Value>) -> u64 {
    let Some(content) = message.and_then(|m| m.get("content")).and_then(Value::as_array) else { return 0 };
    content.iter().filter(|b| is_thinking(b)).map(|b| b.to_string().len() as u64).sum()
}

fn is_thinking(block: &Value) -> bool {
    matches!(block.get("type").and_then(Value::as_str), Some("thinking" | "redacted_thinking"))
}

/// Thinking blocks keep only their type: the panel never draws them in history, and with their
/// signatures they were a large part of a page.
fn drop_thinking(mut message: Value) -> Value {
    if let Some(content) = message.get_mut("content").and_then(Value::as_array_mut) {
        for block in content.iter_mut().filter(|b| is_thinking(b)) {
            *block = json!({ "type": block["type"].take() });
        }
    }
    message
}

/// Bytes of tool-result screenshots in a line's message, which pages never send.
fn image_bytes(message: Option<&Value>) -> u64 {
    let Some(content) = message.and_then(|m| m.get("content")).and_then(Value::as_array) else { return 0 };
    content
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
        .filter_map(|b| b.get("content").and_then(Value::as_array))
        .flatten()
        .filter(|p| p.get("type").and_then(Value::as_str) == Some("image"))
        .filter_map(|p| p.pointer("/source/data").and_then(Value::as_str))
        .map(|d| d.len() as u64)
        .sum()
}

/// Removes image parts from tool results: megabytes the app never shows. Images the user sent
/// stay: those render as thumbnails in their bubble.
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

// ---- rewind -------------------------------------------------------------------------------

/// Rewind's cut: the session file loses its `turn`-th real user turn (1-based, counted as pages
/// number them) and everything after, so the model forgets what was rewound. Returns whether
/// the chat can `--resume` the session: false only when the cut left no message at all, which
/// `claude --resume` refuses. A missing file, a turn that is not there (0 included) or a failed
/// write leave the session to resume as it is. Call it only once the session's claude has
/// exited, from `spawn_blocking`.
pub fn rewind(session_id: &str, cwd: Option<&str>, turn: u64) -> bool {
    let Some(file) = find(session_id, cwd) else { return true };
    match cut(&INDEXES, &file, turn) {
        Ok(Some(left)) => left,
        Ok(None) => true,
        Err(e) => {
            log!("rewind transcript truncate failed {}: {e}", file.display());
            true
        }
    }
}

/// Cuts `file` just before its `turn`-th turn. None when there is no such turn (the file is
/// left alone); otherwise whether any message remains.
fn cut(indexes: &Indexes, file: &Path, turn: u64) -> io::Result<Option<bool>> {
    // Held throughout, so no page indexes the file halfway through the cut.
    let slot = indexes.slot(file);
    let mut index = lock(&slot);
    let data = std::fs::read(file)?;
    let (mut count, mut pos, mut at) = (0, 0, None);
    for line in data.split(|b| *b == b'\n') {
        let start = pos;
        pos += line.len() + 1;
        if seen(line).is_some_and(|s| s.turn) {
            count += 1;
            if count == turn {
                at = Some(start);
                break;
            }
        }
    }
    let Some(at) = at else { return Ok(None) };
    *index = None;
    indexes.forget(file);
    std::fs::OpenOptions::new().write(true).open(file)?.set_len(at as u64)?;
    Ok(Some(has_messages(&data[..at])))
}

/// Whether lines hold any conversation at all; a file left with only bookkeeping (queue
/// operations, modes) reads as an empty session to `--resume`.
fn has_messages(data: &[u8]) -> bool {
    data.split(|b| *b == b'\n')
        .filter_map(parse)
        .any(|o| matches!(o.get("type").and_then(Value::as_str), Some("user" | "assistant")) && truthy(o.get("message")))
}

// ---- past chats ------------------------------------------------------------------------------
//
// Every conversation kept on this sandbox's disk, newest first, for an app that has no record of
// them (cloudSessions): the Mac app and a phone share this host, and each adds the chats made on
// the other to its history. Claude Code's session files and Codex's rollouts; only each file's
// head is read, for its folder and first real prompt (the title). As Lizard Studio's host does.

const PAST_MAX: usize = 300;
const HEAD_BYTES: usize = 64 * 1024;
/// The longest line read whole: a prompt holds its pictures, and Claude takes 32 MB in one go.
const LINE_MAX: usize = 48 * 1024 * 1024;

/// The lines that start in the file's head, read as they are asked for: most say it all in the
/// first few. The one that crosses the head's end is read whole: a first prompt with a screenshot
/// has its words after the picture, and cut there the chat had no title, so no list showed it.
fn head_lines(file: File) -> impl Iterator<Item = Vec<u8>> {
    let mut reader = BufReader::new(file);
    let mut read = 0;
    std::iter::from_fn(move || {
        if read >= HEAD_BYTES { return None; }
        let mut line = Vec::new();
        let n = reader.by_ref().take(LINE_MAX as u64).read_until(b'\n', &mut line).ok().filter(|n| *n > 0)?;
        read += n;
        // A line cut at the limit is not JSON: drop it.
        if line.last() == Some(&b'\n') { line.pop(); } else if n == LINE_MAX { return None; }
        Some(line)
    })
}

/// A prompt as a chat's title: not the panel's context marks, tags, or housekeeping commands.
pub fn prompt_title(text: &str) -> String {
    let mut t = String::new();
    let mut rest = text;
    // The panel wraps context it adds (open tabs, selections) in ZWSP x3 ... ZWNJ x3.
    while let Some(start) = rest.find("\u{200b}\u{200b}\u{200b}") {
        t.push_str(&rest[..start]);
        t.push(' ');
        rest = match rest[start..].find("\u{200c}\u{200c}\u{200c}") { Some(end) => &rest[start + end + 9..], None => "" };
    }
    t.push_str(rest);
    // <tag>...</tag> blocks (system reminders, command output) are not the user's words.
    let mut out = String::new();
    let mut rest = t.as_str();
    while let Some(open) = rest.find('<') {
        let tag: String = rest[open + 1..].chars().take_while(|c| c.is_ascii_lowercase() || *c == '_' || *c == '-').collect();
        let close = format!("</{tag}>");
        match (tag.is_empty(), rest[open..].find(&close)) {
            (false, Some(end)) if rest[open + 1 + tag.len()..].starts_with('>') => {
                out.push_str(&rest[..open]);
                out.push(' ');
                rest = &rest[open + end + close.len()..];
            }
            _ => { out.push_str(&rest[..=open]); rest = &rest[open + 1..]; }
        }
    }
    out.push_str(rest);
    let t = out.split_whitespace().collect::<Vec<_>>().join(" ");
    let first = t.split(' ').next().unwrap_or("");
    if t.is_empty() || t.starts_with("Caveat:") || ["/usage", "/usage-credits", "/extra-usage", "/clear", "/compact"].contains(&first) {
        return String::new();
    }
    if t.chars().count() > 80 { format!("{}…", t.chars().take(79).collect::<String>().trim_end()) } else { t }
}

fn text_of(content: Option<&Value>, kind: &str) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some(kind))
            .filter_map(|b| b.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join(" "),
        _ => String::new(),
    }
}

/// The host and each reconnecting client ask for the same history, and the host restarts with
/// every release: what each file said is kept, here and on disk (keep_past), until the file
/// changes. Null: read, and not a chat to list (a subagent's file, say). A file that could not be
/// read is tried again. Never hold the lock during disk I/O.
type FileStamp = (u64, u64, i64, i64, i64, i64);
#[derive(Default)]
struct ChatCache {
    files: std::collections::HashMap<PathBuf, (FileStamp, Value)>,
    /// The copy on disk was read; what is here is not in it yet.
    loaded: bool,
    changed: bool,
}
static PAST: std::sync::LazyLock<Mutex<ChatCache>> = std::sync::LazyLock::new(Default::default);
static PAST_FILE: OnceLock<PathBuf> = OnceLock::new();
const PAST_CACHE_MAX: usize = 2048;
/// Changes with what a chat's line holds, or how it is found.
const PAST_VERSION: u64 = 3;

fn load_past(cache: &mut ChatCache, file: &Path) {
    let mut saved = crate::util::read_json(file);
    if saved["version"] != PAST_VERSION { return; }
    let Some(rows) = saved["files"].as_array_mut() else { return };
    for row in rows.iter_mut().take(PAST_CACHE_MAX) {
        let Some(path) = row[0].as_str().map(PathBuf::from) else { continue };
        let n = |i: usize| row[1][i].as_i64();
        let (Some(ino), Some(len), Some(a), Some(b), Some(c), Some(d)) = (row[1][0].as_u64(), row[1][1].as_u64(), n(2), n(3), n(4), n(5)) else { continue };
        cache.files.entry(path).or_insert(((ino, len, a, b, c, d), row[2].take()));
    }
}

fn saved_past(cache: &ChatCache) -> Value {
    let rows: Vec<Value> = cache.files.iter().filter_map(|(p, (stamp, entry))| Some(json!([p.to_str()?, stamp, entry]))).collect();
    json!({ "version": PAST_VERSION, "files": rows })
}

/// Writes down what past_chats learned, once its answer went out.
pub fn keep_past() {
    static WRITING: Mutex<()> = Mutex::new(());
    let Some(file) = PAST_FILE.get() else { return };
    let _one = lock(&WRITING);
    let body = {
        let mut cache = lock(&PAST);
        if !std::mem::take(&mut cache.changed) { return; }
        saved_past(&cache)
    };
    let _ = crate::util::write_private(file, body.to_string().as_bytes());
}

fn past_entry(path: &Path, scan: impl FnOnce(File, u64, u64) -> Option<Value>) -> Option<Value> {
    let m = std::fs::metadata(path).ok()?;
    if !m.is_file() || m.len() == 0 { return None; }
    let stamp = (m.ino(), m.len(), m.mtime(), m.mtime_nsec(), m.ctime(), m.ctime_nsec());
    if let Some((_, entry)) = lock(&PAST).files.get(path).filter(|(saved, _)| *saved == stamp) {
        return Some(entry.clone()).filter(|e| !e.is_null());
    }
    let file_time = (m.mtime() as u64) * 1000 + (m.mtime_nsec() as u64) / 1_000_000;
    let entry = scan(File::open(path).ok()?, m.len(), file_time);
    let saved = entry.clone().unwrap_or(Value::Null);
    // Bound both the number of paths and the size of untrusted fields we keep.
    if saved.to_string().len() <= 8192 {
        let mut cache = lock(&PAST);
        if cache.files.len() >= PAST_CACHE_MAX && !cache.files.contains_key(path) {
            if let Some(old) = cache.files.keys().next().cloned() { cache.files.remove(&old); }
        }
        cache.files.insert(path.to_owned(), (stamp, saved));
        cache.changed = true;
    }
    entry
}

/// past_entry for many files, a few at a time: after a restart the disk is most of the wait.
fn past_entries(files: &[PathBuf], out: &mut Vec<Value>, scan: impl Fn(&Path, File, u64, u64) -> Option<Value> + Sync) {
    let next = std::sync::atomic::AtomicUsize::new(0);
    let work = || {
        let mut found = Vec::new();
        while let Some(path) = files.get(next.fetch_add(1, Ordering::Relaxed)) {
            found.extend(past_entry(path, |f, len, at| scan(path, f, len, at)));
        }
        found
    };
    std::thread::scope(|s| {
        let others: Vec<_> = (1..PAST_THREADS.min(files.len())).map(|_| s.spawn(work)).collect();
        out.extend(work());
        for t in others { out.extend(t.join().unwrap_or_default()); }
    });
}

/// More than there are cores: they mostly wait for the disk.
const PAST_THREADS: usize = 8;

/// When the conversation last moved: the newest record with a `timestamp`, from the file's end.
/// Not the file's time: Claude Code adds lines without one (cost-state, last-prompt) when it
/// quits, and a host restart ends every idle claude, so dozens of old chats got the same new
/// time and jumped above the day's real ones. None when the tail holds no such record.
fn last_stamp(file: &File, len: u64) -> Option<u64> {
    for tail in [64 * 1024u64, 1024 * 1024] {
        let from = len.saturating_sub(tail);
        let mut buf = vec![0u8; (len - from) as usize];
        let mut n = 0;
        while n < buf.len() {
            match file.read_at(&mut buf[n..], from + n as u64) { Ok(0) | Err(_) => break, Ok(k) => n += k }
        }
        buf.truncate(n);
        let mut lines: Vec<&[u8]> = buf.split(|b| *b == b'\n').collect();
        // A tail that starts inside a line: that piece is not JSON.
        if from > 0 && !lines.is_empty() { lines.remove(0); }
        for line in lines.into_iter().rev() {
            if let Some(t) = parse_shown(line).and_then(|o| o.get("timestamp").and_then(Value::as_str).and_then(crate::util::ms_of_iso)) {
                return Some(t);
            }
        }
        if from == 0 { break; }
    }
    None
}

/// The session files in a folder of project folders.
fn message_files(root: &Path) -> Vec<PathBuf> {
    let Ok(dirs) = std::fs::read_dir(root) else { return Vec::new() };
    dirs.flatten().filter_map(|dir| std::fs::read_dir(dir.path()).ok()).flat_map(|files| files.flatten().map(|f| f.path()))
        .filter(|p| p.extension().is_some_and(|e| e == "jsonl")).collect()
}

fn message_chats(root: &Path, agent: &str, out: &mut Vec<Value>) {
    past_entries(&message_files(root), out, |path, file, len, file_time| {
        let id = path.file_stem()?.to_str()?;
        let updated = last_stamp(&file, len).map_or(file_time, |t| t.min(file_time));
        let (mut cwd, mut title) = (String::new(), String::new());
        for line in head_lines(file) {
            let Some(o) = parse(&line) else { continue };
            if truthy(o.get("isSidechain")) { return None; }
            if o.get("entrypoint").and_then(Value::as_str) == Some(crate::briefing::TOOL_ENTRYPOINT) { return Some(own_run(agent, id)); }
            if cwd.is_empty() { if let Some(c) = o.get("cwd").and_then(Value::as_str) { cwd = c.to_owned(); } }
            if title.is_empty() && o.get("type").and_then(Value::as_str) == Some("user") && !truthy(o.get("isMeta")) {
                title = prompt_title(&text_of(o.pointer("/message/content"), "text"));
            }
            if !cwd.is_empty() && !title.is_empty() {
                return Some(json!({ "agent": agent, "sessionId": id, "cwd": cwd, "title": title, "updatedAt": updated }));
            }
        }
        None
    });
}

/// Read candidate records on demand. Once the caller has the id, folder and title,
/// its break stops file I/O too. Keep the previous byte and user record limits.
fn codex_head(file: File) -> impl Iterator<Item = String> {
    const MAX: usize = 16 * 1024 * 1024;
    let mut reader = BufReader::new(file);
    let (mut read, mut users) = (0, 0);
    let mut buf = Vec::new();
    std::iter::from_fn(move || {
        while read < MAX && users < 4 {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) { Ok(0) | Err(_) => return None, Ok(n) => read += n }
            let line = String::from_utf8_lossy(&buf);
            if line.contains("\"session_meta\"") {
                return Some(line.into_owned());
            } else if line.contains("\"response_item\"") && line.contains("\"role\":\"user\"") {
                users += 1;
                return Some(line.into_owned());
            }
        }
        None
    })
}

/// What codex itself puts in a user message ahead of the prompt: AGENTS.md, the environment.
fn codex_context(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with("# AGENTS.md instructions") || t.starts_with("<environment_context>") || t.starts_with("<user_instructions>")
}

pub fn codex_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let Ok(names) = std::fs::read_dir(dir) else { return };
    for e in names.flatten() {
        let path = e.path();
        if depth < 3 { codex_files(&path, depth + 1, out); continue; }
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with("rollout-") && name.ends_with(".jsonl") { out.push(path); }
    }
}

/// A conversation an agent started, not the user (`claude -p` or `codex exec` in a chat's
/// shell, a Codex subagent). No list shows it. It is still named, so that an app that listed it
/// before takes it out (chat_book.rs `own`).
fn own_run(agent: &str, id: &str) -> Value {
    json!({ "agent": agent, "sessionId": id, "own": true })
}

pub fn is_own_run(chat: &Value) -> bool {
    chat["own"] == true
}

fn codex_chats(dir: &Path, out: &mut Vec<Value>) {
    let mut files = Vec::new();
    codex_files(dir, 0, &mut files);
    files.retain(|f| !crate::incognito::hides(f));
    past_entries(&files, out, |_, file, _, updated| {
        let (mut id, mut cwd, mut title) = (String::new(), String::new(), String::new());
        for line in codex_head(file) {
            let Ok(o) = serde_json::from_str::<Value>(&line) else { continue };
            let p = o.get("payload").cloned().unwrap_or(Value::Null);
            let kind = o.get("type").and_then(Value::as_str);
            if kind == Some("session_meta") {
                if let Some(v) = p.get("id").and_then(Value::as_str) { id = v.to_owned(); }
                if let Some(v) = p.get("cwd").and_then(Value::as_str) { cwd = v.to_owned(); }
                let source = p.get("source").unwrap_or(&Value::Null);
                if !id.is_empty() && (source == "exec" || source.get("subagent").is_some()) { return Some(own_run("codex", &id)); }
            }
            if title.is_empty() && kind == Some("response_item") && p.get("type").and_then(Value::as_str) == Some("message")
                && p.get("role").and_then(Value::as_str) == Some("user") {
                let text = text_of(p.get("content"), "input_text");
                if !codex_context(&text) { title = prompt_title(&text); }
            }
            if !id.is_empty() && !cwd.is_empty() && !title.is_empty() {
                return Some(json!({ "agent": "codex", "sessionId": id, "cwd": cwd, "title": title, "updatedAt": updated }));
            }
        }
        None
    });
}

pub fn past_chats() -> Vec<Value> {
    {
        let mut cache = lock(&PAST);
        if let Some(file) = PAST_FILE.get().filter(|_| !std::mem::replace(&mut cache.loaded, true)) {
            load_past(&mut cache, file);
        }
    }
    let mut out = Vec::new();
    message_chats(&home().join(".claude").join("projects"), "claude", &mut out);
    for agent in crate::acp::AGENTS {
        message_chats(&crate::acp::root(agent), agent, &mut out);
    }
    let codex = std::env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".codex"));
    codex_chats(&codex.join("sessions"), &mut out);
    out.sort_by_key(|c| (is_own_run(c), std::cmp::Reverse(c.get("updatedAt").and_then(Value::as_u64).unwrap_or(0))));
    // The agents' own runs sort last: they take no chat's place.
    let own = out.split_off(out.partition_point(|c| !is_own_run(c)));
    out.truncate(PAST_MAX);
    out.extend(own);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_or_a_model_switch_is_no_turn() {
        for text in ["[Request interrupted by user]", "[Request interrupted by user for tool use]", "<local-command-stdout>Set model to `sonnet`</local-command-stdout>"] {
            for content in [json!(text), json!([{ "type": "text", "text": text }])] {
                let line = json!({ "type": "user", "message": { "role": "user", "content": content } });
                assert!(!visible(&line) && !is_turn(&line));
            }
        }
        let words = json!({ "type": "user", "message": { "role": "user", "content": "why [Request interrupted by user]" } });
        assert!(visible(&words) && is_turn(&words));
    }

    /// A fresh folder for one test.
    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lizard-bot-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn write(path: &Path, lines: &[String]) {
        std::fs::write(path, lines.iter().map(|l| format!("{l}\n")).collect::<String>()).unwrap();
    }

    fn append(path: &Path, text: &str) {
        use std::io::Write;
        std::fs::OpenOptions::new().append(true).open(path).unwrap().write_all(text.as_bytes()).unwrap();
    }

    fn user(text: &str) -> String {
        json!({ "type": "user", "message": { "role": "user", "content": text }, "timestamp": "2026-12-01T10:00:00Z" })
            .to_string()
    }

    fn reply(text: &str) -> String {
        json!({ "type": "assistant", "message": { "role": "assistant", "content": [{ "type": "text", "text": text }] } })
            .to_string()
    }

    fn local(text: &str) -> String {
        json!({ "type": "system", "subtype": "local_command", "content": text }).to_string()
    }

    fn read_page(indexes: &Indexes, file: &Path, cursor: &Value) -> io::Result<Page> {
        read_page_with_limit(indexes, file, cursor, PAGE_TURNS, None)
    }

    fn req(cursor: Value) -> HistoryRequest {
        HistoryRequest::from_msg("chat", &json!({ "type": "loadTranscript", "id": "chat", "sessionId": "s", "cwd": "/w",
            "requestId": "r1", "cursor": cursor, "paged": true }))
    }

    fn numbers(events: &[Value]) -> Vec<u64> {
        events.iter().filter_map(|e| e["historyTurnIndex"].as_u64()).collect()
    }

    #[test]
    fn a_page_with_a_budget_opens_at_a_step_and_keeps_calls_with_their_results() {
        let d = dir("budget");
        let path = d.join("s.jsonl");
        let call = |id: &str| json!({ "type": "assistant", "message": { "id": format!("m-{id}"), "role": "assistant",
            "content": [{ "type": "tool_use", "id": id, "name": "Bash", "input": { "command": "echo" } }] } }).to_string();
        let thought = |id: &str| json!({ "type": "assistant", "message": { "id": format!("m-{id}"), "role": "assistant",
            "content": [{ "type": "thinking", "thinking": "x".repeat(3000), "signature": "s".repeat(2000) }] } }).to_string();
        let result = |id: &str| json!({ "type": "user", "message": { "role": "user",
            "content": [{ "type": "tool_result", "tool_use_id": id, "content": "y".repeat(2000) }] } }).to_string();
        let mut lines = vec![user("q1"), reply("a1"), user("one long turn")];
        // Steps: thinking + two calls (one message), then both results.
        for k in 0..12 {
            let (a, b) = (format!("t{k}a"), format!("t{k}b"));
            lines.extend([thought(&a), call(&a), call(&b), result(&a), result(&b)]);
        }
        lines.push(reply("the answer"));
        write(&path, &lines);
        let cache = Indexes::new();
        let ask = |cursor: Value, bytes: u64| HistoryRequest::from_msg("chat", &json!({ "sessionId": "s", "paged": true,
            "recent": cursor.is_null(), "cursor": cursor, "pageBytes": bytes }));

        let first = &page(&cache, &ask(Value::Null, 9_000), Some(path.clone()))[0];
        let events = first["events"].as_array().unwrap();
        assert_eq!(first["continues"], true);
        // It opens on a step (Claude's thinking that starts a message), not on a call or a result.
        assert_eq!(events[0]["type"], "assistant");
        assert_eq!(events[0]["message"]["content"][0], json!({ "type": "thinking" }), "thinking goes empty");
        assert!(events.len() < 20, "{} events: the budget did not cut", events.len());
        let calls: Vec<&str> = events.iter().flat_map(|e| e["message"]["content"].as_array().into_iter().flatten())
            .filter(|b| b["type"] == "tool_use").filter_map(|b| b["id"].as_str()).collect();
        for e in events {
            for b in e["message"]["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "tool_result") {
                assert!(calls.contains(&b["tool_use_id"].as_str().unwrap()), "a result without its call");
            }
        }
        assert_eq!(events.last().unwrap()["message"]["content"][0]["text"], "the answer");

        // The page before ends where this one opens and opens on the turn itself.
        let prior = &page(&cache, &ask(first["nextCursor"].clone(), 1_500_000), Some(path.clone()))[0];
        let before = prior["events"].as_array().unwrap();
        assert!(prior.get("continues").is_none());
        assert_eq!(before[0]["message"]["content"], "q1");
        assert_eq!(before.len() + events.len(), lines.len());

        // Without a budget: whole turns, as before.
        let plain = HistoryRequest::from_msg("chat", &json!({ "sessionId": "s", "paged": true, "recent": true }));
        let whole = &page(&cache, &plain, Some(path.clone()))[0];
        assert_eq!(whole["events"][0]["message"]["content"], "q1");
        assert!(whole.get("continues").is_none());
    }

    #[test]
    fn pages_go_newest_first_with_a_cursor() {
        let d = dir("pages");
        let path = d.join("s.jsonl");
        let mut lines = vec![local("<local-command-stdout>hi</local-command-stdout>")];
        for k in 1..=70 {
            lines.push(user(&format!("q{k}")));
            lines.push(reply(&format!("a{k}")));
        }
        write(&path, &lines);
        let cache = Indexes::new();

        let recent = HistoryRequest::from_msg("chat", &json!({ "sessionId": "s", "paged": true, "recent": true }));
        let first = page(&cache, &recent, Some(path.clone()));
        assert_eq!(numbers(first[0]["events"].as_array().unwrap()), vec![68, 69, 70]);
        assert_eq!(first[0]["totalTurns"], 70);
        let earlier = req(first[0]["nextCursor"].clone());
        let prior = page(&cache, &earlier, Some(path.clone()));
        assert_eq!(numbers(prior[0]["events"].as_array().unwrap()), (38..=67).collect::<Vec<_>>());

        let frames = page(&cache, &req(Value::Null), Some(path.clone()));
        assert_eq!(frames.len(), 1);
        let p = &frames[0];
        for (k, v) in [("type", json!("transcript")), ("id", json!("chat")), ("sessionId", json!("s")),
            ("requestId", json!("r1")), ("paged", json!(true)), ("done", json!(true)), ("totalTurns", json!(70))] {
            assert_eq!(p[k], v, "{k}");
        }
        let events = p["events"].as_array().unwrap();
        assert_eq!(events.len(), 60);
        assert_eq!(events[0]["message"]["content"], "q41");
        assert_eq!(events[0]["timestamp"], "2026-12-01T10:00:00Z");
        assert!(events[1].get("timestamp").is_none(), "a line without one sends none");
        assert_eq!(numbers(events), (41u64..=70).collect::<Vec<_>>());
        assert_eq!(p["nextCursor"], json!({ "kind": "claude", "end": 81 }));

        let frames = page(&cache, &req(p["nextCursor"].clone()), Some(path.clone()));
        let p = &frames[0];
        assert!(p.get("totalTurns").is_none(), "only the newest page counts turns");
        let events = p["events"].as_array().unwrap();
        assert_eq!(events.len(), 60);
        assert_eq!(numbers(events), (11u64..=40).collect::<Vec<_>>());
        assert_eq!(p["nextCursor"], json!({ "kind": "claude", "end": 21 }));

        let frames = page(&cache, &req(json!({ "kind": "claude", "end": 21 })), Some(path.clone()));
        let p = &frames[0];
        let events = p["events"].as_array().unwrap();
        assert_eq!(events.len(), 21);
        assert_eq!(events[0], json!({ "type": "local_command", "content": "<local-command-stdout>hi</local-command-stdout>" }));
        assert_eq!(numbers(events), (1u64..=10).collect::<Vec<_>>());
        assert_eq!(p["nextCursor"], Value::Null);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn a_page_the_app_already_has_is_not_sent_again() {
        let d = dir("kept");
        let path = d.join("s.jsonl");
        write(&path, &[user("q1"), reply("a1")]);
        let cache = Indexes::new();
        let ask = |kept: &Value| page(&cache, &HistoryRequest::from_msg("chat", &json!({ "sessionId": "s", "paged": true, "ifRevision": kept })), Some(path.clone())).remove(0);
        let first = ask(&Value::Null);
        assert_eq!(first["events"].as_array().unwrap().len(), 2);
        assert!(first.get("unchanged").is_none());
        let again = ask(&first["revision"]);
        assert_eq!((&again["unchanged"], &again["events"], &again["revision"]), (&json!(true), &json!([]), &first["revision"]));
        append(&path, &(user("q2") + "\n"));
        let moved = ask(&first["revision"]);
        assert!(moved.get("unchanged").is_none());
        assert_eq!(moved["events"].as_array().unwrap().len(), 3);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn events_before_the_first_turn_join_its_page() {
        let d = dir("first");
        let path = d.join("s.jsonl");
        let mut lines = vec![local("before")];
        for k in 1..=30 {
            lines.push(user(&format!("q{k}")));
            lines.push(reply("a"));
        }
        write(&path, &lines);
        let page = read_page(&Indexes::new(), &path, &Value::Null).unwrap();
        assert_eq!(page.events.len(), 61);
        assert_eq!(page.next, None);
        assert_eq!(page.events[0]["type"], "local_command");
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn a_page_stops_at_the_byte_budget_but_not_for_screenshots() {
        let d = dir("bytes");
        let path = d.join("s.jsonl");
        let big = "x".repeat(400_000);
        let mut lines = Vec::new();
        for k in 1..=10 {
            lines.push(user(&format!("q{k}")));
            lines.push(reply(&big));
        }
        write(&path, &lines);
        let cache = Indexes::new();
        // Back from the end: past 1.5 MB at turn 7, the fourth turn.
        let page = read_page(&cache, &path, &Value::Null).unwrap();
        assert_eq!(numbers(&page.events), vec![7u64, 8, 9, 10]);
        assert_eq!(page.next, Some(12));
        assert_eq!(page.total_turns, Some(10));

        // The same bytes as tool screenshots don't count: they are never sent.
        let shot = json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "t",
            "content": [{ "type": "text", "text": "ok" }, { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": big } }] }] } })
            .to_string();
        let mut lines = Vec::new();
        for k in 1..=10 {
            lines.push(user(&format!("q{k}")));
            lines.push(shot.clone());
        }
        write(&path, &lines);
        let page = read_page(&cache, &path, &Value::Null).unwrap();
        assert_eq!(page.events.len(), 20);
        assert_eq!(page.next, None);
        assert_eq!(page.events[1]["message"]["content"][0]["content"], json!([{ "type": "text", "text": "ok" }]));
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn a_page_stops_at_thirty_turns_whatever_their_size() {
        let d = dir("turns");
        let path = d.join("s.jsonl");
        write(&path, &(1..=31).map(|k| user(&format!("q{k}"))).collect::<Vec<_>>());
        let page = read_page(&Indexes::new(), &path, &Value::Null).unwrap();
        assert_eq!(numbers(&page.events), (2u64..=31).collect::<Vec<_>>());
        assert_eq!(page.next, Some(1));
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn a_big_page_goes_in_parts() {
        let d = dir("parts");
        let path = d.join("s.jsonl");
        let big = "é🦎".repeat(200_000);
        write(&path, &[user("q"), reply(&big)]);
        let frames = page(&Indexes::new(), &req(Value::Null), Some(path));
        assert!(frames.len() > 1);
        let mut text = String::new();
        for (i, f) in frames.iter().enumerate() {
            assert_eq!(f["type"], "transcriptPart");
            assert_eq!((&f["id"], &f["sessionId"], &f["requestId"]), (&json!("chat"), &json!("s"), &json!("r1")));
            assert_eq!(f["index"], i);
            assert_eq!(f["total"], frames.len());
            let part = f["text"].as_str().unwrap();
            assert!(part.len() <= PART_BYTES);
            text.push_str(part);
        }
        let p: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(p["type"], "transcript");
        assert_eq!(p["paged"], true);
        assert_eq!(p["totalTurns"], 1);
        assert_eq!(p["events"][1]["message"]["content"][0]["text"], big.as_str());
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn excluded_turn_ids_change_nothing() {
        let d = dir("exclude");
        let path = d.join("s.jsonl");
        write(&path, &[user("q1"), reply("a1"), user("q2")]);
        let cache = Indexes::new();
        let with = HistoryRequest::from_msg("chat", &json!({ "type": "loadTranscript", "id": "chat", "sessionId": "s", "cwd": "/w",
            "requestId": "r1", "cursor": null, "paged": true, "excludeTurnIds": ["q1", "t-1"], "backgroundRestore": true }));
        let a = page(&cache, &with, Some(path.clone()));
        assert_eq!(a, page(&cache, &req(Value::Null), Some(path)));
        assert_eq!(a[0]["events"].as_array().unwrap().len(), 3);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn a_file_that_grows_or_is_rewritten_is_read_right() {
        let d = dir("rewrite");
        let path = d.join("s.jsonl");
        write(&path, &[user("first question"), reply("one")]);
        let cache = Indexes::new();
        assert_eq!(read_page(&cache, &path, &Value::Null).unwrap().total_turns, Some(1));

        // Grown: only the new lines are indexed, after the old ones.
        append(&path, &format!("{}\n{}\n", user("second"), reply("two")));
        let page = read_page(&cache, &path, &Value::Null).unwrap();
        assert_eq!((page.events.len(), page.total_turns), (4, Some(2)));
        assert_eq!(numbers(&page.events), vec![1u64, 2]);

        // A line still being written waits for its newline.
        append(&path, &user("third"));
        assert_eq!(read_page(&cache, &path, &Value::Null).unwrap().events.len(), 4);
        append(&path, "\n");
        assert_eq!(read_page(&cache, &path, &Value::Null).unwrap().total_turns, Some(3));

        // Rewritten in place, as long or longer: the bytes under the old end differ.
        let before = std::fs::metadata(&path).unwrap().len();
        let lines = [user("q"), reply("other"), user("again and again"), reply("more"), user("x"), reply("y"), user("z")];
        write(&path, &lines);
        assert!(std::fs::metadata(&path).unwrap().len() >= before);
        let page = read_page(&cache, &path, &Value::Null).unwrap();
        assert_eq!(page.total_turns, Some(4));
        let texts: Vec<_> = page.events.iter().filter(|e| e["type"] == "user").map(|e| e["message"]["content"].clone()).collect();
        assert_eq!(texts, vec![json!("q"), json!("again and again"), json!("x"), json!("z")]);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn the_cache_drops_the_least_recently_read() {
        let ix = Indexes::new();
        let read = |k: usize| ix.slot(Path::new(&format!("/f{k}")));
        let held = read(0);
        for k in 1..=INDEX_MAX + 1 {
            *lock(&read(k)) = Some(Index::empty(0));
        }
        assert_eq!(lock(&ix.slots).len(), INDEX_MAX);
        assert!(lock(&read(1)).is_none());
        assert!(lock(&read(INDEX_MAX)).is_some());
        // One being read keeps its lock, or rewind could cut the file under the reader.
        assert!(Arc::ptr_eq(&held, &read(0)));
    }

    #[test]
    fn a_missing_or_vanished_file_says_so() {
        let d = dir("missing");
        let cache = Indexes::new();
        assert_eq!(page(&cache, &req(Value::Null), None), vec![json!({ "type": "transcript", "id": "chat", "sessionId": "s",
            "requestId": "r1", "paged": true, "done": true, "events": [], "missing": true })]);
        let frames = page(&cache, &req(Value::Null), Some(d.join("gone.jsonl")));
        assert_eq!(frames.len(), 1);
        assert_eq!((&frames[0]["events"], &frames[0]["done"], &frames[0]["paged"]), (&json!([]), &json!(true), &json!(true)));
        assert!(frames[0]["error"].as_str().is_some_and(|e| !e.is_empty()));
        assert!(frames[0].get("missing").is_none());
        assert_eq!(find("../etc", Some("/w")), None);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn cursor_end_reads_like_node() {
        assert_eq!(cursor_end(&Value::Null), None);
        assert_eq!(cursor_end(&json!(false)), None);
        assert_eq!(cursor_end(&json!({ "kind": "claude", "end": 12 })), Some(12));
        assert_eq!(cursor_end(&json!({ "end": "7" })), Some(7));
        assert_eq!(cursor_end(&json!({ "end": -3 })), Some(0));
        assert_eq!(cursor_end(&json!({})), Some(0));
    }

    #[test]
    fn usage_commands_and_wrappers_are_not_turns() {
        let d = dir("usage");
        let path = d.join("s.jsonl");
        let usage = "<command-name>/usage</command-name>\n<command-message>usage</command-message>\n<command-args></command-args>";
        let lines = vec![
            user("hello"),
            user(usage),
            local("Current session: 3% used"),
            user("<local-command-stdout>done</local-command-stdout>\n"),
            user("<system-reminder>note</system-reminder>\nreal words"),
            json!({ "type": "user", "message": { "content": [{ "type": "text", "text": "<command-name>/extra-usage</command-name>" }] } }).to_string(),
            json!({ "type": "user", "message": { "content": [{ "type": "text", "text": "<command-name>/usages</command-name>" }] } }).to_string(),
            json!({ "type": "user", "isMeta": true, "message": { "content": "meta" } }).to_string(),
            reply("bye"),
        ];
        write(&path, &lines);
        let cache = Indexes::new();
        let page = read_page(&cache, &path, &Value::Null).unwrap();
        assert_eq!(page.total_turns, Some(3));
        assert_eq!(page.events.len(), 8, "the meta line stays out; usage cards and notes still show");
        let at: Vec<_> = page.events.iter().map(|e| e["historyTurnIndex"].as_u64()).collect();
        assert_eq!(at, vec![Some(1), None, None, None, Some(2), None, Some(3), None]);

        // Rewind counts the same way: turn 3 is the /usages line.
        assert_eq!(cut(&cache, &path, 3).unwrap(), Some(true));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), lines[..6].join("\n") + "\n");

        assert!(is_usage_command(Some(&json!("<command-name> /usage-credits </command-name>"))));
        assert!(!is_usage_command(Some(&json!("/usage"))), "typed without the wrapper it is a turn");
        assert!(!is_usage_command(Some(&json!("<command-name>/usage<b></command-name>"))));
        assert_eq!(strip_synthetic("<task-notification>a</task-notification>\n\nleft <system-reminder>open"), "left <system-reminder>open");
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn rewind_cuts_before_the_turn() {
        let d = dir("rewind");
        let path = d.join("s.jsonl");
        let book = json!({ "type": "queue-operation", "operation": "enqueue" }).to_string();
        let usage = "<command-name>/usage</command-name>";
        let lines = vec![book.clone(), user("one"), reply("1"), user(usage), user("two"), reply("2")];
        write(&path, &lines);
        let cache = Indexes::new();
        read_page(&cache, &path, &Value::Null).unwrap();

        assert_eq!(cut(&cache, &path, 2).unwrap(), Some(true));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), lines[..4].join("\n") + "\n");
        assert!(lock(&cache.slot(&path)).is_none(), "the cut drops the file's index");
        assert_eq!(read_page(&cache, &path, &Value::Null).unwrap().total_turns, Some(1));

        // No such turn: the file stays as it is.
        assert_eq!(cut(&cache, &path, 5).unwrap(), None);
        assert_eq!(cut(&cache, &path, 0).unwrap(), None);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), lines[..4].join("\n") + "\n");

        // Back to before the first turn: only bookkeeping is left, so the chat starts fresh.
        assert_eq!(cut(&cache, &path, 1).unwrap(), Some(false));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), book + "\n");

        write(&path, &[user("only"), reply("r")]);
        assert_eq!(cut(&cache, &path, 1).unwrap(), Some(false));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "");
        assert!(cut(&cache, &d.join("gone.jsonl"), 1).is_err());
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn unpaged_replay_sends_the_whole_file() {
        let d = dir("whole");
        let path = d.join("s.jsonl");
        write(&path, &[user("q"), reply("a")]);
        let mut r = req(Value::Null);
        r.paged = false;
        let frames = whole(&r, Some(path));
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["done"], true);
        assert_eq!(frames[0]["events"].as_array().unwrap().len(), 2);
        assert!(frames[0].get("paged").is_none() && frames[0].get("sessionId").is_none());
        assert_eq!(whole(&r, None)[0]["missing"], true);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn batches_keep_the_conversation_only() {
        let dir = dir("batches");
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

    #[test]
    fn titles_are_the_users_words() {
        assert_eq!(prompt_title("fix the  login\nbug"), "fix the login bug");
        assert_eq!(prompt_title("\u{200b}\u{200b}\u{200b}tabs: x\u{200c}\u{200c}\u{200c}\nwhat is on this page"), "what is on this page");
        assert_eq!(prompt_title("<system-reminder>be nice</system-reminder> hello"), "hello");
        assert_eq!(prompt_title("a < b and <b>bold</b> c"), "a < b and c");
        assert_eq!(prompt_title("/clear"), "");
        assert_eq!(prompt_title("Caveat: the messages below"), "");
        let long = "word ".repeat(40);
        assert!(prompt_title(&long).ends_with('…') && prompt_title(&long).chars().count() <= 80);
    }

    #[test]
    fn past_entries_follow_rewrites_and_appends() {
        let d = dir("past-changes");
        let p = d.join("one.jsonl");
        let get = |scan: &dyn Fn() -> Option<Value>| past_entry(&p, |_, _, _| scan());
        let unread = || -> Option<Value> { panic!("read again") };
        assert_eq!(get(&unread), None, "no file yet");
        write(&p, &[user("one")]);
        assert_eq!(get(&|| Some(json!("one"))), Some(json!("one")));
        assert_eq!(get(&unread), Some(json!("one")), "unchanged");
        append(&p, "more\n");
        assert_eq!(get(&|| None), None, "not a chat to list");
        assert_eq!(get(&unread), None, "still not");
        write(&p, &[user("a new title")]);
        assert_eq!(get(&|| Some(json!("rewritten"))), Some(json!("rewritten")));
    }

    #[test]
    fn what_files_said_is_kept_on_disk() {
        let d = dir("past-kept");
        let mut cache = ChatCache::default();
        cache.files.insert("/a.jsonl".into(), ((1, 2, 3, 4, -5, 6), json!({ "title": "a" })));
        cache.files.insert("/side.jsonl".into(), ((u64::MAX, 2, 3, 4, 5, 6), Value::Null));
        let file = d.join("past-chats.json");
        let mut saved = saved_past(&cache);
        std::fs::write(&file, saved.to_string()).unwrap();
        let mut back = ChatCache::default();
        load_past(&mut back, &file);
        assert_eq!(back.files, cache.files);
        // Another version's file, or a broken one: as if there were none.
        saved["version"] = json!(PAST_VERSION + 1);
        for text in [saved.to_string(), "{\"version\":1,\"files\":[[1],null,[\"/x\",[1,2],{}]]}".into(), "{\"ver".into(), String::new()] {
            std::fs::write(&file, text).unwrap();
            let mut back = ChatCache::default();
            load_past(&mut back, &file);
            assert!(back.files.is_empty());
        }
        std::fs::remove_dir_all(d).unwrap();
    }

    // ---- the quick scan and the kept index against a plain reading of the file ------------------

    struct Dice(u64);
    impl Dice {
        fn roll(&mut self, n: usize) -> usize {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 % n as u64) as usize
        }
    }

    /// One line of any kind a session file holds, and some it should not.
    fn any_line(d: &mut Dice) -> String {
        let texts = ["plain words", "", "  ", "<system-reminder>x</system-reminder>\n", "<command-name>/usage</command-name>", "says \"text\" and \"image\"",
            "tab\t\"thinking\" \\ é 🦎 \u{1b}[0m", "<local-command-stdout>ok</local-command-stdout> and more"];
        let t = |d: &mut Dice| texts[d.roll(texts.len())].to_owned() + &"word ".repeat(d.roll(200) * d.roll(5));
        let part = |d: &mut Dice| match d.roll(3) {
            0 => json!({ "type": "text", "text": t(d) }),
            1 => json!({ "type": "image", "source": { "type": "base64", "data": "A".repeat(d.roll(5000)) } }),
            _ => json!(t(d)),
        };
        let block = |d: &mut Dice| match d.roll(7) {
            0 => json!({ "type": "text", "text": t(d) }),
            1 => json!({ "type": "thinking", "thinking": t(d), "signature": "s".repeat(d.roll(900)) }),
            2 => json!({ "type": "tool_use", "id": "t", "name": "Bash", "input": { "type": "text", "text": t(d) } }),
            3 => json!({ "type": "tool_result", "tool_use_id": "t", "content": t(d) }),
            4 => json!({ "type": "tool_result", "tool_use_id": "t", "content": (0..d.roll(4)).map(|_| part(d)).collect::<Vec<_>>() }),
            5 => json!({ "type": "image", "source": { "type": "base64", "data": "QUJD" } }),
            _ => [json!("text"), json!(7), json!(null), json!({ "text": "no type" }), json!({ "type": "text", "text": null })][d.roll(5)].clone(),
        };
        let content = |d: &mut Dice| match d.roll(8) {
            0..=2 => json!(t(d)),
            3 => [json!(null), json!({ "text": "x" }), json!(3)][d.roll(3)].clone(),
            _ => json!((0..d.roll(4)).map(|_| block(d)).collect::<Vec<_>>()),
        };
        let mut o = match d.roll(12) {
            0 => json!({ "type": "attachment", "attachment": { "type": "user", "message": t(d) } }),
            1 => json!({ "type": "system", "subtype": (["local_command", "init"][d.roll(2)]), "content": ([json!(t(d)), json!([1])][d.roll(2)]) }),
            2..=5 => json!({ "type": "assistant", "message": { "role": "assistant", "content": content(d) } }),
            6 => json!({ "type": "user", "message": ([json!(null), json!(""), json!("words"), json!({}), json!([])][d.roll(5)]) }),
            _ => json!({ "type": "user", "message": { "role": "user", "content": content(d) } }),
        };
        if d.roll(4) == 0 { o["toolUseResult"] = json!({ "stdout": t(d), "type": "user", "isMeta": true }); }
        if d.roll(3) == 0 { o["timestamp"] = json!("2026-12-01T10:00:00Z"); }
        for flag in ["isSidechain", "isMeta", "isCompactSummary", "isVisibleInTranscriptOnly"] {
            if d.roll(4) == 0 { o[flag] = [json!(false), json!(false), json!(null), json!(0), json!(""), json!(true), json!("yes")][d.roll(7)].clone(); }
        }
        let line = o.to_string();
        match d.roll(40) {
            0 => line[..line.floor_char_boundary(line.len() / 2)].to_owned(),
            1 => String::new(),
            2 => line.replace("word", r"\ud83d"),
            3 => line.replace("word", r"\ud83e\udd8e"),
            4 => line.replace("\"type\"", r#""\u0074ype""#),
            5 => format!("  {line} "),
            6 => line + "{}",
            7 => "[1]".into(),
            _ => line,
        }
    }

    #[test]
    fn a_glance_sees_what_a_full_read_sees() {
        let mut d = Dice(7);
        let mut quick = 0;
        for _ in 0..8_000 {
            let line = any_line(&mut d);
            let (a, b) = (seen(line.as_bytes()), look(line.as_bytes()));
            assert_eq!(a.map(|s| (s.turn, s.assistant)), b.map(|s| (s.turn, s.assistant)), "{line}");
            // The size only steers where a page ends; escapes may be written two ways.
            if !line.contains("\\u") { assert_eq!(a, b, "{line}"); }
            quick += usize::from(glance(&line).is_some());
            if a.is_some() {
                assert_eq!(parse_shown(line.as_bytes()).and_then(event), parse(line.as_bytes()).and_then(event), "{line}");
            }
        }
        assert!(quick > 6_000, "{quick}: the glance almost never answers");
        // Not UTF-8: read with the bad bytes replaced, as ever.
        let odd = [&b"{\"type\":\"user\",\"message\":{\"content\":\"a"[..], &[0xff], b"\"}}"].concat();
        assert_eq!(seen(&odd), Some(Seen { turn: true, assistant: false, unsent: 0 }));
    }

    /// Every page from the newest back, joined, oldest event first; checks each page's numbers.
    fn all_pages(cache: &Indexes, file: &Path, bytes: Option<u64>) -> (Vec<Value>, u64) {
        let (mut events, mut cursor, mut total) = (Vec::new(), Value::Null, None);
        loop {
            let page = read_page_with_limit(cache, file, &cursor, 3, bytes).unwrap();
            total = total.or(page.total_turns);
            let empty = page.events.is_empty();
            events.splice(0..0, page.events);
            let Some(end) = page.next else { return (events, total.unwrap()) };
            assert!(!empty, "a page with nothing on it, and more before it");
            cursor = json!({ "kind": "claude", "end": end });
        }
    }

    /// What a plain reading of the file's whole lines gives.
    fn plain(file: &Path) -> (Vec<Value>, u64) {
        let data = std::fs::read(file).unwrap();
        let end = data.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
        let mut turns = 0u64;
        let events = data[..end].split(|b| *b == b'\n').filter_map(parse).filter(visible).map(|o| {
            let turn = is_turn(&o);
            let mut ev = event(o).unwrap();
            if turn { turns += 1; ev["historyTurnIndex"] = json!(turns); }
            ev
        }).collect();
        (events, turns)
    }

    #[test]
    fn pages_joined_are_the_whole_file() {
        let d = dir("joined");
        let path = d.join("s.jsonl");
        let mut dice = Dice(99);
        for round in 0..24 {
            let mut lines: Vec<String> = (0..dice.roll(400)).map(|_| any_line(&mut dice)).collect();
            match round % 4 {
                0 => { // one turn over many pages
                    let steps = (0..300).flat_map(|k| [reply(&format!("step {k}")), json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "content": "y".repeat(3000) }] } }).to_string()]);
                    lines.extend(std::iter::once(user("one long turn")).chain(steps));
                }
                1 => lines.push(user("the last words, no newline after them")),
                _ => {}
            }
            let text = lines.join("\n") + if round % 4 == 1 { "" } else { "\n" };
            std::fs::write(&path, text).unwrap();
            let cache = Indexes::new();
            for bytes in [None, Some(4_000), Some(48_000)] {
                assert_eq!(all_pages(&cache, &path, bytes), plain(&path), "round {round}, {bytes:?}");
            }
            // The rest of the last line, and more after it.
            append(&path, &format!("\n{}\n", user("more")));
            assert_eq!(all_pages(&cache, &path, Some(9_000)), plain(&path), "round {round}, grown");
        }
        std::fs::remove_dir_all(d).unwrap();
    }

    /// A file of several pieces, with lines longer than one and lines right on their edges.
    #[test]
    fn a_big_file_read_in_pieces_and_kept_on_disk() {
        let d = dir("pieces");
        let path = d.join("s.jsonl");
        let mut dice = Dice(5);
        let mut text = String::new();
        let piece = SCAN_BYTES as usize;
        // A line that ends, newline and all, `past` bytes after the edge of a piece `over` pieces on.
        let pad = |text: &mut String, over: usize, past: usize| {
            let to = (text.len() / piece + over) * piece + past;
            text.push_str(&user(&"p".repeat(to - text.len() - user("").len() - 1)));
            text.push('\n');
            assert_eq!(text.len(), to);
        };
        pad(&mut text, 1, 0);
        for _ in 0..500 { text += &any_line(&mut dice); text.push('\n'); }
        pad(&mut text, 2, 0);
        text += &(user("right after the edge") + "\n");
        pad(&mut text, 2, 1);
        text += &(user("on the edge") + "\n");
        pad(&mut text, 5, piece - 1); // over several whole pieces
        text += &(user(&"huge ".repeat(piece / 2)) + "\n" + &reply("after it") + "\n");
        for _ in 0..500 { text += &any_line(&mut dice); text.push('\n'); }
        std::fs::write(&path, &text).unwrap();
        let cache = Indexes::new();
        let kept = d.join("kept");
        std::fs::create_dir_all(&kept).unwrap();
        cache.dir.set(kept.clone()).unwrap();
        assert_eq!(all_pages(&cache, &path, Some(100_000)), plain(&path));
        for threads in [1, 3] {
            let ix = refresh(&File::open(&path).unwrap(), None, threads).unwrap();
            assert_eq!(ix.encode(), lock(&cache.slot(&path)).as_ref().unwrap().encode(), "{threads} threads");
        }

        // After a restart: read from the kept index, then only what the file grew by.
        cache.keep(&path);
        let restart = || { let c = Indexes::new(); c.dir.set(kept.clone()).unwrap(); c };
        let name = cache.kept_path(&path).unwrap();
        let good = std::fs::read(&name).unwrap();
        let ix = Index::decode(&good).unwrap();
        assert_eq!((ix.encode(), ix.offset), (good.clone(), text.len() as u64));
        append(&path, &(user("after the restart") + "\n"));
        assert_eq!(all_pages(&restart(), &path, None), plain(&path));

        // Broken, cut short, or another file's: as if it were not there.
        let mut flipped = good.clone();
        flipped[good.len() / 2] ^= 1;
        for bad in [&flipped[..], &good[..good.len() - 17], &good[..5], b""] {
            assert!(Index::decode(bad).is_none());
            std::fs::write(&name, bad).unwrap();
            assert_eq!(all_pages(&restart(), &path, None).1, plain(&path).1);
        }
        // An index that passes for this file's and is wrong: a page that does not fit it says so.
        let mut wrong = Index::decode(&good).unwrap();
        for l in &mut wrong.lines { l.start += 1; }
        std::fs::write(&name, wrong.encode()).unwrap();
        assert_eq!(all_pages(&restart(), &path, None), plain(&path));

        // Rewritten in place while the host was down, and longer again than it was.
        std::fs::write(&name, &good).unwrap();
        let f = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.set_len(piece as u64).unwrap();
        append(&path, &(user("a new way") + "\n" + &reply(&"z".repeat(text.len())) + "\n"));
        assert_eq!(all_pages(&restart(), &path, None), plain(&path));

        // A rewind drops the kept copy; warm() makes it again, and drops those of files gone.
        let cache = restart();
        assert_eq!(cut(&cache, &path, 2).unwrap(), Some(true));
        assert!(!name.exists());
        assert_eq!(all_pages(&cache, &path, None).1, 1);
        std::fs::write(kept.join("00"), "a file that is gone").unwrap();
        append(&path, &(reply(&"z".repeat(2 * KEEP_BYTES as usize)) + "\n"));
        cache.warm(vec![path.clone(), d.join("gone.jsonl")]);
        assert!(name.exists() && !kept.join("00").exists());
        assert_eq!(Index::decode(&std::fs::read(&name).unwrap()).unwrap().turn_count, 1);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn pages_are_right_while_the_session_appends() {
        let d = dir("live");
        let path = d.join("s.jsonl");
        std::fs::write(&path, "").unwrap();
        let done = std::sync::atomic::AtomicBool::new(false);
        let cache = Indexes::new();
        std::thread::scope(|s| {
            s.spawn(|| {
                use std::io::Write;
                let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
                for k in 1..=1500 {
                    let text = user(&format!("q{k}")) + "\n" + &reply(&"a".repeat(k)) + "\n";
                    let (a, b) = text.split_at(k % text.len());
                    f.write_all(a.as_bytes()).unwrap();
                    f.write_all(b.as_bytes()).unwrap();
                }
                done.store(true, Ordering::SeqCst);
            });
            // Other readers of the same chat at the same time.
            for _ in 0..2 { s.spawn(|| while !done.load(Ordering::SeqCst) { all_pages(&cache, &path, Some(4_000)); }); }
            while !done.load(Ordering::SeqCst) {
                // Older pages follow the first one's cursor, however much the file grew since.
                let (events, total) = all_pages(&cache, &path, Some(20_000));
                assert_eq!(numbers(&events), (1..=total).collect::<Vec<_>>());
                for e in events.iter().filter(|e| e["type"] == "user") {
                    assert_eq!(e["message"]["content"], format!("q{}", e["historyTurnIndex"]));
                }
            }
        });
        assert_eq!(all_pages(&cache, &path, None), plain(&path));
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn lists_past_chats() {
        let dir = std::env::temp_dir().join(format!("past-{}", std::process::id()));
        let proj = dir.join("projects").join("-workspace-app");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::write(proj.join("s1.jsonl"), concat!(
            r#"{"type":"user","isMeta":true,"cwd":"/workspace/app","message":{"content":"meta"}}"#, "\n",
            r#"{"type":"user","cwd":"/workspace/app","message":{"content":[{"type":"text","text":"build the phone app"}]}}"#, "\n")).unwrap();
        // A screenshot goes ahead of the words, and is longer than the head.
        let shot = json!([{ "type": "image", "source": { "type": "base64", "data": "A".repeat(3 * HEAD_BYTES) } }, { "type": "text", "text": "fix this" }]);
        std::fs::write(proj.join("shot.jsonl"), json!({ "type": "user", "cwd": "/workspace/app", "message": { "content": shot } }).to_string() + "\n"
            + r#"{"type":"user","cwd":"/workspace/app","message":{"content":"a later prompt"}}"# + "\n").unwrap();
        std::fs::write(proj.join("side.jsonl"), r#"{"type":"user","isSidechain":true,"cwd":"/w","message":{"content":"x"}}"#).unwrap();
        std::fs::write(proj.join("empty.jsonl"), "").unwrap();
        std::fs::write(proj.join("tool.jsonl"), r#"{"type":"user","entrypoint":"lizard-tool","cwd":"/w","message":{"content":"a run of its own"}}"#).unwrap();
        let mut out = Vec::new();
        message_chats(&dir.join("projects"), "claude", &mut out);
        let own = out.iter().position(is_own_run).unwrap();
        assert_eq!(out.remove(own), json!({ "agent": "claude", "sessionId": "tool", "own": true }));
        let shot = out.iter().position(|c| c["sessionId"] == "shot").expect("a chat that starts with a picture");
        assert_eq!(out.remove(shot)["title"], "fix this");
        assert_eq!(out.len(), 1);
        assert_eq!(out[0]["sessionId"], "s1");
        assert_eq!(out[0]["title"], "build the phone app");
        assert_eq!(out[0]["cwd"], "/workspace/app");
        let rollouts = dir.join("sessions").join("2026").join("12").join("09");
        std::fs::create_dir_all(&rollouts).unwrap();
        std::fs::write(rollouts.join("rollout-1.jsonl"), concat!(
            r#"{"type":"session_meta","payload":{"id":"c1","cwd":"/workspace"}}"#, "\n").to_owned()
            // Codex's own instructions and tools come first, past what head_lines reads.
            + &format!("{{\"type\":\"response_item\",\"payload\":{{\"type\":\"message\",\"role\":\"developer\",\"content\":[{{\"type\":\"input_text\",\"text\":\"{}\"}}]}}}}\n", "x".repeat(200_000))
            + r##"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions\n\n<INSTRUCTIONS>be brief</INSTRUCTIONS>"}]}}"## + "\n"
            + r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"hi codex"}]}}"# + "\n").unwrap();
        for (id, source) in [("c2", json!("exec")), ("c3", json!({ "subagent": { "thread_spawn": {} } }))] {
            std::fs::write(rollouts.join(format!("rollout-{id}.jsonl")),
                json!({ "type": "session_meta", "payload": { "id": id, "cwd": "/w", "source": source } }).to_string() + "\n").unwrap();
        }
        let mut out = Vec::new();
        codex_chats(&dir.join("sessions"), &mut out);
        let mut own: Vec<String> = out.iter().filter(|c| is_own_run(c)).map(|c| c["sessionId"].as_str().unwrap().to_owned()).collect();
        own.sort();
        assert_eq!(own, ["c2", "c3"]);
        out.retain(|c| !is_own_run(c));
        assert_eq!(out.len(), 1);
        assert_eq!((out[0]["agent"].as_str(), out[0]["sessionId"].as_str(), out[0]["title"].as_str()), (Some("codex"), Some("c1"), Some("hi codex")));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reads_iso_dates() {
        use crate::util::{iso_ms, ms_of_iso};
        for ms in [0, 951_782_400_000, 1_797_884_456_536, 4_102_444_799_999] {
            assert_eq!(ms_of_iso(&iso_ms(ms)), Some(ms as u64), "{}", iso_ms(ms));
        }
        assert_eq!(ms_of_iso("2026-12-21T20:20:56Z"), Some(1_797_884_456_000));
        assert_eq!(ms_of_iso("2026-12-21T20:20:56.5Z"), Some(1_797_884_456_500));
        assert_eq!(ms_of_iso("2026-12-21T20:20:56.536143Z"), Some(1_797_884_456_536));
        for bad in ["", "2026-12-21", "2026-12-21T20:20:56", "2026-12-21T20:20:56+02:00", "2026-13-01T00:00:00Z", "2026-12-21T20:20:56.Z"] {
            assert_eq!(ms_of_iso(bad), None, "{bad}");
        }
    }

    /// Claude Code adds lines without a time when it quits (a host restart ends every idle
    /// claude): the chat keeps the time of its last message, not the file's new time.
    #[test]
    fn a_past_chat_is_as_new_as_its_last_message() {
        let dir = std::env::temp_dir().join(format!("past-time-{}", std::process::id()));
        let proj = dir.join("projects").join("-workspace");
        std::fs::create_dir_all(&proj).unwrap();
        let quit = concat!(
            r#"{"type":"last-prompt","lastPrompt":"go","sessionId":"old"}"#, "\n",
            r#"{"type":"cost-state","sessionId":"old","totalCostUSD":1.5}"#, "\n");
        std::fs::write(proj.join("old.jsonl"), concat!(
            r#"{"type":"user","cwd":"/workspace","message":{"content":"an old chat"},"timestamp":"2026-12-17T16:27:00.000Z"}"#, "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"done"}]},"timestamp":"2026-12-17T16:28:30.250Z"}"#, "\n").to_owned() + quit).unwrap();
        // The last message's record is longer than the first tail read.
        std::fs::write(proj.join("big.jsonl"), format!(
            "{}\n{}\n{quit}",
            r#"{"type":"user","cwd":"/workspace","message":{"content":"a big one"},"timestamp":"2026-12-18T09:00:00.000Z"}"#,
            json!({ "type": "user", "message": { "content": "y".repeat(200_000) }, "timestamp": "2026-12-18T10:00:00.000Z" }))).unwrap();
        // No times at all: the file's own.
        std::fs::write(proj.join("plain.jsonl"), r#"{"type":"user","cwd":"/workspace","message":{"content":"no times"}}"#).unwrap();
        let mut out = Vec::new();
        message_chats(&dir.join("projects"), "claude", &mut out);
        let at = |sid: &str| out.iter().find(|c| c["sessionId"] == sid).map(|c| c["updatedAt"].as_u64().unwrap());
        assert_eq!(at("old"), Some(1_797_524_910_250));
        assert_eq!(at("big"), Some(1_797_588_000_000));
        let m = std::fs::metadata(proj.join("plain.jsonl")).unwrap();
        assert_eq!(at("plain"), Some(m.mtime() as u64 * 1000 + m.mtime_nsec() as u64 / 1_000_000));
        std::fs::remove_dir_all(dir).unwrap();
    }
}

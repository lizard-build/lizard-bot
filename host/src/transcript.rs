//! Past conversations from Claude Code's own session files (~/.claude/projects/<dir>/<id>.jsonl):
//! the panel's history pages, newest first, and rewind's cut of the file. Ported from the Node
//! host (claude-host.mjs: "transcript replay", "paged transcript", "rewind"); frames and field
//! names match it, since the panel speaks that protocol.

use crate::log;
use crate::util::home;
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

/// Real user turns per page; a page also stops at the first turn past PAGE_BYTES.
const PAGE_TURNS: u64 = 30;
const PAGE_BYTES: u64 = 1_500_000;
/// The least a page with a byte budget asks for.
const MIN_PAGE_BYTES: u64 = 4_000;
/// An index is a few numbers per event, so many fit; the least recently read goes first.
const INDEX_MAX: usize = 32;
/// The bytes just before the indexed end, checked on every read to notice a file rewritten in
/// place (rewind cuts it, then the session appends again).
const SIG_BYTES: u64 = 64;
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
/// another read of the cache, so call it from `spawn_blocking`.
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
/// every message, and parsing a 100 MB file for each page is slow.
struct Index {
    ino: u64,
    /// Bytes indexed so far: just past the last complete line.
    offset: u64,
    /// The bytes before `offset`, to notice a rewrite.
    sig: Vec<u8>,
    turn_count: u64,
    /// The first event that is a turn.
    first_turn: Option<usize>,
    /// The last line indexed is Claude's (an assistant line).
    last_assistant: bool,
    lines: Vec<Line>,
}

struct Line {
    start: u64,
    /// Where the line ends, before its newline.
    end: u64,
    /// Its bytes less the screenshots it won't send: the page budget's measure.
    size: u64,
    /// Its turn number, or 0 for an event that is not a turn.
    turn: u64,
    /// A page may open here: a turn, or the first of Claude's lines after anything else (a tool
    /// result, say). Never between a tool call and its result, or between the blocks of one
    /// message, so every result on a page has its call on the page.
    cut: bool,
}

impl Index {
    fn empty(ino: u64) -> Self {
        Index { ino, offset: 0, sig: Vec::new(), turn_count: 0, first_turn: None, last_assistant: false, lines: Vec::new() }
    }
}

/// Indexes of recently read files, least recently read first.
struct Indexes(Vec<(PathBuf, Index)>);

impl Indexes {
    const fn new() -> Self {
        Indexes(Vec::new())
    }

    fn take(&mut self, file: &Path) -> Option<Index> {
        let i = self.0.iter().position(|(p, _)| p == file)?;
        Some(self.0.remove(i).1)
    }

    fn put(&mut self, file: &Path, index: Index) {
        self.0.push((file.to_owned(), index));
        while self.0.len() > INDEX_MAX {
            self.0.remove(0);
        }
    }
}

/// One cache for the process. Its lock is held for a whole read, so reads run one at a time
/// (Node queues them per file) and rewind never cuts a file in the middle of one. A page is at
/// most about 1.5 MB, so the wait is short.
static INDEXES: Mutex<Indexes> = Mutex::new(Indexes::new());

fn lock(indexes: &Mutex<Indexes>) -> MutexGuard<'_, Indexes> {
    indexes.lock().unwrap_or_else(|e| e.into_inner())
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

fn page(indexes: &Mutex<Indexes>, req: &HistoryRequest, file: Option<PathBuf>) -> Vec<Value> {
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
fn read_page_with_limit(indexes: &Mutex<Indexes>, file: &Path, cursor: &Value, limit: u64, budget: Option<u64>) -> io::Result<Page> {
    let mut indexes = lock(indexes);
    // Put back only after a good read, so a failed one starts from scratch next time.
    let old = indexes.take(file);
    let f = File::open(file)?;
    let index = refresh(&f, old)?;
    let asked = cursor_end(cursor);
    let total = index.lines.len();
    let end = asked.map_or(total, |e| e.min(total));
    let (mut start, mut turns, mut bytes) = (end, 0u64, 0u64);
    while start > 0 {
        start -= 1;
        // The line's size on disk less its screenshots stands in for its event's: close
        // enough for a soft budget, and no parse.
        bytes += index.lines[start].size;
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
    let events = read_events(&f, &index, start, end)?;
    let continues = start > 0 && start < end && index.lines[start].turn == 0;
    let page = Page { events, next: (start > 0).then_some(start), total_turns: asked.is_none().then_some(index.turn_count), continues };
    indexes.put(file, index);
    Ok(page)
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
fn refresh(f: &File, old: Option<Index>) -> io::Result<Index> {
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
        index_lines(f, &mut index, size)?;
    }
    Ok(index)
}

/// Indexes the complete lines from `index.offset` to `to`. A line still being written (no
/// newline yet) waits for the next read.
fn index_lines(f: &File, index: &mut Index, to: u64) -> io::Result<()> {
    let mut file = f;
    file.seek(SeekFrom::Start(index.offset))?;
    let mut reader = BufReader::with_capacity(1 << 20, file.take(to - index.offset));
    let mut pos = index.offset;
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf)?;
        if n == 0 || buf[n - 1] != b'\n' {
            break;
        }
        let (start, end) = (pos, pos + n as u64 - 1);
        pos += n as u64;
        let Some(o) = parse(&buf[..n - 1]).filter(visible) else { continue };
        let turn = if is_turn(&o) {
            index.turn_count += 1;
            index.turn_count
        } else {
            0
        };
        if turn > 0 && index.first_turn.is_none() {
            index.first_turn = Some(index.lines.len());
        }
        // What the page sends of it: its message without screenshots or thinking (event()). The
        // line's other fields (toolUseResult, a second copy of a tool's output, above all) stay.
        let unsent = image_bytes(o.get("message")) + thinking_bytes(o.get("message"))
            + o.get("toolUseResult").map_or(0, |v| v.to_string().len() as u64);
        let size = (end - start).saturating_sub(unsent);
        let assistant = o.get("type").and_then(Value::as_str) == Some("assistant");
        let cut = turn > 0 || (assistant && !index.last_assistant);
        index.last_assistant = assistant;
        index.lines.push(Line { start, end, size, turn, cut });
    }
    if pos > index.offset {
        index.sig = read_span(f, pos.saturating_sub(SIG_BYTES), pos)?;
        index.offset = pos;
    }
    Ok(())
}

/// Events `start..end` of an indexed file, parsed from one read of their span.
fn read_events(f: &File, index: &Index, start: usize, end: usize) -> io::Result<Vec<Value>> {
    if start >= end {
        return Ok(Vec::new());
    }
    let lines = &index.lines[start..end];
    let from = lines[0].start;
    let buf = read_span(f, from, lines[lines.len() - 1].end)
        .map_err(|e| if e.kind() == io::ErrorKind::UnexpectedEof { changed() } else { e })?;
    let mut events = Vec::with_capacity(lines.len());
    for line in lines {
        let text = String::from_utf8_lossy(&buf[(line.start - from) as usize..(line.end - from) as usize]);
        let mut ev = event(serde_json::from_str(&text)?).ok_or_else(changed)?;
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
        Some("user" | "assistant") => truthy(o.get("message")),
        _ => false,
    }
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
    if o.get("type").and_then(Value::as_str) != Some("user") {
        return false;
    }
    let content = o.get("message").and_then(|m| m.get("content"));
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
fn cut(indexes: &Mutex<Indexes>, file: &Path, turn: u64) -> io::Result<Option<bool>> {
    // Held throughout, so no page indexes the file halfway through the cut.
    let mut indexes = lock(indexes);
    let data = std::fs::read(file)?;
    let (mut count, mut pos, mut at) = (0, 0, None);
    for line in data.split(|b| *b == b'\n') {
        let start = pos;
        pos += line.len() + 1;
        if parse(line).is_some_and(|o| visible(&o) && is_turn(&o)) {
            count += 1;
            if count == turn {
                at = Some(start);
                break;
            }
        }
    }
    let Some(at) = at else { return Ok(None) };
    std::fs::OpenOptions::new().write(true).open(file)?.set_len(at as u64)?;
    indexes.take(file);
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

fn head_lines(path: &Path) -> Vec<String> {
    let Ok(mut f) = File::open(path) else { return Vec::new() };
    let mut buf = vec![0u8; HEAD_BYTES];
    let mut n = 0;
    while n < HEAD_BYTES {
        match f.read(&mut buf[n..]) { Ok(0) | Err(_) => break, Ok(k) => n += k }
    }
    let text = String::from_utf8_lossy(&buf[..n]).into_owned();
    // A line cut at the buffer's end is not JSON: drop it.
    let text = if n == HEAD_BYTES { text[..text.rfind('\n').unwrap_or(0)].to_owned() } else { text };
    text.lines().map(str::to_owned).collect()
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

/// The host and each reconnecting client ask for the same history. Reuse only
/// successful reads of unchanged files. Never hold the lock during disk I/O.
type FileStamp = (u64, u64, u64, i64, i64, i64, i64);
type ChatCache = std::collections::HashMap<PathBuf, (FileStamp, Value)>;
static PAST: std::sync::LazyLock<Mutex<ChatCache>> = std::sync::LazyLock::new(|| Mutex::new(ChatCache::new()));

fn past_entry(path: &Path, out: &mut Vec<Value>, scan: impl FnOnce(u64) -> Option<Value>) {
    let Ok(m) = std::fs::metadata(path) else { return };
    if !m.is_file() || m.len() == 0 { return; }
    let stamp = (m.dev(), m.ino(), m.len(), m.mtime(), m.mtime_nsec(), m.ctime(), m.ctime_nsec());
    {
        let cache = PAST.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((saved, entry)) = cache.get(path) {
            if *saved == stamp {
                out.push(entry.clone());
                return;
            }
        }
    }
    let updated = (m.mtime() as u64) * 1000 + (m.mtime_nsec() as u64) / 1_000_000;
    let Some(entry) = scan(updated) else { return };
    // Bound both the number of paths and the size of untrusted fields we keep.
    if entry.to_string().len() <= 8192 {
        let mut cache = PAST.lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= 2048 && !cache.contains_key(path) {
            if let Some(old) = cache.keys().next().cloned() { cache.remove(&old); }
        }
        cache.insert(path.to_owned(), (stamp, entry.clone()));
    }
    out.push(entry);
}

/// When the conversation last moved: the newest record with a `timestamp`, from the file's end.
/// Not the file's time: Claude Code adds lines without one (cost-state, last-prompt) when it
/// quits, and a host restart ends every idle claude, so dozens of old chats got the same new
/// time and jumped above the day's real ones. None when the tail holds no such record.
fn last_stamp(path: &Path, len: u64) -> Option<u64> {
    let file = File::open(path).ok()?;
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
            if let Some(t) = parse(line).and_then(|o| o.get("timestamp").and_then(Value::as_str).and_then(crate::util::ms_of_iso)) {
                return Some(t);
            }
        }
        if from == 0 { break; }
    }
    None
}

fn message_chats(root: &Path, agent: &str, out: &mut Vec<Value>) {
    let Ok(dirs) = std::fs::read_dir(root) else { return };
    for dir in dirs.flatten() {
        let Ok(files) = std::fs::read_dir(dir.path()) else { continue };
        for f in files.flatten() {
            let path = f.path();
            let Some(id) = path.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix(".jsonl")).map(str::to_owned) else { continue };
            past_entry(&path, out, |file_time| {
                let len = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                let updated = last_stamp(&path, len).map_or(file_time, |t| t.min(file_time));
                let (mut cwd, mut title, mut side) = (String::new(), String::new(), false);
                for line in head_lines(&path) {
                    let Ok(o) = serde_json::from_str::<Value>(&line) else { continue };
                    if truthy(o.get("isSidechain")) { side = true; break; }
                    if cwd.is_empty() { if let Some(c) = o.get("cwd").and_then(Value::as_str) { cwd = c.to_owned(); } }
                    if title.is_empty() && o.get("type").and_then(Value::as_str) == Some("user") && !truthy(o.get("isMeta")) {
                        title = prompt_title(&text_of(o.pointer("/message/content"), "text"));
                    }
                    if !cwd.is_empty() && !title.is_empty() { break; }
                }
                if !side && !cwd.is_empty() && !title.is_empty() {
                    return Some(json!({ "agent": agent, "sessionId": id, "cwd": cwd, "title": title, "updatedAt": updated }));
                }
                None
            });
        }
    }
}

/// Read candidate records on demand. Once the caller has the id, folder and title,
/// its break stops file I/O too. Keep the previous byte and user record limits.
fn codex_head(path: &Path) -> impl Iterator<Item = String> {
    const MAX: usize = 16 * 1024 * 1024;
    let mut reader = File::open(path).ok().map(BufReader::new);
    let (mut read, mut users) = (0, 0);
    let mut buf = Vec::new();
    std::iter::from_fn(move || {
        let r = reader.as_mut()?;
        while read < MAX && users < 4 {
            buf.clear();
            match r.read_until(b'\n', &mut buf) { Ok(0) | Err(_) => return None, Ok(n) => read += n }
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

fn codex_chats(dir: &Path, depth: usize, out: &mut Vec<Value>) {
    let Ok(names) = std::fs::read_dir(dir) else { return };
    for e in names.flatten() {
        let path = e.path();
        if depth < 3 { codex_chats(&path, depth + 1, out); continue; }
        let name = e.file_name().to_string_lossy().into_owned();
        if !name.starts_with("rollout-") || !name.ends_with(".jsonl") { continue; }
        past_entry(&path, out, |updated| {
            let (mut id, mut cwd, mut title) = (String::new(), String::new(), String::new());
            for line in codex_head(&path) {
                let Ok(o) = serde_json::from_str::<Value>(&line) else { continue };
                let p = o.get("payload").cloned().unwrap_or(Value::Null);
                let kind = o.get("type").and_then(Value::as_str);
                if kind == Some("session_meta") {
                    if let Some(v) = p.get("id").and_then(Value::as_str) { id = v.to_owned(); }
                    if let Some(v) = p.get("cwd").and_then(Value::as_str) { cwd = v.to_owned(); }
                }
                if title.is_empty() && kind == Some("response_item") && p.get("type").and_then(Value::as_str) == Some("message")
                    && p.get("role").and_then(Value::as_str) == Some("user") {
                    let text = text_of(p.get("content"), "input_text");
                    if !codex_context(&text) { title = prompt_title(&text); }
                }
                if !id.is_empty() && !cwd.is_empty() && !title.is_empty() { break; }
            }
            if !id.is_empty() && !cwd.is_empty() && !title.is_empty() {
                return Some(json!({ "agent": "codex", "sessionId": id, "cwd": cwd, "title": title, "updatedAt": updated }));
            }
            None
        });
    }
}

pub fn past_chats() -> Vec<Value> {
    let mut out = Vec::new();
    message_chats(&home().join(".claude").join("projects"), "claude", &mut out);
    for agent in crate::acp::AGENTS {
        message_chats(&crate::acp::root(agent), agent, &mut out);
    }
    let codex = std::env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".codex"));
    codex_chats(&codex.join("sessions"), 0, &mut out);
    out.sort_by_key(|c| std::cmp::Reverse(c.get("updatedAt").and_then(Value::as_u64).unwrap_or(0)));
    out.truncate(PAST_MAX);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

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

    fn read_page(indexes: &Mutex<Indexes>, file: &Path, cursor: &Value) -> io::Result<Page> {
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
        let cache = Mutex::new(Indexes::new());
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
        let cache = Mutex::new(Indexes::new());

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
        let cache = Mutex::new(Indexes::new());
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
        let page = read_page(&Mutex::new(Indexes::new()), &path, &Value::Null).unwrap();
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
        let cache = Mutex::new(Indexes::new());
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
        let page = read_page(&Mutex::new(Indexes::new()), &path, &Value::Null).unwrap();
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
        let frames = page(&Mutex::new(Indexes::new()), &req(Value::Null), Some(path));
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
        let cache = Mutex::new(Indexes::new());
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
        let cache = Mutex::new(Indexes::new());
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
        let mut ix = Indexes::new();
        for k in 0..=INDEX_MAX {
            ix.put(Path::new(&format!("/f{k}")), Index::empty(0));
        }
        assert_eq!(ix.0.len(), INDEX_MAX);
        assert!(ix.take(Path::new("/f0")).is_none());
        assert!(ix.take(Path::new("/f1")).is_some());
    }

    #[test]
    fn a_missing_or_vanished_file_says_so() {
        let d = dir("missing");
        let cache = Mutex::new(Indexes::new());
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
        let cache = Mutex::new(Indexes::new());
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
        let cache = Mutex::new(Indexes::new());
        read_page(&cache, &path, &Value::Null).unwrap();

        assert_eq!(cut(&cache, &path, 2).unwrap(), Some(true));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), lines[..4].join("\n") + "\n");
        assert!(lock(&cache).0.is_empty(), "the cut drops the file's index");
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
        let mut rows = Vec::new();
        past_entry(&p, &mut rows, |_| panic!("no file yet"));
        write(&p, &[user("one")]);
        past_entry(&p, &mut rows, |_| None);
        past_entry(&p, &mut rows, |_| Some(json!("one")));
        past_entry(&p, &mut rows, |_| panic!("unchanged file"));
        append(&p, "more\n");
        past_entry(&p, &mut rows, |_| Some(json!("appended")));
        write(&p, &[user("a new title")]);
        past_entry(&p, &mut rows, |_| Some(json!("rewritten")));
        assert_eq!(rows, vec![json!("one"), json!("one"), json!("appended"), json!("rewritten")]);
    }

    #[test]
    fn lists_past_chats() {
        let dir = std::env::temp_dir().join(format!("past-{}", std::process::id()));
        let proj = dir.join("projects").join("-workspace-app");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::write(proj.join("s1.jsonl"), concat!(
            r#"{"type":"user","isMeta":true,"cwd":"/workspace/app","message":{"content":"meta"}}"#, "\n",
            r#"{"type":"user","cwd":"/workspace/app","message":{"content":[{"type":"text","text":"build the phone app"}]}}"#, "\n")).unwrap();
        std::fs::write(proj.join("side.jsonl"), r#"{"type":"user","isSidechain":true,"cwd":"/w","message":{"content":"x"}}"#).unwrap();
        std::fs::write(proj.join("empty.jsonl"), "").unwrap();
        let mut out = Vec::new();
        message_chats(&dir.join("projects"), "claude", &mut out);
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
        let mut out = Vec::new();
        codex_chats(&dir.join("sessions"), 0, &mut out);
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

//! What goes between the loop (daemon.rs) and one app's WebSocket: the frames, how they wait, and
//! how they are written.
//!
//! The loop never waits for an app. It puts frames into the app's [`Outbox`]; a task of the app's
//! own ([`write`]) takes them out:
//!   - A reply streams as hundreds of small deltas a second. Deltas that wait for the same block
//!     grow into one frame ([`Block`]), and frames of nothing but words go out about 30 times a
//!     second. The first word never waits, nor does any other frame.
//!   - An app that offers `pack` (Web/pwa/app.js) takes everything that waits as one message, a
//!     frame a line, gzipped when that is worth it. It also does without the frames no panel reads.
//!   - An answer goes ahead of other chats' news. Pieces of a file go when nothing else waits.
//!   - Only so much is on the way to an app at a time ([`Window`]), so on a bad line frames wait
//!     here, where words still grow into one, and not in the network, where they can only be
//!     delivered in turn. One that falls too far behind is dropped: it connects again and takes
//!     the chats as they are then (daemon.rs attach).

use axum::extract::ws::{CloseFrame, Message, Utf8Bytes};
use futures_util::{Sink, SinkExt};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::{mpsc, Notify};
use tokio::time::Instant;

/// Between two messages of nothing but words.
const WORDS_EVERY: Duration = Duration::from_millis(33);
/// A packed message closes at this many bytes before gzip, so the first frames of a long queue
/// are read while the rest is on its way.
const PACK_MAX: usize = 64 * 1024;
/// Gzip saves nothing worth its time under this.
const ZIP_MIN: usize = 1024;
/// The chats' news waiting for one app; past this it is dropped to connect again.
const BEHIND_MAX: usize = 4 * 1024 * 1024;

// ---- frames ------------------------------------------------------------------------------

/// Who reads a frame, as Lizard Studio's panel and session-runtime.js do.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Use {
    /// Changes what an app knows of the chat (its state, an ask): replayed to one that connects.
    State,
    /// What the chat shows. session-runtime.js drops it from a Claude chat's replay (the panel
    /// reads the session file), so an app that offers `pack` is not sent it again.
    Content,
    /// No panel reads it: thinking, a tool's input as it is written, a subagent's stream.
    Unread,
}

/// A block of a message as it streams: its delta's frame without the words.
#[derive(Debug)]
pub struct Block {
    frame: Value,
    field: &'static str,
}

#[derive(Clone, Debug)]
enum Body {
    Text(Utf8Bytes),
    Words(Arc<Block>, String),
}

/// One frame, shared by the journal and every app's queue.
#[derive(Clone, Debug)]
pub struct Frame {
    body: Body,
    read: Use,
}

const DELTA: &str = "/data/event/delta";

/// The field a delta's words are in, for those that can grow.
fn words_field(frame: &Value) -> Option<&'static str> {
    if frame.pointer("/data/event/type").and_then(Value::as_str) != Some("content_block_delta") {
        return None;
    }
    let field = match frame.pointer("/data/event/delta/type").and_then(Value::as_str)? {
        "text_delta" => "text",
        "thinking_delta" => "thinking",
        "input_json_delta" => "partial_json",
        _ => return None,
    };
    frame.pointer(DELTA)?.get(field)?.is_string().then_some(field)
}

fn use_of(frame: &Value) -> Use {
    let data = &frame["data"];
    match data["type"].as_str() {
        Some("stream_event") if !data["parent_tool_use_id"].is_null() => Use::Unread,
        Some("stream_event") if data["event"]["type"] == "content_block_delta" && data["event"]["delta"]["type"] != "text_delta" => Use::Unread,
        Some("system") if data["subtype"] == "thinking_tokens" => Use::Unread,
        Some("system") if data["subtype"] == "init" || data["subtype"] == "mode" => Use::State,
        Some("result") => Use::State,
        _ => Use::Content,
    }
}

impl Frame {
    pub fn text(text: String) -> Frame {
        Frame { body: Body::Text(text.into()), read: Use::State }
    }

    /// A chat's `event` frame. `block`: the block the chat streams now, kept by the caller, so
    /// that the next delta of it knows it can join this one.
    pub fn event(mut frame: Value, block: &mut Option<Arc<Block>>) -> Frame {
        let read = use_of(&frame);
        let Some(field) = words_field(&frame) else {
            *block = None;
            return Frame { body: Body::Text(frame.to_string().into()), read };
        };
        let words = match frame.pointer_mut(DELTA).map(|d| std::mem::replace(&mut d[field], json!(""))) {
            Some(Value::String(s)) => s,
            _ => String::new(),
        };
        let same = |b: &&Arc<Block>| b.field == field
            && ["/id", "/turnId", "/data/parent_tool_use_id", "/data/event/index"].iter().all(|p| b.frame.pointer(p) == frame.pointer(p));
        let of = match block.as_ref().filter(same) {
            Some(b) => b.clone(),
            None => {
                let b = Arc::new(Block { frame, field });
                *block = Some(b.clone());
                b
            }
        };
        Frame { body: Body::Words(of, words), read }
    }

    /// Takes the next frame's words into this one, when both are words of one block.
    pub fn join(&mut self, next: &Frame) -> bool {
        match (&mut self.body, &next.body) {
            (Body::Words(a, words), Body::Words(b, more)) if Arc::ptr_eq(a, b) => {
                words.push_str(more);
                true
            }
            _ => false,
        }
    }

    pub fn is_state(&self) -> bool {
        self.read == Use::State
    }

    fn is_words(&self) -> bool {
        matches!(self.body, Body::Words(..))
    }

    /// About its size on the wire.
    pub fn len(&self) -> usize {
        match &self.body {
            Body::Text(t) => t.len(),
            Body::Words(_, words) => 200 + words.len(),
        }
    }

    pub fn to_text(&self) -> Utf8Bytes {
        match &self.body {
            Body::Text(t) => t.clone(),
            Body::Words(of, words) => {
                let mut frame = of.frame.clone();
                if let Some(d) = frame.pointer_mut(DELTA) {
                    d[of.field] = json!(words);
                }
                frame.to_string().into()
            }
        }
    }
}

// ---- one app's queue -----------------------------------------------------------------------

/// How an app takes its frames (the `pack` it connected with).
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Pack {
    /// One message a frame: an app from before `pack`.
    No,
    /// A message holds a frame a line.
    Lines,
    /// The same, and a long one comes as gzip in a binary message.
    Gzip,
}

impl Pack {
    pub fn from_query(v: Option<&str>) -> Pack {
        match v {
            Some("gzip") => Pack::Gzip,
            Some("lines") => Pack::Lines,
            _ => Pack::No,
        }
    }
}

/// The chat a frame belongs to, for the queue's order.
pub type Chat = Option<u64>;

pub fn chat_key(id: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    id.hash(&mut h);
    h.finish()
}

enum Item {
    /// `news`: sent to every app, so it counts toward BEHIND_MAX. An answer does not: an app on a
    /// slow line that asks for a lot would be dropped, ask again, and be dropped again.
    Frame { frame: Frame, chat: Chat, news: bool },
    /// The frames before it go in a message of their own.
    Cut,
    Close(u16, String),
}

#[derive(Default)]
struct Queue {
    items: VecDeque<Item>,
    news: usize,
    behind: bool,
}

pub struct Outbox {
    pub pack: Pack,
    queue: Mutex<Queue>,
    ready: Notify,
    dropped: Notify,
}

/// What [`write`] does next.
enum Next {
    Frames(Vec<Frame>),
    Close(u16, String),
}

impl Outbox {
    pub fn new(pack: Pack) -> Arc<Outbox> {
        Arc::new(Outbox { pack, queue: Mutex::default(), ready: Notify::new(), dropped: Notify::new() })
    }

    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn wants(&self, frame: &Frame) -> bool {
        self.pack == Pack::No || frame.read != Use::Unread
    }

    /// News for every app.
    pub fn news(&self, frame: &Frame, chat: Chat) {
        if !self.wants(frame) {
            return;
        }
        let mut q = self.lock();
        if q.behind {
            return;
        }
        let joined = frame.is_words() && Self::join(&mut q, frame);
        if !joined {
            q.news += frame.len();
            q.items.push_back(Item::Frame { frame: frame.clone(), chat, news: true });
        }
        if q.news > BEHIND_MAX {
            *q = Queue { behind: true, ..Default::default() };
            self.dropped.notify_one();
        }
        drop(q);
        // The writer knows of a frame that only grew.
        if !joined {
            self.ready.notify_one();
        }
    }

    /// Adds words to the block's frame that still waits. Past other chats' words only: any other
    /// frame may be the end of the block.
    fn join(q: &mut Queue, frame: &Frame) -> bool {
        for item in q.items.iter_mut().rev() {
            let Item::Frame { frame: last, news: true, .. } = item else { return false };
            let before = last.len();
            if last.join(frame) {
                q.news += last.len() - before;
                return true;
            }
            if !last.is_words() {
                return false;
            }
        }
        false
    }

    /// An answer to this app. It goes ahead of other chats' news, never of its own chat's: the
    /// panel lays a history page over the events that came before it.
    pub fn answer(&self, frame: Frame, chat: Chat) {
        let mut q = self.lock();
        if q.behind {
            return;
        }
        let ahead = q.items.iter().rev()
            .take_while(|i| matches!(i, Item::Frame { news: true, chat: Some(c), .. } if Some(*c) != chat)).count();
        let at = q.items.len() - ahead;
        q.items.insert(at, Item::Frame { frame, chat, news: false });
        drop(q);
        self.ready.notify_one();
    }

    /// Several frames at once, in order, as a message of their own.
    pub fn answer_all(&self, frames: Vec<Frame>) {
        let mut q = self.lock();
        if q.behind {
            return;
        }
        let frames = frames.into_iter().filter(|f| self.wants(f));
        q.items.extend(frames.map(|frame| Item::Frame { frame, chat: None, news: false }));
        q.items.push_back(Item::Cut);
        drop(q);
        self.ready.notify_one();
    }

    pub fn close(&self, code: u16, why: &str) {
        self.lock().items.push_back(Item::Close(code, why.to_owned()));
        self.ready.notify_one();
    }

    /// Resolves when the app fell too far behind.
    pub async fn dropped(&self) {
        self.dropped.notified().await;
    }

    /// The next message's frames, once there are some. Only words wait, until `words_at`.
    async fn next(&self, words_at: Instant) -> Next {
        loop {
            let waiting = {
                let mut q = self.lock();
                while matches!(q.items.front(), Some(Item::Cut)) {
                    q.items.pop_front();
                }
                let only_words = q.items.iter().all(|i| matches!(i, Item::Frame { frame, .. } if frame.is_words()));
                if !q.items.is_empty() && (!only_words || Instant::now() >= words_at) {
                    return Self::take(&mut q);
                }
                !q.items.is_empty()
            };
            if waiting {
                tokio::select! {
                    _ = tokio::time::sleep_until(words_at) => {}
                    _ = self.ready.notified() => {}
                }
            } else {
                self.ready.notified().await;
            }
        }
    }

    fn take(q: &mut Queue) -> Next {
        let (mut frames, mut size) = (Vec::new(), 0);
        while let Some(item) = q.items.pop_front() {
            match item {
                Item::Frame { frame, news, .. } => {
                    size += frame.len();
                    if news {
                        q.news = q.news.saturating_sub(frame.len());
                    }
                    frames.push(frame);
                    if size >= PACK_MAX {
                        break;
                    }
                }
                Item::Cut => break,
                Item::Close(code, why) if frames.is_empty() => return Next::Close(code, why),
                close => {
                    q.items.push_front(close);
                    break;
                }
            }
        }
        if q.items.is_empty() {
            q.news = 0;
        }
        Next::Frames(frames)
    }
}

// ---- what is on the way ----------------------------------------------------------------------

/// A mark (a ping) follows about every this many bytes; its pong says they arrived.
const MARK_EVERY: usize = 16 * 1024;
const WINDOW_MIN: usize = 32 * 1024;
const WINDOW_MAX: usize = 8 * 1024 * 1024;
/// File pieces on the way at once (cloud_files.rs FILE_CHUNK). Small ones, so that a slow line
/// brings something every moment: an app takes seconds of silence for a dead one (connect.inc.js).
const PIECES: usize = 16;

/// Bytes on the way to an app, by the pongs that came back. The window grows while they come back
/// about as fast as the line allows and shrinks when they queue on the way.
pub struct Window {
    size: usize,
    /// Marks not answered yet: number, when, the bytes before it, whether it ends a file piece.
    marks: VecDeque<(u64, Instant, usize, bool)>,
    unmarked: usize,
    next: u64,
    fastest: Option<Duration>,
}

impl Window {
    fn new() -> Window {
        Window { size: 256 * 1024, marks: VecDeque::new(), unmarked: 0, next: 1, fastest: None }
    }

    /// Nothing is held back until one pong shows that they come back at all.
    fn open(&self) -> bool {
        let out = self.unmarked + self.marks.iter().map(|m| m.2).sum::<usize>();
        self.fastest.is_none() || out < self.size
    }

    fn open_for_piece(&self) -> bool {
        self.fastest.is_none() || self.open() && self.marks.iter().filter(|m| m.3).count() < PIECES
    }

    /// Counts a message; the mark to send after it, when one is due.
    fn sent(&mut self, bytes: usize, piece: bool, now: Instant) -> Option<u64> {
        self.unmarked += bytes;
        if self.unmarked < MARK_EVERY && !piece && self.fastest.is_some() || self.marks.len() > 1000 {
            return None;
        }
        let mark = self.next;
        self.next += 1;
        self.marks.push_back((mark, now, std::mem::take(&mut self.unmarked), piece));
        Some(mark)
    }

    /// A pong. It stands for the marks before it too: a browser may answer only the newest.
    fn heard(&mut self, mark: u64, now: Instant) {
        let mut took = None;
        while self.marks.front().is_some_and(|m| m.0 <= mark) {
            took = self.marks.pop_front().map(|m| now - m.1);
        }
        let Some(took) = took else { return };
        let fastest = self.fastest.map_or(took, |f| f.min(took));
        self.fastest = Some(fastest);
        if took < fastest + Duration::from_millis(200) {
            self.size = (self.size * 2).min(WINDOW_MAX);
        } else if took > fastest + Duration::from_millis(600) {
            self.size = (self.size / 2).max(WINDOW_MIN);
        }
    }
}

/// The window as the socket's reader and writer share it.
pub struct Line(Mutex<Window>, Notify);

impl Line {
    pub fn new() -> Arc<Line> {
        Arc::new(Line(Mutex::new(Window::new()), Notify::new()))
    }

    fn lock(&self) -> MutexGuard<'_, Window> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn pong(&self, payload: &[u8]) {
        if let Ok(mark) = payload.try_into().map(u64::from_be_bytes) {
            self.lock().heard(mark, Instant::now());
            self.1.notify_one();
        }
    }
}

// ---- the writer --------------------------------------------------------------------------------

fn gzip(text: &str) -> Vec<u8> {
    use std::io::Write;
    let mut z = flate2::write::GzEncoder::new(Vec::with_capacity(text.len() / 4), flate2::Compression::new(5));
    let _ = z.write_all(text.as_bytes());
    z.finish().unwrap_or_default()
}

async fn packed(text: Utf8Bytes, pack: Pack) -> Message {
    if pack != Pack::Gzip || text.len() < ZIP_MIN {
        return Message::Text(text);
    }
    // A history page of a megabyte takes tens of ms: not on a thread the loop may need.
    let zipped = if text.len() > PACK_MAX {
        let t = text.clone();
        tokio::task::spawn_blocking(move || gzip(&t)).await.unwrap_or_default()
    } else {
        gzip(&text)
    };
    if zipped.is_empty() { Message::Text(text) } else { Message::Binary(zipped.into()) }
}

fn size_of(m: &Message) -> usize {
    match m {
        Message::Text(t) => t.len(),
        Message::Binary(b) => b.len(),
        _ => 0,
    }
}

/// Writes one app's frames until its socket or its queue ends. `pieces`: files on their way to
/// it (cloudReadFile); whoever reads the file waits until the app has taken the last ones.
pub async fn write<S: Sink<Message> + Unpin>(mut sink: S, out: Arc<Outbox>, mut pieces: mpsc::Receiver<String>, line: Arc<Line>) {
    // Proxies drop a quiet connection; a ping every 25 s keeps it open.
    let mut ping = tokio::time::interval(Duration::from_secs(25));
    let mut words_at = Instant::now();
    loop {
        let (open, open_for_piece) = { let w = line.lock(); (w.open(), w.open_for_piece()) };
        let (messages, piece) = tokio::select! {
            biased;
            _ = ping.tick() => {
                // Counted as a mark, so the first one also tells whether pongs come back.
                let mark = { let mut w = line.lock(); w.fastest.is_none().then(|| w.sent(0, false, Instant::now())).flatten() };
                let payload = mark.map(|m| m.to_be_bytes().to_vec()).unwrap_or_default();
                if sink.send(Message::Ping(payload.into())).await.is_err() { return }
                continue;
            }
            next = out.next(words_at), if open => match next {
                Next::Close(code, why) => {
                    let _ = sink.send(Message::Close(Some(CloseFrame { code, reason: why.into() }))).await;
                    return;
                }
                Next::Frames(frames) => {
                    if frames.iter().any(Frame::is_words) {
                        words_at = Instant::now() + WORDS_EVERY;
                    }
                    let texts = frames.iter().map(Frame::to_text);
                    if out.pack == Pack::No {
                        (texts.map(Message::Text).collect(), false)
                    } else {
                        // JSON has no newline of its own outside a string, where it is escaped.
                        let mut texts: Vec<Utf8Bytes> = texts.collect();
                        let all = if texts.len() == 1 { texts.remove(0) } else {
                            texts.iter().map(|t| t.as_str()).collect::<Vec<_>>().join("\n").into()
                        };
                        (vec![packed(all, out.pack).await], false)
                    }
                }
            },
            Some(text) = pieces.recv(), if open_for_piece => (vec![packed(text.into(), out.pack).await], true),
            _ = line.1.notified(), if !open || !open_for_piece => continue,
        };
        let bytes = messages.iter().map(size_of).sum();
        for m in messages {
            if sink.feed(m).await.is_err() { return }
        }
        let mark = line.lock().sent(bytes, piece, Instant::now());
        if let Some(mark) = mark {
            if sink.feed(Message::Ping(mark.to_be_bytes().to_vec().into())).await.is_err() { return }
        }
        if sink.flush().await.is_err() { return }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn delta(id: &str, index: u64, text: &str) -> Value {
        json!({ "type": "event", "id": id, "data": { "type": "stream_event", "parent_tool_use_id": null,
            "event": { "type": "content_block_delta", "index": index, "delta": { "type": "text_delta", "text": text } } } })
    }
    fn news(id: &str, what: &str) -> Frame {
        Frame::text(json!({ "type": what, "id": id }).to_string())
    }
    fn texts(next: Next) -> Vec<Value> {
        match next {
            Next::Frames(f) => f.iter().map(|f| serde_json::from_str(&f.to_text()).unwrap()).collect(),
            Next::Close(..) => panic!("closed"),
        }
    }
    fn words(v: &Value) -> &str {
        v["data"]["event"]["delta"]["text"].as_str().unwrap()
    }
    fn key(id: &str) -> Chat {
        Some(chat_key(id))
    }

    #[tokio::test]
    async fn waiting_words_of_a_block_grow_into_one_frame() {
        let out = Outbox::new(Pack::No);
        let (mut a, mut b) = (None, None);
        for (id, block, text) in [("a", &mut a, "He said \"hi\"\n"), ("b", &mut b, "x")] {
            out.news(&Frame::event(delta(id, 0, text), block), key(id));
        }
        out.news(&Frame::event(delta("a", 0, "é…"), &mut a), key("a"));
        // Another block, though nothing came between.
        out.news(&Frame::event(delta("a", 1, "next"), &mut a), key("a"));
        // The block's end keeps later words after it.
        out.news(&news("b", "stop"), key("b"));
        out.news(&Frame::event(delta("b", 0, "y"), &mut b), key("b"));
        let got = texts(out.next(Instant::now()).await);
        assert_eq!(got.len(), 5);
        assert_eq!((got[0]["id"].as_str(), words(&got[0])), (Some("a"), "He said \"hi\"\né…"));
        assert_eq!(got[0], delta("a", 0, "He said \"hi\"\né…"));
        assert_eq!((words(&got[1]), words(&got[2]), got[3]["type"].as_str(), words(&got[4])), ("x", "next", Some("stop"), "y"));
    }

    #[tokio::test(start_paused = true)]
    async fn only_words_wait_for_their_turn() {
        let out = Outbox::new(Pack::Gzip);
        let mut block = None;
        out.news(&Frame::event(delta("a", 0, "one "), &mut block), key("a"));
        let start = Instant::now();
        texts(out.next(start).await);
        assert_eq!(Instant::now(), start);
        out.news(&Frame::event(delta("a", 0, "two "), &mut block), key("a"));
        out.news(&Frame::event(delta("a", 0, "three"), &mut block), key("a"));
        assert_eq!(words(&texts(out.next(start + WORDS_EVERY).await)[0]), "two three");
        assert!(Instant::now() - start >= WORDS_EVERY);
        // Anything else goes now, and takes the words before it along.
        out.news(&Frame::event(delta("a", 0, "!"), &mut block), key("a"));
        out.news(&news("a", "stop"), key("a"));
        let now = Instant::now();
        assert_eq!(texts(out.next(now + WORDS_EVERY).await).len(), 2);
        assert_eq!(Instant::now(), now);
    }

    #[tokio::test]
    async fn an_answer_passes_other_chats_news_but_not_its_own() {
        let out = Outbox::new(Pack::Lines);
        for (id, n) in [("a", "1"), ("b", "2"), ("c", "3")] {
            out.news(&news(id, n), key(id));
        }
        out.answer(news("a", "page"), key("a"));
        out.answer(Frame::text(json!({ "type": "dirs" }).to_string()), None);
        out.answer(news("b", "page"), key("b"));
        let order: Vec<String> = texts(out.next(Instant::now()).await).iter().map(|v| format!("{}{}", v["type"].as_str().unwrap(), v["id"].as_str().unwrap_or(""))).collect();
        assert_eq!(order, ["1a", "pagea", "dirs", "2b", "pageb", "3c"]);
    }

    #[tokio::test]
    async fn an_app_that_falls_behind_is_dropped_and_its_queue_freed() {
        let out = Outbox::new(Pack::Gzip);
        // What it asked for does not count.
        out.answer(Frame::text("x".repeat(BEHIND_MAX + 1)), None);
        let mut block = None;
        // Words that wait take the room of their words alone.
        for _ in 0..50_000 {
            out.news(&Frame::event(delta("a", 0, "word "), &mut block), key("a"));
        }
        assert!(!out.lock().behind);
        assert_eq!(out.lock().items.len(), 2);
        out.news(&Frame::text("x".repeat(BEHIND_MAX)), key("b"));
        out.dropped().await;
        assert!(out.lock().items.is_empty());
        out.news(&news("a", "late"), key("a"));
        assert!(out.lock().items.is_empty());
    }

    #[test]
    fn frames_no_panel_reads_stay_out_of_a_packed_app() {
        let think = json!({ "type": "event", "id": "a", "data": { "type": "stream_event", "event": { "type": "content_block_delta", "index": 0,
            "delta": { "type": "thinking_delta", "thinking": "hm" } } } });
        let mut sub = delta("a", 0, "sub");
        sub["data"]["parent_tool_use_id"] = json!("toolu_1");
        let estimate = json!({ "type": "event", "id": "a", "data": { "type": "system", "subtype": "thinking_tokens" } });
        let (packed, old) = (Outbox::new(Pack::Gzip), Outbox::new(Pack::No));
        for f in [think, sub, estimate] {
            let f = Frame::event(f, &mut None);
            packed.news(&f, key("a"));
            old.news(&f, key("a"));
        }
        assert_eq!((packed.lock().items.len(), old.lock().items.len()), (0, 3));
        // What a replay of a Claude chat still needs.
        let state = |data: Value| Frame::event(json!({ "type": "event", "id": "a", "data": data }), &mut None).is_state();
        assert!(state(json!({ "type": "result" })) && state(json!({ "type": "system", "subtype": "init" })) && news("a", "permission").is_state());
        assert!(!state(json!({ "type": "assistant" })) && !state(json!({ "type": "user" })));
    }

    #[test]
    fn the_window_follows_the_line() {
        let ms = Duration::from_millis;
        let t = Instant::now();
        let mut w = Window::new();
        // Nothing is held back from an app whose pongs never come.
        assert_eq!(w.sent(9_000_000, false, t), Some(1));
        assert!(w.open() && w.open_for_piece());
        w.heard(1, t + ms(180));
        assert!(w.open());
        let size = w.size;
        // A slow answer halves it, down to the least.
        for i in 0..20 {
            let mark = w.sent(MARK_EVERY, false, t + ms(1000 * i)).unwrap();
            w.heard(mark, t + ms(1000 * i + 900));
        }
        assert!(w.size < size && w.size == WINDOW_MIN);
        // Too much on the way: closed until the newest pong, which stands for the ones before it.
        let marks: Vec<u64> = (0..3).filter_map(|_| w.sent(MARK_EVERY, false, t)).collect();
        assert!(!w.open());
        w.heard(marks[2], t + ms(200));
        assert!(w.open() && w.marks.is_empty());
        // So many pieces of a file at a time.
        w.size = WINDOW_MAX;
        let first = w.sent(88_000, true, t).unwrap();
        for _ in 1..PIECES {
            assert!(w.open_for_piece());
            w.sent(88_000, true, t);
        }
        assert!(!w.open_for_piece() && w.open());
        w.heard(first, t + ms(300));
        assert!(w.open_for_piece());
    }

    #[tokio::test]
    async fn a_packed_app_gets_every_frame_in_order() {
        let out = Outbox::new(Pack::Gzip);
        let got: Arc<Mutex<Vec<Message>>> = Arc::default();
        let sink = futures_util::sink::unfold(got.clone(), |got, m| async move {
            got.lock().unwrap().push(m);
            Ok::<_, ()>(got)
        });
        let (files, pieces) = mpsc::channel(1);
        for i in 0..200 {
            out.news(&Frame::text(json!({ "n": i, "text": "line\nbreak ".repeat(200) }).to_string()), None);
        }
        out.close(1000, "done");
        let line = Line::new();
        write(Box::pin(sink), out, pieces, line).await;
        drop(files);
        let (mut n, mut messages) = (0, 0);
        for m in got.lock().unwrap().drain(..) {
            let text = match m {
                Message::Binary(b) => {
                    let mut s = String::new();
                    flate2::read::GzDecoder::new(&b[..]).read_to_string(&mut s).unwrap();
                    s
                }
                Message::Text(t) => t.to_string(),
                Message::Close(c) => { assert_eq!(c.unwrap().code, 1000); continue }
                _ => continue,
            };
            messages += 1;
            for l in text.split('\n') {
                assert_eq!(serde_json::from_str::<Value>(l).unwrap()["n"], n);
                n += 1;
            }
        }
        assert_eq!(n, 200);
        assert!(messages < 20);
    }
}

//! A bounded, per-host search index. Keep it in memory, never in the client's
//! storage. Return paths, not file contents. A partial index is an accelerator
//! only: the panel also runs the existing full search for any uncovered set.
use crate::{cloud_files, util};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const MAX_ITEMS: usize = 32_000;
const MAX_TEXT: usize = 32 * 1024 * 1024;
/// A bigger chat stays out: a few of them would take the whole index.
const MAX_CHAT: u64 = 2 * 1024 * 1024;
const MAX_TIME: Duration = Duration::from_secs(3);
const SKIP: &[&str] = &["node_modules", ".git", ".lizard-bot", ".cache", "target", "dist", ".next", ".venv", "__pycache__", "lost+found"];
const SKIP_TEXT: &[&str] = &[".studio", "build", "out", ".turbo"];

struct Document {
    stamp: (u64, i64, i64, u64),
    text: String,
    grams: [u64; 8],
}

// A small trigram filter rules out documents without scanning their text.
// Hash collisions only cause an extra exact match check.
fn grams(text: &str) -> [u64; 8] {
    let mut bits = [0u64; 8];
    for bytes in text.as_bytes().windows(3) {
        let hash = (bytes[0] as usize * 137 + bytes[1] as usize * 31 + bytes[2] as usize) & 511;
        bits[hash >> 6] |= 1 << (hash & 63);
    }
    bits
}

#[derive(Default)]
struct Index {
    updated: Option<Instant>,
    names: Vec<(String, String, bool)>,
    files: HashMap<String, Document>,
    chats: HashMap<String, Document>,
    partial: [bool; 3],
}

fn text(path: &Path, size: u64) -> Option<String> {
    use std::io::Read;
    let f = fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path).ok()?;
    if !f.metadata().ok()?.is_file() { return None; }
    let mut bytes = Vec::new();
    f.take(size + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 != size { return None; }
    if bytes.contains(&0) { return Some(String::new()); }
    Some(String::from_utf8_lossy(&bytes).to_lowercase())
}

fn add(documents: &mut HashMap<String, Document>, old: &mut HashMap<String, Document>,
    path: &Path, key: String, meta: &fs::Metadata, budget: &mut usize) -> bool {
    if meta.len() > *budget as u64 { return false; }
    let stamp = (meta.ino(), meta.ctime(), meta.ctime_nsec(), meta.len());
    let document = match old.remove(&key).filter(|v| v.stamp == stamp) {
        Some(v) => v,
        None => match text(path, meta.len()) {
            Some(text) => Document { stamp, grams: grams(&text), text },
            None => return false,
        },
    };
    if document.text.len() > *budget { return false; }
    *budget -= document.text.len();
    documents.insert(key, document);
    true
}

// Keep ripgrep's ignore rules for file contents when it is installed.
// Without it, use the same directory exclusions as the grep fallback.
fn allowed(root: &Path, partial: &mut bool) -> Option<HashSet<PathBuf>> {
    use std::process::{Command, Stdio};
    use std::io::{BufRead, BufReader};
    let mut cmd = Command::new("rg");
    cmd.current_dir(root).args(["--files", "-0", "--hidden", "--one-file-system", "--max-filesize", "1M"]);
    for name in SKIP.iter().chain(SKIP_TEXT) { cmd.arg("-g").arg(format!("!{name}")); }
    let mut child = cmd.stdin(Stdio::null()).stderr(Stdio::null()).stdout(Stdio::piped()).spawn().ok()?;
    let mut set = HashSet::new();
    for line in BufReader::new(child.stdout.take()?).split(0).take(MAX_ITEMS + 1) {
        match line.ok().and_then(|raw| String::from_utf8(raw).ok()) {
            Some(path) => { set.insert(root.join(path)); }
            None => *partial = true,
        }
    }
    if !child.wait().is_ok_and(|status| status.success() || status.code() == Some(1)) || set.len() > MAX_ITEMS {
        *partial = true;
    }
    Some(set)
}

impl Index {
    fn refresh(&mut self, root: &Path, histories: &[PathBuf]) {
        let mut old = std::mem::take(self);
        let permits = allowed(root, &mut self.partial[1]);
        let start = Instant::now();
        let mut chat_budget = MAX_TEXT;
        let mut chat_count = 0;
        let mut chats = Vec::new();
        let mut file_budget = MAX_TEXT;
        let mut file_count = 0;
        for (chat, base) in std::iter::once((false, root)).chain(histories.iter().map(|dir| (true, dir.as_path()))) {
            let count = if chat { &mut chat_count } else { &mut file_count };
            let mut stack = vec![(base.to_owned(), true)];
            let device = base.metadata().map(|m| m.dev()).unwrap_or(0);
            'dirs: while let Some((dir, content)) = stack.pop() {
                let Ok(entries) = fs::read_dir(dir) else { continue };
                for entry in entries.flatten() {
                    *count += 1;
                    if *count > MAX_ITEMS || start.elapsed() > MAX_TIME {
                        if chat { self.partial[2] = true; } else { self.partial[..2].fill(true); }
                        break 'dirs;
                    }
                    let path = entry.path();
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if SKIP.contains(&name.as_str()) { continue; }
                    let Ok(meta) = fs::symlink_metadata(&path) else { continue };
                    if (meta.is_dir() && meta.dev() != device) || meta.is_symlink() { continue; }
                    let dir = meta.is_dir();
                    if dir { stack.push((path.clone(), content && !SKIP_TEXT.contains(&name.as_str()))); }
                    if chat {
                        if !meta.is_file() || !name.ends_with(".jsonl") { continue; }
                        chats.push((path, name, meta));
                        continue;
                    }
                    let Ok(rel) = path.strip_prefix(base) else { continue };
                    let key = format!("/workspace/{}", rel.to_string_lossy());
                    self.names.push((name.to_lowercase(), key.clone(), dir));
                    if !content || !meta.is_file() || meta.len() > 1048576 || permits.as_ref().is_some_and(|p| !p.contains(&path))
                        || [".jsonl", ".lock", "-lock.json", ".map"].iter().any(|ext| name.ends_with(ext)) { continue; }
                    if !add(&mut self.files, &mut old.files, &path, key, &meta, &mut file_budget) { self.partial[1] = true; }
                }
            }
        }
        // The newest chats first: the full search finds the rest a little later.
        chats.sort_by_key(|(_, _, meta)| std::cmp::Reverse((meta.mtime(), meta.mtime_nsec())));
        for (path, name, meta) in chats {
            if meta.len() > MAX_CHAT || start.elapsed() > MAX_TIME
                || !add(&mut self.chats, &mut old.chats, &path, name, &meta, &mut chat_budget) { self.partial[2] = true; }
        }
        self.updated = Some(Instant::now());
    }

    fn lookup(&self, query: &str) -> Value {
        let q = query.to_lowercase();
        let mut rows = Vec::new();
        if q.chars().count() >= 2 {
            for (_, key, dir) in self.names.iter().filter(|(name, ..)| name.contains(&q)).take(50) {
                rows.push(json!(["name", if *dir { "d" } else { "f" }, key]));
            }
            let required = grams(&q);
            for (kind, docs, limit) in [("chat", &self.chats, 80), ("text", &self.files, 50)] {
                let matches = docs.iter().filter(|(_, doc)| {
                    doc.grams.iter().zip(&required).all(|(a, b)| a & b == *b) && doc.text.contains(&q)
                });
                for (key, _) in matches.take(limit) {
                    rows.push(json!([kind, "f", key]));
                }
            }
        }
        json!({ "rows": rows, "partial": self.partial })
    }
}

pub fn search(msg: &Value) -> Value {
    static INDEX: OnceLock<Mutex<Index>> = OnceLock::new();
    let mut index = INDEX.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    let q = util::str_of(msg, "query").unwrap_or_default();
    let age = if q.is_empty() { 2 } else { 20 };
    if index.updated.is_none_or(|time| time.elapsed() > Duration::from_secs(age)) {
        let mut histories = vec![util::home().join(".claude/projects")];
        histories.extend(crate::acp::AGENTS.map(|agent| crate::acp::root(agent).join("sessions")));
        index.refresh(&cloud_files::root(), &histories);
    }
    cloud_files::reply("cloudSearch", msg.get("reqId"), index.lookup(q))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn search_tracks_edits_ignores_private_paths_and_returns_only_names() {
        let root = cloud_files::test_dir("search");
        let space = root.join("space");
        let history = root.join("history");
        fs::create_dir_all(space.join(".lizard-bot")).unwrap();
        fs::create_dir_all(&history).unwrap();
        fs::write(space.join(".lizard-bot/token"), "зАмЕтка").unwrap();
        fs::write(space.join("brief.md"), "Заметка for you").unwrap();
        fs::write(history.join("one.jsonl"), "заметка").unwrap();
        let acp = root.join("other");
        fs::create_dir_all(&acp).unwrap();
        fs::write(acp.join("grok-123.jsonl"), "another agent").unwrap();
        let histories = [history, acp];
        let mut index = Index::default();
        index.refresh(&space, &histories);
        assert_eq!(index.lookup("another agent")["rows"], json!([["chat","f","grok-123.jsonl"]]));
        assert_eq!(index.lookup("заметка")["rows"], json!([["chat","f","one.jsonl"],["text","f","/workspace/brief.md"]]));
        fs::write(space.join("brief.md"), "new words").unwrap();
        index.refresh(&space, &histories);
        assert_eq!(index.lookup("заметка")["rows"].as_array().unwrap().len(), 1);
        assert_eq!(index.lookup("NEW")["rows"][0][2], "/workspace/brief.md");
        assert_eq!(index.lookup("ew")["rows"][0][2], "/workspace/brief.md");
        assert!(index.lookup("token")["rows"].as_array().unwrap().is_empty());
        assert_eq!(index.partial, [false; 3]);
        // One huge chat leaves the others in, and says the index is not all.
        fs::write(histories[0].join("huge.jsonl"), "needle ".repeat(MAX_CHAT as usize / 7 + 1)).unwrap();
        index.refresh(&space, &histories);
        assert_eq!((index.chats.len(), index.partial), (2, [false, false, true]));
    }
}

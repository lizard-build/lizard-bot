//! The chat list every app shows (the `chatList` frame): one list, kept here, so the Mac app and
//! a phone list the same chats, under the same names, in the same order.
//!
//! Each app used to keep its own list and learn the others' chats from events (cloudSessions):
//! an event it missed (asleep, an older host, a name given or a chat removed elsewhere) left the
//! lists apart for good. Now the host sends its whole list whenever it changes, and each app
//! makes its own list match it (Web/bot/worker.js, Web/pwa/chat-sync.inc.js).
//!
//! What is listed: the conversations on disk (transcript::past_chats), and the ones that moved
//! since. Kept in state/chat-book.json: the names the user gave chats and the chats the user
//! removed (a removed chat used again later comes back). `tab` is the chat (the panel's id) that
//! holds the conversation on this host now: an app opens the conversation under that id, so
//! every app shows one chat with the same events instead of a copy each.

use crate::util::{read_json, write_private};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

/// The most chats a list carries.
const LIST_MAX: usize = 500;
/// Removed chats remembered (the oldest go first).
const REMOVED_MAX: usize = 5000;

pub struct Book {
    path: PathBuf,
    /// By session id: { agent, sessionId, cwd, title, updatedAt }.
    chats: HashMap<String, Value>,
    /// Names the user gave chats, by session id.
    names: HashMap<String, String>,
    /// Chats the user removed, by session id: when.
    removed: HashMap<String, u64>,
    /// Conversations a chat left for a new one, old session id to new (Book::replace).
    moved: HashMap<String, (String, u64)>,
    /// Conversations an agent started itself (transcript::is_own_run): no list shows them, and the
    /// apps hear they are removed, since an app may have listed one before.
    own: HashSet<String>,
    /// The disk has been read once (until then the list holds only what moved since the start).
    pub loaded: bool,
    /// Conversations whose line in the list changed since the apps were last told.
    changed: HashSet<String>,
}

fn u(v: &Value, key: &str) -> u64 {
    v.get(key).and_then(Value::as_u64).unwrap_or(0)
}

impl Book {
    pub fn open(path: PathBuf) -> Book {
        let saved = read_json(&path);
        let names = saved.get("names").and_then(Value::as_object)
            .map(|m| m.iter().filter_map(|(k, v)| v.as_str().map(|t| (k.clone(), t.to_owned()))).collect())
            .unwrap_or_default();
        let removed = saved.get("removed").and_then(Value::as_object)
            .map(|m| m.iter().filter_map(|(k, v)| v.as_u64().map(|t| (k.clone(), t))).collect())
            .unwrap_or_default();
        let moved = saved.get("moved").and_then(Value::as_object)
            .map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), (v.get(0)?.as_str()?.to_owned(), v.get(1)?.as_u64()?)))).collect())
            .unwrap_or_default();
        Book { path, chats: HashMap::new(), names, removed, moved, own: HashSet::new(), loaded: false, changed: HashSet::new() }
    }

    fn save(&self) {
        let moved: HashMap<&String, Value> = self.moved.iter().map(|(k, (to, at))| (k, json!([to, at]))).collect();
        let body = json!({ "names": self.names, "removed": self.removed, "moved": moved });
        let _ = write_private(&self.path, body.to_string().as_bytes());
    }

    /// The conversations on disk (transcript::past_chats): a newer time seen live stays.
    pub fn load(&mut self, past: Vec<Value>) {
        for c in past {
            if !crate::transcript::is_own_run(&c) { self.touch(c); continue; }
            let Some(sid) = c["sessionId"].as_str() else { continue };
            // One the user talks to here now is a chat.
            if !self.chats.contains_key(sid) && self.own.insert(sid.to_owned()) { self.changed.insert(sid.to_owned()); }
        }
        self.loaded = true;
    }

    /// The conversation's line changed elsewhere (another chat holds it now).
    pub fn mark(&mut self, sid: &str) {
        self.changed.insert(sid.to_owned());
    }

    /// A conversation moved (a prompt went out, a reply landed) or was found on disk.
    pub fn touch(&mut self, entry: Value) {
        let Some(sid) = entry.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned) else { return };
        // A bot's conversations are the bot's: no list has them.
        if entry.get("cwd").and_then(Value::as_str).is_some_and(crate::bots::is_home) { return; }
        // A conversation a chat left: its file holds nothing more (or is gone).
        if self.moved.contains_key(&sid) { return; }
        self.own.remove(&sid);
        let at = u(&entry, "updatedAt");
        let keep = |e: &Value| json!({ "agent": e.get("agent").cloned().unwrap_or(json!("claude")), "sessionId": sid,
            "cwd": e.get("cwd").cloned().unwrap_or(Value::Null), "title": e.get("title").cloned().unwrap_or(json!("")), "updatedAt": u(e, "updatedAt") });
        match self.chats.get_mut(&sid) {
            Some(old) if u(old, "updatedAt") >= at => {
                // Older news: only what the list lacked (a title the first look missed).
                if old.get("title").and_then(Value::as_str).unwrap_or("").is_empty() {
                    if let Some(t) = entry.get("title").and_then(Value::as_str).filter(|t| !t.is_empty()) {
                        old["title"] = json!(t);
                        self.changed.insert(sid.to_owned());
                    }
                }
            }
            Some(old) => {
                // The title is the conversation's first words: a chat resumed in a new claude
                // reports its newest prompt, which must not rename it.
                let title = old.get("title").cloned().filter(|t| !t.as_str().unwrap_or("").is_empty());
                *old = keep(&entry);
                if let Some(t) = title { old["title"] = t; }
                self.changed.insert(sid.to_owned());
            }
            None => {
                self.chats.insert(sid.clone(), keep(&entry));
                self.changed.insert(sid.to_owned());
            }
        }
    }

    /// A name the user gave the chat (empty: the chat's own first words again).
    pub fn rename(&mut self, sid: &str, title: &str) {
        let title: String = title.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(200).collect();
        if sid.is_empty() { return; }
        let sid = sid.to_owned();
        if title.is_empty() { self.names.remove(&sid); } else { self.names.insert(sid.clone(), title); }
        self.save();
        self.changed.insert(sid.to_owned());
    }

    /// A chat left conversation `old` for `new` (an edit of its first prompt starts a new one,
    /// as does a --resume claude can't read): `old` leaves every list, and an app that holds it
    /// (open, or in its history) takes `new` in its place, under the name the user gave it.
    /// Without this the old one stayed in each app's list as a second chat with the same words.
    pub fn replace(&mut self, old: &str, new: &str) {
        if old.is_empty() || new.is_empty() || old == new { return; }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        self.moved.remove(new);
        self.moved.insert(old.to_owned(), (new.to_owned(), now));
        if self.moved.len() > REMOVED_MAX {
            let mut by_age: Vec<(String, u64)> = self.moved.iter().map(|(k, (_, at))| (k.clone(), *at)).collect();
            by_age.sort_by_key(|(_, at)| *at);
            for (k, _) in by_age.into_iter().take(self.moved.len() - REMOVED_MAX) {
                self.moved.remove(&k);
            }
        }
        if let Some(name) = self.names.remove(old) {
            self.names.entry(new.to_owned()).or_insert(name);
        }
        if let Some(mut c) = self.chats.remove(old) {
            if !self.chats.contains_key(new) {
                c["sessionId"] = json!(new);
                self.chats.insert(new.to_owned(), c);
            }
        }
        self.save();
        self.changed.insert(old.to_owned());
        self.changed.insert(new.to_owned());
    }

    fn moved_map<'a>(&self, sids: impl Iterator<Item = &'a String>) -> serde_json::Map<String, Value> {
        sids.filter_map(|k| self.moved.get(k).map(|(to, _)| (k.clone(), json!(to)))).collect()
    }

    /// The user removed the chat from the list (its file stays on disk).
    pub fn remove(&mut self, sid: &str, now: u64) {
        if sid.is_empty() { return; }
        let sid = sid.to_owned();
        self.removed.insert(sid.clone(), now);
        if self.removed.len() > REMOVED_MAX {
            let mut by_age: Vec<(String, u64)> = self.removed.iter().map(|(k, v)| (k.clone(), *v)).collect();
            by_age.sort_by_key(|(_, at)| *at);
            for (k, _) in by_age.into_iter().take(self.removed.len() - REMOVED_MAX) {
                self.removed.remove(&k);
            }
        }
        self.save();
        self.changed.insert(sid.to_owned());
    }

    /// Removed, and not used since.
    fn is_removed(&self, sid: &str, updated: u64) -> bool {
        self.removed.get(sid).is_some_and(|at| *at >= updated)
    }

    /// A conversation's line in the list, as the apps get it.
    fn line(&self, c: &Value, tabs: &HashMap<String, String>) -> Value {
        let sid = c["sessionId"].as_str().unwrap_or("");
        let mut e = c.clone();
        if let Some(name) = self.names.get(sid) {
            e["title"] = json!(name);
            e["titleEdited"] = json!(true);
        }
        if let Some(tab) = tabs.get(sid) {
            e["tab"] = json!(tab);
        }
        e
    }

    /// The whole `chatList` frame. `tabs`: the chat that holds each conversation here now.
    pub fn frame(&self, tabs: &HashMap<String, String>) -> Value {
        let mut list: Vec<&Value> = self.chats.values().filter(|c| !self.is_removed(c["sessionId"].as_str().unwrap_or(""), u(c, "updatedAt"))).collect();
        list.sort_by_key(|c| std::cmp::Reverse(u(c, "updatedAt")));
        list.truncate(LIST_MAX);
        let chats: Vec<Value> = list.into_iter().map(|c| self.line(c, tabs)).collect();
        let removed: Vec<&String> = self.removed.iter()
            .filter(|(sid, at)| self.chats.get(*sid).map_or(true, |c| u(c, "updatedAt") <= **at))
            .map(|(sid, _)| sid).chain(self.own.iter().filter(|sid| !self.removed.contains_key(*sid))).collect();
        let moved = self.moved_map(self.moved.keys());
        json!({ "type": "chatList", "chats": chats, "removed": removed, "moved": moved, "complete": self.loaded, "delta": false })
    }

    /// The lines that changed since the last call, as a `chatList` frame with `delta`; None when
    /// nothing did. An app takes each line as it comes (a line without `tab`: no chat holds it).
    pub fn take_changes(&mut self, tabs: &HashMap<String, String>) -> Option<Value> {
        if self.changed.is_empty() {
            return None;
        }
        let (mut chats, mut removed) = (Vec::new(), Vec::new());
        let changed = std::mem::take(&mut self.changed);
        let moved = self.moved_map(changed.iter());
        for sid in changed {
            match self.chats.get(&sid) {
                Some(c) if !self.is_removed(&sid, u(c, "updatedAt")) => chats.push(self.line(c, tabs)),
                _ if self.removed.contains_key(&sid) || self.own.contains(&sid) => removed.push(sid),
                _ => {}
            }
        }
        if chats.is_empty() && removed.is_empty() && moved.is_empty() {
            return None;
        }
        chats.sort_by_key(|c| std::cmp::Reverse(u(c, "updatedAt")));
        Some(json!({ "type": "chatList", "chats": chats, "removed": removed, "moved": moved, "complete": self.loaded, "delta": true }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn book(name: &str) -> Book {
        let d = std::env::temp_dir().join(format!("lizard-bot-book-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Book::open(d.join("chat-book.json"))
    }
    fn chat(sid: &str, title: &str, at: u64) -> Value {
        json!({ "agent": "claude", "sessionId": sid, "cwd": "/workspace", "title": title, "updatedAt": at })
    }
    fn sids(frame: &Value) -> Vec<String> {
        frame["chats"].as_array().unwrap().iter().map(|c| c["sessionId"].as_str().unwrap().to_owned()).collect()
    }

    #[test]
    fn newest_first_and_live_news_wins_over_the_disk() {
        let mut b = book("order");
        b.touch(chat("a", "live a", 300));
        b.load(vec![chat("a", "disk a", 100), chat("b", "disk b", 200)]);
        let f = b.frame(&HashMap::new());
        assert_eq!(sids(&f), ["a", "b"]);
        assert_eq!(f["chats"][0]["title"], "live a");
        assert_eq!(f["complete"], true);
        // A newer turn moves a chat up, under its first words.
        b.touch(chat("b", "a later prompt", 400));
        assert_eq!(b.frame(&HashMap::new())["chats"][0]["title"], "disk b");
        assert_eq!(sids(&b.frame(&HashMap::new())), ["b", "a"]);
    }

    #[test]
    fn names_and_removals_last_across_restarts() {
        let mut b = book("keep");
        b.load(vec![chat("a", "first words", 100), chat("b", "other", 200)]);
        b.rename("a", "  My   chat ");
        b.remove("b", 250);
        let path = b.path.clone();
        let mut b = Book::open(path);
        b.load(vec![chat("a", "first words", 100), chat("b", "other", 200)]);
        let f = b.frame(&HashMap::new());
        assert_eq!(sids(&f), ["a"]);
        assert_eq!(f["chats"][0]["title"], "My chat");
        assert_eq!(f["chats"][0]["titleEdited"], true);
        assert_eq!(f["removed"], json!(["b"]));
        // Used again after it was removed: back in every list.
        b.touch(chat("b", "other", 300));
        let f = b.frame(&HashMap::new());
        assert_eq!(sids(&f), ["b", "a"]);
        assert_eq!(f["removed"], json!([]));
    }

    #[test]
    fn apps_get_only_what_changed() {
        let mut b = book("changes");
        b.load(vec![chat("a", "one", 100), chat("b", "two", 200)]);
        let all = b.take_changes(&HashMap::new()).unwrap();
        assert_eq!(all["delta"], true);
        assert_eq!(sids(&all), ["b", "a"]);
        assert!(b.take_changes(&HashMap::new()).is_none());
        // The same news again changes nothing.
        b.touch(chat("a", "one", 100));
        assert!(b.take_changes(&HashMap::new()).is_none());
        b.rename("a", "Named");
        b.remove("b", 300);
        let f = b.take_changes(&HashMap::new()).unwrap();
        assert_eq!(sids(&f), ["a"]);
        assert_eq!(f["chats"][0]["title"], "Named");
        assert_eq!(f["removed"], json!(["b"]));
        // Another chat holds a conversation now.
        b.mark("a");
        let tabs = HashMap::from([("a".to_owned(), "tab-9".to_owned())]);
        assert_eq!(b.take_changes(&tabs).unwrap()["chats"][0]["tab"], "tab-9");
    }

    #[test]
    fn an_agents_own_run_leaves_every_list() {
        let mut b = book("own");
        let own = json!({ "agent": "codex", "sessionId": "x", "own": true });
        b.load(vec![chat("a", "one", 100), own.clone()]);
        let f = b.frame(&HashMap::new());
        assert_eq!((sids(&f), &f["removed"]), (vec!["a".to_owned()], &json!(["x"])));
        assert_eq!(b.take_changes(&HashMap::new()).unwrap()["removed"], json!(["x"]));
        // Found again: no news.
        b.load(vec![own.clone()]);
        assert!(b.take_changes(&HashMap::new()).is_none());
        // The user writes in it: a chat, also when the disk is read again.
        b.touch(chat("x", "go on", 200));
        b.load(vec![own]);
        let f = b.frame(&HashMap::new());
        assert_eq!((sids(&f), &f["removed"]), (vec!["x".to_owned(), "a".to_owned()], &json!([])));
    }

    #[test]
    fn the_tab_that_holds_a_conversation_is_named() {
        let mut b = book("tab");
        b.load(vec![chat("a", "one", 100), chat("b", "two", 200)]);
        let tabs = HashMap::from([("a".to_owned(), "tab-1".to_owned())]);
        let f = b.frame(&tabs);
        assert_eq!(f["chats"][1]["tab"], "tab-1");
        assert!(f["chats"][0].get("tab").is_none());
    }

    #[test]
    fn a_chat_that_left_its_conversation_lists_once() {
        let mut b = book("moved");
        b.load(vec![chat("old", "first words", 100), chat("x", "other", 50)]);
        b.rename("old", "My chat");
        let _ = b.take_changes(&HashMap::new());
        b.replace("old", "new");
        let d = b.take_changes(&HashMap::new()).unwrap();
        assert_eq!(d["moved"], json!({ "old": "new" }));
        assert_eq!(sids(&d), ["new"]);
        assert_eq!(d["chats"][0]["title"], "My chat");
        // The old one found on disk again (a restart) stays out; the swap is remembered.
        let mut b = Book::open(b.path.clone());
        b.load(vec![chat("old", "first words", 100), chat("new", "first words", 200), chat("x", "other", 50)]);
        let f = b.frame(&HashMap::new());
        assert_eq!(sids(&f), ["new", "x"]);
        assert_eq!(f["moved"], json!({ "old": "new" }));
        assert_eq!(f["chats"][0]["title"], "My chat");
    }
}

//! Incognito chats: a chat no list, search or other app shows, deleted when it ends.
//!
//! What ends one is the user's choice (Rule): opening another chat, an hour without a message,
//! or only the End button. End leaves GRACE_MS for Undo, and then the chat is deleted.
//!
//! While it is open, a chat has to outlive a host update and a paused sandbox, so it is on disk,
//! in a folder of its own: `<state>/incognito/<chat>/`, with
//! - `chat.json`, this module's record (none before the first prompt);
//! - `claude/`, the config folder of the chat's claude (CLAUDE_CONFIG_DIR): the user's settings by
//!   link, and everything claude writes about the chat. Deleting the folder deletes the chat.
//!
//! ChatGPT chats share one app-server and its folder: their threads are kept out of the lists by
//! id (`hides`) and deleted with `thread/delete`.
//!
//! Only the apps that name the chat's id get its frames (`hears`): the one that made it.

use crate::log;
use crate::util::{now_ms, read_json, str_of, string_of, write_private};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// How long an ended chat can be taken back. The app offers Undo for 8 s.
pub const GRACE_MS: u64 = 10_000;
/// Rule::Hour, and Rule::Leave for a chat the user left while its agent worked.
const HOUR_MS: u64 = 3_600_000;
/// A chat whose app never came back (the app's data was cleared, the phone was lost).
const UNCLAIMED_MS: u64 = 7 * 24 * HOUR_MS;
/// What a claude of its own config folder still takes from the user's. Nothing else is linked: a
/// name this list does not know may be where claude writes about a chat.
const LINKED: [&str; 14] = ["settings.json", "settings.local.json", "skills", "agents", "commands", "rules", "plugins", "output-styles", "hooks",
    "keybindings.json", "remote-settings.json", "policy-limits.json", "policy-limits.json.signature.json", "policy-limits.json.stamp.json"];

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Rule {
    /// It ends when the user opens another chat (the app says when that is).
    Leave,
    /// It ends an hour after the last message.
    Hour,
    /// It ends when the user taps End.
    End,
}

impl Rule {
    pub fn parse(s: &str) -> Option<Rule> {
        match s {
            "leave" => Some(Rule::Leave),
            "hour" => Some(Rule::Hour),
            "end" => Some(Rule::End),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Rule::Leave => "leave",
            Rule::Hour => "hour",
            Rule::End => "end",
        }
    }
}

pub struct Chat {
    pub id: String,
    pub agent: String,
    pub rule: Rule,
    /// The user opened another chat while the agent worked: it ends an hour after the reply,
    /// or when the user leaves it again.
    pub left: bool,
    pub cwd: String,
    pub spec: Value,
    /// Its conversations, newest last: the agent, and Claude's session id or Codex's thread id.
    pub sids: Vec<(String, String)>,
    /// The first prompt's words, for "Save to chats" alone: no frame carries them before.
    pub title: Option<String>,
    /// The last message, the user's or the agent's.
    pub last_at: u64,
    pub result_at: u64,
    pub seen_at: u64,
    /// End was tapped then; 0 while the chat is open.
    pub ended_at: u64,
    claimed_at: u64,
    /// The push subscriptions of the app that made it.
    pub endpoints: Vec<String>,
    /// The folders of the files the user attached.
    files: Vec<String>,
    /// Its claude's process, for the next host (warm::end_orphan), and its last prompts.
    pub pid: Option<u32>,
    pub born: Option<u64>,
    pub prompt_ids: Vec<String>,
    /// The connections that named it.
    pub owners: HashSet<u64>,
    pub running: bool,
    /// Where its files are.
    pub folder: PathBuf,
    /// Codex did not delete its thread, so many times.
    pub tries: u32,
    key: u64,
    /// chat.json as last written; empty when there is none.
    saved: String,
    /// The `incognito` frame as its apps have it.
    pub told: Value,
}

impl Chat {
    fn new(id: &str, agent: &str, rule: Rule, folder: PathBuf) -> Chat {
        Chat {
            id: id.to_owned(), agent: agent.to_owned(), rule, left: false, cwd: String::new(), spec: Value::Null, sids: Vec::new(), title: None,
            last_at: now_ms(), result_at: 0, seen_at: 0, ended_at: 0, claimed_at: now_ms(), endpoints: Vec::new(), files: Vec::new(), pid: None,
            born: None, prompt_ids: Vec::new(), owners: HashSet::new(), running: false, folder, tries: 0, key: crate::wire::chat_key(id), saved: String::new(), told: Value::Null,
        }
    }

    /// The last conversation, as `resume` names it.
    pub fn sid(&self) -> Option<&str> {
        self.sids.iter().rfind(|(agent, _)| *agent == self.agent).map(|(_, sid)| sid.as_str())
    }

    pub fn note_sid(&mut self, agent: &str, sid: &str) {
        if sid.is_empty() || self.sids.last().is_some_and(|(_, last)| last == sid) { return; }
        self.sids.retain(|(_, s)| s != sid);
        self.sids.push((agent.to_owned(), sid.to_owned()));
        if agent == "codex" { hide(sid, true); }
    }

    /// Its ChatGPT conversations.
    pub fn threads(&self) -> Vec<String> {
        self.sids.iter().filter(|(agent, _)| agent == "codex").map(|(_, sid)| sid.clone()).collect()
    }

    /// Something was said in it, so there is something to delete.
    fn used(&self) -> bool {
        !self.sids.is_empty() || self.title.is_some()
    }

    /// When it ends by itself. A turn that runs is never cut.
    pub fn ends_at(&self) -> Option<u64> {
        if self.ended_at > 0 { return Some(self.ended_at + GRACE_MS); }
        if self.running { return None; }
        match self.rule {
            Rule::Hour => Some(self.last_at + HOUR_MS),
            Rule::Leave if self.left => Some(self.last_at + HOUR_MS),
            _ => None,
        }
    }

    fn over(&self, now: u64) -> bool {
        self.ends_at().is_some_and(|at| now >= at)
            || !self.running && self.owners.is_empty() && now >= self.last_at.max(self.claimed_at) + UNCLAIMED_MS
    }

    fn json(&self) -> Value {
        json!({ "id": self.id, "agent": self.agent, "rule": self.rule.name(), "left": self.left, "cwd": self.cwd, "spec": self.spec, "sids": self.sids,
            "title": self.title, "lastAt": self.last_at, "resultAt": self.result_at, "seenAt": self.seen_at, "endedAt": self.ended_at,
            "claimedAt": self.claimed_at, "endpoints": self.endpoints, "files": self.files, "pid": self.pid, "born": self.born, "promptIds": self.prompt_ids })
    }

    fn from_json(v: &Value, folder: &Path) -> Option<Chat> {
        let n = |k: &str| v.get(k).and_then(Value::as_u64).unwrap_or(0);
        let list = |k: &str| -> Vec<String> { v.get(k).and_then(|l| serde_json::from_value(l.clone()).ok()).unwrap_or_default() };
        let mut c = Chat::new(str_of(v, "id").filter(|s| !s.is_empty())?, str_of(v, "agent").unwrap_or("claude"), Rule::parse(str_of(v, "rule")?)?, folder.to_owned());
        c.left = v.get("left").and_then(Value::as_bool).unwrap_or(false);
        c.cwd = string_of(v, "cwd").unwrap_or_default();
        c.spec = v.get("spec").cloned().unwrap_or(Value::Null);
        c.title = string_of(v, "title");
        (c.last_at, c.result_at, c.seen_at, c.ended_at, c.claimed_at) = (n("lastAt"), n("resultAt"), n("seenAt"), n("endedAt"), n("claimedAt"));
        c.sids = v.get("sids").and_then(|l| serde_json::from_value(l.clone()).ok()).unwrap_or_default();
        (c.endpoints, c.files, c.prompt_ids) = (list("endpoints"), list("files"), list("promptIds"));
        c.pid = v.get("pid").and_then(Value::as_u64).and_then(|p| u32::try_from(p).ok());
        c.born = v.get("born").and_then(Value::as_u64);
        Some(c)
    }

    /// Its line for the host's chat list, once the user saves it there.
    pub fn line(&self) -> Option<Value> {
        Some(json!({ "agent": self.agent, "sessionId": self.sid()?, "cwd": self.cwd, "title": self.title.clone().unwrap_or_default(),
            "updatedAt": self.last_at, "tab": self.id }))
    }
}

/// Every incognito chat of this host.
pub struct Book {
    dir: PathBuf,
    pub chats: Vec<Chat>,
}

impl Book {
    /// The chats the last host left. A folder without a record is a chat nobody wrote in.
    pub fn open(state: &Path) -> Book {
        let dir = state.join("incognito");
        let mut chats = Vec::new();
        for folder in std::fs::read_dir(&dir).into_iter().flatten().flatten().map(|e| e.path()) {
            let record = read_json(&folder.join("chat.json"));
            match Chat::from_json(&record, &folder) {
                Some(mut c) => {
                    for sid in c.threads() { hide(&sid, true); }
                    c.saved = record.to_string();
                    chats.push(c);
                }
                None => remove(&folder),
            }
        }
        let _ = DIR.set(dir.clone());
        Book { dir, chats }
    }

    pub fn get(&self, id: &str) -> Option<&Chat> {
        self.chats.iter().find(|c| c.id == id)
    }

    pub fn get_mut(&mut self, id: &str) -> Option<&mut Chat> {
        self.chats.iter_mut().find(|c| c.id == id)
    }

    pub fn has(&self, id: &str) -> bool {
        self.get(id).is_some()
    }

    /// This connection may have the chat's frames. Every other chat's go to all.
    pub fn hears(&self, conn: u64, chat: crate::wire::Chat) -> bool {
        let Some(key) = chat else { return true };
        self.chats.iter().find(|c| c.key == key).is_none_or(|c| c.owners.contains(&conn))
    }

    /// `start` with `incognito`: a new chat, or one the app has open. False: the app had it open,
    /// and it has ended here.
    pub fn start(&mut self, id: &str, agent: &str, rule: Rule, resume: Option<&str>, conn: Option<u64>) -> bool {
        if self.get(id).is_none() {
            if resume.is_some() { return false; }
            self.chats.push(Chat::new(id, agent, rule, self.folder(id)));
        }
        let c = self.get_mut(id).expect("just added");
        c.agent = agent.to_owned();
        c.rule = rule;
        self.claim(id, conn);
        true
    }

    /// The app on this connection has the chat.
    pub fn claim(&mut self, id: &str, conn: Option<u64>) -> bool {
        let Some(c) = self.get_mut(id) else { return false };
        if let Some(conn) = conn {
            c.owners.insert(conn);
            c.claimed_at = now_ms();
            c.told = Value::Null;
        }
        true
    }

    /// A connection closed.
    pub fn gone(&mut self, conn: u64) {
        for c in &mut self.chats { c.owners.remove(&conn); }
    }

    /// The user wrote: the hour begins again, and the chat is not left any more.
    pub fn prompted(&mut self, id: &str, text: &str, stash: &Path) {
        let Some(c) = self.get_mut(id) else { return };
        c.last_at = now_ms();
        c.left = false;
        if c.title.is_none() {
            c.title = Some(crate::transcript::prompt_title(text));
        }
        for folder in attached(text, stash) {
            if !c.files.contains(&folder) { c.files.push(folder); }
        }
    }

    /// Writes down what changed, and gives the frames its apps lack.
    pub fn changes(&mut self) -> Vec<(String, Value)> {
        let mut frames = Vec::new();
        for c in &mut self.chats {
            if c.used() {
                let text = c.json().to_string();
                if text != c.saved {
                    match write_record(&c.folder, &text) {
                        Ok(()) => c.saved = text,
                        Err(e) => log!("incognito: {e}"),
                    }
                }
            }
            let state = json!({ "rule": c.rule.name(), "left": c.left, "at": c.ends_at() });
            if c.ended_at == 0 && !c.owners.is_empty() && c.told != state {
                // The app counts on its own clock.
                let left = c.ends_at().map(|at| at.saturating_sub(now_ms()));
                frames.push((c.id.clone(), json!({ "type": "incognito", "id": c.id, "rule": c.rule.name(), "left": c.left, "endsIn": left })));
                c.told = state;
            }
        }
        frames
    }

    /// The chats whose time is up.
    pub fn over(&self, now: u64) -> Vec<String> {
        self.chats.iter().filter(|c| c.over(now)).map(|c| c.id.clone()).collect()
    }

    /// Takes the chat out of the book, its record left as an ended one until wipe() is done.
    pub fn take(&mut self, id: &str) -> Option<Chat> {
        let i = self.chats.iter().position(|c| c.id == id)?;
        let mut c = self.chats.remove(i);
        c.ended_at = 1;
        if !c.saved.is_empty() {
            let _ = write_record(&c.folder, &c.json().to_string());
        }
        // Out of the way of a chat that takes the same id.
        let away = self.dir.join(format!("gone-{}", crate::daemon::random_hex(8)));
        if std::fs::rename(&c.folder, &away).is_ok() { c.folder = away; }
        Some(c)
    }

    /// Puts back one whose threads Codex did not delete: the next sweep tries again.
    pub fn retry(&mut self, mut c: Chat) {
        c.owners.clear();
        c.ended_at = now_ms() + RETRY_MS;
        self.chats.push(c);
    }

    fn folder(&self, id: &str) -> PathBuf {
        let safe: String = id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).take(100).collect();
        self.dir.join(format!("c-{safe}"))
    }

    /// The chat's own config folder for claude, made or brought up to date.
    pub fn claude_env(&self, id: &str, home: &Path) -> io::Result<Vec<(String, String)>> {
        let own = self.get(id).ok_or_else(|| io::Error::other("no such chat"))?.folder.join("claude");
        own_config(&own, home)?;
        let text = |p: &Path| p.to_string_lossy().into_owned();
        Ok(vec![
            ("CLAUDE_CONFIG_DIR".into(), text(&own)),
            // The sign-in stays the user's one: a token claude renews here is renewed there.
            ("CLAUDE_SECURESTORAGE_CONFIG_DIR".into(), text(&home.join(".claude"))),
            ("CLAUDE_CODE_DISABLE_AUTO_MEMORY".into(), "1".into()),
        ])
    }

    /// "Save to chats": Claude's files of the chat go where every chat's are.
    pub fn save(&mut self, id: &str, home: &Path) -> io::Result<Chat> {
        let i = self.chats.iter().position(|c| c.id == id).ok_or_else(|| io::Error::other("no such chat"))?;
        let own = self.chats[i].folder.join("claude");
        for root in ["projects", "file-history", "session-env"] {
            move_all(&own.join(root), &home.join(".claude").join(root))?;
        }
        let c = self.chats.remove(i);
        for sid in c.threads() { hide(&sid, false); }
        remove(&c.folder);
        Ok(c)
    }
}

const RETRY_MS: u64 = 10 * 60_000;

fn write_record(folder: &Path, text: &str) -> io::Result<()> {
    make_private(folder)?;
    write_private(&folder.join("chat.json"), text.as_bytes())
}

fn make_private(dir: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

/// The user's settings by link, so a change of them counts here too; `.claude.json` as a copy,
/// since claude writes there which chat ran in a folder last.
fn own_config(own: &Path, home: &Path) -> io::Result<()> {
    make_private(own)?;
    let real = home.join(".claude");
    for e in std::fs::read_dir(&real).into_iter().flatten().flatten() {
        let name = e.file_name();
        let known = name.to_str().is_some_and(|n| LINKED.contains(&n) || n.ends_with(".md"));
        let link = own.join(&name);
        if known && link.symlink_metadata().is_err() {
            std::os::unix::fs::symlink(e.path(), &link)?;
        }
    }
    match std::fs::read(home.join(".claude.json")) {
        Ok(body) => write_private(&own.join(".claude.json"), &body),
        Err(_) => Ok(()),
    }
}

/// Deletes what is left of a chat. Its claude has just been killed, and may still have a file
/// open, so the folder is looked at again. Not on the daemon's loop.
pub fn wipe(c: &Chat, stash: &Path, home: &Path) {
    let mut sids: Vec<String> = c.sids.iter().map(|(_, sid)| sid.clone()).collect();
    for f in session_files(&c.folder.join("claude/projects")) {
        sids.extend(f.file_stem().and_then(|s| s.to_str()).map(str::to_owned));
    }
    for dir in &c.files {
        let dir = Path::new(dir);
        if dir.parent() == Some(stash) { remove(dir); }
    }
    let tmp = std::env::temp_dir();
    let own = tmp.join(format!("claude-{}", unsafe { libc::getuid() }));
    for sid in sids.iter().filter(|s| plain(s)) {
        // Claude's scratch folder and its jobs' output.
        for project in std::fs::read_dir(&own).into_iter().flatten().flatten() { remove(&project.path().join(sid)); }
    }
    for sid in c.threads().iter().filter(|s| plain(s)) {
        remove(&codex_home(home).join("generated_images").join(sid));
    }
    for _ in 0..20 {
        remove(&c.folder);
        std::thread::sleep(std::time::Duration::from_millis(100));
        if c.folder.symlink_metadata().is_err() { return; }
    }
    log!("incognito: could not delete {}", c.folder.display());
}

/// Codex has deleted the chat's threads, or never had them on disk. An older codex that does not
/// know `thread/delete` leaves the file, so it goes here.
pub fn codex_gone(c: &Chat, home: &Path) -> bool {
    let mut files = Vec::new();
    crate::transcript::codex_files(&codex_home(home).join("sessions"), 0, &mut files);
    let threads = c.threads();
    let mut gone = true;
    for f in files.iter().filter(|f| threads.iter().any(|sid| plain(sid) && named(f, sid))) {
        gone &= std::fs::remove_file(f).is_ok();
    }
    if gone { for sid in &threads { hide(sid, false); } }
    gone
}

fn codex_home(home: &Path) -> PathBuf {
    std::env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".codex"))
}

/// Safe in a path.
fn plain(sid: &str) -> bool {
    sid.len() >= 8 && sid.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Removes a file or a folder, links not followed.
fn remove(path: &Path) {
    let Ok(meta) = path.symlink_metadata() else { return };
    let _ = if meta.is_dir() { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) };
}

/// Moves everything under `from` to `to`, joining folders that are in both.
fn move_all(from: &Path, to: &Path) -> io::Result<()> {
    let Ok(entries) = std::fs::read_dir(from) else { return Ok(()) };
    std::fs::create_dir_all(to)?;
    for e in entries {
        let e = e?;
        let target = to.join(e.file_name());
        if e.file_type()?.is_dir() && target.is_dir() {
            move_all(&e.path(), &target)?;
        } else if std::fs::rename(e.path(), &target).is_err() {
            // Another disk.
            if e.file_type()?.is_dir() { move_all(&e.path(), &target)?; } else { std::fs::copy(e.path(), &target)?; }
        }
    }
    Ok(())
}

/// The folders of the files a prompt names: `<stash>/<number>/<name>`.
fn attached(text: &str, stash: &Path) -> Vec<String> {
    let root = format!("{}/", stash.to_string_lossy());
    let mut out: Vec<String> = Vec::new();
    for (at, _) in text.match_indices(&root) {
        let number: String = text[at + root.len()..].chars().take_while(char::is_ascii_digit).collect();
        let folder = format!("{root}{number}");
        if !number.is_empty() && !out.contains(&folder) { out.push(folder); }
    }
    out
}

/// A push about an incognito chat says nothing of it: the lock screen shows it to anyone.
pub fn quiet(id: &str, asks: bool) -> crate::push::Note {
    crate::push::Note {
        title: "Incognito chat".into(),
        body: if asks { "Asks for your permission. Open the chat to allow or deny." } else { "The reply is in." }.into(),
        chat: id.to_owned(),
    }
}

// ---- for the modules that read chats from disk ------------------------------------------------

static DIR: OnceLock<PathBuf> = OnceLock::new();
static HIDDEN: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// Keeps a Codex thread out of the lists (or lets it in).
fn hide(sid: &str, on: bool) {
    let mut all = HIDDEN.lock().unwrap_or_else(|e| e.into_inner());
    let all = all.get_or_insert_with(HashSet::new);
    if on { all.insert(sid.to_owned()); } else { all.remove(sid); }
}

fn named(file: &Path, sid: &str) -> bool {
    file.file_stem().and_then(|s| s.to_str()).is_some_and(|s| s.ends_with(sid))
}

/// This Codex session file is an incognito chat's.
pub fn hides(file: &Path) -> bool {
    HIDDEN.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|all| all.iter().any(|sid| named(file, sid)))
}

/// The file is in an incognito chat's folder: nothing about it is kept elsewhere.
pub fn owns(file: &Path) -> bool {
    DIR.get().is_some_and(|dir| file.starts_with(dir))
}

/// The session file of an open incognito Claude chat.
pub fn transcript(sid: &str) -> Option<PathBuf> {
    transcript_in(DIR.get()?, sid)
}

fn transcript_in(dir: &Path, sid: &str) -> Option<PathBuf> {
    std::fs::read_dir(dir).ok()?.flatten().flat_map(|chat| session_files(&chat.path().join("claude/projects")))
        .find(|f| f.file_stem().and_then(|s| s.to_str()) == Some(sid))
}

fn session_files(projects: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(projects).into_iter().flatten().flatten()
        .flat_map(|p| std::fs::read_dir(p.path()).into_iter().flatten().flatten().map(|f| f.path()))
        .filter(|p| p.extension().is_some_and(|e| e == "jsonl")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SID: &str = "0a1b2c3d-1111-2222-3333-444455556666";

    fn world(name: &str) -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("lizard-bot-incognito-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let home = root.join("home");
        std::fs::create_dir_all(home.join(".claude/projects/-w")).unwrap();
        std::fs::create_dir_all(home.join(".claude/skills/mine")).unwrap();
        std::fs::write(home.join(".claude/settings.json"), "{}").unwrap();
        std::fs::write(home.join(".claude/CLAUDE.md"), "be brief").unwrap();
        std::fs::write(home.join(".claude/.credentials.json"), "secret").unwrap();
        std::fs::write(home.join(".claude/history.jsonl"), "old").unwrap();
        std::fs::write(home.join(".claude.json"), r#"{"hasCompletedOnboarding":true}"#).unwrap();
        (root.join("state"), home)
    }

    #[test]
    fn its_claude_has_the_settings_and_the_sign_in_but_a_folder_of_its_own() {
        let (state, home) = world("config");
        let mut book = Book::open(&state);
        assert!(book.start("chat1", "claude", Rule::Leave, None, Some(7)));
        let env = book.claude_env("chat1", &home).unwrap();
        let own = book.get("chat1").unwrap().folder.join("claude");
        assert_eq!(env[0], ("CLAUDE_CONFIG_DIR".to_owned(), own.to_string_lossy().into_owned()));
        assert_eq!(env[1].1, home.join(".claude").to_string_lossy());
        for shared in ["settings.json", "skills", "CLAUDE.md"] {
            assert_eq!(std::fs::read_link(own.join(shared)).unwrap(), home.join(".claude").join(shared));
        }
        for left_out in [".credentials.json", "projects", "history.jsonl"] {
            assert!(own.join(left_out).symlink_metadata().is_err(), "{left_out}");
        }
        // A copy: what claude writes there about the chat stays here.
        assert!(!own.join(".claude.json").symlink_metadata().unwrap().is_symlink());
        // Again, as for a new process of the same chat.
        book.claude_env("chat1", &home).unwrap();
        // Nothing was said in it: the next host finds no chat, and no folder.
        assert!(book.changes().iter().all(|(_, f)| f["type"] == "incognito"));
        assert!(Book::open(&state).chats.is_empty());
        assert!(!own.exists());
        assert!(home.join(".claude/skills/mine").is_dir());
    }

    #[test]
    fn a_chat_outlives_the_host_and_leaves_nothing_once_it_ends() {
        let (state, home) = world("wipe");
        let stash = state.join("stash");
        for n in ["3", "4"] {
            std::fs::create_dir_all(stash.join(n)).unwrap();
            std::fs::write(stash.join(n).join("a.pdf"), "x").unwrap();
        }
        let mut book = Book::open(&state);
        book.start("chat1", "claude", Rule::End, None, Some(1));
        book.claude_env("chat1", &home).unwrap();
        book.prompted("chat1", &format!("read {}/3/a.pdf", stash.display()), &stash);
        book.get_mut("chat1").unwrap().note_sid("claude", SID);
        let projects = book.folder("chat1").join("claude/projects/-w");
        std::fs::create_dir_all(&projects).unwrap();
        std::fs::write(projects.join(format!("{SID}.jsonl")), "{}\n").unwrap();
        book.changes();
        assert_eq!(transcript_in(&state.join("incognito"), SID), Some(projects.join(format!("{SID}.jsonl"))));

        let mut book = Book::open(&state);
        assert_eq!((book.chats.len(), book.chats[0].sid(), book.chats[0].rule), (1, Some(SID), Rule::End));
        assert!(book.over(now_ms() + 6 * 24 * HOUR_MS).is_empty());
        assert_eq!(book.over(now_ms() + 8 * 24 * HOUR_MS), ["chat1"], "nobody came back for it");
        let folder = book.folder("chat1");
        assert!(folder.is_dir());
        let c = book.take("chat1").unwrap();
        assert!(!folder.exists(), "a chat may take the id again");
        // A host that ends right here deletes it when it is up again.
        assert_eq!(Book::open(&state).over(now_ms()), ["chat1"]);
        wipe(&c, &stash, &home);
        assert!(!c.folder.exists() && !stash.join("3").exists() && stash.join("4").exists());
        assert!(home.join(".claude/skills/mine").is_dir() && home.join(".claude/settings.json").is_file());
    }

    #[test]
    fn save_moves_the_conversation_to_the_other_chats() {
        let (state, home) = world("save");
        std::fs::write(home.join(".claude/projects/-w/other.jsonl"), "kept").unwrap();
        let mut book = Book::open(&state);
        book.start("chat1", "claude", Rule::Leave, None, Some(1));
        book.claude_env("chat1", &home).unwrap();
        book.prompted("chat1", "Plan the party", &state);
        book.get_mut("chat1").unwrap().note_sid("claude", SID);
        let own = book.folder("chat1").join("claude");
        std::fs::create_dir_all(own.join("projects/-w").join(SID).join("tool-results")).unwrap();
        std::fs::create_dir_all(own.join("projects/-v")).unwrap();
        std::fs::write(own.join(format!("projects/-w/{SID}.jsonl")), "words").unwrap();
        std::fs::write(own.join("projects/-w").join(SID).join("tool-results/1.txt"), "out").unwrap();
        let c = book.save("chat1", &home).unwrap();
        assert_eq!(c.line().unwrap()["title"], "Plan the party");
        let chats = home.join(".claude/projects/-w");
        assert_eq!(std::fs::read_to_string(chats.join(format!("{SID}.jsonl"))).unwrap(), "words");
        assert_eq!(std::fs::read_to_string(chats.join(SID).join("tool-results/1.txt")).unwrap(), "out");
        assert_eq!(std::fs::read_to_string(chats.join("other.jsonl")).unwrap(), "kept");
        assert!(!own.exists() && !book.has("chat1") && home.join(".claude/skills/mine").is_dir());
    }

    #[test]
    fn each_rule_ends_a_chat_at_its_own_time() {
        let mut c = Chat::new("a", "claude", Rule::Leave, PathBuf::new());
        c.owners.insert(1);
        c.last_at = 1000;
        assert_eq!(c.ends_at(), None);
        // Left in the middle of a turn: the turn goes on, and the reply waits an hour.
        (c.left, c.running) = (true, true);
        assert_eq!(c.ends_at(), None);
        c.running = false;
        assert_eq!(c.ends_at(), Some(1000 + HOUR_MS));
        (c.rule, c.left) = (Rule::Hour, false);
        assert!(!c.over(HOUR_MS) && c.over(1000 + HOUR_MS));
        c.running = true;
        assert!(!c.over(5 * HOUR_MS));
        (c.rule, c.running) = (Rule::End, false);
        assert!(!c.over(30 * 24 * HOUR_MS), "an app that has it open keeps it");
        c.ended_at = 5000;
        assert!(!c.over(5000) && c.over(5000 + GRACE_MS));
    }

    #[test]
    fn only_the_app_that_made_it_hears_it() {
        let (state, _) = world("hears");
        let mut book = Book::open(&state);
        book.start("chat1", "claude", Rule::Leave, None, Some(7));
        let key = Some(crate::wire::chat_key("chat1"));
        assert!(book.hears(7, key) && !book.hears(8, key));
        assert!(book.hears(8, Some(crate::wire::chat_key("chat2"))) && book.hears(8, None));
        assert!(!book.start("gone", "claude", Rule::Leave, Some(SID), Some(7)), "the app's copy of a chat that ended");
        book.gone(7);
        assert!(!book.hears(7, key) && book.claim("chat1", Some(9)) && book.hears(9, key));
    }

    #[test]
    fn a_codex_thread_is_hidden_by_its_file_name() {
        let file = |sid: &str| PathBuf::from(format!("/c/sessions/2026/12/24/rollout-2026-12-24T16-59-02-{sid}.jsonl"));
        let mut c = Chat::new("x", "codex", Rule::Leave, PathBuf::new());
        c.note_sid("codex", "01a2a8fd-ea18-7b20-9cd0-df263dcb8703");
        assert!(hides(&file("01a2a8fd-ea18-7b20-9cd0-df263dcb8703")) && !hides(&file(SID)));
        hide("01a2a8fd-ea18-7b20-9cd0-df263dcb8703", false);
        assert!(!hides(&file("01a2a8fd-ea18-7b20-9cd0-df263dcb8703")));
    }
}

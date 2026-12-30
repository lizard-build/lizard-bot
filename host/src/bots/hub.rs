//! The bots' turns: a child of daemon.rs, so it works on the Hub's own chats.
//!
//! A bot's chat is a chat like any other (`bot-<id>`), whatever agent it runs on. What is special
//! is who writes in it: a routine, another bot or a group, as well as the user. Those prompts wait
//! here until the chat is idle, and what the agent answers goes where the prompt came from.

use super::*;
use crate::bots::when::{self, Trigger};
use crate::bots::{self, Bot, Book, Last, Message as Said, Part, Past, Room, Routine, Run, Server, Task, QUIET};
use std::collections::VecDeque;

/// A run this late has lost its point ("every day at 9", and it is evening).
const GRACE_MS: u64 = 12 * 3_600_000;
/// Bot to bot: how long a chain gets, and how many messages in ten minutes.
const MAX_HOPS: u32 = 4;
const MAX_TALK: usize = 20;
const TALK_MS: u64 = 10 * 60_000;
/// Bots' messages in a group since the user's last one.
const MAX_ROOM_TURNS: u32 = 20;
/// Calls a webhook may make in an hour.
const MAX_HOOKS: usize = 60;
/// Runs that fail one after another before the routine is paused.
const MAX_FAILS: usize = 5;
/// The agent has not begun by now: it won't.
const START_MS: u64 = 180_000;
/// The computer stays up for a routine due this soon.
const SOON_MS: u64 = 5 * 60_000;

#[derive(Clone)]
enum What {
    Routine { routine: String, run: String, fresh: bool },
    /// Another bot's message; `chat`: where its answer goes.
    Ask { from: String, chat: String },
    /// The answer to a message of this bot's.
    Answer,
    Room { room: String },
}

#[derive(Clone)]
struct Job { chat: String, bot: String, text: String, what: What, hops: u32 }

struct Active { job: Job, since: u64, seen: bool, idle_at: u64 }

pub(super) struct Bots {
    pub book: Book,
    queue: Vec<Job>,
    active: HashMap<String, Active>,
    /// Each chat's last words this turn: not every agent repeats them in its `result`.
    said: HashMap<String, String>,
    talk: VecDeque<u64>,
    hooks: VecDeque<(String, u64)>,
    /// Pages and commands looked at now.
    looking: std::collections::HashSet<String>,
    /// What each watched thing said last.
    watched: PathBuf,
    next_message: u64,
    /// The chats whose last result nobody has to read.
    unmarked: std::collections::HashSet<String>,
    /// The cloud is being asked for a webhook address; and whether it was, for a computer that was replaced.
    linking: bool,
    relinked: bool,
    /// This host was started by its alarm and nobody has come since.
    pub alone: bool,
}

pub(super) enum BotEv {
    /// What a watched page or command says now.
    Looked { bot: String, routine: String, out: Result<String, String> },
    /// The alarm or the webhooks' address changed; the sender waits until it is written down.
    Cloud(Box<bots::cloud::Cloud>, Option<oneshot::Sender<()>>),
}

/// `--flag value` and the words between.
struct Args { words: Vec<String>, flags: HashMap<String, String> }

impl Args {
    fn read(args: &[String]) -> Args {
        const ALONE: &[&str] = &["webhook", "new-chat", "same-chat", "all"];
        let (mut words, mut flags, mut i) = (Vec::new(), HashMap::new(), 0);
        while i < args.len() {
            if let Some(name) = args[i].strip_prefix("--").filter(|n| !n.is_empty()) {
                if let Some((n, v)) = name.split_once('=') { flags.insert(n.to_owned(), v.to_owned()); }
                else if ALONE.contains(&name) { flags.insert(name.to_owned(), "yes".into()); }
                else { flags.insert(name.to_owned(), args.get(i + 1).cloned().unwrap_or_default()); i += 1; }
            } else { words.push(args[i].clone()); }
            i += 1;
        }
        Args { words, flags }
    }
    fn flag(&self, name: &str) -> Option<&str> { self.flags.get(name).map(String::as_str) }
    fn word(&self, i: usize) -> &str { self.words.get(i).map(String::as_str).unwrap_or("") }

    /// The trigger the flags give, when they give one.
    fn trigger(&self, tz: &str) -> Result<Option<Trigger>, String> {
        let gap = |name: &str| self.flag(name).map(|v| when::minutes(v).ok_or_else(|| format!("Can't read --{name} \"{v}\": use 30m, 2h or 1d."))).transpose();
        let mut found = Vec::new();
        if let Some(url) = self.flag("watch") { found.push(Trigger::Watch { url: Some(url.into()), command: None, minutes: gap("every")?.unwrap_or(30) }); }
        else if let Some(c) = self.flag("watch-command") { found.push(Trigger::Watch { url: None, command: Some(c.into()), minutes: gap("every")?.unwrap_or(30) }); }
        else if let Some(minutes) = gap("every")? { found.push(Trigger::Every { minutes }); }
        if let Some(at) = self.flag("daily") {
            let days = when::weekdays(self.flag("days").unwrap_or("")).ok_or("Can't read --days: use mon-fri or sat,sun.")?;
            found.push(Trigger::Daily { at: at.into(), days });
        }
        if let Some(expr) = self.flag("cron") { found.push(Trigger::Cron { expr: expr.into() }); }
        if let Some(at) = self.flag("once") { found.push(Trigger::Once { at: when::moment(at, tz, now_ms()).ok_or("Can't read --once: use '2027-01-31 15:00' or 'in 20m'.")? }); }
        if self.flag("webhook").is_some() { found.push(Trigger::Webhook); }
        if found.len() > 1 { return Err("Give one trigger: --daily, --every, --cron, --once, --watch or --webhook.".into()); }
        Ok(found.pop())
    }
}

fn blank(s: Option<String>) -> Option<String> { s.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) }
fn line(text: &str, max: usize) -> String {
    let t = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.chars().count() <= max { t } else { t.chars().take(max - 1).collect::<String>() + "…" }
}

impl Bots {
    pub fn open(state: &std::path::Path) -> Bots {
        let woken = std::fs::remove_file(state.join("woken-by-alarm")).is_ok();
        Bots { book: Book::open(state), queue: Vec::new(), active: HashMap::new(), said: HashMap::new(), talk: VecDeque::new(), hooks: VecDeque::new(),
            looking: Default::default(), watched: state.join("watched"), next_message: now_ms(), unmarked: Default::default(), linking: false, relinked: false, alone: woken }
    }

    pub fn quiet_mark(&self, chat: &str) -> bool { self.unmarked.contains(chat) }

    fn message(&mut self, from: &str, text: String, failed: bool) -> Said {
        self.next_message = self.next_message.max(now_ms()) + 1;
        Said { id: self.next_message, at: now_ms(), from: from.to_owned(), text, failed }
    }
}

impl Hub {
    // ---- what the apps see ---------------------------------------------------------------------

    pub(super) fn bots_frame(&self) -> Value {
        self.bots.book.frame(&|chat| self.bots.active.contains_key(chat) || self.bots.queue.iter().any(|j| j.chat == chat))
    }

    /// Frames about bots, groups and the board (docs/bots.md). True: this was one.
    pub(super) fn from_bots(&mut self, kind: &str, msg: &Value) -> bool {
        let bot = str_of(msg, "botId").unwrap_or("").to_owned();
        let done: Result<Option<String>, String> = match kind {
            "botsGet" => {
                if let Some(tz) = str_of(msg, "tz").filter(|t| when::known_zone(t) && *t != self.bots.book.tz) {
                    self.bots.book.tz = tz.to_owned();
                    self.bots.book.dirty = true;
                }
                self.bots.alone = false;
                let (a, b) = (self.bots_frame(), self.bots.book.board());
                self.send(a);
                self.send(b);
                return true;
            }
            "botDetail" => {
                let Some(b) = self.bots.book.bot(&bot).cloned() else { self.bots_done(msg, Err("This bot is gone.".into())); return true };
                let root = self.bots.book.root.clone();
                let (tx, to, req) = (self.tx.clone(), self.origin, msg.get("reqId").cloned());
                tokio::task::spawn_blocking(move || {
                    let read = |w: &str| bots::read_text(&b, &root, w);
                    let usage: Vec<Value> = b.usage.iter().map(|(day, (turns, tokens))| json!({ "day": day, "turns": turns, "tokens": tokens })).collect();
                    let _ = tx.send(Ev::Send(to, json!({ "type": "botDetail", "reqId": req, "botId": b.id, "job": read("job"), "memory": read("memory"), "user": read("user"),
                        "usage": usage, "files": bots::files(&b), "own": bots::own_skills(&b) })));
                });
                return true;
            }
            "roomLog" => {
                let id = str_of(msg, "roomId").unwrap_or("");
                let messages = self.bots.book.room(id).map(|r| json!(r.messages)).unwrap_or_else(|| json!([]));
                self.send(json!({ "type": "roomLog", "reqId": msg.get("reqId"), "roomId": id, "messages": messages }));
                return true;
            }
            "skillGet" => {
                let name = str_of(msg, "name").unwrap_or("");
                let text = bots::skill_dir(&self.bots.book.root, name).and_then(|d| std::fs::read_to_string(d.join("SKILL.md")).ok()).unwrap_or_default();
                let (description, text) = bots::read_skill(&text);
                self.send(json!({ "type": "skillGet", "reqId": msg.get("reqId"), "name": name, "description": description, "text": text }));
                return true;
            }
            "botSave" => self.save_bot(msg.get("bot").unwrap_or(&Value::Null)).map(Some),
            "botRemove" => self.remove_bot(&bot),
            "botFresh" => self.fresh_bot(&bot),
            "botOrder" => {
                for (i, id) in msg.get("ids").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).enumerate() {
                    if let Some(b) = self.bots.book.bot_mut(id) { b.order = i as i64; }
                }
                Ok(None)
            }
            "botText" => self.bot_text(&bot, str_of(msg, "which").unwrap_or(""), str_of(msg, "text").unwrap_or("")),
            "routineSave" => self.save_routine(&bot, msg.get("routine").unwrap_or(&Value::Null)).map(Some),
            "routineRemove" => self.remove_routine(&bot, str_of(msg, "routineId").unwrap_or("")),
            "routineRun" => self.run_routine(&bot, str_of(msg, "routineId").unwrap_or(""), "asked", "").map(|_| None),
            "botSkill" => self.bot_skill(&bot, str_of(msg, "name").unwrap_or(""), msg.get("on") != Some(&json!(false))),
            "skillSave" => match bots::skill_name(str_of(msg, "name").unwrap_or("")) {
                Some(name) => bots::write_skill(&self.bots.book.root, &name, str_of(msg, "description").unwrap_or(""), str_of(msg, "text").unwrap_or(""))
                    .map(|_| { self.bots.book.dirty = true; Some(name) }).map_err(|e| e.to_string()),
                None => Err("Give the skill a name in Latin letters.".into()),
            },
            "skillRemove" => {
                let name = str_of(msg, "name").unwrap_or("");
                match bots::skill_dir(&self.bots.book.root, name) {
                    Some(dir) => {
                        for b in &mut self.bots.book.bots { b.skills.retain(|s| s != name); }
                        self.bots.book.dirty = true;
                        self.to_removed(&dir, name).map(|_| None)
                    }
                    None => Err("There is no such skill.".into()),
                }
            }
            "serverSave" => self.save_server(msg.get("server").unwrap_or(&Value::Null)),
            "serverRemove" => {
                let name = str_of(msg, "name").unwrap_or("").to_owned();
                self.bots.book.servers.retain(|s| s.name != name);
                self.bots.book.dirty = true;
                self.close_bots(|_| true);
                Ok(None)
            }
            "boardSave" => self.save_task(msg.get("task").unwrap_or(&Value::Null)).map(Some),
            "boardRemove" => {
                let id = str_of(msg, "taskId").unwrap_or("").to_owned();
                self.bots.book.tasks.retain(|t| t.id != id);
                self.bots.book.board_dirty = true;
                Ok(None)
            }
            "roomSave" => self.save_room(msg.get("room").unwrap_or(&Value::Null)).map(Some),
            "roomRemove" => self.remove_room(str_of(msg, "roomId").unwrap_or("")),
            "roomSend" => self.room_send(str_of(msg, "roomId").unwrap_or(""), str_of(msg, "text").unwrap_or("")),
            "hookMake" => { self.want_hook(); Ok(None) }
            "roomStop" => { self.room_stop(str_of(msg, "roomId").unwrap_or("")); Ok(None) }
            "roomSeen" => { if let Some(r) = self.bots.book.room_mut(str_of(msg, "roomId").unwrap_or("")) { r.seen_at = now_ms(); } Ok(None) }
            _ => return false,
        };
        self.bots_done(msg, done);
        true
    }

    fn bots_done(&mut self, msg: &Value, done: Result<Option<String>, String>) {
        let frame = match done {
            Ok(id) => json!({ "type": "botDone", "reqId": msg.get("reqId"), "ok": true, "id": id }),
            Err(error) => json!({ "type": "botDone", "reqId": msg.get("reqId"), "ok": false, "error": error }),
        };
        self.send(frame);
    }

    // ---- changes -----------------------------------------------------------------------------------

    fn save_bot(&mut self, v: &Value) -> Result<String, String> {
        let id = str_of(v, "id").unwrap_or("").to_owned();
        let new = id.is_empty();
        let mut b = if new {
            if self.bots.book.bots.len() >= bots::MAX_BOTS { return Err(format!("{} bots is the most there can be.", bots::MAX_BOTS)); }
            let id = bots::new_id();
            Bot { id, agent: "claude".into(), created_at: now_ms(), primary: self.bots.book.bots.is_empty(),
                order: self.bots.book.bots.iter().map(|b| b.order).max().unwrap_or(0) + 1, look: json!({}), ..Default::default() }
        } else { self.bots.book.bot(&id).cloned().ok_or("This bot is gone.")? };
        let was = (b.agent.clone(), b.model.clone(), b.effort.clone());
        if let Some(name) = str_of(v, "name") { b.name = line(name, 40).trim_start_matches('@').to_owned(); }
        if b.name.is_empty() { return Err("Give the bot a name.".into()); }
        if self.bots.book.bots.iter().any(|o| o.id != b.id && o.name.to_lowercase() == b.name.to_lowercase()) { return Err(format!("There is a bot called {} already.", b.name)); }
        if let Some(look) = v.get("look").filter(|l| l.is_object()) {
            // It goes to every app with each change: a small picture only.
            if look.to_string().len() > 24_000 { return Err("This picture is too large.".into()); }
            b.look = look.clone();
        }
        if let Some(agent) = str_of(v, "agent") {
            if !bots::AGENTS.contains(&agent) { return Err(format!("There is no agent \"{agent}\".")); }
            if agent != b.agent { (b.model, b.effort) = (None, None); }
            b.agent = agent.to_owned();
        }
        if let Some(m) = v.get("model") { b.model = blank(m.as_str().map(str::to_owned)); }
        if let Some(e) = v.get("effort") { b.effort = blank(e.as_str().map(str::to_owned)); }
        if b.agent == "pi" && !crate::own_models::is(b.model.as_deref()) { return Err("Pi runs on your own models. Pick one, or add one in Settings, Models.".into()); }
        let flag = |k: &str, was: bool| v.get(k).and_then(Value::as_bool).unwrap_or(was);
        (b.pinned, b.hidden, b.muted) = (flag("pinned", b.pinned), flag("hidden", b.hidden), flag("muted", b.muted));
        if flag("primary", b.primary) && !b.primary {
            for o in &mut self.bots.book.bots { o.primary = false; }
            b.primary = true;
        } else if v.get("primary") == Some(&json!(false)) { b.primary = false; }
        let id = b.id.clone();
        if new {
            std::fs::create_dir_all(&self.bots.book.root).map_err(|e| e.to_string())?;
            b.folder = self.bots.book.root.join(bots::slug(&b.name, &id, &self.bots.book.root)).to_string_lossy().into_owned();
            self.prepare_bot(&b)?;
            if let Some(job) = str_of(v, "job").filter(|j| !j.trim().is_empty()) {
                std::fs::write(bots::text_path(&b, &self.bots.book.root, "job"), job.trim()).map_err(|e| e.to_string())?;
            }
            self.bots.book.bots.push(b);
        } else {
            if was.0 != b.agent {
                // Another agent can't read this one's conversation: a new one, with the same memory.
                self.leave_chat(&mut b, &was.0);
            }
            if was != (b.agent.clone(), b.model.clone(), b.effort.clone()) { self.close_bots(|o| o == id); }
            if let Some(o) = self.bots.book.bot_mut(&id) { *o = b; }
        }
        self.bots.book.dirty = true;
        Ok(id)
    }

    /// The bot's conversation goes to its past ones.
    fn leave_chat(&mut self, b: &mut Bot, agent: &str) {
        b.sids.clear();
        let Some(sid) = b.sid.take() else { return };
        let title = b.last.as_ref().map(|l| line(&l.text, 80)).unwrap_or_default();
        b.chats.retain(|c| c.sid != sid);
        b.chats.insert(0, Past { sid, agent: agent.to_owned(), title, at: now_ms() });
        b.chats.truncate(100);
    }

    fn fresh_bot(&mut self, id: &str) -> Result<Option<String>, String> {
        let mut b = self.bots.book.bot(id).cloned().ok_or("This bot is gone.")?;
        self.close_chat(&bots::own_chat(id));
        let agent = b.agent.clone();
        self.leave_chat(&mut b, &agent);
        b.last = None;
        b.notes.clear();
        if let Some(o) = self.bots.book.bot_mut(id) { *o = b; }
        Ok(None)
    }

    fn remove_bot(&mut self, id: &str) -> Result<Option<String>, String> {
        let b = self.bots.book.bot(id).cloned().ok_or("This bot is gone.")?;
        self.bots.queue.retain(|j| j.bot != id);
        self.close_bots(|o| o == id);
        self.bots.active.retain(|_, a| a.job.bot != id);
        self.bots.book.bots.retain(|o| o.id != id);
        if b.primary { if let Some(o) = self.bots.book.bots.first_mut() { o.primary = true; } }
        for r in &mut self.bots.book.rooms { r.bots.retain(|o| o != id); }
        for t in &mut self.bots.book.tasks { if t.bot.as_deref() == Some(id) { t.bot = None; self.bots.book.board_dirty = true; } }
        self.bots.book.dirty = true;
        // Its results would stay as unread marks nobody can open.
        let read: Vec<(String, Value)> = self.last_results.iter().filter(|(c, _)| bots::parse(c).is_some_and(|(b, _)| b == id)).map(|(c, at)| (c.clone(), at.clone())).collect();
        for (c, at) in read { self.seen.insert(c, at); }
        self.to_removed(std::path::Path::new(&b.folder), id)?;
        Ok(None)
    }

    /// Nothing the user or a bot wrote is deleted: it goes to a folder nobody lists.
    fn to_removed(&self, path: &std::path::Path, mark: &str) -> Result<(), String> {
        let bin = self.bots.book.root.join(".shared/removed");
        let _ = std::fs::create_dir_all(&bin);
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if !path.exists() { return Ok(()); }
        std::fs::rename(path, bin.join(format!("{name}-{mark}-{}", now_ms()))).map_err(|e| format!("Its folder could not be moved away: {e}"))
    }

    /// Ends a chat's agent; the conversation stays on disk.
    fn close_chat(&mut self, chat: &str) {
        let origin = self.origin.take();
        self.from_client(json!({ "type": "close", "id": chat }));
        self.origin = origin;
        if let Some(a) = self.bots.active.remove(chat) { self.end_job(a.job, Err("Stopped.".into())); }
    }

    fn close_bots(&mut self, which: impl Fn(&str) -> bool) {
        let mut chats: Vec<String> = self.sessions.keys().cloned().chain(self.codex.chats().into_iter().map(|(id, _)| id)).collect();
        chats.retain(|c| bots::parse(c).is_some_and(|(b, _)| which(b)));
        for c in chats { self.close_chat(&c); }
    }

    fn bot_text(&mut self, id: &str, which: &str, text: &str) -> Result<Option<String>, String> {
        let b = self.bots.book.bot(id).cloned().ok_or("This bot is gone.")?;
        if !["job", "memory", "user"].contains(&which) { return Err("There is no such text.".into()); }
        let path = bots::text_path(&b, &self.bots.book.root, which);
        if std::fs::read_to_string(&path).is_ok_and(|t| t == text) { return Ok(None); }
        if let Some(dir) = path.parent() { let _ = std::fs::create_dir_all(dir); }
        std::fs::write(&path, text).map_err(|e| e.to_string())?;
        // What an agent read when its conversation began is old now.
        let file = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let note = format!("The user changed {file} just now. Read it again before you go on; it holds over what you read earlier.");
        for o in self.bots.book.bots.iter_mut().filter(|o| (which == "user" || o.id == id) && (o.sid.is_some() || !o.sids.is_empty())) {
            if !o.notes.contains(&note) { o.notes.push(note.clone()); }
        }
        self.bots.book.dirty = true;
        Ok(None)
    }

    fn bot_skill(&mut self, id: &str, name: &str, on: bool) -> Result<Option<String>, String> {
        if on && !bots::skill_dir(&self.bots.book.root, name).is_some_and(|d| d.is_dir()) { return Err("There is no such skill.".into()); }
        let b = self.bots.book.bot_mut(id).ok_or("This bot is gone.")?;
        b.skills.retain(|s| s != name);
        if on { b.skills.push(name.to_owned()); }
        let b = b.clone();
        self.prepare_bot(&b)?;
        Ok(None)
    }

    fn save_server(&mut self, v: &Value) -> Result<Option<String>, String> {
        let mut s: Server = serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
        s.name = bots::skill_name(&s.name).ok_or("Give the server a name in Latin letters.")?;
        (s.url, s.command) = (blank(s.url), blank(s.command));
        if ["mac", "browser", "camoufox"].contains(&s.name.as_str()) { return Err("Lizard Crew has a server of this name.".into()); }
        if s.url.is_some() == s.command.is_some() { return Err("Give the server's address or its command.".into()); }
        if s.url.as_deref().is_some_and(|u| !u.starts_with("https://") && !u.starts_with("http://")) { return Err("The address begins with https://.".into()); }
        if s.bots.is_null() { s.bots = json!("all"); }
        if let Some(old) = self.bots.book.servers.iter().find(|o| o.name == s.name) {
            // The apps never get the keys: a change without them keeps them.
            if v.get("headers").is_none() { s.headers = old.headers.clone(); }
            if v.get("env").is_none() { s.env = old.env.clone(); }
        }
        self.bots.book.servers.retain(|o| o.name != s.name);
        self.bots.book.servers.push(s);
        self.bots.book.dirty = true;
        self.close_idle_bots();
        Ok(None)
    }

    /// The next turn starts each agent anew, with the servers as they are then.
    fn close_idle_bots(&mut self) {
        let busy: Vec<String> = self.states(true).into_iter().filter(|(_, s)| s.running).map(|(id, _)| id).collect();
        let mut chats: Vec<String> = self.sessions.keys().cloned().chain(self.codex.chats().into_iter().map(|(id, _)| id)).collect();
        chats.retain(|c| bots::parse(c).is_some() && !busy.contains(c));
        for c in chats { self.close_chat(&c); }
    }

    /// The user's own MCP servers for a bot's chat, in the form of claude's --mcp-config.
    pub(super) fn bot_servers(&self, chat: &str) -> Vec<(String, Value)> {
        let Some((bot, _)) = bots::parse(chat) else { return Vec::new() };
        self.bots.book.servers.iter().filter(|s| s.bots.as_array().is_none_or(|l| l.iter().any(|b| b.as_str() == Some(bot)))).map(|s| {
            let v = match (&s.url, &s.command) {
                (Some(url), _) => json!({ "type": "http", "url": url, "headers": s.headers }),
                (_, c) => json!({ "command": "sh", "args": ["-c", format!("exec {}", c.as_deref().unwrap_or("true"))], "env": s.env }),
            };
            (s.name.clone(), v)
        }).collect()
    }

    fn save_task(&mut self, v: &Value) -> Result<String, String> {
        let mut t: Task = serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
        t.text = t.text.trim().to_owned();
        if t.text.is_empty() { return Err("Write what is to be done.".into()); }
        (t.agent, t.model, t.effort, t.bot) = (blank(t.agent), blank(t.model), blank(t.effort), blank(t.bot));
        if t.id.is_empty() { t.id = bots::new_id(); }
        let id = t.id.clone();
        match self.bots.book.tasks.iter_mut().find(|o| o.id == id) {
            Some(old) => { t.created_at = old.created_at; *old = t; }
            None => { t.created_at = now_ms(); self.bots.book.tasks.insert(0, t); self.bots.book.tasks.truncate(500); }
        }
        self.bots.book.board_dirty = true;
        Ok(id)
    }

    // ---- routines ------------------------------------------------------------------------------------

    fn save_routine(&mut self, bot: &str, v: &Value) -> Result<String, String> {
        let now = now_ms();
        let user_tz = self.bots.book.tz.clone();
        let b = self.bots.book.bot(bot).ok_or("This bot is gone.")?;
        let id = str_of(v, "id").unwrap_or("").to_owned();
        let old = b.routines.iter().find(|r| r.id == id).cloned();
        if old.is_none() && !id.is_empty() { return Err("This routine is gone.".into()); }
        if old.is_none() && b.routines.len() >= bots::MAX_ROUTINES { return Err(format!("{} routines is the most a bot can have.", bots::MAX_ROUTINES)); }
        let trigger = match v.get("trigger") {
            Some(t) => serde_json::from_value::<Trigger>(t.clone()).map_err(|e| format!("Can't read when to run it: {e}"))?,
            None => old.as_ref().map(|r| r.trigger.clone()).ok_or("Say when to run it.")?,
        };
        let mut r = old.clone().unwrap_or_else(|| Routine { id: bots::new_id(), name: String::new(), prompt: String::new(), trigger: trigger.clone(), tz: user_tz,
            on: true, fresh: false, created_at: now, next_at: None, runs: Vec::new() });
        let before = (r.trigger.clone(), r.tz.clone(), r.on);
        r.trigger = trigger;
        if let Some(t) = str_of(v, "tz").filter(|t| !t.is_empty()) { r.tz = t.to_owned(); }
        if let Some(p) = str_of(v, "prompt") { r.prompt = p.trim().to_owned(); }
        if let Some(n) = str_of(v, "name") { r.name = line(n, 60); }
        if let Some(on) = v.get("on").and_then(Value::as_bool) { r.on = on; }
        if let Some(f) = v.get("fresh").and_then(Value::as_bool) { r.fresh = f; }
        if r.prompt.is_empty() { return Err("Write what it does.".into()); }
        if r.name.is_empty() { r.name = line(&r.prompt, 40); }
        // A one-time routine that has run is only looked at.
        if r.on { when::check(&r.trigger, &r.tz, now)?; }
        if before != (r.trigger.clone(), r.tz.clone(), r.on) || old.is_none() {
            // "Every 2 hours" counts from now on.
            r.next_at = r.on.then(|| when::next(&r.trigger, &r.tz, now, now)).flatten();
            let _ = std::fs::remove_file(self.bots.watched.join(&r.id));
        }
        let (id, hook) = (r.id.clone(), r.trigger == Trigger::Webhook);
        let b = self.bots.book.bot_mut(bot).unwrap();
        match b.routines.iter_mut().find(|o| o.id == id) { Some(o) => *o = r, None => b.routines.push(r) }
        if hook { self.want_hook(); }
        Ok(id)
    }

    fn remove_routine(&mut self, bot: &str, id: &str) -> Result<Option<String>, String> {
        let b = self.bots.book.bot_mut(bot).ok_or("This bot is gone.")?;
        let had = b.routines.len();
        b.routines.retain(|r| r.id != id);
        if b.routines.len() == had { return Err("This routine is gone.".into()); }
        self.bots.queue.retain(|j| !matches!(&j.what, What::Routine { routine, .. } if routine == id));
        let _ = std::fs::remove_file(self.bots.watched.join(id));
        Ok(None)
    }

    /// Puts a run in line. `why`: schedule, asked, watch, webhook; `extra`: what came with it.
    fn run_routine(&mut self, bot: &str, id: &str, why: &str, extra: &str) -> Result<(), String> {
        let now = now_ms();
        if self.bots.book.bot(bot).is_none() { return Err("This bot is gone.".into()); }
        let r = self.bots.book.routine_mut(bot, id).ok_or("This routine is gone.")?;
        if r.runs.first().is_some_and(|x| x.status == "running") {
            return if why == "asked" { Err("It runs now.".into()) } else { Ok(()) };
        }
        let run = bots::new_id();
        r.runs.insert(0, Run { id: run.clone(), at: now, status: "running".into(), ..Default::default() });
        r.runs.truncate(bots::MAX_RUNS);
        let (name, fresh) = (r.name.clone(), r.fresh);
        let text = if extra.is_empty() { r.prompt.clone() } else { format!("{}\n\n{extra}", r.prompt) };
        let text = bots::block("routine", json!({ "id": id, "name": name, "at": now, "why": why }), &text);
        let chat = if fresh { format!("bot-{bot}-r{id}") } else { bots::own_chat(bot) };
        self.bots.queue.push(Job { chat, bot: bot.to_owned(), text, what: What::Routine { routine: id.to_owned(), run, fresh }, hops: 0 });
        self.pump_bots();
        Ok(())
    }

    /// Every half minute: what is due runs; what was due while the computer slept runs late or not
    /// at all. The next time is written down before the run begins, so a crash can't run it twice.
    pub(super) fn tick_bots(&mut self) {
        let now = now_ms();
        if !self.bots.relinked {
            self.bots.relinked = true;
            if self.bots.book.cloud.stale(str_of(&self.config(), "sandboxId").unwrap_or("")) { self.want_hook(); }
        }
        let due: Vec<(String, String)> = self.bots.book.bots.iter().flat_map(|b| b.routines.iter()
            .filter(|r| r.on && r.next_at.is_some_and(|at| at <= now)).map(|r| (b.id.clone(), r.id.clone()))).collect();
        for (bot, id) in due {
            let Some(r) = self.bots.book.routine_mut(&bot, &id) else { continue };
            let late = now.saturating_sub(r.next_at.unwrap_or(now));
            r.next_at = when::next(&r.trigger, &r.tz, now, r.next_at.unwrap_or(now));
            let once = matches!(r.trigger, Trigger::Once { .. });
            if once { (r.on, r.next_at) = (false, None); }
            let trigger = r.trigger.clone();
            // A reminder comes late rather than never.
            if late > GRACE_MS && matches!(trigger, Trigger::Daily { .. } | Trigger::Cron { .. }) {
                r.runs.insert(0, Run { id: bots::new_id(), at: now - late, ended_at: Some(now), status: "missed".into(), note: "The computer was off.".into(), sid: None });
                r.runs.truncate(bots::MAX_RUNS);
                continue;
            }
            self.bots.book.save();
            match trigger {
                Trigger::Watch { url, command, .. } => self.look(bot, id, url, command),
                _ => { let _ = self.run_routine(&bot, &id, "schedule", ""); }
            }
        }
        self.pump_bots();
    }

    /// Reads a watched page or runs the command, away from the loop.
    fn look(&mut self, bot: String, routine: String, url: Option<String>, command: Option<String>) {
        if !self.bots.looking.insert(routine.clone()) { return; }
        let folder = self.bots.book.bot(&bot).map(|b| b.folder.clone()).unwrap_or_default();
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let out = watch(url, command, &folder).await;
            let _ = tx.send(Ev::Bots(BotEv::Looked { bot, routine, out }));
        });
    }

    fn looked(&mut self, bot: &str, id: &str, out: Result<String, String>) {
        self.bots.looking.remove(id);
        let file = self.bots.watched.join(id);
        let Some(r) = self.bots.book.routine_mut(bot, id) else { return };
        let new = match out {
            Ok(t) => t,
            Err(e) => {
                // One bad answer is nothing; the row shows it, and the user hears of the fifth.
                let now = now_ms();
                r.runs.insert(0, Run { id: bots::new_id(), at: now, ended_at: Some(now), status: "failed".into(), note: line(&e, 300), sid: None });
                r.runs.truncate(bots::MAX_RUNS);
                self.pause_failing(bot, id);
                return;
            }
        };
        let old = std::fs::read_to_string(&file).ok();
        if old.as_deref() == Some(new.as_str()) { return; }
        let _ = std::fs::create_dir_all(&self.bots.watched);
        let _ = std::fs::write(&file, &new);
        // The first look only learns what is there.
        let Some(old) = old else { return };
        let _ = self.run_routine(bot, id, "watch", &bots::outside("changed", &changes(&old, &new)));
    }

    /// Five failures in a row: it stops, and says so.
    fn pause_failing(&mut self, bot: &str, id: &str) {
        let Some(b) = self.bots.book.bot(bot) else { return };
        let (bot_name, muted) = (b.name.clone(), b.muted);
        let Some(r) = self.bots.book.routine_mut(bot, id) else { return };
        if !r.on || r.runs.len() < MAX_FAILS || !r.runs.iter().take(MAX_FAILS).all(|x| x.status == "failed") { return; }
        (r.on, r.next_at) = (false, None);
        let body = format!("Paused \"{}\": it failed {MAX_FAILS} times in a row.", r.name);
        if !muted { self.notify(crate::push::Note { title: bot_name, body, chat: bots::own_chat(bot) }); }
    }

    /// A call to a routine's webhook (cloud.rs brings it here).
    fn hooked(&mut self, bot: &str, id: &str, body: &str) -> Result<(), String> {
        let now = now_ms();
        self.bots.hooks.retain(|(_, at)| now - at < 3_600_000);
        if self.bots.hooks.iter().filter(|(r, _)| r == id).count() >= MAX_HOOKS { return Err("Too many calls this hour.".into()); }
        let r = self.bots.book.routine_mut(bot, id).ok_or("This routine is gone.")?;
        if !r.on || r.trigger != Trigger::Webhook { return Err("This routine is paused.".into()); }
        self.bots.hooks.push_back((id.to_owned(), now));
        self.run_routine(bot, id, "webhook", &bots::outside("the call", body))
    }

    // ---- turns --------------------------------------------------------------------------------------------

    fn prepare_bot(&self, b: &Bot) -> Result<(), String> {
        bots::prepare(&self.bots.book, b, &self.exe, self.opts.port, &self.opts.state).map_err(|e| format!("{}'s folder: {e}", b.name))
    }

    /// A frame for a bot's chat gets the bot's own settings, whatever the app knew of them.
    pub(super) fn bot_settings(&mut self, kind: &str, id: &str, msg: &mut Value) {
        let Some((bot, part)) = bots::parse(id) else { return };
        let Some(b) = self.bots.book.bot(bot).cloned() else { return };
        let past = matches!(part, Part::Past(_));
        let agent = if let Part::Past(_) = part {
            let sid = self.bots.book.sid(id);
            b.chats.iter().find(|c| Some(&c.sid) == sid.as_ref()).map_or(b.agent.clone(), |c| c.agent.clone())
        } else { b.agent.clone() };
        let harness = if agent == "pi" { "claude" } else { agent.as_str() };
        match kind {
            "start" => {
                let _ = self.prepare_bot(&b);
                (msg["agent"], msg["cwd"], msg["permissionMode"]) = (json!(harness), json!(b.folder), json!("bypassPermissions"));
                if !past || agent == b.agent { (msg["model"], msg["effort"]) = (json!(b.model), json!(b.effort)); }
                msg["resume"] = json!(self.bots.book.sid(id));
                if agent == "codex" {
                    // Codex's own form: an address and its headers, or a command.
                    let own: serde_json::Map<String, Value> = self.bot_servers(id).into_iter().map(|(name, s)| (name, if s["type"] == "http" {
                        json!({ "url": s["url"], "http_headers": s["headers"] }) } else { s })).collect();
                    if !own.is_empty() { msg["servers"] = Value::Object(own); }
                }
            }
            "restartSession" => {
                // The model picked under the chat is the bot's from now on.
                msg["agent"] = json!(harness);
                if !past {
                    if let Some(o) = self.bots.book.bot_mut(bot) {
                        if let Some(m) = msg.get("model") { o.model = blank(m.as_str().map(str::to_owned)); }
                        if let Some(e) = msg.get("effort") { o.effort = blank(e.as_str().map(str::to_owned)); }
                    }
                }
            }
            "loadTranscript" => {
                msg["agent"] = json!(harness);
                if let Some(sid) = self.bots.book.sid(id) { (msg["sessionId"], msg["cwd"]) = (json!(sid), json!(b.folder)); }
            }
            "prompt" => {
                msg["agent"] = json!(harness);
                // A new model or agent closed the bot's session, and an app that has the chat open does not know it.
                if !self.sessions.contains_key(id) { self.start_bot(id, &b.agent); }
                let _ = self.prepare_bot(&b);
                self.bots.said.remove(id);
                let text = str_of(msg, "text").unwrap_or("").to_owned();
                if part != Part::Own { return; }
                let job = self.bots.active.contains_key(id) && is_block(&text);
                let Some(o) = self.bots.book.bot_mut(bot) else { return };
                if !job && !text.trim().is_empty() { o.last = Some(Last { text: line(&text, 160), at: now_ms(), from: "you".into() }); }
                // A slash command must stay first; so must a block, for the panel.
                if !text.starts_with('/') && !o.notes.is_empty() {
                    let note = format!("<bot-note>{}</bot-note>", std::mem::take(&mut o.notes).join("\n"));
                    msg["text"] = json!(if job { format!("{text}\n{note}") } else { format!("{note}\n{text}") });
                }
            }
            _ => {}
        }
    }

    fn chat_running(&self, chat: &str) -> bool {
        self.sessions.get(chat).is_some_and(|s| s.running || s.in_turn || s.stopping.is_some())
            || self.codex.chats().iter().any(|(id, c)| id == chat && c["running"] == true)
    }

    /// Starts what waits, one turn a chat at a time; ends what stopped without a result.
    pub(super) fn pump_bots(&mut self) {
        let now = now_ms();
        let mut over = Vec::new();
        let running: HashMap<String, bool> = self.bots.active.keys().map(|c| (c.clone(), self.chat_running(c))).collect();
        for (chat, a) in &mut self.bots.active {
            if running[chat] { (a.seen, a.idle_at) = (true, 0); continue; }
            if a.idle_at == 0 { a.idle_at = now; }
            // The result comes right behind the end of a turn: a moment for it.
            if a.seen && now - a.idle_at > 4_000 { over.push((chat.clone(), "Stopped.")); }
            if !a.seen && now - a.since > START_MS { over.push((chat.clone(), "The agent did not start.")); }
        }
        for (chat, why) in over {
            if let Some(a) = self.bots.active.remove(&chat) { self.end_job(a.job, Err(why.into())); }
        }
        let mut i = 0;
        while i < self.bots.queue.len() {
            let chat = self.bots.queue[i].chat.clone();
            if self.bots.active.contains_key(&chat) || self.chat_running(&chat) { i += 1; continue; }
            let job = self.bots.queue.remove(i);
            self.start_job(job);
        }
    }

    fn start_job(&mut self, job: Job) {
        let Some(b) = self.bots.book.bot(&job.bot).cloned() else { return };
        let chat = job.chat.clone();
        self.bots.book.dirty = true;
        log!("bot {}: {} in {chat}", b.name, match &job.what { What::Routine { .. } => "a routine", What::Ask { .. } => "a bot's message", What::Answer => "a bot's answer", What::Room { .. } => "a group" });
        if let What::Routine { fresh: true, .. } = job.what {
            self.close_chat(&chat);
            if let Some(o) = self.bots.book.bot_mut(&job.bot) { o.sids.remove(&chat); }
        }
        let text = job.text.clone();
        self.bots.active.insert(chat.clone(), Active { job, since: now_ms(), seen: false, idle_at: 0 });
        self.start_bot(&chat, &b.agent);
        // As if an app had asked, only that none did: every app hears of it.
        let origin = self.origin.take();
        if let Some(s) = self.sessions.get_mut(&chat).filter(|s| s.title.is_none()) { s.title = Some(b.name.clone()); }
        self.from_client(json!({ "type": "prompt", "id": chat, "text": text, "images": [], "promptId": format!("bot-{}", bots::new_id()) }));
        self.origin = origin;
    }

    /// Codex starts a chat it has anew on every `start`; the others keep one that is up.
    fn start_bot(&mut self, chat: &str, agent: &str) {
        if agent == "codex" && self.codex.chats().iter().any(|(id, _)| id == chat) { return; }
        let origin = self.origin.take();
        self.from_client(json!({ "type": "start", "id": chat, "lazy": true }));
        self.origin = origin;
    }

    /// An agent's words, kept for its `result`.
    pub(super) fn bot_heard(&mut self, id: &str, data: &Value) {
        if !id.starts_with("bot-") || str_of(data, "type") != Some("assistant") || data.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) { return; }
        let text: String = data.pointer("/message/content").and_then(Value::as_array).into_iter().flatten().filter(|b| str_of(b, "type") == Some("text"))
            .filter_map(|b| str_of(b, "text")).collect::<Vec<_>>().join("\n\n");
        if !text.trim().is_empty() { self.bots.said.insert(id.to_owned(), text); }
    }

    /// A bot's turn ended. The push for it, or none: then nobody has to read it either.
    pub(super) fn bot_result(&mut self, id: &str, data: &Value) -> Option<crate::push::Note> {
        let mut note = done_note(id, data);
        let Some((bot, part)) = bots::parse(id) else { return Some(note) };
        let (bot, own) = (bot.to_owned(), part == Part::Own);
        let failed = data.get("is_error").and_then(Value::as_bool).unwrap_or(false);
        let result = str_of(data, "result").filter(|t| !t.trim().is_empty()).map(str::to_owned);
        let said = self.bots.said.remove(id);
        let text = if failed { result.or(said) } else { said.or(result) }.unwrap_or_default();
        let sid = self.sessions.get(id).and_then(|s| s.session_id.clone()).or_else(|| string_of(data, "session_id"));
        let u = data.get("usage").cloned().unwrap_or(Value::Null);
        let tokens = ["input_tokens", "cache_creation_input_tokens", "output_tokens"].iter().filter_map(|k| u.get(*k).and_then(Value::as_u64)).sum();
        let day = when::day(now_ms(), &self.bots.book.tz);
        let job = self.bots.active.remove(id).map(|a| a.job);
        let quiet = job.is_some() && !failed && (bots::is_quiet(&text) || text.trim().is_empty());
        let words = bots::spoken(&text);
        let b = self.bots.book.bot_mut(&bot)?;
        b.add_usage(day, tokens);
        let (name, muted) = (b.name.clone(), b.muted);
        let routine = matches!(job.as_ref().map(|j| &j.what), Some(What::Routine { .. }));
        if !quiet && (own || routine) && !words.is_empty() {
            b.last = Some(Last { text: line(&words, 160), at: now_ms(), from: if routine { "routine" } else { "bot" }.into() });
        }
        let in_room = matches!(part, Part::Room(_));
        // One bot's question to another is their own business.
        let between = matches!(job.as_ref().map(|j| &j.what), Some(What::Ask { .. }));
        if let Some(job) = job { self.end_job_in(job, if failed { Err(text.clone()) } else { Ok(text.clone()) }, sid); }
        let unread = !(quiet || in_room || between);
        if unread { self.bots.unmarked.remove(id); } else { self.bots.unmarked.insert(id.to_owned()); }
        if !unread || muted { return None; }
        note.title = name;
        if !words.is_empty() { note.body = if failed { format!("Stopped: {}", line(&words, 150)) } else { line(&words, 160) }; }
        Some(note)
    }

    fn end_job(&mut self, job: Job, out: Result<String, String>) { self.end_job_in(job, out, None) }

    /// What a turn said goes where its prompt came from.
    fn end_job_in(&mut self, job: Job, out: Result<String, String>, sid: Option<String>) {
        self.bots.book.dirty = true;
        let words = match &out { Ok(t) => bots::spoken(t), Err(e) => e.clone() };
        let quiet = out.as_ref().is_ok_and(|t| bots::is_quiet(t) || t.trim().is_empty());
        match job.what {
            What::Routine { routine, run, fresh } => {
                let bot = job.bot.clone();
                let mut told = None;
                if let Some(r) = self.bots.book.routine_mut(&bot, &routine) {
                    let (name, tz) = (r.name.clone(), r.tz.clone());
                    if let Some(x) = r.runs.iter_mut().find(|x| x.id == run) {
                        x.ended_at = Some(now_ms());
                        x.status = if out.is_err() { "failed" } else if quiet { "quiet" } else { "ok" }.into();
                        x.note = if quiet { String::new() } else { line(&words, 300) };
                        x.sid = sid;
                        if fresh && !quiet { told = Some(format!("Your routine \"{name}\" ran {} in a chat of its own and told the user: {}", when::words(x.at, &tz), line(&words, 600))); }
                    }
                }
                if let (Some(note), Some(b)) = (told, self.bots.book.bot_mut(&bot)) {
                    b.notes.push(note);
                    let extra = b.notes.len().saturating_sub(10);
                    b.notes.drain(..extra);
                }
                if out.is_err() { self.pause_failing(&bot, &routine); }
            }
            What::Ask { from, chat } => {
                // Its answer wakes the bot that asked; the answer to that wakes nobody.
                if quiet || self.bots.book.bot(&from).is_none() { return; }
                let name = self.bots.book.bot(&job.bot).map(|b| b.name.clone()).unwrap_or_default();
                let body = if out.is_err() { format!("(This bot could not answer: {words})") } else { words };
                let text = bots::block("from-bot", json!({ "id": job.bot, "name": name, "reply": true }), &body);
                self.bots.queue.push(Job { chat, bot: from, text, what: What::Answer, hops: job.hops + 1 });
            }
            What::Answer => {}
            What::Room { room } => self.room_said(&room, &job.bot, out.map(|_| words.clone()).map_err(|_| words), quiet),
        }
        self.pump_bots();
    }

    /// After every event that may have moved a chat: conversations get written down, what waits
    /// starts, the apps hear what changed.
    pub(super) fn after_bots(&mut self) {
        if !self.bots.active.is_empty() || !self.bots.queue.is_empty() { self.pump_bots(); }
        let mut held: Vec<(String, String)> = self.sessions.values().filter(|s| s.id.starts_with("bot-")).filter_map(|s| Some((s.id.clone(), s.session_id.clone()?))).collect();
        held.extend(self.codex_router.tabs().filter(|(_, id)| id.starts_with("bot-")).map(|(sid, id)| (id.clone(), sid.clone())));
        for (chat, sid) in held {
            let Some((bot, part)) = bots::parse(&chat) else { continue };
            if matches!(part, Part::Past(_)) || self.bots.book.sid(&chat).as_deref() == Some(sid.as_str()) { continue; }
            let Some(b) = self.bots.book.bot_mut(bot) else { continue };
            if part == Part::Own { b.sid = Some(sid); } else { b.sids.insert(chat, sid); }
        }
        if std::mem::take(&mut self.bots.book.dirty) {
            self.bots.book.save();
            let frame = self.bots_frame();
            self.send_all(frame);
        }
        if std::mem::take(&mut self.bots.book.board_dirty) {
            self.bots.book.save_board();
            let frame = self.bots.book.board();
            self.send_all(frame);
        }
    }

    pub(super) fn bot_event(&mut self, ev: BotEv) {
        match ev {
            BotEv::Looked { bot, routine, out } => self.looked(&bot, &routine, out),
            BotEv::Cloud(cloud, kept) => {
                if kept.is_some() { self.bots.book.cloud.take_alarm(*cloud); } else { self.bots.linking = false; self.bots.book.cloud.take_relay(*cloud); }
                self.bots.book.dirty = true;
                self.after_bots();
                if let Some(kept) = kept { let _ = kept.send(()); }
            }
        }
    }

    /// The computer stays up: a bot works, or something is due in a moment.
    pub(super) fn bots_need_me(&self) -> bool {
        !self.bots.active.is_empty() || !self.bots.queue.is_empty() || !self.bots.looking.is_empty() || self.bots.linking
            || self.next_due().is_some_and(|at| at < now_ms() + SOON_MS)
    }

    pub(super) fn next_due(&self) -> Option<u64> {
        self.bots.book.bots.iter().flat_map(|b| b.routines.iter()).filter(|r| r.on).filter_map(|r| r.next_at).min()
    }

    // ---- groups ------------------------------------------------------------------------------------------

    fn save_room(&mut self, v: &Value) -> Result<String, String> {
        let id = str_of(v, "id").unwrap_or("").to_owned();
        let mut members: Vec<String> = Vec::new();
        for m in v.get("bots").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            if self.bots.book.bot(m).is_some() && !members.iter().any(|o| o == m) { members.push(m.to_owned()); }
        }
        let old = self.bots.book.room(&id).cloned();
        if old.is_none() && !id.is_empty() { return Err("This group is gone.".into()); }
        if v.get("bots").is_some() || old.is_none() {
            if !(2..=bots::MAX_IN_ROOM).contains(&members.len()) { return Err(format!("A group has 2 to {} bots.", bots::MAX_IN_ROOM)); }
        }
        let mut r = old.clone().unwrap_or_else(|| Room { id: bots::new_id(), seen_at: now_ms(), ..Default::default() });
        if !members.is_empty() { r.bots = members; }
        if let Some(n) = str_of(v, "name") { r.name = line(n, 60); }
        if r.name.is_empty() { r.name = r.bots.iter().filter_map(|b| self.bots.book.bot(b)).map(|b| b.name.clone()).collect::<Vec<_>>().join(", "); }
        let id = r.id.clone();
        match self.bots.book.room_mut(&id) { Some(o) => *o = r, None => self.bots.book.rooms.push(r) }
        Ok(id)
    }

    fn remove_room(&mut self, id: &str) -> Result<Option<String>, String> {
        let r = self.bots.book.room(id).cloned().ok_or("This group is gone.")?;
        self.bots.queue.retain(|j| !matches!(&j.what, What::Room { room } if room == id));
        self.bots.book.rooms.retain(|o| o.id != id);
        for b in &r.bots {
            let chat = bots::room_chat(b, id);
            self.close_chat(&chat);
            if let Some(o) = self.bots.book.bot_mut(b) { o.sids.remove(&chat); }
        }
        self.bots.book.drop_room(id);
        self.bots.book.dirty = true;
        Ok(None)
    }

    fn room_members(&self, room: &Room) -> Vec<(String, String)> {
        room.bots.iter().filter_map(|b| self.bots.book.bot(b)).map(|b| (b.id.clone(), b.name.clone())).collect()
    }

    fn room_add(&mut self, id: &str, m: Said) {
        if let Some(r) = self.bots.book.room_mut(id) {
            r.messages.push(m.clone());
            let extra = r.messages.len().saturating_sub(1000);
            r.messages.drain(..extra);
        }
        self.bots.book.save_room(id);
        self.send_all(json!({ "type": "roomMessage", "roomId": id, "message": m }));
    }

    fn room_send(&mut self, id: &str, text: &str) -> Result<Option<String>, String> {
        let text = text.trim();
        if text.is_empty() { return Err("Write a message.".into()); }
        let r = self.bots.book.room(id).cloned().ok_or("This group is gone.")?;
        let members = self.room_members(&r);
        let mut who = bots::mentions(text, &members);
        if who.is_empty() {
            // Nobody named: the one who spoke last goes on, and hands over when it is another's.
            let last = r.messages.iter().rev().map(|m| &m.from).find(|f| r.bots.contains(f)).or(r.bots.first()).cloned();
            who.extend(last);
        }
        let m = self.bots.message("you", text.to_owned(), false);
        self.room_add(id, m);
        if let Some(r) = self.bots.book.room_mut(id) { (r.turns, r.seen_at) = (0, now_ms()); }
        for b in who { self.room_turn(id, &b); }
        self.pump_bots();
        Ok(None)
    }

    /// Puts a bot in line to answer in a group; it gets what was said since it last read there.
    fn room_turn(&mut self, id: &str, bot: &str) {
        let chat = bots::room_chat(bot, id);
        // One already in line reads it all when its turn comes.
        if self.bots.queue.iter().any(|j| j.chat == chat) { return; }
        let Some(r) = self.bots.book.room(id).cloned() else { return };
        let names: HashMap<String, String> = self.room_members(&r).into_iter().collect();
        let Some(me) = names.get(bot).cloned() else { return };
        let given = r.given.get(bot).copied().unwrap_or(0);
        let mut size = 0;
        let mut lines: Vec<String> = r.messages.iter().rev().filter(|m| m.id > given && m.from != bot).take(60)
            .map(|m| json!({ "from": if m.from == "you" { "the user" } else { names.get(&m.from).map(String::as_str).unwrap_or("a bot that left") }, "text": crate::util::clip(&m.text, 6000) }).to_string())
            .take_while(|l| { size += l.len(); size < 24_000 }).collect();
        lines.reverse();
        let last = r.messages.last().map_or(given, |m| m.id);
        if let Some(r) = self.bots.book.room_mut(id) { r.given.insert(bot.to_owned(), last); }
        let others: Vec<&str> = r.bots.iter().filter(|b| *b != bot).filter_map(|b| names.get(b).map(String::as_str)).collect();
        let text = bots::block("group", json!({ "id": id, "name": r.name }), &format!(
            "You are {me} in the group \"{}\" with the user and {}. What was said since you last read here, one message a line:\n{}\n\n\
             Your final message goes to the group: only what adds something, short, with no greeting and no name before it. \
             If another bot should answer or do something, write @Name and what you need from it: a named bot always gets a turn, so name one only for that. \
             If you have nothing to add, answer {QUIET}.", r.name, others.join(", "), lines.join("\n")));
        self.bots.queue.push(Job { chat, bot: bot.to_owned(), text, what: What::Room { room: id.to_owned() }, hops: 0 });
    }

    fn room_said(&mut self, id: &str, bot: &str, out: Result<String, String>, quiet: bool) {
        if quiet { return; }
        let failed = out.is_err();
        let text = out.unwrap_or_else(|e| e);
        // A Stop is the user's own doing.
        if failed && text == "Stopped." { return; }
        let m = self.bots.message(bot, text.clone(), failed);
        self.room_add(id, m);
        let Some(r) = self.bots.book.room_mut(id) else { return };
        r.turns += 1;
        let (turns, r) = (r.turns, r.clone());
        let b = self.bots.book.bot(bot).map(|b| (b.name.clone(), b.muted)).unwrap_or_default();
        if !failed && turns < MAX_ROOM_TURNS {
            for next in bots::mentions(&text, &self.room_members(&r)).into_iter().filter(|n| n != bot) { self.room_turn(id, &next); }
        }
        // One push when the talk is over, not one for each bot.
        let more = self.bots.queue.iter().any(|j| matches!(&j.what, What::Room { room } if room == id))
            || self.bots.active.values().any(|a| matches!(&a.job.what, What::Room { room } if room == id));
        if !more && !b.1 { self.notify(crate::push::Note { title: r.name.clone(), body: line(&format!("{}: {text}", b.0), 160), chat: format!("room-{id}") }); }
    }

    fn room_stop(&mut self, id: &str) {
        self.bots.queue.retain(|j| !matches!(&j.what, What::Room { room } if room == id));
        let chats: Vec<String> = self.bots.active.iter().filter(|(_, a)| matches!(&a.job.what, What::Room { room } if room == id)).map(|(c, _)| c.clone()).collect();
        for c in chats {
            let origin = self.origin.take();
            self.from_client(json!({ "type": "interrupt", "id": c }));
            self.origin = origin;
            if let Some(a) = self.bots.active.remove(&c) { self.end_job(a.job, Err("Stopped.".into())); }
        }
        self.bots.book.dirty = true;
    }

    // ---- `./bot` ---------------------------------------------------------------------------------------------

    /// A request on the relay socket that is a bot's own command, or a webhook's call.
    pub(super) fn bot_call(&mut self, req: &Value) -> Value {
        let bot = str_of(req, "bot").unwrap_or("").to_owned();
        let out = if str_of(req, "op") == Some("hook") {
            self.hooked(&bot, str_of(req, "routine").unwrap_or(""), str_of(req, "body").unwrap_or("")).map(|_| "ok".to_owned())
        } else {
            let args: Vec<String> = req.get("args").and_then(Value::as_array).into_iter().flatten().filter_map(|a| a.as_str().map(str::to_owned)).collect();
            // Whose chat this comes from: the answer to a `tell` goes there.
            self.bot_command(&bot, &args)
        };
        self.after_bots();
        match out { Ok(text) => json!({ "ok": true, "text": text }), Err(error) => json!({ "ok": false, "error": error }) }
    }

    fn say_routine(&self, r: &Routine) -> String {
        let state = if !r.on { "paused".to_owned() } else if let Some(at) = r.next_at { format!("next {}", when::words(at, &r.tz)) } else { "waits for a call".into() };
        let last = r.runs.first().map(|x| format!("; last run {} {}", when::words(x.at, &r.tz), x.status)).unwrap_or_default();
        format!("{}  {}: {}; {state}{last}", r.id, r.name, when::say(&r.trigger, &r.tz))
    }

    fn bot_command(&mut self, bot: &str, args: &[String]) -> Result<String, String> {
        let a = Args::read(args);
        let me = self.bots.book.bot(bot).cloned().ok_or("This bot is gone.")?;
        let tz = a.flag("tz").map(str::to_owned).unwrap_or_else(|| self.bots.book.tz.clone());
        match (a.word(0), a.word(1)) {
            ("routine" | "routines", "" | "list") => {
                if me.routines.is_empty() { return Ok("No routines yet.".into()); }
                Ok(me.routines.iter().map(|r| self.say_routine(r)).collect::<Vec<_>>().join("\n"))
            }
            ("routine" | "routines", what @ ("add" | "create" | "edit")) => {
                let mut v = json!({});
                if what == "edit" {
                    let id = me.routines.iter().find(|r| r.id == a.word(2) || r.name.eq_ignore_ascii_case(a.word(2))).ok_or("There is no routine with this id. See `./bot routine list`.")?.id.clone();
                    v["id"] = json!(id);
                }
                for k in ["name", "prompt"] { if let Some(t) = a.flag(k) { v[k] = json!(t); } }
                if let Some(t) = a.trigger(&tz)? { v["trigger"] = json!(t); }
                if a.flag("tz").is_some() { v["tz"] = json!(tz); }
                if a.flag("new-chat").is_some() { v["fresh"] = json!(true); }
                if a.flag("same-chat").is_some() { v["fresh"] = json!(false); }
                let id = self.save_routine(bot, &v)?;
                let r = self.bots.book.bot(bot).and_then(|b| b.routines.iter().find(|r| r.id == id)).cloned().ok_or("It was not saved.")?;
                let mut said = self.say_routine(&r);
                if r.trigger == Trigger::Webhook {
                    let (url, state) = self.bots.book.cloud.hook(bot, &id);
                    said.push_str(&match (url, state) {
                        (Some(u), _) => format!("\nIts address, a secret: {u}\nIt takes a POST with any body."),
                        (_, "making") => format!("\nIts address is being made; `./bot routine show {id}` prints it in about two minutes."),
                        _ => format!("\nNo address yet: {}", self.bots.book.cloud.why()),
                    });
                }
                Ok(said)
            }
            ("routine" | "routines", what @ ("pause" | "resume" | "remove" | "delete" | "run" | "show" | "runs")) => {
                let r = me.routines.iter().find(|r| r.id == a.word(2) || r.name.eq_ignore_ascii_case(a.word(2))).cloned().ok_or("There is no routine with this id. See `./bot routine list`.")?;
                match what {
                    "pause" | "resume" => { self.save_routine(bot, &json!({ "id": r.id, "on": what == "resume" }))?; Ok(format!("{} is {}.", r.name, if what == "resume" { "on" } else { "paused" })) }
                    "remove" | "delete" => { self.remove_routine(bot, &r.id)?; Ok(format!("Removed {}.", r.name)) }
                    "run" => { self.run_routine(bot, &r.id, "asked", "")?; Ok(format!("{} runs as soon as this turn ends.", r.name)) }
                    "show" => {
                        let url = if r.trigger == Trigger::Webhook { self.bots.book.cloud.hook(bot, &r.id).0.map(|u| format!("\nIts address, a secret: {u}")).unwrap_or_else(|| format!("\nNo address yet: {}", self.bots.book.cloud.why())) } else { String::new() };
                        Ok(format!("{}{url}\n\n{}", self.say_routine(&r), r.prompt))
                    }
                    _ => Ok(r.runs.iter().map(|x| format!("{}  {}  {}", when::words(x.at, &r.tz), x.status, x.note)).collect::<Vec<_>>().join("\n")),
                }
            }
            ("list" | "bots", _) => Ok(self.bots.book.bots.iter().map(|b| {
                let busy = if self.chat_running(&bots::own_chat(&b.id)) { "; works now" } else { "" };
                format!("{}{} ({}){busy}", b.name, if b.id == bot { ", you" } else { "" }, b.agent)
            }).collect::<Vec<_>>().join("\n")),
            ("tell" | "ask", _) => {
                let to = self.bots.book.named(a.word(1)).cloned().ok_or_else(|| format!("There is no bot called \"{}\". See `./bot list`.", a.word(1)))?;
                let text = a.words[2.min(a.words.len())..].join(" ");
                self.tell(&me, &to, text.trim())?;
                Ok(format!("Sent. End your turn: {}'s answer comes to you as a message.", to.name))
            }
            ("create", _) => {
                let mut v = json!({ "name": a.flag("name").unwrap_or(a.word(1)), "job": a.flag("job").unwrap_or(""), "agent": a.flag("agent").unwrap_or(&me.agent), "look": look(self.bots.book.bots.len()) });
                if let Some(m) = a.flag("model") { v["model"] = json!(m); } else if v["agent"] == json!(me.agent) { v["model"] = json!(me.model); }
                let id = self.save_bot(&v)?;
                let b = self.bots.book.bot(&id).ok_or("It was not made.")?;
                Ok(format!("Made {}, on {}. Its home is {}. Give it work with `./bot tell '{}' '…'`.", b.name, b.agent, b.folder, b.name))
            }
            ("notify", _) => {
                let text = a.words[1..].join(" ");
                if text.trim().is_empty() { return Err("Write what to say: ./bot notify '…'.".into()); }
                if me.muted { return Ok("The user has muted your notifications; it was not sent.".into()); }
                if !self.push.any() { return Ok("The user has no device with notifications on; it was not sent. Put it in your final message.".into()); }
                self.notify(crate::push::Note { title: me.name.clone(), body: line(&text, 160), chat: bots::own_chat(bot) });
                Ok("Sent.".into())
            }
            ("task" | "tasks", "add") => {
                let text = a.words[2..].join(" ");
                self.save_task(&json!({ "text": text, "bot": bot }))?;
                Ok("It is on the board, in To do.".into())
            }
            ("task" | "tasks", _) => Ok(if self.bots.book.tasks.is_empty() { "The board's To do is empty.".into() } else { self.bots.book.tasks.iter().map(|t| format!("- {}", line(&t.text, 200))).collect::<Vec<_>>().join("\n") }),
            ("rename", _) => { let name = a.words[1..].join(" "); self.save_bot(&json!({ "id": bot, "name": name }))?; Ok(format!("You are {name} now.")) }
            _ => Ok(HELP.into()),
        }
    }

    fn tell(&mut self, me: &Bot, to: &Bot, text: &str) -> Result<(), String> {
        if text.is_empty() { return Err("Write the message: ./bot tell '<name>' '<message>'.".into()); }
        if me.id == to.id { return Err("That is you.".into()); }
        let now = now_ms();
        self.bots.talk.retain(|at| now - at < TALK_MS);
        // The chat of this bot's that works now is the one that asks.
        let turn = self.bots.active.values().filter(|x| x.job.bot == me.id).max_by_key(|x| x.since);
        let hops = turn.map_or(0, |x| x.job.hops);
        if hops >= MAX_HOPS { return Err("This has gone back and forth enough. Finish with what you have and tell the user.".into()); }
        if self.bots.talk.len() >= MAX_TALK { return Err("The bots have sent each other too many messages in the last ten minutes. Finish with what you have.".into()); }
        if self.bots.queue.iter().any(|j| j.bot == to.id && matches!(&j.what, What::Ask { from, .. } if *from == me.id)) { return Err(format!("{} has not read your last message yet. Wait for its answer.", to.name)); }
        let chat = turn.map(|x| x.job.chat.clone()).filter(|c| !matches!(bots::parse(c), Some((_, Part::Room(_))))).unwrap_or_else(|| bots::own_chat(&me.id));
        self.bots.talk.push_back(now);
        let block = bots::block("from-bot", json!({ "id": me.id, "name": me.name, "reply": false }), text);
        self.bots.queue.push(Job { chat: bots::own_chat(&to.id), bot: to.id.clone(), text: block, what: What::Ask { from: me.id.clone(), chat }, hops: hops + 1 });
        Ok(())
    }

    // ---- the cloud's part ------------------------------------------------------------------------------------

    /// An address for webhooks, made once for all routines.
    fn want_hook(&mut self) {
        if self.bots.linking || self.bots.book.cloud.has_relay(str_of(&self.config(), "sandboxId").unwrap_or("")) { return; }
        self.bots.linking = true;
        self.bots.book.cloud.making();
        self.bots.book.dirty = true;
        let (cfg, tx, cloud) = (self.config(), self.tx.clone(), self.bots.book.cloud.clone());
        let state = self.opts.state.clone();
        tokio::spawn(async move { let _ = tx.send(Ev::Bots(BotEv::Cloud(Box::new(bots::cloud::link(cloud, &cfg, &state).await), None))); });
    }
}

fn is_block(text: &str) -> bool { ["<routine>", "<from-bot>", "<group>"].iter().any(|t| text.starts_with(t)) }

/// A look for a bot made by another bot.
fn look(n: usize) -> Value {
    const COLORS: [&str; 8] = ["#10b981", "#3b82f6", "#f59e0b", "#8b5cf6", "#ef4444", "#06b6d4", "#ec4899", "#84cc16"];
    json!({ "color": COLORS[n % COLORS.len()], "shape": "lizard" })
}

const HELP: &str = "\
./bot routine add --name '…' --prompt '…' <when> [--new-chat] [--tz Europe/Sofia]
    when: --daily 09:00 [--days mon-fri] | --every 2h | --cron '0 9 * * 1' | --once '2027-01-31 15:00' | --once 'in 20m'
          --watch 'https://…' [--every 30m] | --watch-command '…' [--every 10m] | --webhook
    --new-chat: each run in a new chat of its own, for work that needs nothing of this one
./bot routine list | show <id> | runs <id> | run <id> | pause <id> | resume <id> | remove <id>
./bot routine edit <id> [--name '…'] [--prompt '…'] [<when>] [--new-chat | --same-chat]
./bot list                              the user's bots
./bot tell '<name>' '<message>'         its answer comes to you as a message
./bot create --name '…' --job '…' [--agent claude|codex|gemini|grok] [--model …]
./bot notify '…'                        a notification on the user's devices
./bot task add '…' | task list          cards in To do on the user's board
./bot rename '…'";

/// A page's words, or what a command prints.
async fn watch(url: Option<String>, command: Option<String>, folder: &str) -> Result<String, String> {
    let page = url.is_some();
    let mut cmd = match (url, command) {
        (Some(u), _) => { let mut c = Command::new("curl"); c.args(["-fsSL", "-m", "40", "--max-filesize", "5000000", "-A", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36", "--", &u]); c }
        (_, Some(c)) => { let mut s = Command::new("bash"); s.args(["-c", &c]); s }
        _ => return Err("There is nothing to watch.".into()),
    };
    crate::briefing::apply_env(&mut cmd);
    cmd.current_dir(if std::path::Path::new(folder).is_dir() { folder } else { "/" }).stdin(Stdio::null()).kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(60), cmd.output()).await.map_err(|_| "No answer within a minute.".to_owned())?.map_err(|e| e.to_string())?;
    if !out.status.success() {
        let why = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(if why.is_empty() { format!("It ended with code {}.", out.status.code().unwrap_or(-1)) } else { why });
    }
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    Ok(crate::util::clip(&if page { page_words(&text) } else { text.trim().to_owned() }, 200_000))
}

/// The words of a page, a line each: scripts, styles and tags change with every load.
fn page_words(html: &str) -> String {
    let mut out = String::new();
    let mut rest = html;
    while let Some(at) = rest.find('<') {
        out.push_str(&rest[..at]);
        let tag = &rest[at..];
        let name: String = tag[1..].chars().take_while(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase();
        if tag.starts_with("<!--") { rest = tag.find("-->").map_or("", |e| &tag[e + 3..]); continue; }
        if ["script", "style", "noscript", "svg", "template"].contains(&name.as_str()) {
            let low = tag.to_ascii_lowercase();
            rest = low.find(&format!("</{name}")).and_then(|e| low[e..].find('>').map(|g| &tag[e + g + 1..])).unwrap_or("");
            continue;
        }
        if !["a", "b", "i", "em", "strong", "span", "code", "small", "sup", "sub", "u"].contains(&name.as_str()) && !tag.starts_with("</a") && !tag.starts_with("</span") && !tag.starts_with("</b>") && !tag.starts_with("</strong") { out.push('\n'); }
        rest = tag.find('>').map_or("", |e| &tag[e + 1..]);
    }
    out.push_str(rest);
    for (a, b) in [("&nbsp;", " "), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&amp;", "&")] { out = out.replace(a, b); }
    out.lines().map(|l| l.split_whitespace().collect::<Vec<_>>().join(" ")).filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n")
}

/// The lines that came and went.
fn changes(old: &str, new: &str) -> String {
    let (was, is): (std::collections::HashSet<&str>, std::collections::HashSet<&str>) = (old.lines().collect(), new.lines().collect());
    let mut out: Vec<String> = new.lines().filter(|l| !was.contains(l)).map(|l| format!("+ {l}")).collect();
    out.extend(old.lines().filter(|l| !is.contains(l)).map(|l| format!("- {l}")));
    if out.is_empty() { out.push("(The same lines in another order.)".into()); }
    crate::util::clip(&out.join("\n"), 12_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flags_and_words() {
        let a = |s: &[&str]| Args::read(&s.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        let r = a(&["routine", "add", "--name", "Morning", "--daily=09:00", "--days", "mon-fri", "--new-chat"]);
        assert_eq!((r.word(0), r.word(1), r.word(9), r.flag("new-chat")), ("routine", "add", "", Some("yes")));
        assert_eq!(r.trigger("UTC"), Ok(Some(Trigger::Daily { at: "09:00".into(), days: vec![1, 2, 3, 4, 5] })));
        assert_eq!(a(&["--watch", "https://a.b", "--every", "10m"]).trigger("UTC"), Ok(Some(Trigger::Watch { url: Some("https://a.b".into()), command: None, minutes: 10 })));
        assert_eq!(a(&["--webhook"]).trigger("UTC"), Ok(Some(Trigger::Webhook)));
        assert_eq!(a(&["x"]).trigger("UTC"), Ok(None));
        assert!(a(&["--every", "2h", "--daily", "09:00"]).trigger("UTC").is_err());
        assert!(a(&["--every", "soon"]).trigger("UTC").is_err());
    }

    #[test]
    fn a_page_is_its_words() {
        let page = "<html><head><style>a{}</style><script>var t=1<2;</script></head><body><!-- 5 --><h1>New &amp; old</h1><p>One <b>two</b>\n three</p></body></html>";
        assert_eq!(page_words(page), "New & old\nOne two\nthree");
        assert_eq!(changes("a\nb", "a\nc"), "+ c\n- b");
    }
}

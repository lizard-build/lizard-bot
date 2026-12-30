//! Claude's background shells (`run_in_background` Bash tasks) in the panel's task list: are
//! they alive, which port a dev server listens on, and a kill that takes one shell's whole
//! process tree and nothing else.
//!
//!   probeShells {id, tasks: [{taskId, command?, outputFile?, port?}]} → shellsAlive {id, alive}
//!   probeShellPort {id, taskId, command}                              → shellPort {id, taskId, port}
//!   taskNews {id, sessionId, tasks: [{taskId, command?, open?}]}      → taskNews {id, now, cores, tasks: {taskId: …}}
//!   killShell {id, taskId, shellId?, command?, outputFile?, port?}    → shellKilled {id, taskId, shellId, ok, error}
//!
//! Port of claude-host.mjs (enumClaudeTree, resolveShellPids, killShell, probeShellPort,
//! probeShells). The process table, open files and listening sockets come from /proc, so the
//! sandbox needs neither ps nor lsof.

#![allow(dead_code)]

use crate::bash::truthy;
use crate::util::now_ms;
use serde_json::{json, Map, Value};
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

/// Background tasks probed per request, like Node.
const MAX_TASKS: usize = 32;
/// Leading characters of a command's fingerprint that must match.
const NEEDLE: usize = 48;
/// Time a killed shell gets to exit on SIGTERM before SIGKILL.
const GRACE: Duration = Duration::from_millis(700);
/// How long a killed claude's pid stays protected.
const RECENT_MS: u64 = 30_000;

/// What the daemon knows about its claude processes. These pids, init and this host are never
/// signalled, and no walk up the tree passes them.
#[derive(Clone, Debug, Default)]
pub struct Scope {
    /// This chat's live claude.
    pub own: Option<u32>,
    /// Every other chat's live claude.
    pub others: Vec<u32>,
    /// Claude pids killed in the last 30 s (see `RecentPids`).
    pub recent: Vec<u32>,
}

/// Claude pids killed moments ago. A killShell racing an interrupt can see the old claude gone
/// from the sessions but still in the process table; without this the walk up from a shell
/// would pass through it and take the chat's other shells along.
#[derive(Default)]
pub struct RecentPids(Vec<(u32, u64)>);

impl RecentPids {
    pub fn add(&mut self, pid: u32) {
        self.0.push((pid, now_ms()));
    }

    pub fn list(&mut self) -> Vec<u32> {
        let now = now_ms();
        self.0.retain(|(_, at)| now.saturating_sub(*at) < RECENT_MS);
        self.0.iter().map(|(pid, _)| *pid).collect()
    }
}

// ---- requests --------------------------------------------------------------------------

/// `probeShells`: which of these tasks still have a process.
pub async fn probe_shells(id: &str, msg: &Value, scope: Scope) -> Value {
    let tasks: Vec<(String, Lookup)> = msg.get("tasks").and_then(Value::as_array).into_iter().flatten()
        .filter(|t| truthy(t) && t.get("taskId").is_some_and(truthy))
        .take(MAX_TASKS)
        .map(|t| (key_of(&t["taskId"]), Lookup::of(t)))
        .collect();
    let alive = if tasks.is_empty() {
        Map::new()
    } else {
        blocking(move || {
            // Can't tell: report nothing, never "all dead".
            let Ok(table) = Table::read() else { return Map::new() };
            let tree = Tree::new(&table, &scope);
            tasks.into_iter().map(|(task, l)| (task, json!(!tree.resolve(&l).is_empty()))).collect()
        })
        .await
        .unwrap_or_default()
    };
    json!({ "type": "shellsAlive", "id": id, "alive": alive })
}

/// `probeShellPort`: the lowest TCP port a shell's tree listens on, so the panel can show a
/// `localhost:PORT` link the model never printed.
pub async fn probe_shell_port(id: &str, msg: &Value, scope: Scope) -> Value {
    let needle = needle(msg.get("command").and_then(Value::as_str).unwrap_or(""));
    let port = if needle.is_empty() {
        None
    } else {
        blocking(move || {
            let table = Table::read().ok()?;
            let tree = Tree::new(&table, &scope);
            // This chat's process first, then anywhere (a server orphaned by an interrupt).
            // Read-only, so the wider search is safe.
            let mut found = tree.matching(tree.desc.iter().copied(), &needle);
            if found.is_empty() {
                found = tree.matching(table.cmd.keys().copied(), &needle);
            }
            let mut pids: HashSet<u32> = HashSet::new();
            for pid in found {
                pids.insert(pid);
                pids.extend(table.subtree(pid));
            }
            let fds = Fds::read(pids.iter().copied());
            let listening = listening_sockets();
            fds.links.iter()
                .filter_map(|(link, _)| socket_inode(link).and_then(|i| listening.get(&i).copied()))
                .min()
        })
        .await
        .flatten()
    };
    json!({ "type": "shellPort", "id": id, "taskId": or_null(msg.get("taskId")), "port": port })
}

/// `taskNews`: what each command printed last and when, and, while it runs, the CPU time its
/// processes have used so far (the app works out the share from two answers), their memory and
/// the port one of them listens on. The whole end of the output only for one that is open in the app.
pub async fn task_news(id: &str, msg: &Value, session: &str, scope: Scope) -> Value {
    let tasks: Vec<(String, String, bool)> = msg.get("tasks").and_then(Value::as_array).into_iter().flatten()
        .filter_map(|t| Some((t.get("taskId")?.as_str()?.to_owned(), t.get("command").and_then(Value::as_str).unwrap_or("").to_owned(), t["open"] == true)))
        .take(MAX_TASKS)
        .collect();
    let session = session.to_owned();
    let news = blocking(move || {
        let table = scope.own.and_then(|own| Table::under(own).ok());
        let tree = table.as_ref().map(|t| Tree::new(t, &scope));
        // Only this chat's processes: a command of a claude that is gone has ended.
        let fds = tree.as_ref().map(|t| Fds::read(t.desc.iter().copied()));
        let listening = if fds.is_some() { listening_sockets() } else { HashMap::new() };
        let outputs = crate::jobs::outputs(&session);
        tasks.into_iter().map(|(task, command, open)| {
            let mut news = json!({});
            let file = outputs.as_deref().and_then(|dir| crate::jobs::output_file(dir, &task));
            if let Some((lines, more, at)) = file.as_deref().and_then(crate::jobs::tail) {
                news["last"] = json!(lines.iter().rev().find(|l| !l.trim().is_empty()));
                news["at"] = json!(at);
                if open { news["lines"] = json!(lines); news["more"] = json!(more); }
            }
            if let (Some(tree), Some(fds)) = (&tree, &fds) {
                let mut pids = file.map(|f| tree.collect(&fds.holding_file(&f.to_string_lossy()))).unwrap_or_default();
                let needle = needle(&command);
                if pids.is_empty() && !needle.is_empty() { pids = tree.collect(&tree.matching(tree.desc.iter().copied(), &needle)); }
                if !pids.is_empty() {
                    news["cpuMs"] = json!(pids.iter().filter_map(|p| cpu_ms(*p)).sum::<u64>());
                    news["memory"] = json!(pids.iter().filter_map(|p| memory(*p)).sum::<u64>());
                    news["port"] = json!(fds.links.iter().filter(|(_, held)| held.iter().any(|p| pids.contains(p)))
                        .filter_map(|(link, _)| socket_inode(link).and_then(|i| listening.get(&i).copied())).min());
                }
            }
            (task, news)
        }).collect::<Map<_, _>>()
    })
    .await
    .unwrap_or_default();
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    json!({ "type": "taskNews", "id": id, "now": now_ms(), "cores": cores, "tasks": news })
}

/// `killShell`: SIGTERM one background shell's whole tree, SIGKILL what is left after 700 ms.
/// Never claude, this host, or another chat's shells.
pub async fn kill_shell(id: &str, msg: &Value, scope: Scope) -> Value {
    let lookup = Lookup::of(msg);
    let found = blocking(move || {
        let table = Table::read().map_err(|e| e.to_string())?;
        Ok::<_, String>(Tree::new(&table, &scope).resolve(&lookup))
    })
    .await
    .unwrap_or_else(|| Err("process scan failed".into()));
    let (ok, error) = match found {
        Err(e) => (false, Some(e)),
        Ok(pids) if pids.is_empty() => (false, Some("shell not found".to_owned())),
        Ok(pids) => {
            for &pid in &pids {
                signal(pid, libc::SIGTERM);
            }
            tokio::spawn(async move {
                tokio::time::sleep(GRACE).await;
                for pid in pids {
                    signal(pid, libc::SIGKILL);
                }
            });
            (true, None)
        }
    };
    json!({ "type": "shellKilled", "id": id, "taskId": or_null(msg.get("taskId")), "shellId": or_null(msg.get("shellId")),
            "ok": ok, "error": error })
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tokio::task::spawn_blocking(f).await.ok()
}

fn signal(pid: u32, sig: i32) {
    // 0 and -1 would mean a whole group or every process; never init or this host either.
    if pid <= 1 || pid > i32::MAX as u32 || pid == std::process::id() {
        return;
    }
    // SAFETY: a plain kill(2); a pid that is gone gives ESRCH.
    unsafe {
        libc::kill(pid as i32, sig);
    }
}

/// `x || null` from the Node frames.
fn or_null(v: Option<&Value>) -> Value {
    v.filter(|v| truthy(v)).cloned().unwrap_or(Value::Null)
}

/// A JavaScript object key.
fn key_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

// ---- fingerprints ------------------------------------------------------------------------

/// Quote-insensitive fingerprint of a shell command. Claude runs Bash commands through a
/// wrapper (`bash -c source <snapshot> && eval '<cmd>' …`) that re-escapes embedded quotes
/// (' becomes '"'"'), and ps on a Mac prints control characters as \012-style escapes; so
/// octal escapes become spaces, quotes and backslashes go, and whitespace runs become one space,
/// on both sides of the comparison.
pub fn fingerprint(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut space = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let octal = c == '\\'
            && chars.get(i + 1) == Some(&'0')
            && chars.get(i + 2).is_some_and(|d| ('0'..='7').contains(d))
            && chars.get(i + 3).is_some_and(|d| ('0'..='7').contains(d));
        if octal {
            space = true;
            i += 4;
            continue;
        }
        i += 1;
        if matches!(c, '"' | '\'' | '\\') {
            continue;
        }
        if c.is_whitespace() {
            space = true;
            continue;
        }
        if space && !out.is_empty() {
            out.push(' ');
        }
        space = false;
        out.push(c);
    }
    out
}

/// The part of a command's fingerprint that must appear in the process's.
pub fn needle(command: &str) -> String {
    fingerprint(command).chars().take(NEEDLE).collect()
}

/// Every shell claude spawns sources its snapshot from here, and the path stays in an orphan's
/// argv after claude is gone: the only safe anchor for a search of the whole table.
fn has_marker(cmd: &str) -> bool {
    cmd.replace('\\', "/").contains(".claude/shell-snapshots/")
}

/// A claude process, ours or not. Walks up the tree stop below one, so a lookalike shell under
/// a claude this host does not know (one in a terminal) never resolves to that terminal's tree.
fn looks_like_claude(cmd: &str) -> bool {
    let argv0 = cmd.split(' ').next().unwrap_or("");
    argv0.rsplit('/').next() == Some("claude") || cmd.contains("@anthropic-ai/claude-code/cli")
}

// ---- the process table -------------------------------------------------------------------

/// The whole process table: parents, command lines, children.
pub struct Table {
    parent: HashMap<u32, u32>,
    cmd: HashMap<u32, String>,
    kids: HashMap<u32, Vec<u32>>,
}

impl Table {
    pub fn from_rows(rows: impl IntoIterator<Item = (u32, u32, String)>) -> Table {
        let mut t = Table { parent: HashMap::new(), cmd: HashMap::new(), kids: HashMap::new() };
        for (pid, ppid, cmd) in rows {
            t.parent.insert(pid, ppid);
            t.cmd.insert(pid, cmd);
            t.kids.entry(ppid).or_default().push(pid);
        }
        t
    }

    /// From /proc: the exact argv (NULs as spaces), never clipped to a terminal width.
    pub fn read() -> std::io::Result<Table> {
        let mut rows = Vec::new();
        for entry in std::fs::read_dir("/proc")?.flatten() {
            let Some(pid) = entry.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else { continue };
            // A process can exit between the listing and these reads.
            let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { continue };
            let Some(ppid) = parse_ppid(&stat) else { continue };
            let cmd = std::fs::read(format!("/proc/{pid}/cmdline")).map(|b| argv_line(&b)).unwrap_or_default();
            rows.push((pid, ppid, cmd));
        }
        Ok(Table::from_rows(rows))
    }

    /// Only `root` and what runs under it: asked every two seconds, and a machine can run thousands
    /// of processes. A kernel that does not list a thread's children has the whole table read.
    fn under(root: u32) -> std::io::Result<Table> {
        let cmd = |pid: u32| std::fs::read(format!("/proc/{pid}/cmdline")).map(|b| argv_line(&b)).unwrap_or_default();
        let (mut rows, mut stack) = (vec![(root, 0, cmd(root))], vec![root]);
        if !std::path::Path::new(&format!("/proc/{root}/task/{root}/children")).exists() { return Table::read(); }
        while let Some(pid) = stack.pop() {
            for thread in std::fs::read_dir(format!("/proc/{pid}/task")).into_iter().flatten().flatten() {
                let kids = std::fs::read_to_string(thread.path().join("children")).unwrap_or_default();
                for kid in kids.split_whitespace().filter_map(|k| k.parse().ok()) {
                    rows.push((kid, pid, cmd(kid)));
                    stack.push(kid);
                }
            }
        }
        Ok(Table::from_rows(rows))
    }

    /// Every descendant of `root`, without it.
    pub fn subtree(&self, root: u32) -> Vec<u32> {
        let (mut acc, mut seen, mut stack) = (Vec::new(), HashSet::new(), vec![root]);
        while let Some(pid) = stack.pop() {
            for &c in self.kids.get(&pid).map(Vec::as_slice).unwrap_or_default() {
                if seen.insert(c) {
                    acc.push(c);
                    stack.push(c);
                }
            }
        }
        acc
    }
}

/// The parent from /proc/<pid>/stat; the name in parentheses may hold spaces and parentheses.
fn parse_ppid(stat: &str) -> Option<u32> {
    let (_, rest) = stat.rsplit_once(')')?;
    rest.split_whitespace().nth(1)?.parse().ok()
}

/// The CPU time of a process and of its children that have ended: over a whole tree it only grows.
fn cpu_ms(pid: u32) -> Option<u64> {
    // SAFETY: a plain sysconf(3).
    let hz = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) }).ok().filter(|hz| *hz > 0)?;
    parse_ticks(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?).map(|t| t * 1000 / hz)
}

/// utime, stime, cutime and cstime: fields 14 to 17, the name being the second.
fn parse_ticks(stat: &str) -> Option<u64> {
    let (_, rest) = stat.rsplit_once(')')?;
    let f: Vec<u64> = rest.split_whitespace().skip(11).take(4).filter_map(|v| v.parse().ok()).collect();
    (f.len() == 4).then(|| f.iter().sum())
}

/// A process's part of the memory, in bytes: what several share counts once over all of them.
fn memory(pid: u32) -> Option<u64> {
    let kb = |text: String, key: &str| text.lines().find_map(|l| l.strip_prefix(key)?.split_whitespace().next()?.parse::<u64>().ok());
    std::fs::read_to_string(format!("/proc/{pid}/smaps_rollup")).ok().and_then(|t| kb(t, "Pss:"))
        .or_else(|| std::fs::read_to_string(format!("/proc/{pid}/status")).ok().and_then(|t| kb(t, "VmRSS:")))
        .map(|kb| kb * 1024)
}

fn argv_line(raw: &[u8]) -> String {
    let raw = raw.strip_suffix(&[0]).unwrap_or(raw);
    String::from_utf8_lossy(raw).replace('\0', " ")
}

/// The table seen from one chat: what is under its claude, what is under other chats', and the
/// pids never to signal.
struct Tree<'a> {
    table: &'a Table,
    desc: HashSet<u32>,
    other_desc: HashSet<u32>,
    protected: HashSet<u32>,
}

impl<'a> Tree<'a> {
    fn new(table: &'a Table, scope: &Scope) -> Tree<'a> {
        let mut protected: HashSet<u32> = [1, std::process::id()].into();
        protected.extend(scope.own);
        protected.extend(&scope.others);
        protected.extend(&scope.recent);
        let desc = scope.own.map(|p| table.subtree(p).into_iter().collect()).unwrap_or_default();
        let other_desc = scope.others.iter().filter(|p| Some(**p) != scope.own).flat_map(|p| table.subtree(*p)).collect();
        Tree { table, desc, other_desc, protected }
    }

    fn cmd(&self, pid: u32) -> &str {
        self.table.cmd.get(&pid).map(String::as_str).unwrap_or("")
    }

    fn matching(&self, pids: impl Iterator<Item = u32>, needle: &str) -> Vec<u32> {
        pids.filter(|p| fingerprint(self.cmd(*p)).contains(needle)).collect()
    }

    /// The highest ancestor that is not protected: the shell's own root, whether still under
    /// claude or orphaned to init.
    fn shell_root(&self, pid: u32) -> u32 {
        let mut cur = pid;
        while let Some(&par) = self.table.parent.get(&cur) {
            if self.protected.contains(&par) || looks_like_claude(self.cmd(par)) || !self.table.parent.contains_key(&par) {
                break;
            }
            cur = par;
        }
        cur
    }

    /// Roots of the targets, then their whole trees. A tree that reaches a protected pid is
    /// skipped: the walk went above a claude or host boundary, and signalling it would take
    /// innocent processes along.
    fn collect(&self, targets: &[u32]) -> Vec<u32> {
        let roots: HashSet<u32> = targets.iter().copied()
            .filter(|p| *p != 0 && !self.protected.contains(p))
            .map(|p| self.shell_root(p))
            .filter(|p| !self.protected.contains(p))
            .collect();
        let mut all: Vec<u32> = Vec::new();
        for r in roots {
            let fam: Vec<u32> = std::iter::once(r).chain(self.table.subtree(r)).collect();
            if fam.iter().any(|p| self.protected.contains(p)) {
                continue;
            }
            for p in fam {
                if !all.contains(&p) {
                    all.push(p);
                }
            }
        }
        all
    }

    /// The shell's full set of pids, by the output file it writes, its command, or the port it
    /// listens on. Never includes a protected pid.
    fn resolve(&self, l: &Lookup) -> Vec<u32> {
        // Open files and sockets are read once, and only when a lookup needs them.
        let cell = OnceCell::new();
        let fds = || cell.get_or_init(|| Fds::read(self.table.cmd.keys().copied()));
        // The output file survives any re-quoting and re-parenting: the shell and everything
        // that inherited its stdout keep it open.
        if let Some(file) = &l.output_file {
            let found = self.collect(&fds().holding_file(file));
            if !found.is_empty() {
                return found;
            }
        }
        let needle = needle(&l.command);
        if !needle.is_empty() {
            // In this chat: only its claude's descendants, so a stray match elsewhere is safe.
            let mut hits = self.matching(self.desc.iter().copied(), &needle);
            // Orphaned (claude interrupted, chat reopened): the whole table, but only true
            // orphans, under no live chat's claude, that carry claude's snapshot marker.
            if hits.is_empty() {
                hits = self.table.cmd.keys().copied()
                    .filter(|p| !self.desc.contains(p) && !self.other_desc.contains(p) && has_marker(self.cmd(*p)))
                    .filter(|p| fingerprint(self.cmd(*p)).contains(&needle))
                    .collect();
            }
            if !hits.is_empty() {
                return self.collect(&hits);
            }
        }
        // Whatever listens on the port: works for a server no longer under this claude.
        match l.port {
            Some(port) => self.collect(&fds().listening_on(port)),
            None => Vec::new(),
        }
    }
}

/// The handles a panel task gives for its shell.
struct Lookup {
    command: String,
    output_file: Option<String>,
    port: Option<u16>,
}

impl Lookup {
    fn of(v: &Value) -> Lookup {
        let port = match v.get("port") {
            Some(Value::Number(n)) => n.as_u64().and_then(|p| u16::try_from(p).ok()),
            Some(Value::String(s)) => s.trim().parse().ok(),
            _ => None,
        };
        Lookup {
            command: v.get("command").and_then(Value::as_str).unwrap_or("").to_owned(),
            output_file: v.get("outputFile").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from),
            port: port.filter(|p| *p != 0),
        }
    }
}

// ---- open files and sockets --------------------------------------------------------------

/// Open files of a set of processes: link target ("/tmp/x.output", "socket:[123]") to pids.
struct Fds {
    links: HashMap<String, Vec<u32>>,
}

impl Fds {
    fn read(pids: impl Iterator<Item = u32>) -> Fds {
        let mut links: HashMap<String, Vec<u32>> = HashMap::new();
        for pid in pids {
            // Another user's process, or one that just exited.
            let Ok(dir) = std::fs::read_dir(format!("/proc/{pid}/fd")) else { continue };
            for fd in dir.flatten() {
                if let Ok(target) = std::fs::read_link(fd.path()) {
                    let holders = links.entry(target.to_string_lossy().into_owned()).or_default();
                    if !holders.contains(&pid) {
                        holders.push(pid);
                    }
                }
            }
        }
        Fds { links }
    }

    fn holding(&self, target: &str) -> Vec<u32> {
        self.links.get(target).cloned().unwrap_or_default()
    }

    /// Holders of a file, by the path given or its real path, also after it was deleted.
    fn holding_file(&self, path: &str) -> Vec<u32> {
        let mut names = vec![path.to_owned()];
        if let Ok(real) = std::fs::canonicalize(path) {
            names.push(real.to_string_lossy().into_owned());
        }
        let mut pids = Vec::new();
        for name in names {
            for pid in self.holding(&name).into_iter().chain(self.holding(&format!("{name} (deleted)"))) {
                if !pids.contains(&pid) {
                    pids.push(pid);
                }
            }
        }
        pids
    }

    fn listening_on(&self, port: u16) -> Vec<u32> {
        let mut pids = Vec::new();
        for (inode, p) in listening_sockets() {
            if p == port {
                for pid in self.holding(&format!("socket:[{inode}]")) {
                    if !pids.contains(&pid) {
                        pids.push(pid);
                    }
                }
            }
        }
        pids
    }
}

fn socket_inode(link: &str) -> Option<u64> {
    link.strip_prefix("socket:[")?.strip_suffix(']')?.parse().ok()
}

/// Listening TCP sockets, IPv4 and IPv6: inode to local port.
fn listening_sockets() -> HashMap<u64, u16> {
    let mut out = HashMap::new();
    for file in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(text) = std::fs::read_to_string(file) else { continue };
        for line in text.lines().skip(1) {
            let f: Vec<&str> = line.split_whitespace().collect();
            // sl local_address rem_address st … inode; st 0A is LISTEN.
            if f.len() < 10 || f[3] != "0A" {
                continue;
            }
            let port = f[1].rsplit(':').next().and_then(|p| u16::from_str_radix(p, 16).ok());
            if let (Some(port), Ok(inode)) = (port, f[9].parse::<u64>()) {
                if inode != 0 {
                    out.insert(inode, port);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Child, Command};

    const WAIT: Duration = Duration::from_secs(10);

    fn token(tag: &str) -> String {
        format!("{tag}{}x{}", std::process::id(), now_ms() % 1_000_000_007)
    }

    fn gone(pid: u32) -> bool {
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Err(_) => true,
            Ok(s) => s.rsplit_once(')').map(|(_, rest)| rest.trim_start().starts_with('Z')).unwrap_or(true),
        }
    }

    async fn wait_until(mut f: impl FnMut() -> bool) -> bool {
        let t = std::time::Instant::now();
        while t.elapsed() < WAIT {
            if f() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }

    /// Pids whose command line holds `text`.
    fn find(text: &str) -> Vec<u32> {
        let t = Table::read().unwrap();
        t.cmd.iter().filter(|(_, c)| c.contains(text)).map(|(p, _)| *p).collect()
    }

    fn sh(script: &str) -> Child {
        Command::new("sh").arg("-c").arg(script).spawn().unwrap()
    }

    fn end(mut c: Child) {
        let _ = c.kill();
        let _ = c.wait();
    }

    fn rows(r: &[(u32, u32, &str)]) -> Table {
        Table::from_rows(r.iter().map(|(p, pp, c)| (*p, *pp, c.to_string())))
    }

    const WRAP: &str = "/bin/bash -c source /root/.claude/shell-snapshots/snapshot-bash-1.sh 2>/dev/null || true && eval";

    #[test]
    fn fingerprints_ignore_quoting() {
        let cmd = r#"echo "it's done" && grep -r 'a b' ."#;
        // Claude's wrapper: eval '<cmd>' with every ' re-escaped as '"'"'.
        let wrapped = format!("{WRAP} 'echo \"it'\"'\"'s done\" && grep -r '\"'\"'a b'\"'\"' .' < /dev/null && pwd -P >| /tmp/claude-1-cwd");
        assert!(fingerprint(&wrapped).contains(&needle(cmd)));
        // ps on a Mac shows a newline as \012; /proc gives the newline itself.
        assert_eq!(fingerprint("npm run dev\\012  echo   'x'"), "npm run dev echo x");
        assert_eq!(fingerprint("a\n\tb"), "a b");
        assert_eq!(fingerprint("  \\\"q\\\"  "), "q");
        assert_eq!(needle(&"x".repeat(100)).len(), NEEDLE);
        assert!(!fingerprint("npm run build").contains(&needle("npm run dev")));
    }

    #[test]
    fn reads_proc_stat_and_cmdline() {
        assert_eq!(parse_ppid("42 (a (weird) name) S 7 42 42 0"), Some(7));
        assert_eq!(parse_ticks("42 (a (weird) name) S 7 42 42 0 -1 4194560 1 2 3 4 10 20 30 40 20 0 1 0 5"), Some(100));
        assert_eq!(argv_line(b"sleep\x0010\x00"), "sleep 10");
        let t = Table::read().unwrap();
        let me = std::process::id();
        assert!(t.cmd.contains_key(&me));
        assert_eq!(t.parent.get(&me).copied(), parse_ppid(&std::fs::read_to_string("/proc/self/stat").unwrap()));
    }

    #[test]
    fn command_match_stays_inside_the_chat() {
        // 10 = this chat's claude, 20 = another chat's claude.
        let t = rows(&[
            (10, 1, "claude -p"), (11, 10, &format!("{WRAP} 'npm run dev'")), (12, 11, "node vite"),
            (20, 1, "claude -p"), (21, 20, &format!("{WRAP} 'npm run dev'")),
            (30, 1, &format!("{WRAP} 'npm run dev'")), (31, 30, "node vite"),
        ]);
        let mine = Scope { own: Some(10), others: vec![20], recent: vec![] };
        let l = Lookup { command: "npm run dev".into(), output_file: None, port: None };
        let mut got = Tree::new(&t, &mine).resolve(&l);
        got.sort();
        assert_eq!(got, vec![11, 12]);
        // The other chat finds its own shell; ours and the orphan are not touched.
        let theirs = Scope { own: Some(20), others: vec![10], recent: vec![] };
        assert_eq!(Tree::new(&t, &theirs).resolve(&l), vec![21]);
        // With no live claude, only the orphan (30) qualifies: not under any chat's claude.
        let none = Scope { own: None, others: vec![10, 20], recent: vec![] };
        let mut got = Tree::new(&t, &none).resolve(&l);
        got.sort();
        assert_eq!(got, vec![30, 31]);
    }

    #[test]
    fn orphans_need_the_snapshot_marker() {
        let t = rows(&[(40, 1, "bash -c npm run dev"), (41, 40, "node vite")]);
        let l = Lookup { command: "npm run dev".into(), output_file: None, port: None };
        assert!(Tree::new(&t, &Scope::default()).resolve(&l).is_empty());
    }

    #[test]
    fn refuses_protected_pids() {
        let me = std::process::id();
        let t = rows(&[
            // A recently killed claude (50) still in the table: its shell's root stops below it.
            (5, 1, "node shim"), (50, 5, "node something"), (51, 50, &format!("{WRAP} 'npm run dev'")), (52, 50, &format!("{WRAP} 'other'")),
            // A target whose tree holds this host.
            (60, 1, &format!("{WRAP} 'tail -f log'")), (me, 60, "lizard-bot-host serve"),
        ]);
        let scope = Scope { own: None, others: vec![], recent: vec![50] };
        let tree = Tree::new(&t, &scope);
        let dev = Lookup { command: "npm run dev".into(), output_file: None, port: None };
        assert_eq!(tree.resolve(&dev), vec![51]);
        let tail = Lookup { command: "tail -f log".into(), output_file: None, port: None };
        assert!(tree.resolve(&tail).is_empty());
        // Protected pids themselves are never targets.
        assert!(tree.collect(&[1, me, 50]).is_empty());
        // Without the recent pid the walk climbs to the shim and takes the sibling shell along.
        let open = Tree::new(&t, &Scope::default());
        let mut got = open.resolve(&dev);
        got.sort();
        assert_eq!(got, vec![5, 50, 51, 52]);
    }

    #[test]
    fn walks_stop_below_any_claude() {
        // A lookalike under a claude this host does not run, in someone's terminal.
        let t = rows(&[(70, 1, "/bin/login"), (71, 70, "-bash"), (72, 71, "/usr/local/bin/claude"), (73, 72, &format!("{WRAP} 'npm run dev'"))]);
        let l = Lookup { command: "npm run dev".into(), output_file: None, port: None };
        assert_eq!(Tree::new(&t, &Scope::default()).resolve(&l), vec![73]);
    }

    #[test]
    fn recent_pids_expire() {
        let mut r = RecentPids::default();
        r.add(5);
        r.0.push((6, now_ms() - RECENT_MS - 1));
        assert_eq!(r.list(), vec![5]);
    }

    #[tokio::test]
    async fn kills_a_shell_found_by_command_under_its_claude() {
        let tok = token("cmd");
        // A stand-in claude with one background shell (sh → sleep) and a sleep of its own.
        let claude = sh(&format!("sh -c 'sleep 300; : {tok}' & sleep 300"));
        let cpid = claude.id();
        assert!(wait_until(|| find(&format!(": {tok}")).iter().any(|p| Table::read().unwrap().parent.get(p) == Some(&cpid))).await);
        let shell = find(&format!(": {tok}")).into_iter().find(|p| *p != cpid).unwrap();
        assert!(wait_until(|| !Table::read().unwrap().subtree(shell).is_empty()).await);
        let inner = Table::read().unwrap().subtree(shell)[0];
        let scope = Scope { own: Some(cpid), others: vec![], recent: vec![] };
        let command = format!("sleep 300; : {tok}");

        let probe = json!({ "type": "probeShells", "id": "c", "tasks": [{ "taskId": "t1", "command": command }, { "taskId": "t2", "command": "nothing like it" }, { "command": "x" }] });
        let alive = probe_shells("c", &probe, scope.clone()).await;
        assert_eq!(alive, json!({ "type": "shellsAlive", "id": "c", "alive": { "t1": true, "t2": false } }));

        let msg = json!({ "type": "killShell", "id": "c", "taskId": "t1", "shellId": "b1", "command": command, "outputFile": null, "port": null });
        let reply = kill_shell("c", &msg, scope.clone()).await;
        assert_eq!(reply, json!({ "type": "shellKilled", "id": "c", "taskId": "t1", "shellId": "b1", "ok": true, "error": null }));
        assert!(wait_until(|| gone(shell) && gone(inner)).await, "shell tree survived");
        assert!(!gone(cpid), "the claude stand-in was killed");

        let again = kill_shell("c", &msg, scope.clone()).await;
        assert_eq!((again["ok"].clone(), again["error"].clone()), (json!(false), json!("shell not found")));
        let alive = probe_shells("c", &probe, scope).await;
        assert_eq!(alive["alive"]["t1"], false);
        end(claude);
    }

    #[tokio::test]
    async fn tells_what_a_command_prints_and_uses() {
        let tok = token("news");
        let user = std::path::PathBuf::from(format!("/tmp/claude-{tok}"));
        let tasks = user.join("-w").join(&tok).join("tasks");
        std::fs::create_dir_all(&tasks).unwrap();
        // A stand-in claude whose background shell prints, then works without a pause.
        let out = tasks.join("b1.output");
        let claude = sh(&format!("sh -c 'echo first; echo second; while :; do :; done; : {tok}' > {} & sleep 300", out.display()));
        let scope = Scope { own: Some(claude.id()), others: vec![], recent: vec![] };
        assert!(wait_until(|| std::fs::read_to_string(&out).is_ok_and(|t| t.contains("second"))).await);
        let ask = json!({ "tasks": [{ "taskId": "b1", "open": true }, { "taskId": "b2", "command": "nothing like it" }] });
        let one = task_news("c", &ask, &tok, scope.clone()).await;
        assert_eq!((one["tasks"]["b1"]["last"].clone(), one["tasks"]["b1"]["lines"].clone()), (json!("second"), json!(["first", "second"])), "{one}");
        assert!(one["tasks"]["b1"]["memory"].as_u64().unwrap() > 0 && one["tasks"]["b1"]["port"].is_null() && one["cores"].as_u64().unwrap() > 0, "{one}");
        assert_eq!(one["tasks"]["b2"], json!({}));
        tokio::time::sleep(Duration::from_millis(400)).await;
        let two = task_news("c", &json!({ "tasks": [{ "taskId": "b1" }] }), &tok, scope).await;
        assert!(two["tasks"]["b1"]["cpuMs"].as_u64() > one["tasks"]["b1"]["cpuMs"].as_u64(), "{one} {two}");
        assert_eq!(two["tasks"]["b1"].get("lines"), None);
        // The short way to a chat's processes finds the same ones as the whole table.
        let sorted = |t: Table| { let mut all = t.subtree(claude.id()); all.sort_unstable(); all };
        assert!(sorted(Table::under(claude.id()).unwrap()).len() >= 2);
        assert_eq!(sorted(Table::under(claude.id()).unwrap()), sorted(Table::read().unwrap()));
        // Its claude is gone: only what it printed.
        for pid in find(&tok) { signal(pid, libc::SIGKILL); }
        end(claude);
        let gone = task_news("c", &json!({ "tasks": [{ "taskId": "b1" }] }), &tok, Scope::default()).await;
        assert_eq!((gone["tasks"]["b1"]["last"].clone(), gone["tasks"]["b1"].get("cpuMs")), (json!("second"), None));
        std::fs::remove_dir_all(user).unwrap();
    }

    #[tokio::test]
    async fn finds_an_orphan_by_marker_and_by_output_file() {
        let tok = token("orph");
        let out = std::env::temp_dir().join(format!("{tok}.output"));
        let file = std::fs::File::create(&out).unwrap();
        let orphan = Command::new("sh")
            .arg("-c")
            .arg(format!(": /root/.claude/shell-snapshots/snapshot-bash-1.sh; sleep 300; : {tok}"))
            .stdout(file)
            .spawn()
            .unwrap();
        let pid = orphan.id();
        assert!(wait_until(|| !Table::read().unwrap().subtree(pid).is_empty()).await);
        let scope = Scope::default();

        // By command: the marker makes the whole-table search accept it.
        let by_cmd = json!({ "tasks": [{ "taskId": "a", "command": format!("sleep 300; : {tok}") }] });
        assert_eq!(probe_shells("c", &by_cmd, scope.clone()).await["alive"]["a"], true);
        // By output file, with a command that matches nothing.
        let by_file = json!({ "tasks": [{ "taskId": "b", "command": "zzz", "outputFile": out.to_string_lossy() }] });
        assert_eq!(probe_shells("c", &by_file, scope.clone()).await["alive"]["b"], true);

        let msg = json!({ "taskId": "b", "command": "zzz", "outputFile": out.to_string_lossy() });
        let reply = kill_shell("c", &msg, scope.clone()).await;
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(reply["shellId"], Value::Null);
        assert!(wait_until(|| gone(pid)).await);
        assert_eq!(probe_shells("c", &by_file, scope).await["alive"]["b"], false);
        end(orphan);
        let _ = std::fs::remove_file(out);
    }

    #[tokio::test]
    async fn finds_a_server_by_listening_port() {
        use std::os::fd::AsRawFd;
        use std::os::unix::process::CommandExt;
        let tok = token("port");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let fd = listener.as_raw_fd();
        // A "server": a shell that inherits the listening socket, as a dev server's tree would.
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(format!("sleep 300; : {tok}"));
        // SAFETY: fcntl is async-signal-safe; it clears close-on-exec in the child only.
        unsafe {
            cmd.pre_exec(move || {
                libc::fcntl(fd, libc::F_SETFD, 0);
                Ok(())
            });
        }
        let server = cmd.spawn().unwrap();
        let pid = server.id();
        assert!(wait_until(|| !Table::read().unwrap().subtree(pid).is_empty()).await);
        let scope = Scope::default();

        // The port of a process found by command, anywhere in the table.
        let reply = probe_shell_port("c", &json!({ "taskId": "s", "command": format!("sleep 300; : {tok}") }), scope.clone()).await;
        assert_eq!(reply, json!({ "type": "shellPort", "id": "c", "taskId": "s", "port": port }));
        let none = probe_shell_port("c", &json!({ "taskId": "s", "command": "" }), scope.clone()).await;
        assert_eq!(none["port"], Value::Null);

        // By port (the panel sends it as a string). The test process holds the socket too but
        // is protected, so only the server's tree goes.
        let msg = json!({ "taskId": "s", "command": "", "port": port.to_string() });
        assert_eq!(probe_shells("c", &json!({ "tasks": [msg.clone()] }), scope.clone()).await["alive"]["s"], true);
        let reply = kill_shell("c", &msg, scope.clone()).await;
        assert_eq!(reply["ok"], true, "{reply}");
        assert!(wait_until(|| gone(pid)).await);
        end(server);

        // Only the protected test process listens now: refused.
        let reply = kill_shell("c", &msg, scope).await;
        assert_eq!(reply["error"], "shell not found");
        drop(listener);
    }
}

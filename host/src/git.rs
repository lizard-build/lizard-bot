//! Git for the composer's branch chip and the diff drawer: `gitBranches`, `checkoutBranch` and
//! `gitDiff`, answered with the frames the Node Lizard Studio host sends (claude-host.mjs).
//!
//! Each call runs git in the chat's folder, or in the home folder when that folder is gone, and
//! returns the reply frames. The daemon runs one task per request and sends what comes back.
//!
//! Two fields of `gitDiff` are ours. `dirs`: folders the chat worked in, the latest first; the
//! answer is about the first repository of them that has changes, as chats in /workspace change
//! repositories beside their folder. `brief`: the counts without the text, for the line over the
//! composer; the whole diff goes only to an open drawer.

use crate::util::{home, str_of};
use serde_json::{json, Value};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

/// Git output past this counts as a failure, as Node's `maxBuffer` did.
const MAX_OUTPUT: usize = 32 * 1024 * 1024;
/// A file whose diff is longer goes without it (`tooBig`), and so do those past the total.
const MAX_FILE_DIFF: usize = 512 * 1024;
const MAX_ALL_DIFFS: usize = 6 * 1024 * 1024;
/// Repositories looked at for one answer.
const MAX_REPOS: usize = 4;
/// An untracked file larger than this is listed as binary, without its text.
const MAX_UNTRACKED: u64 = 2 * 1024 * 1024;
/// Enough for `git status` in a big repository; a read that takes longer is stuck.
const READ_TIMEOUT: Duration = Duration::from_secs(60);
/// A checkout runs the repository's hooks, which may install packages.
const CHECKOUT_TIMEOUT: Duration = Duration::from_secs(120);

/// Answers a `gitBranches`, `checkoutBranch` or `gitDiff` message; nothing for any other type.
/// `create` on `checkoutBranch` is ours (Node ignores it): it makes a new branch first.
pub async fn reply(id: &str, msg: &Value) -> Vec<Value> {
    let cwd = str_of(msg, "cwd").unwrap_or("");
    match str_of(msg, "type").unwrap_or("") {
        "gitBranches" => vec![branches(id, cwd).await],
        "checkoutBranch" => {
            let create = msg.get("create").and_then(Value::as_bool).unwrap_or(false);
            checkout(id, cwd, str_of(msg, "branch").unwrap_or(""), create).await
        }
        "gitDiff" => {
            let dirs: Vec<&str> = msg.get("dirs").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).take(16).collect();
            let brief = msg.get("brief").and_then(Value::as_bool) == Some(true);
            let mut frame = diff_of(id, cwd, &dirs, brief).await;
            if brief { frame["brief"] = json!(true); }
            vec![frame]
        }
        _ => Vec::new(),
    }
}

/// `{type:"gitBranches", id, cwd, isRepo, current, branches}`: the local branches, newest commit
/// first. A detached HEAD reports `current: "HEAD"`, as in Node, and its commit as `head`.
pub async fn branches(id: &str, cwd: &str) -> Value {
    branch_frame(id, &workdir(cwd), false).await
}

/// Switches to `branch`, or creates it with `create`. Success answers with the branch frame and
/// `checkedOut: true`; a refusal with an `error` frame, then the branch frame without
/// `checkedOut` so the chip shows the branch the folder is really on. An empty name gets no
/// answer, as in Node.
pub async fn checkout(id: &str, cwd: &str, branch: &str, create: bool) -> Vec<Value> {
    if branch.is_empty() {
        return Vec::new();
    }
    let dir = workdir(cwd);
    let result = if branch.starts_with('-') {
        // git would read it as an option (`-f` throws away the user's edits); no branch name
        // starts with one.
        Err(format!("'{branch}' is not a branch name"))
    } else if create {
        change(&dir, &["checkout", "-b", branch]).await
    } else {
        // `--` makes git take the name as a branch only. Without it, a branch that is gone but
        // shares a file's name restores that file and loses its edits.
        change(&dir, &["checkout", branch, "--"]).await
    };
    match result {
        Ok(()) => vec![branch_frame(id, &dir, true).await],
        Err(why) => vec![
            json!({ "type": "error", "id": id, "message": format!("git checkout failed: {why}") }),
            branch_frame(id, &dir, false).await,
        ],
    }
}

/// `{type:"gitDiff", id, cwd, isRepo, files, insertions, deletions}`: everything not on the
/// remote yet, file by file, with untracked files as all-added hunks. Each file is
/// `{path, status: "added"|"modified"|"deleted", binary, insertions, deletions, diff}`, where
/// `diff` is the hunk text from the first `@@` on, with the whole file as context.
#[cfg(test)]
pub async fn diff(id: &str, cwd: &str) -> Value {
    diff_capped(id, &workdir(cwd), MAX_OUTPUT, false).await
}

/// diff() for the first repository of `dirs`, then `cwd`, that has changes; with none, for the
/// first one there is. Adds `root`, the repository's folder, and `current` (and `head`).
async fn diff_of(id: &str, cwd: &str, dirs: &[&str], brief: bool) -> Value {
    let (mut tops, mut first): (Vec<String>, Option<Value>) = (Vec::new(), None);
    let home = workdir(cwd);
    for dir in dirs.iter().filter_map(|d| near(d)).chain([home.clone()]) {
        if tops.len() >= MAX_REPOS { break; }
        let Some(top) = top_of(&dir).await.filter(|t| !tops.contains(t)) else { continue };
        let mut frame = diff_capped(id, &top, MAX_OUTPUT, brief).await;
        frame["cwd"] = json!(home);
        frame["root"] = json!(top);
        name_head(&top, &mut frame).await;
        tops.push(top);
        if frame["files"].as_array().is_some_and(|f| !f.is_empty()) {
            return frame;
        }
        first.get_or_insert(frame);
    }
    first.unwrap_or_else(|| json!({ "type": "gitDiff", "id": id, "cwd": home, "isRepo": false, "files": [], "insertions": 0, "deletions": 0 }))
}

/// The folder a path of the chat's is in: the nearest one that is there. None for claude's own
/// scratch folder, whose repositories are experiments.
fn near(path: &str) -> Option<String> {
    let real = crate::cloud_files::real_path(path);
    let dir = real.ancestors().find(|p| p.is_dir())?.to_string_lossy().into_owned();
    (!dir.starts_with("/tmp/claude-") && dir != "/").then_some(dir)
}

/// The top folder of the repository `dir` is in.
async fn top_of(dir: &str) -> Option<String> {
    let top = read(dir, &["rev-parse", "--show-toplevel"], MAX_OUTPUT).await?;
    Some(top.trim_end_matches(['\n', '\r']).to_owned()).filter(|t| !t.is_empty())
}

/// `current`: the branch, also in a repository with no commits yet. Off any branch it is "HEAD",
/// and `head` names the commit.
async fn name_head(dir: &str, frame: &mut Value) {
    if let Some(branch) = read(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"], MAX_OUTPUT).await {
        frame["current"] = json!(branch.trim());
    } else if let Some(commit) = read(dir, &["rev-parse", "--short", "HEAD"], MAX_OUTPUT).await {
        frame["current"] = json!("HEAD");
        frame["head"] = json!(commit.trim());
    }
}

async fn branch_frame(id: &str, dir: &str, checked_out: bool) -> Value {
    if top_of(dir).await.is_none() {
        return json!({ "type": "gitBranches", "id": id, "cwd": dir, "isRepo": false, "current": null, "branches": [] });
    }
    let list = read(dir, &["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"], MAX_OUTPUT)
        .await
        .unwrap_or_default();
    let branches: Vec<&str> = list.lines().map(str::trim).filter(|b| !b.is_empty()).collect();
    let mut frame = json!({ "type": "gitBranches", "id": id, "cwd": dir, "isRepo": true, "current": null, "branches": branches });
    name_head(dir, &mut frame).await;
    if checked_out {
        frame["checkedOut"] = json!(true);
    }
    frame
}

async fn diff_capped(id: &str, dir: &str, cap: usize, brief: bool) -> Value {
    let dir = dir.to_owned();
    // Every untracked file, so a new file in a new folder gets its own entry; -z leaves names
    // unquoted, so names with spaces or accents can be opened.
    let Some(status) = read(&dir, &["status", "--porcelain=v1", "-z", "--untracked-files=all"], cap).await else {
        return json!({ "type": "gitDiff", "id": id, "cwd": dir, "isRepo": false, "files": [], "insertions": 0, "deletions": 0 });
    };
    let (untracked, has_tracked) = parse_status(&status);
    let mut files = parse_unified_diff(&tracked_diff(&dir, has_tracked, cap, brief).await);
    // Status names files from the top of the repository, which may sit above the chat's folder
    // (Node joined them to the folder and lost them there).
    let top = read(&dir, &["rev-parse", "--show-toplevel"], cap)
        .await
        .map(|t| t.trim_end_matches(['\n', '\r']).to_owned())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| dir.clone());
    let added = tokio::task::spawn_blocking(move || {
        untracked.iter().filter_map(|p| added_file(Path::new(&top), p)).collect::<Vec<_>>()
    })
    .await
    .unwrap_or_default();
    files.extend(added);
    let insertions: u64 = files.iter().map(|f| f.insertions).sum();
    let deletions: u64 = files.iter().map(|f| f.deletions).sum();
    let mut room = MAX_ALL_DIFFS;
    let files: Vec<Value> = files.iter().map(|f| {
        let mut file = f.to_json();
        let long = f.diff.len() > MAX_FILE_DIFF || f.diff.len() > room;
        if brief || long { file["diff"] = json!(""); } else { room -= f.diff.len(); }
        if long && !brief { file["tooBig"] = json!(true); }
        file
    }).collect();
    json!({ "type": "gitDiff", "id": id, "cwd": dir, "isRepo": true, "files": files, "insertions": insertions, "deletions": deletions })
}

/// The tracked changes a pull request from here would show: the worktree against the merge-base
/// with the remote's default branch, so unpushed commits count too. With no remote base, the
/// uncommitted work against HEAD, or against the index in a repository with no commits yet.
async fn tracked_diff(dir: &str, has_tracked: bool, cap: usize, brief: bool) -> String {
    if let Some(base) = remote_base(dir, cap).await {
        return diff_text(dir, Some(base.as_str()), cap, brief).await;
    }
    if !has_tracked {
        return String::new();
    }
    let out = diff_text(dir, Some("HEAD"), cap, brief).await;
    if !out.is_empty() {
        return out;
    }
    diff_text(dir, None, cap, brief).await
}

/// HEAD's merge-base with origin's default branch: origin/HEAD when set, else origin/main or
/// origin/master.
async fn remote_base(dir: &str, cap: usize) -> Option<String> {
    let default = read(dir, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cap).await.unwrap_or_default();
    let mut tried: Vec<&str> = Vec::new();
    for candidate in [default.trim(), "origin/main", "origin/master"] {
        if candidate.is_empty() || tried.contains(&candidate) {
            continue;
        }
        tried.push(candidate);
        if let Some(base) = read(dir, &["merge-base", "HEAD", candidate], cap).await {
            let base = base.trim();
            if !base.is_empty() {
                return Some(base.to_owned());
            }
        }
    }
    None
}

/// `git diff` with the whole file as one hunk, so the panel unfolds unchanged lines itself; only
/// the changed lines when they are just counted (`brief`).
/// Empty when git fails or prints more than `cap`. The flags keep the output the same whatever
/// the user's config says about color, prefixes, external diff tools and renames.
async fn diff_text(dir: &str, against: Option<&str>, cap: usize, brief: bool) -> String {
    let mut args = vec!["diff", if brief { "--unified=0" } else { "--unified=100000" }, "--no-color", "--no-ext-diff", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/"];
    args.extend(against);
    args.push("--");
    read(dir, &args, cap).await.unwrap_or_default()
}

/// One file in the diff drawer.
#[derive(Debug, PartialEq)]
struct FileDiff {
    path: String,
    status: &'static str,
    binary: bool,
    insertions: u64,
    deletions: u64,
    diff: String,
}

impl FileDiff {
    fn binary_added(path: &str) -> FileDiff {
        FileDiff { path: path.to_owned(), status: "added", binary: true, insertions: 0, deletions: 0, diff: String::new() }
    }

    fn to_json(&self) -> Value {
        json!({ "path": self.path, "status": self.status, "binary": self.binary,
            "insertions": self.insertions, "deletions": self.deletions, "diff": self.diff })
    }
}

/// Splits `git diff` output at each `diff --git` line. Text before the first one is not a file.
fn parse_unified_diff(raw: &str) -> Vec<FileDiff> {
    const MARK: &str = "diff --git ";
    let starts: Vec<usize> = raw
        .match_indices(MARK)
        .map(|(i, _)| i)
        .filter(|&i| i == 0 || raw.as_bytes()[i - 1] == b'\n')
        .collect();
    starts
        .iter()
        .enumerate()
        .map(|(k, &s)| parse_file(&raw[s + MARK.len()..starts.get(k + 1).copied().unwrap_or(raw.len())]))
        .collect()
}

/// One file's part of `git diff`, without the `diff --git ` it starts with. It keeps the hunks
/// (from the first `@@` on) and counts their `+` and `-` lines. Node skipped lines that start
/// with `+++` or `---` there, which undercounts a removed `-- comment`; only the headers before
/// the first `@@` look like that.
fn parse_file(chunk: &str) -> FileDiff {
    let header = chunk.split('\n').next().unwrap_or("");
    // "a/<old> b/<new>": a renamed file shows once, under its new name.
    let path = header.strip_prefix("a/").and_then(|rest| rest.rfind(" b/").map(|i| &rest[i + 3..])).unwrap_or(header.trim());
    let binary = chunk.contains("\nBinary files ");
    let status = if chunk.contains("\nnew file mode") {
        "added"
    } else if chunk.contains("\ndeleted file mode") {
        "deleted"
    } else {
        "modified"
    };
    let mut at = header.len() + 1;
    let mut body = "";
    for line in chunk.split('\n').skip(1) {
        if line.starts_with("@@") {
            body = &chunk[at..];
            break;
        }
        at += line.len() + 1;
    }
    let insertions = body.split('\n').filter(|l| l.starts_with('+')).count() as u64;
    let deletions = body.split('\n').filter(|l| l.starts_with('-')).count() as u64;
    FileDiff { path: path.to_owned(), status, binary, insertions, deletions, diff: if binary { String::new() } else { body.to_owned() } }
}

/// From `git status --porcelain=v1 -z`: the untracked paths, and whether any tracked file changed.
fn parse_status(raw: &str) -> (Vec<String>, bool) {
    let (mut untracked, mut tracked) = (Vec::new(), false);
    let mut fields = raw.split('\0');
    while let Some(entry) = fields.next() {
        let (Some(code), Some(path)) = (entry.get(..2), entry.get(3..)) else { continue };
        match code {
            "??" => untracked.push(path.to_owned()),
            "!!" => {}
            _ => {
                tracked = true;
                // A rename or a copy is followed by its old name.
                if code.contains(['R', 'C']) {
                    fields.next();
                }
            }
        }
    }
    (untracked, tracked)
}

/// An untracked file as one all-added hunk, since `git diff` never shows it. Past MAX_UNTRACKED
/// or with a NUL byte it is listed as binary, so a stray blob does not swell the frame. None when
/// it cannot be read (a folder, a dangling link), as in Node.
fn added_file(top: &Path, path: &str) -> Option<FileDiff> {
    let full = top.join(path);
    if std::fs::metadata(&full).ok()?.len() > MAX_UNTRACKED {
        return Some(FileDiff::binary_added(path));
    }
    let bytes = std::fs::read(&full).ok()?;
    if bytes.contains(&0) {
        return Some(FileDiff::binary_added(path));
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<&str> = if text.is_empty() { Vec::new() } else { text.split('\n').collect() };
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let mut diff = format!("@@ -0,0 +1,{} @@", lines.len());
    for line in &lines {
        diff.push_str("\n+");
        diff.push_str(line);
    }
    Some(FileDiff { path: path.to_owned(), status: "added", binary: false, insertions: lines.len() as u64, deletions: 0, diff })
}

/// The chat's folder, or the home folder when it is missing, as in Node.
fn workdir(cwd: &str) -> String {
    if !cwd.is_empty() && Path::new(cwd).exists() {
        cwd.to_owned()
    } else {
        home().to_string_lossy().into_owned()
    }
}

/// git in `dir` that never waits for input or a password prompt, and prints file names as they are.
fn git(dir: &str, args: &[&str]) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir).args(["-c", "core.quotePath=false"]).args(args)
        .env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null()).kill_on_drop(true);
    cmd
}

/// What a read-only git command prints, or None when it fails, runs past READ_TIMEOUT or prints
/// more than `cap` bytes.
async fn read(dir: &str, args: &[&str], cap: usize) -> Option<String> {
    let mut cmd = git(dir, args);
    // Status may refresh the index; skipping that lock keeps us out of the way of Claude's own git.
    cmd.env("GIT_OPTIONAL_LOCKS", "0").stdout(Stdio::piped()).stderr(Stdio::null());
    let run = async move {
        let mut child = cmd.spawn().ok()?;
        let mut out = Vec::new();
        child.stdout.take()?.take(cap as u64 + 1).read_to_end(&mut out).await.ok()?;
        if out.len() > cap {
            return None; // dropping the child kills it
        }
        child.wait().await.ok()?.success().then(|| String::from_utf8_lossy(&out).into_owned())
    };
    tokio::time::timeout(READ_TIMEOUT, run).await.ok().flatten()
}

/// Runs a git command that changes the repository; the error is what git said.
async fn change(dir: &str, args: &[&str]) -> Result<(), String> {
    let mut cmd = git(dir, args);
    let out = match tokio::time::timeout(CHECKOUT_TIMEOUT, cmd.output()).await {
        Err(_) => return Err(format!("no answer in {} s", CHECKOUT_TIMEOUT.as_secs())),
        Ok(Err(e)) => return Err(e.to_string()),
        Ok(Ok(out)) => out,
    };
    if out.status.success() {
        return Ok(());
    }
    let said = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    Err(if said.is_empty() { format!("git ended with {}", out.status) } else { said })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    const DAY1: &str = "2026-01-01 00:00:00 +0000";
    const DAY2: &str = "2026-01-02 00:00:00 +0000";
    static SEQ: AtomicU64 = AtomicU64::new(0);

    /// A folder under the system temp dir, removed on drop.
    struct Tmp(PathBuf);

    impl Tmp {
        fn new() -> Tmp {
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!("lizard-bot-git-test-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Tmp(dir)
        }

        fn path(&self) -> &str {
            self.0.to_str().unwrap()
        }

        fn write(&self, rel: &str, data: impl AsRef<[u8]>) {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, data).unwrap();
        }

        fn file(&self, rel: &str) -> String {
            std::fs::read_to_string(self.0.join(rel)).unwrap()
        }

        /// git for setting up a test: no user or system config, a fixed author and date.
        fn run_at(&self, args: &[&str], date: &str) -> String {
            let out = std::process::Command::new("git")
                .arg("-C").arg(&self.0)
                .args(["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"])
                .args(args)
                .env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_AUTHOR_DATE", date).env("GIT_COMMITTER_DATE", date)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).into_owned()
        }

        fn run(&self, args: &[&str]) -> String {
            self.run_at(args, DAY1)
        }

        fn init(&self) {
            self.run(&["init", "-q"]);
            self.run(&["symbolic-ref", "HEAD", "refs/heads/main"]);
        }

        fn commit(&self, date: &str) {
            self.run(&["add", "-A"]);
            self.run_at(&["commit", "-q", "-m", "change"], date);
        }
    }

    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// main with one file, and feature one day newer.
    fn two_branches() -> Tmp {
        let tmp = Tmp::new();
        tmp.init();
        tmp.write("a.txt", "one\n");
        tmp.commit(DAY1);
        tmp.run(&["checkout", "-q", "-b", "feature"]);
        tmp.write("b.txt", "two\n");
        tmp.commit(DAY2);
        tmp.run(&["checkout", "-q", "main"]);
        tmp
    }

    fn file<'a>(frame: &'a Value, path: &str) -> &'a Value {
        frame["files"].as_array().unwrap().iter().find(|f| f["path"] == path).unwrap_or_else(|| panic!("no {path} in {frame}"))
    }

    fn paths(frame: &Value) -> Vec<String> {
        frame["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().to_owned()).collect()
    }

    #[tokio::test]
    async fn outside_a_repo() {
        let tmp = Tmp::new();
        assert_eq!(
            branches("c1", tmp.path()).await,
            json!({ "type": "gitBranches", "id": "c1", "cwd": tmp.path(), "isRepo": false, "current": null, "branches": [] })
        );
        assert_eq!(
            diff("c1", tmp.path()).await,
            json!({ "type": "gitDiff", "id": "c1", "cwd": tmp.path(), "isRepo": false, "files": [], "insertions": 0, "deletions": 0 })
        );
        // A folder that is gone falls back to the home folder, as in Node.
        assert_eq!(branches("c1", "/no/such/folder").await["cwd"], json!(home().to_string_lossy()));
        assert!(checkout("c1", tmp.path(), "", false).await.is_empty());
    }

    #[tokio::test]
    async fn lists_branches_newest_first() {
        let tmp = two_branches();
        let frame = branches("c1", tmp.path()).await;
        assert_eq!(
            frame,
            json!({ "type": "gitBranches", "id": "c1", "cwd": tmp.path(), "isRepo": true, "current": "main", "branches": ["feature", "main"] })
        );
        assert_eq!(reply("c1", &json!({ "type": "gitBranches", "id": "c1", "cwd": tmp.path() })).await, vec![frame]);
        assert!(reply("c1", &json!({ "type": "prompt", "id": "c1" })).await.is_empty());
    }

    #[tokio::test]
    async fn checks_out_a_branch() {
        let tmp = two_branches();
        let frames = checkout("c1", tmp.path(), "feature", false).await;
        assert_eq!(frames.len(), 1, "{frames:?}");
        assert_eq!(frames[0]["type"], "gitBranches");
        assert_eq!(frames[0]["current"], "feature");
        assert_eq!(frames[0]["checkedOut"], true);
        assert_eq!(tmp.run(&["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "feature");
    }

    #[tokio::test]
    async fn creates_a_branch() {
        let tmp = two_branches();
        let msg = json!({ "type": "checkoutBranch", "id": "c1", "cwd": tmp.path(), "branch": "topic", "create": true });
        let frames = reply("c1", &msg).await;
        assert_eq!(frames.len(), 1, "{frames:?}");
        assert_eq!(frames[0]["current"], "topic");
        assert_eq!(frames[0]["checkedOut"], true);
        assert!(frames[0]["branches"].as_array().unwrap().contains(&json!("topic")));
    }

    #[tokio::test]
    async fn failed_checkout_reports_and_resyncs() {
        let tmp = two_branches();
        // No branch has this name, but a file does: the file and its edit stay.
        tmp.write("a.txt", "edited\n");
        let frames = checkout("c1", tmp.path(), "a.txt", false).await;
        assert_eq!(frames.len(), 2, "{frames:?}");
        assert_eq!(frames[0]["type"], "error");
        assert_eq!(frames[0]["id"], "c1");
        assert!(frames[0]["message"].as_str().unwrap().starts_with("git checkout failed: "), "{}", frames[0]);
        assert_eq!(frames[1]["type"], "gitBranches");
        assert_eq!(frames[1]["current"], "main");
        assert!(frames[1].get("checkedOut").is_none());
        assert_eq!(tmp.file("a.txt"), "edited\n");

        // An option in disguise never reaches git.
        let frames = checkout("c1", tmp.path(), "-f", false).await;
        assert_eq!(frames[0]["message"], "git checkout failed: '-f' is not a branch name");
        assert_eq!(tmp.file("a.txt"), "edited\n");

        // Creating a branch that exists fails as well.
        let frames = checkout("c1", tmp.path(), "feature", true).await;
        assert_eq!(frames[0]["type"], "error");
        assert_eq!(frames[1]["current"], "main");
    }

    #[tokio::test]
    async fn diffs_every_kind_of_change() {
        let tmp = Tmp::new();
        tmp.init();
        tmp.write("keep.txt", "a\nb\n-- note\nc\n");
        tmp.write("gone.txt", "x\ny\n");
        tmp.write("old.txt", "same\ncontent\nhere\n");
        tmp.write("bin.dat", [0u8, 1, 2, 0]);
        tmp.write("naïve.txt", "1\n");
        tmp.commit(DAY1);

        tmp.write("keep.txt", "a\nB\nc\n++ plus\n");
        std::fs::remove_file(tmp.0.join("gone.txt")).unwrap();
        tmp.run(&["mv", "old.txt", "new.txt"]);
        tmp.write("bin.dat", [0u8, 1, 3, 0, 5]);
        tmp.write("naïve.txt", "1\n2\n");
        tmp.write("staged.txt", "s1\ns2\n");
        tmp.run(&["add", "staged.txt"]);
        tmp.write("dir/new.txt", "x\ny\nz\n");
        tmp.write("blob.bin", [7u8, 0, 7]);
        tmp.write("big.txt", vec![b'a'; MAX_UNTRACKED as usize + 1]);
        tmp.write("edge.txt", vec![b'a'; MAX_UNTRACKED as usize]);
        tmp.write("café.txt", "ü\n");

        let d = diff("c1", tmp.path()).await;
        assert_eq!(d["type"], "gitDiff");
        assert_eq!(d["id"], "c1");
        assert_eq!(d["cwd"], tmp.path());
        assert_eq!(d["isRepo"], true);

        // Tracked changes first, then the untracked files in status order.
        let all = paths(&d);
        assert_eq!(all.len(), 11, "{all:?}");
        let mut tracked = all[..6].to_vec();
        tracked.sort();
        assert_eq!(tracked, ["bin.dat", "gone.txt", "keep.txt", "naïve.txt", "new.txt", "staged.txt"]);
        assert_eq!(all[6..], ["big.txt", "blob.bin", "café.txt", "dir/new.txt", "edge.txt"]);

        // A removed "-- note" and an added "++ plus" count like any other line.
        let keep = file(&d, "keep.txt");
        assert_eq!((keep["status"].as_str(), keep["insertions"].as_u64(), keep["deletions"].as_u64()), (Some("modified"), Some(2), Some(2)));
        let text = keep["diff"].as_str().unwrap();
        assert!(text.starts_with("@@ -1,4 +1,4 @@\n a\n") && text.contains("\n--- note\n") && text.ends_with("\n+++ plus\n"), "{text}");

        let gone = file(&d, "gone.txt");
        assert_eq!(gone["status"], "deleted");
        assert_eq!(gone["diff"], "@@ -1,2 +0,0 @@\n-x\n-y\n");
        assert_eq!((gone["insertions"].as_u64(), gone["deletions"].as_u64()), (Some(0), Some(2)));

        // A rename shows once, under the new name; unchanged content leaves no hunk.
        assert_eq!(file(&d, "new.txt"), &json!({ "path": "new.txt", "status": "modified", "binary": false, "insertions": 0, "deletions": 0, "diff": "" }));

        assert_eq!(file(&d, "bin.dat"), &json!({ "path": "bin.dat", "status": "modified", "binary": true, "insertions": 0, "deletions": 0, "diff": "" }));
        let naive = file(&d, "naïve.txt");
        assert_eq!((naive["insertions"].as_u64(), naive["deletions"].as_u64()), (Some(1), Some(0)));
        assert_eq!(file(&d, "staged.txt"), &json!({ "path": "staged.txt", "status": "added", "binary": false, "insertions": 2, "deletions": 0, "diff": "@@ -0,0 +1,2 @@\n+s1\n+s2\n" }));

        // Untracked files: text as one added hunk, binary or too large without text.
        assert_eq!(file(&d, "dir/new.txt"), &json!({ "path": "dir/new.txt", "status": "added", "binary": false, "insertions": 3, "deletions": 0, "diff": "@@ -0,0 +1,3 @@\n+x\n+y\n+z" }));
        assert_eq!(file(&d, "café.txt")["diff"], "@@ -0,0 +1,1 @@\n+ü");
        assert_eq!(file(&d, "blob.bin"), &json!({ "path": "blob.bin", "status": "added", "binary": true, "insertions": 0, "deletions": 0, "diff": "" }));
        assert_eq!(file(&d, "big.txt"), &json!({ "path": "big.txt", "status": "added", "binary": true, "insertions": 0, "deletions": 0, "diff": "" }));
        let edge = file(&d, "edge.txt");
        assert_eq!((edge["binary"].as_bool(), edge["insertions"].as_u64()), (Some(false), Some(1)));

        assert_eq!(d["insertions"], 10);
        assert_eq!(d["deletions"], 4);
    }

    #[tokio::test]
    async fn counts_unpushed_commits_against_the_remote() {
        let remote = Tmp::new();
        remote.run(&["init", "-q", "--bare"]);
        let tmp = Tmp::new();
        tmp.init();
        tmp.write("a.txt", "one\n");
        tmp.commit(DAY1);
        tmp.run(&["remote", "add", "origin", remote.path()]);
        tmp.run(&["push", "-q", "origin", "main"]);
        tmp.write("a.txt", "one\ntwo\n");
        tmp.commit(DAY2);
        // The worktree is clean, yet the commit not pushed yet shows.
        let d = diff("c1", tmp.path()).await;
        assert_eq!(paths(&d), ["a.txt"]);
        assert_eq!(file(&d, "a.txt")["diff"], "@@ -1 +1,2 @@\n one\n+two\n");
        assert_eq!((d["insertions"].as_u64(), d["deletions"].as_u64()), (Some(1), Some(0)));
    }

    #[tokio::test]
    async fn reads_untracked_files_from_the_top_of_the_repo() {
        let tmp = Tmp::new();
        tmp.init();
        tmp.write("sub/tracked.txt", "t\n");
        tmp.commit(DAY1);
        tmp.write("top.txt", "1\n");
        tmp.write("sub/inner.txt", "1\n2\n");
        let sub = format!("{}/sub", tmp.path());
        let d = diff("c1", &sub).await;
        assert_eq!(d["cwd"], sub);
        assert_eq!(file(&d, "top.txt")["insertions"], 1);
        assert_eq!(file(&d, "sub/inner.txt")["insertions"], 2);
    }

    #[tokio::test]
    async fn answers_about_the_repository_the_chat_changed() {
        let place = Tmp::new(); // the chat's folder: no repository
        let (clean, changed) = (two_branches(), two_branches());
        changed.run(&["checkout", "-q", "feature"]);
        changed.write("sub/new.txt", "1\n2\n");
        let ask = |dirs: Value, brief: bool| json!({ "type": "gitDiff", "id": "c1", "cwd": place.path(), "dirs": dirs, "brief": brief });
        // The latest folder is clean: the one with changes before it, by a file that is gone too.
        let d = &reply("c1", &ask(json!([clean.path(), changed.0.join("sub/gone/x.txt"), "/no/such"]), false)).await[0];
        assert_eq!((&d["root"], &d["current"], &d["insertions"]), (&json!(changed.path()), &json!("feature"), &json!(2)));
        assert_eq!(d["cwd"], place.path());
        assert!(file(d, "sub/new.txt")["diff"].as_str().unwrap().contains("+2"));
        // Counts only.
        let b = &reply("c1", &ask(json!([changed.path()]), true)).await[0];
        assert_eq!((&b["insertions"], &file(b, "sub/new.txt")["diff"]), (&json!(2), &json!("")));
        // No changes anywhere: the latest repository, by name.
        let c = &reply("c1", &ask(json!([clean.path()]), true)).await[0];
        assert_eq!((&c["root"], &c["current"], &c["files"]), (&json!(clean.path()), &json!("main"), &json!([])));
        // None at all.
        assert_eq!(reply("c1", &ask(json!([]), true)).await[0]["isRepo"], false);
    }

    #[tokio::test]
    async fn names_a_new_repository_and_a_commit_off_any_branch() {
        let tmp = Tmp::new();
        tmp.init();
        tmp.write("a.txt", "one\n");
        assert_eq!(branches("c1", tmp.path()).await, json!({ "type": "gitBranches", "id": "c1", "cwd": tmp.path(), "isRepo": true, "current": "main", "branches": [] }));
        assert_eq!(reply("c1", &json!({ "type": "gitDiff", "cwd": tmp.path() })).await[0]["current"], "main");
        tmp.commit(DAY1);
        tmp.run(&["checkout", "-q", "--detach"]);
        let frame = branches("c1", tmp.path()).await;
        assert_eq!((&frame["current"], &frame["head"]), (&json!("HEAD"), &json!(tmp.run(&["rev-parse", "--short", "HEAD"]).trim())));
    }

    #[tokio::test]
    async fn a_huge_diff_goes_without_its_text() {
        let tmp = Tmp::new();
        tmp.init();
        tmp.write("a.txt", "one\n");
        tmp.commit(DAY1);
        tmp.write("a.txt", "two\n");
        tmp.write("huge.txt", "0123456789\n".repeat(MAX_FILE_DIFF / 11 + 1));
        let d = diff("c1", tmp.path()).await;
        assert_eq!((&file(&d, "huge.txt")["diff"], &file(&d, "huge.txt")["tooBig"]), (&json!(""), &json!(true)));
        assert!(file(&d, "a.txt").get("tooBig").is_none());
        assert!(d["insertions"].as_u64().unwrap() > 40_000);
    }

    #[tokio::test]
    async fn output_past_the_cap_counts_as_a_failure() {
        let tmp = Tmp::new();
        tmp.init();
        tmp.write("a.txt", "one\n");
        tmp.commit(DAY1);
        tmp.write("a.txt", "x".repeat(500));
        tmp.write("u.txt", "u\n");
        // As with Node's maxBuffer: a diff too large is left out; the untracked file stays.
        let d = diff_capped("c1", tmp.path(), 200, false).await;
        assert_eq!(d["isRepo"], true);
        assert_eq!(paths(&d), ["u.txt"]);
        // A hash and its newline are 41 bytes.
        assert_eq!(read(tmp.path(), &["rev-parse", "HEAD"], 40).await, None);
        assert_eq!(read(tmp.path(), &["rev-parse", "HEAD"], 41).await.map(|h| h.len()), Some(41));
    }

    #[test]
    fn parses_diff_output() {
        let raw = "warning: noise\n\
            diff --git a/x.txt b/y.txt\nsimilarity index 90%\nrename from x.txt\nrename to y.txt\n--- a/x.txt\n+++ b/y.txt\n\
            @@ -1,2 +1,2 @@\n keep\n-old\n+new\n\\ No newline at end of file\n\
            diff --git a/img.png b/img.png\nnew file mode 100644\nindex 0000000..1111111\nBinary files /dev/null and b/img.png differ\n\
            diff --git a/d.txt b/d.txt\ndeleted file mode 100644\n--- a/d.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n";
        let files = parse_unified_diff(raw);
        assert_eq!(files.len(), 3);
        assert_eq!(files[0], FileDiff { path: "y.txt".into(), status: "modified", binary: false, insertions: 1, deletions: 1,
            diff: "@@ -1,2 +1,2 @@\n keep\n-old\n+new\n\\ No newline at end of file\n".into() });
        assert_eq!(files[1], FileDiff::binary_added("img.png"));
        assert_eq!(files[2], FileDiff { path: "d.txt".into(), status: "deleted", binary: false, insertions: 0, deletions: 1, diff: "@@ -1 +0,0 @@\n-gone\n".into() });
        assert!(parse_unified_diff("").is_empty());
    }

    #[test]
    fn parses_status_output() {
        // The old name after a rename is skipped, even when it looks like an entry.
        let (untracked, tracked) = parse_status("R  new name.txt\0?? odd\0 M m.txt\0?? dir/a b.txt\0!! ignored/\0");
        assert_eq!(untracked, ["dir/a b.txt"]);
        assert!(tracked);
        let (untracked, tracked) = parse_status("?? a\0!! b\0");
        assert_eq!(untracked, ["a"]);
        assert!(!tracked);
        assert_eq!(parse_status(""), (Vec::new(), false));
    }
}

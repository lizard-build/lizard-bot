//! What a tool call needs: a yes at once, the user's word, or a no. The modes mean what they
//! mean in Claude Code.

use super::convert::absolute;
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, PartialEq)]
pub enum Say { Yes, Ask, No(&'static str) }

pub struct Rules {
    pub mode: String,
    /// Where files may be read, and in acceptEdits written, without an ask: the chat's folder,
    /// attachments; skills are for reading only.
    pub roots: Vec<PathBuf>,
    pub readable: Vec<PathBuf>,
    /// Tools the host allows in this mode, and those the user allowed for this session.
    pub flag: HashSet<String>,
    pub session: HashSet<String>,
}

/// Commands that only read, whatever their arguments.
const READERS: [&str; 14] = ["ls", "pwd", "cat", "head", "tail", "wc", "grep", "stat", "du", "df", "whoami", "which", "echo", "cut"];

impl Rules {
    /// `name` and `input` as Claude Code has them (convert::tool_out).
    pub fn say(&self, name: &str, input: &Value, cwd: &str) -> Say {
        if self.mode == "bypassPermissions" || name == "ToolSearch" { return Say::Yes; }
        let file = input["file_path"].as_str().unwrap_or("");
        let reads = match name {
            "Read" => self.under(file, cwd, &[&self.roots, &self.readable]),
            "Bash" => self.only_reads(input["command"].as_str().unwrap_or(""), cwd),
            _ => false,
        };
        if reads { return Say::Yes; }
        if self.mode == "plan" && matches!(name, "Bash" | "Edit" | "Write") {
            return Say::No("Plan mode: nothing may change yet, and commands may only read. Reply with the plan; the user leaves plan mode to have it carried out.");
        }
        if self.flag.contains(name) || self.session.contains(name) { return Say::Yes; }
        if self.mode == "acceptEdits" && matches!(name, "Edit" | "Write") && self.under(file, cwd, &[&self.roots]) && !guarded(file) { return Say::Yes; }
        if self.mode == "dontAsk" { return Say::No("This chat allows only tools that need no permission."); }
        Say::Ask
    }

    fn under(&self, path: &str, cwd: &str, roots: &[&Vec<PathBuf>]) -> bool {
        let Some(at) = real(Path::new(&absolute(path, cwd))) else { return false };
        roots.iter().flat_map(|r| r.iter()).any(|r| at.starts_with(real(r).as_deref().unwrap_or(r)))
    }

    /// A pipe of commands that only read, on files the chat may read. Anything the shell would
    /// expand or chain is not one.
    fn only_reads(&self, command: &str, cwd: &str) -> bool {
        if command.trim().is_empty() || command.contains(['\n', '\r', ';', '&', '<', '>', '$', '`', '\\', '(', ')', '{', '}', '!', '#', '*', '?', '[']) { return false; }
        command.split('|').all(|part| {
            let Some(words) = words(part) else { return false };
            let Some((first, rest)) = words.split_first() else { return false };
            READERS.contains(&first.as_str()) && rest.iter().all(|w| {
                // `--file=/x` and `-f/x` name files too.
                let path = if w.starts_with('-') { w.find(['/', '~']).map_or("", |i| &w[i..]) } else { w.as_str() };
                path.is_empty() || first == "echo" || self.under(path, cwd, &[&self.roots, &self.readable])
            })
        })
    }
}

/// Git's and the agents' own files: a change there can run code later.
fn guarded(path: &str) -> bool {
    Path::new(path).components().any(|c| matches!(c, Component::Normal(n) if [".git", ".claude", ".pi", ".vscode", ".husky", ".mcp.json"].iter().any(|g| n == *g)))
}

/// The path with links followed as far as it exists.
fn real(path: &Path) -> Option<PathBuf> {
    let mut left = Vec::new();
    let mut at = path.to_path_buf();
    loop {
        if let Ok(found) = at.canonicalize() {
            return Some(left.iter().rev().fold(found, |p: PathBuf, n: &std::ffi::OsString| p.join(n)));
        }
        // A link to nowhere yet, or `..` past a folder that is not there: no telling.
        if at.is_symlink() { return None; }
        left.push(at.file_name()?.to_owned());
        if !at.pop() { return None; }
    }
}

/// A command's words, quotes taken off. None when a quote is left open.
fn words(text: &str) -> Option<Vec<String>> {
    let (mut out, mut word, mut quote): (Vec<String>, Option<String>, Option<char>) = (Vec::new(), None, None);
    for c in text.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => word.get_or_insert_default().push(c),
            None if c == '"' || c == '\'' => { quote = Some(c); word.get_or_insert_default(); }
            None if c.is_whitespace() => out.extend(word.take()),
            None => word.get_or_insert_default().push(c),
        }
    }
    out.extend(word.take());
    quote.is_none().then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn asks_as_claude_code_does() {
        let dir = std::env::temp_dir().join(format!("lb-pi-rules-{}", std::process::id()));
        let cwd = dir.join("app");
        std::fs::create_dir_all(cwd.join(".git")).unwrap();
        std::fs::write(dir.join("secret"), "x").unwrap();
        let _ = std::os::unix::fs::symlink(dir.join("secret"), cwd.join("link"));
        let at = cwd.to_string_lossy().into_owned();
        let mut r = Rules { mode: "default".into(), roots: vec![cwd.clone()], readable: vec![], flag: HashSet::new(), session: HashSet::new() };
        let bash = |r: &Rules, c: &str| r.say("Bash", &json!({ "command": c }), &at);
        let file = |r: &Rules, n: &str, p: &str| r.say(n, &json!({ "file_path": cwd.join(p) }), &at);
        for c in ["ls", "ls -la src | head -5", "grep -rn 'a b' .", "echo \"/etc hi\"", "cat new/file.txt"] { assert_eq!(bash(&r, c), Say::Yes, "{c}"); }
        for c in ["rm a", "ls; rm a", "ls > a", "cat ../secret", "cat link", "cat /etc/passwd", "cat ~/.ssh/id", "grep -f/etc/passwd a", "grep --file=/etc/passwd a",
            "ls\nrm a", "echo $(rm a)", "cat 'a", "X=1 ls", "ls || rm a", "find . -delete", "git status", "ls & rm a", "cat *"] { assert_eq!(bash(&r, c), Say::Ask, "{c}"); }
        assert_eq!(file(&r, "Read", "a.txt"), Say::Yes);
        assert_eq!(file(&r, "Read", "link"), Say::Ask);
        assert_eq!(file(&r, "Read", "../secret"), Say::Ask);
        assert_eq!(file(&r, "Write", "a.txt"), Say::Ask);
        r.mode = "acceptEdits".into();
        assert_eq!(file(&r, "Write", "new/a.txt"), Say::Yes);
        assert_eq!(file(&r, "Edit", ".git/config"), Say::Ask);
        assert_eq!(file(&r, "Edit", "link"), Say::Ask);
        assert_eq!(bash(&r, "rm a"), Say::Ask);
        assert_eq!(r.say("mcp__mac__shell", &json!({}), &at), Say::Ask);
        r.session.insert("mcp__mac__shell".into());
        assert_eq!(r.say("mcp__mac__shell", &json!({}), &at), Say::Yes);
        r.mode = "plan".into();
        r.session.insert("Bash".into());
        assert!(matches!(bash(&r, "rm a"), Say::No(_)) && matches!(file(&r, "Write", "a.txt"), Say::No(_)));
        assert_eq!(bash(&r, "ls"), Say::Yes);
        r.mode = "dontAsk".into();
        assert!(matches!(file(&r, "Write", "a.txt"), Say::No(_)));
        r.mode = "bypassPermissions".into();
        assert_eq!(bash(&r, "rm a"), Say::Yes);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

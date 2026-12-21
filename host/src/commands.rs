//! The slash commands, skills and plugins a folder offers: the panel's "/" menu and its Skills
//! view (`listSkills`, and the `commands` frame the host sends after every start).
//!
//! claude names them only in its `system/init` line, which comes after the first user message,
//! so a new chat would have nothing to show. A throwaway claude in plan mode gets "hi" and is
//! killed the moment init arrives, before the model is asked anything, so it costs nothing.
//! The lists depend on the folder alone. They are kept in the state folder (commands.json), and
//! every chat's own init brings its folder's up to date, so a folder is probed once.

use crate::log;
use crate::util::str_of;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};

/// What claude's init lists for a folder.
#[derive(Clone, Debug, PartialEq)]
pub struct Commands {
    /// Slash command names, without the "/".
    pub list: Vec<Value>,
    pub skills: Vec<Value>,
    /// `{ name, source }` for each plugin (claude also sends its path, which the panel never uses).
    pub plugins: Vec<Value>,
}

/// The frame the panel takes the lists from; it keeps them for the chat whose folder is `cwd`.
pub fn frame(id: &str, cwd: &str, c: &Commands) -> Value {
    json!({ "type": "commands", "id": id, "agent": "claude", "cwd": cwd, "list": c.list, "skills": c.skills, "plugins": c.plugins })
}

/// The lists from one stream-json line: only a `system/init` that has `slash_commands`.
pub fn from_init(line: &Value) -> Option<Commands> {
    if str_of(line, "type") != Some("system") || str_of(line, "subtype") != Some("init") {
        return None;
    }
    let list = line.get("slash_commands")?.as_array()?.clone();
    let skills = line.get("skills").and_then(Value::as_array).cloned().unwrap_or_default();
    let plugins = line.get("plugins").and_then(Value::as_array).map(|ps| ps.iter().map(plugin).collect()).unwrap_or_default();
    Some(Commands { list, skills, plugins })
}

fn plugin(p: &Value) -> Value {
    let mut out = Map::new();
    for key in ["name", "source"] {
        if let Some(v) = p.get(key) {
            out.insert(key.into(), v.clone());
        }
    }
    Value::Object(out)
}

/// The folder a request is about: its `cwd`, else the user's home (as in Node).
pub fn folder(cwd: Option<&str>, home: &Path) -> String {
    cwd.filter(|c| !c.is_empty()).map(str::to_owned).unwrap_or_else(|| home.to_string_lossy().into_owned())
}

// ---- the cache --------------------------------------------------------------------------------

/// Each folder's lists, and the chats waiting on a probe that is still running. The daemon owns
/// it in its loop; probes run as tasks and hand their result back through `finish`.
#[derive(Default)]
pub struct Cache {
    path: Option<PathBuf>,
    lists: HashMap<String, Commands>,
    waiting: HashMap<String, Vec<String>>,
}

/// What to do for a chat that wants a folder's lists.
#[derive(Debug, PartialEq)]
pub enum Next {
    /// The lists are known: send this `commands` frame.
    Send(Value),
    /// Nobody is looking yet: run a probe and pass its result to `Cache::finish`.
    Probe,
    /// A probe for this folder is running; this chat gets its result too.
    Wait,
}

impl Cache {
    /// The lists an earlier host left at `path`, where changes are kept from now on.
    pub fn open(path: PathBuf) -> Cache {
        let mut lists = HashMap::new();
        for (cwd, v) in crate::util::read_json(&path).as_object().into_iter().flatten() {
            let get = |k: &str| v.get(k).and_then(Value::as_array).cloned();
            if let (Some(list), Some(skills), Some(plugins)) = (get("list"), get("skills"), get("plugins")) {
                lists.insert(cwd.clone(), Commands { list, skills, plugins });
            }
        }
        Cache { path: Some(path), lists, waiting: HashMap::new() }
    }

    /// A chat's own init names its folder's lists as they are now.
    pub fn learn(&mut self, cwd: &str, line: &Value) {
        let Some(c) = from_init(line).filter(|c| self.lists.get(cwd) != Some(c)) else { return };
        self.lists.insert(cwd.to_owned(), c);
        self.save();
    }

    fn save(&self) {
        let Some(path) = &self.path else { return };
        let all: Map<String, Value> = self.lists.iter()
            .map(|(cwd, c)| (cwd.clone(), json!({ "list": c.list, "skills": c.skills, "plugins": c.plugins }))).collect();
        let _ = crate::util::write_private(path, Value::Object(all).to_string().as_bytes());
    }

    pub fn request(&mut self, id: &str, cwd: &str) -> Next {
        if let Some(c) = self.lists.get(cwd) {
            return Next::Send(frame(id, cwd, c));
        }
        // Two chats opening the same folder share one throwaway claude.
        if let Some(ids) = self.waiting.get_mut(cwd) {
            if !ids.iter().any(|w| w == id) {
                ids.push(id.to_owned());
            }
            return Next::Wait;
        }
        self.waiting.insert(cwd.to_owned(), vec![id.to_owned()]);
        Next::Probe
    }

    /// A probe ended: the frames for every chat that waited. A failed probe answers nobody, as
    /// in Node (the panel gives up on its own after 20 s); the next request starts a new one.
    pub fn finish(&mut self, cwd: &str, found: Option<Commands>) -> Vec<Value> {
        let ids = self.waiting.remove(cwd).unwrap_or_default();
        let Some(c) = found else {
            log!("commands probe for {cwd} found nothing");
            return Vec::new();
        };
        log!("harvested {} commands, {} skills, {} plugins for {cwd}", c.list.len(), c.skills.len(), c.plugins.len());
        let frames = ids.iter().map(|id| frame(id, cwd, &c)).collect();
        self.lists.insert(cwd.to_owned(), c);
        self.save();
        frames
    }
}

// ---- the probe --------------------------------------------------------------------------------

/// One throwaway claude that reports a folder's lists.
pub struct Probe {
    /// How claude starts: the program and any arguments before claude's own; `["claude"]` in
    /// the daemon.
    pub launcher: Vec<String>,
    pub cwd: String,
    /// The chat's model, so model-specific commands match (none for `listSkills`).
    pub model: Option<String>,
    /// A bundled plugin the chats get with --plugin-dir (Node: its skills/lizard), if any.
    pub plugin_dir: Option<PathBuf>,
    /// Added to the daemon's own environment; pass what the chats' claude gets.
    pub env: Vec<(String, String)>,
    pub timeout: Duration,
}

impl Probe {
    /// A probe as the Node host runs it: claude from PATH, given up after 9 s.
    pub fn new(cwd: &str, model: Option<String>) -> Probe {
        Probe {
            launcher: vec!["claude".into()],
            cwd: cwd.to_owned(),
            // "default" is claude's own default: the daemon leaves it off the chat's claude too.
            model: model.filter(|m| !m.is_empty() && m != "default"),
            plugin_dir: None,
            env: vec![("IS_SANDBOX".into(), "1".into()), ("CLAUDE_CODE_ENTRYPOINT".into(), "lizard-chat".into())],
            timeout: Duration::from_secs(9),
        }
    }

    /// claude's arguments, as in Node's harvest.
    pub fn args(&self) -> Vec<String> {
        let mut args: Vec<String> = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-mode", "plan"]
            .iter().map(|a| a.to_string()).collect();
        if let Some(m) = &self.model {
            args.extend(["--model".into(), m.clone()]);
        }
        if let Some(d) = &self.plugin_dir {
            args.extend(["--plugin-dir".into(), d.to_string_lossy().into_owned()]);
        }
        args
    }

    /// The folder's lists, or `None` when claude won't start, exits or stays silent past the
    /// timeout. claude is killed either way.
    pub async fn run(self) -> Option<Commands> {
        let (program, before) = self.launcher.split_first()?;
        let mut cmd = Command::new(program);
        cmd.args(before).args(self.args()).current_dir(&self.cwd)
            .envs(self.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            // Nobody reads stderr, so it must not fill a pipe.
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                log!("commands probe in {}: {e}", self.cwd);
                return None;
            }
        };
        let found = tokio::time::timeout(self.timeout, read_init(&mut child)).await.ok().flatten();
        let _ = child.kill().await;
        found
    }
}

/// Sends "hi" (claude prints init only once a message comes) and reads up to the init line.
/// stdin stays open until then: a closed stdin would end claude before it answers.
async fn read_init(child: &mut Child) -> Option<Commands> {
    let mut stdin = child.stdin.take()?;
    let hi = json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "text", "text": "hi" }] } });
    let _ = stdin.write_all(format!("{hi}\n").as_bytes()).await;
    let _ = stdin.flush().await;
    let mut out = BufReader::new(child.stdout.take()?);
    let mut line = Vec::new();
    loop {
        line.clear();
        if out.read_until(b'\n', &mut line).await.ok()? == 0 {
            return None;
        }
        let Ok(v) = serde_json::from_slice::<Value>(&line) else { continue };
        if let Some(found) = from_init(&v) {
            return Some(found);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    /// Stands in for claude: after the first message it notes its arguments, stdin, folder and
    /// HOME, prints a hook line and then init, and waits to be killed. It runs through `sh -c`,
    /// so no script file is written and then executed (a race with forks in parallel tests).
    const FAKE: &str = r#"read -r line
printf '%s\n' "$*" > "$HOME/args"
printf '%s\n' "$line" > "$HOME/stdin"
pwd > "$HOME/cwd"
echo 'not json'
echo '{"type":"system","subtype":"hook_started"}'
echo '{"type":"system","subtype":"init","session_id":"s","slash_commands":["compact","review"],"skills":["lizard"],"plugins":[{"name":"p","source":"p@m","path":"/x"},{"name":"q"}]}'
exec sleep 30"#;

    struct Tmp(PathBuf);

    impl Tmp {
        fn new(name: &str) -> Tmp {
            let dir = std::env::temp_dir().join(format!("lizard-bot-cmd-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("home")).unwrap();
            std::fs::create_dir_all(dir.join("proj")).unwrap();
            Tmp(dir)
        }
    }

    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn fake(script: &str, t: &Tmp, model: Option<&str>) -> Probe {
        let mut p = Probe::new(t.0.join("proj").to_str().unwrap(), model.map(str::to_owned));
        p.launcher = vec!["/bin/sh".into(), "-c".into(), script.into(), "claude".into()];
        p.env.push(("HOME".into(), t.0.join("home").to_string_lossy().into_owned()));
        p
    }

    fn noted(t: &Tmp, name: &str) -> String {
        std::fs::read_to_string(t.0.join("home").join(name)).unwrap().trim_end().to_owned()
    }

    #[tokio::test]
    async fn probe_reads_init_and_kills_claude() {
        let t = Tmp::new("probe");
        let mut probe = fake(FAKE, &t, Some("sonnet"));
        probe.plugin_dir = Some(PathBuf::from("/opt/skills/lizard"));
        let started = Instant::now();
        let found = probe.run().await.expect("the init line");
        // Killed at init, not left to its 30 s sleep.
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(found.list, vec![json!("compact"), json!("review")]);
        assert_eq!(found.skills, vec![json!("lizard")]);
        assert_eq!(found.plugins, vec![json!({ "name": "p", "source": "p@m" }), json!({ "name": "q" })]);
        assert_eq!(noted(&t, "args"), "-p --input-format stream-json --output-format stream-json --verbose --permission-mode plan --model sonnet --plugin-dir /opt/skills/lizard");
        let hi: Value = serde_json::from_str(&noted(&t, "stdin")).unwrap();
        assert_eq!(hi, json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "text", "text": "hi" }] } }));
        assert!(noted(&t, "cwd").ends_with("/proj"));
    }

    #[test]
    fn the_default_model_and_no_model_add_no_flag() {
        for model in [None, Some("default".to_owned()), Some(String::new())] {
            let args = Probe::new("/w", model).args();
            assert!(!args.contains(&"--model".to_owned()), "{args:?}");
            assert_eq!(args.last().map(String::as_str), Some("plan"));
        }
    }

    #[tokio::test]
    async fn probe_gives_up_on_a_claude_without_init() {
        let t = Tmp::new("silent");
        // Exits after an init with no command list.
        let quits = fake(r#"read -r line; echo '{"type":"system","subtype":"init","session_id":"s"}'"#, &t, None);
        assert_eq!(quits.run().await, None);
        // Says nothing at all: the timeout ends it.
        let mut mute = fake("exec sleep 30", &t, None);
        mute.timeout = Duration::from_millis(300);
        let started = Instant::now();
        assert_eq!(mute.run().await, None);
        assert!(started.elapsed() < Duration::from_secs(5));
        // No such program.
        let mut missing = Probe::new(t.0.to_str().unwrap(), None);
        missing.launcher = vec![t.0.join("no-claude").to_string_lossy().into_owned()];
        assert_eq!(missing.run().await, None);
    }

    #[test]
    fn init_lines_only() {
        assert_eq!(from_init(&json!({ "type": "system", "subtype": "hook_started", "slash_commands": [] })), None);
        assert_eq!(from_init(&json!({ "type": "assistant", "slash_commands": [] })), None);
        assert_eq!(from_init(&json!({ "type": "system", "subtype": "init", "slash_commands": "x" })), None);
        let bare = from_init(&json!({ "type": "system", "subtype": "init", "slash_commands": ["a"] })).unwrap();
        assert_eq!(bare, Commands { list: vec![json!("a")], skills: vec![], plugins: vec![] });
    }

    #[test]
    fn cache_runs_one_probe_per_folder() {
        let mut cache = Cache::default();
        let c = Commands { list: vec![json!("compact")], skills: vec![json!("s")], plugins: vec![json!({ "name": "p", "source": "m" })] };
        assert_eq!(cache.request("a", "/w/app"), Next::Probe);
        assert_eq!(cache.request("b", "/w/app"), Next::Wait);
        assert_eq!(cache.request("a", "/w/app"), Next::Wait);
        assert_eq!(cache.request("a", "/w/other"), Next::Probe);

        let frames = cache.finish("/w/app", Some(c.clone()));
        assert_eq!(frames.len(), 2, "each waiting chat once");
        assert_eq!(frames[0], json!({ "type": "commands", "id": "a", "agent": "claude", "cwd": "/w/app",
            "list": ["compact"], "skills": ["s"], "plugins": [{ "name": "p", "source": "m" }] }));
        assert_eq!(frames[1]["id"], "b");
        // From now on straight from the cache.
        match cache.request("c", "/w/app") {
            Next::Send(f) => assert_eq!((f["id"].as_str(), f["list"].clone()), (Some("c"), json!(["compact"]))),
            other => panic!("{other:?}"),
        }

        // A failed probe answers nobody and the next request tries again.
        assert!(cache.finish("/w/other", None).is_empty());
        assert_eq!(cache.request("a", "/w/other"), Next::Probe);
    }

    #[test]
    fn the_lists_outlive_the_host() {
        let t = Tmp::new("keep");
        let path = t.0.join("commands.json");
        let mut cache = Cache::open(path.clone());
        let init = |name: &str| json!({ "type": "system", "subtype": "init", "slash_commands": [name], "skills": [], "plugins": [] });
        cache.learn("/w", &init("one"));
        cache.learn("/w", &json!({ "type": "assistant" }));
        assert!(matches!(Cache::open(path.clone()).request("a", "/w"), Next::Send(f) if f["list"] == json!(["one"])));
        cache.learn("/w", &init("two"));
        assert!(matches!(Cache::open(path).request("a", "/w"), Next::Send(f) if f["list"] == json!(["two"])));
    }

    #[test]
    fn no_folder_means_home() {
        assert_eq!(folder(None, Path::new("/root")), "/root");
        assert_eq!(folder(Some(""), Path::new("/root")), "/root");
        assert_eq!(folder(Some("/w/app"), Path::new("/root")), "/w/app");
    }
}

//! The settings files the panel's Settings modal edits (`configRead` / `configWrite`): CLAUDE.md,
//! hooks, MCP servers and enabled plugins, for the project or for the user.
//!
//! The JSON files hold much more than the panel shows (sign-in data, projects, other settings),
//! so only one key is spliced in or out and every other key stays as it was, in its place.
//! Every write keeps the file it replaces as `<path>.bak`.

use crate::util::str_of;
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::ser::{Serialize, SerializeMap, SerializeSeq, Serializer};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// Where a key and scope live: a whole text file, or one key of a JSON file.
#[derive(Debug, PartialEq)]
pub struct Spec {
    pub path: PathBuf,
    /// The key inside a JSON file; `None` for a text file (CLAUDE.md).
    pub subkey: Option<&'static str>,
}

/// What the daemon knows about folders when a request comes in.
pub struct Folders<'a> {
    /// The user's home, for ~/.claude and ~/.claude.json.
    pub home: &'a Path,
    /// The chat's own folder: its session's, or the last one it started in.
    pub own: Option<&'a str>,
    /// Every folder a chat started in during this run.
    pub opened: &'a HashSet<String>,
}

/// The file for a key and scope; `None` for an unknown key, or a project scope with no folder
/// on disk. Any scope but "project" means the user's own files, as in the Node host.
pub fn resolve(key: &str, scope: &str, cwd: Option<&str>, home: &Path) -> Option<Spec> {
    let project = match scope {
        "project" => Some(Path::new(cwd.filter(|c| !c.is_empty() && Path::new(c).exists())?)),
        _ => None,
    };
    let user = home.join(".claude");
    let settings = || project.map_or_else(|| user.join("settings.json"), |d| d.join(".claude").join("settings.json"));
    let (path, subkey) = match key {
        "claudemd" => (project.map_or_else(|| user.join("CLAUDE.md"), |d| d.join("CLAUDE.md")), None),
        "hooks" => (settings(), Some("hooks")),
        "mcp" => (project.map_or_else(|| home.join(".claude.json"), |d| d.join(".mcp.json")), Some("mcpServers")),
        "plugins" => (settings(), Some("enabledPlugins")),
        _ => return None,
    };
    Some(Spec { path, subkey })
}

/// `configRead`: the file's text, or for a JSON file its one key as 2-space JSON (`{}` when
/// the file or the key is missing).
pub fn read(id: &str, msg: &Value, folders: &Folders) -> Value {
    let mut out = reply("configRead", id, msg);
    let Some(spec) = spec_for(msg, folders) else {
        return fail(out, "No project folder selected.");
    };
    let exists = spec.path.exists();
    let content = match spec.subkey {
        None if exists => std::fs::read(&spec.path).map(|b| String::from_utf8_lossy(&b).into_owned()).map_err(|e| e.to_string()),
        None => Ok(String::new()),
        Some(key) => read_json(&spec.path, exists).map(|whole| match whole.get(key) {
            Some(sub) if matches!(sub, Json::Object(_) | Json::Array(_)) => pretty(sub),
            _ => "{}".to_owned(),
        }),
    };
    out.insert("path".into(), json!(spec.path.to_string_lossy()));
    out.insert("exists".into(), json!(exists));
    match content {
        Ok(text) => {
            out.insert("ok".into(), json!(true));
            out.insert("content".into(), json!(text));
            Value::Object(out)
        }
        Err(e) => fail(out, &format!("Couldn't read this file: {e}")),
    }
}

/// `configWrite`: the panel's text as the whole file, or for a JSON file as one key spliced
/// into the rest of it (an empty object removes the key).
pub fn write(id: &str, msg: &Value, folders: &Folders) -> Value {
    let out = reply("configWrite", id, msg);
    let Some(spec) = spec_for(msg, folders) else {
        return fail(out, "No project folder selected.");
    };
    let raw = content_of(msg);
    let text = match spec.subkey {
        None => raw,
        Some(key) => match splice(&spec.path, key, &raw) {
            Ok(text) => text,
            Err(e) => return fail(out, &e),
        },
    };
    let mut out = out;
    out.insert("path".into(), json!(spec.path.to_string_lossy()));
    match save(&spec.path, &text) {
        Ok(()) => {
            out.insert("ok".into(), json!(true));
            Value::Object(out)
        }
        Err(e) => fail(out, &e.to_string()),
    }
}

/// The request's file. The panel's `cwd` counts only when a chat started in that folder during
/// this run, so a crafted message can't plant hooks, MCP servers or a CLAUDE.md in a folder that
/// would run them when opened later; otherwise the chat's own folder.
fn spec_for(msg: &Value, folders: &Folders) -> Option<Spec> {
    let asked = str_of(msg, "cwd").filter(|c| !c.is_empty() && folders.opened.contains(*c));
    let cwd = asked.or(folders.own);
    resolve(str_of(msg, "key").unwrap_or(""), str_of(msg, "scope").unwrap_or(""), cwd, folders.home)
}

/// The reply's echo of the request.
fn reply(kind: &str, id: &str, msg: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    out.insert("type".into(), json!(kind));
    out.insert("id".into(), json!(id));
    out.insert("agent".into(), json!("claude"));
    for key in ["key", "scope", "cwd", "requestId"] {
        if let Some(v) = msg.get(key) {
            out.insert(key.into(), v.clone());
        }
    }
    out
}

fn fail(mut out: Map<String, Value>, error: &str) -> Value {
    out.insert("ok".into(), json!(false));
    out.insert("error".into(), json!(error));
    Value::Object(out)
}

/// The panel's text, as Node's `String(content ?? "")` gives it for the usual types.
fn content_of(msg: &Value) -> String {
    match msg.get("content") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(v) => v.to_string(),
    }
}

/// A JSON file as the Node host reads it: missing or empty is `{}`.
fn read_json(path: &Path, exists: bool) -> Result<Json, String> {
    if !exists {
        return Ok(Json::Object(Vec::new()));
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&bytes);
    if text.is_empty() {
        return Ok(Json::Object(Vec::new()));
    }
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

/// The whole file with `key` set to the panel's object, checked first as JSON of its own.
fn splice(path: &Path, key: &str, raw: &str) -> Result<String, String> {
    let sub: Json = if raw.trim().is_empty() {
        Json::Object(Vec::new())
    } else {
        serde_json::from_str(raw).map_err(|e| format!("Invalid JSON: {e}"))?
    };
    let Json::Object(sub) = sub else {
        return Err("Expected a JSON object ({ … }) at the top level.".into());
    };
    const BROKEN: &str = "The existing file isn't valid JSON — fix it by hand first: ";
    let mut whole = match read_json(path, path.exists()) {
        Ok(Json::Object(entries)) => entries,
        // Node would drop the key silently (an array) or fail outright (null): say so instead.
        Ok(_) => return Err(format!("{BROKEN}it holds no JSON object at the top level")),
        Err(e) => return Err(format!("{BROKEN}{e}")),
    };
    match (whole.iter().position(|(k, _)| k == key), sub.is_empty()) {
        (Some(i), true) => {
            whole.remove(i);
        }
        (Some(i), false) => whole[i].1 = Json::Object(sub),
        (None, false) => whole.push((key.to_owned(), Json::Object(sub))),
        (None, true) => {}
    }
    Ok(pretty(&Json::Object(whole)) + "\n")
}

/// Writes the file after keeping the one it replaces as `<path>.bak`. The backup may hold
/// sign-in data (~/.claude.json), so it is owner-only; it is best effort and never blocks a save.
fn save(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    if path.exists() {
        if let Ok(old) = std::fs::read(path) {
            let _ = write_owner_only(&backup_path(path), &old);
        }
    }
    std::fs::write(path, text)
}

fn write_owner_only(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut f = std::fs::OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).open(path)?;
    f.write_all(data)?;
    // `mode` applies only to a new file; an older .bak may be looser.
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}

fn backup_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".bak");
    PathBuf::from(name)
}

/// `JSON.stringify(v, null, 2)`.
fn pretty(v: &Json) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default()
}

// ---- JSON in file order ----------------------------------------------------------------------

/// A JSON value whose objects keep their keys in file order, as JavaScript does. serde_json's
/// own map sorts keys, which would reorder a user's whole settings file on every save.
#[derive(Debug, PartialEq)]
enum Json {
    Null,
    Bool(bool),
    Number(serde_json::Number),
    String(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}

impl Json {
    fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Object(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Json, D::Error> {
        d.deserialize_any(JsonVisitor)
    }
}

struct JsonVisitor;

impl<'de> Visitor<'de> for JsonVisitor {
    type Value = Json;

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Json, E> {
        Ok(Json::Null)
    }

    fn visit_none<E: de::Error>(self) -> Result<Json, E> {
        Ok(Json::Null)
    }

    fn visit_bool<E: de::Error>(self, v: bool) -> Result<Json, E> {
        Ok(Json::Bool(v))
    }

    fn visit_i64<E: de::Error>(self, v: i64) -> Result<Json, E> {
        Ok(Json::Number(v.into()))
    }

    fn visit_u64<E: de::Error>(self, v: u64) -> Result<Json, E> {
        Ok(Json::Number(v.into()))
    }

    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Json, E> {
        serde_json::Number::from_f64(v).map(Json::Number).ok_or_else(|| E::custom("a number JSON can't hold"))
    }

    fn visit_str<E: de::Error>(self, v: &str) -> Result<Json, E> {
        Ok(Json::String(v.to_owned()))
    }

    fn visit_string<E: de::Error>(self, v: String) -> Result<Json, E> {
        Ok(Json::String(v))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Json, A::Error> {
        let mut items = Vec::new();
        while let Some(v) = seq.next_element()? {
            items.push(v);
        }
        Ok(Json::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Json, A::Error> {
        let mut entries: Vec<(String, Json)> = Vec::new();
        while let Some((k, v)) = map.next_entry::<String, Json>()? {
            // A repeated key keeps its first place and its last value, as in JSON.parse.
            match entries.iter_mut().find(|(key, _)| *key == k) {
                Some(slot) => slot.1 = v,
                None => entries.push((k, v)),
            }
        }
        Ok(Json::Object(entries))
    }
}

impl Serialize for Json {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Json::Null => s.serialize_unit(),
            Json::Bool(b) => s.serialize_bool(*b),
            Json::Number(n) => n.serialize(s),
            Json::String(t) => s.serialize_str(t),
            Json::Array(items) => {
                let mut seq = s.serialize_seq(Some(items.len()))?;
                for v in items {
                    seq.serialize_element(v)?;
                }
                seq.end()
            }
            Json::Object(entries) => {
                let mut map = s.serialize_map(Some(entries.len()))?;
                for (k, v) in entries {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// A home and a project folder of their own for each test (tests run in parallel).
    struct Tmp(PathBuf);

    impl Tmp {
        fn new(name: &str) -> Tmp {
            let dir = std::env::temp_dir().join(format!("lizard-bot-cfg-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("home")).unwrap();
            std::fs::create_dir_all(dir.join("proj")).unwrap();
            Tmp(dir)
        }
        fn home(&self) -> PathBuf {
            self.0.join("home")
        }
        fn proj(&self) -> String {
            self.0.join("proj").to_string_lossy().into_owned()
        }
    }

    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn opened(dirs: &[&str]) -> HashSet<String> {
        dirs.iter().map(|d| d.to_string()).collect()
    }

    fn msg(kind: &str, key: &str, scope: &str, cwd: &str, content: Option<&str>) -> Value {
        let mut m = json!({ "type": kind, "id": "c1", "key": key, "scope": scope, "cwd": cwd, "requestId": "r1" });
        if let Some(c) = content {
            m["content"] = json!(c);
        }
        m
    }

    fn file(path: impl AsRef<Path>) -> String {
        std::fs::read_to_string(path).unwrap()
    }

    #[test]
    fn each_key_and_scope_has_its_file() {
        let t = Tmp::new("paths");
        let (home, proj) = (t.home(), t.proj());
        let p = Path::new(&proj);
        let cases = [
            ("claudemd", "project", p.join("CLAUDE.md"), None),
            ("claudemd", "user", home.join(".claude/CLAUDE.md"), None),
            ("hooks", "project", p.join(".claude/settings.json"), Some("hooks")),
            ("hooks", "user", home.join(".claude/settings.json"), Some("hooks")),
            ("mcp", "project", p.join(".mcp.json"), Some("mcpServers")),
            ("mcp", "user", home.join(".claude.json"), Some("mcpServers")),
            ("plugins", "project", p.join(".claude/settings.json"), Some("enabledPlugins")),
            ("plugins", "user", home.join(".claude/settings.json"), Some("enabledPlugins")),
        ];
        for (key, scope, path, subkey) in cases {
            assert_eq!(resolve(key, scope, Some(proj.as_str()), &home), Some(Spec { path, subkey }), "{key} {scope}");
        }
        assert_eq!(resolve("nope", "user", None, &home), None);
        assert_eq!(resolve("hooks", "project", None, &home), None);
        assert_eq!(resolve("hooks", "project", Some("/no/such/folder"), &home), None);
        // The user's files need no folder.
        assert!(resolve("mcp", "user", None, &home).is_some());
    }

    #[test]
    fn each_key_and_scope_reads_back_what_was_written() {
        let t = Tmp::new("roundtrip");
        let (home, proj) = (t.home(), t.proj());
        let set = opened(&[proj.as_str()]);
        let folders = Folders { home: &home, own: None, opened: &set };
        for key in ["claudemd", "hooks", "mcp", "plugins"] {
            for scope in ["project", "user"] {
                let empty = read("c1", &msg("configRead", key, scope, &proj, None), &folders);
                assert_eq!(empty["ok"], true, "{key} {scope}: {empty}");
                // plugins shares settings.json with hooks, written just before.
                assert_eq!(empty["exists"], key == "plugins", "{key} {scope}");
                let content = if key == "claudemd" { format!("# {key} {scope}\n") } else { format!("{{\"{scope}\": {{\"n\": 1}}}}") };
                assert_eq!(empty["content"], if key == "claudemd" { "" } else { "{}" });

                let w = write("c1", &msg("configWrite", key, scope, &proj, Some(&content)), &folders);
                assert_eq!(w["ok"], true, "{key} {scope}: {w}");
                let path = w["path"].as_str().unwrap().to_owned();
                let r = read("c1", &msg("configRead", key, scope, &proj, None), &folders);
                assert_eq!(r["ok"], true);
                assert_eq!(r["exists"], true);
                assert_eq!(r["path"], path.as_str());
                let want = if key == "claudemd" { content.clone() } else { format!("{{\n  \"{scope}\": {{\n    \"n\": 1\n  }}\n}}") };
                assert_eq!(r["content"], want.as_str(), "{key} {scope}");
                if scope == "project" {
                    assert!(path.starts_with(&proj), "{path}");
                } else {
                    assert!(path.starts_with(home.to_str().unwrap()), "{path}");
                }
            }
        }
        // hooks and plugins share settings.json: both keys are there.
        let settings: Value = serde_json::from_str(&file(home.join(".claude/settings.json"))).unwrap();
        assert_eq!(settings["hooks"]["user"]["n"], 1);
        assert_eq!(settings["enabledPlugins"]["user"]["n"], 1);
    }

    #[test]
    fn splice_keeps_every_other_key_in_its_place() {
        let t = Tmp::new("splice");
        let home = t.home();
        let set = opened(&[]);
        let folders = Folders { home: &home, own: None, opened: &set };
        let path = home.join(".claude/settings.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, r#"{"$schema":"s","model":"opus","hooks":{"Old":[]},"env":{"Z":"1","A":"2"},"n":1.5}"#).unwrap();

        let hooks = r#"{"Stop": [{"hooks": [{"type": "command", "command": "say done"}]}], "Before": []}"#;
        let w = write("c1", &msg("configWrite", "hooks", "user", "", Some(hooks)), &folders);
        assert_eq!(w["ok"], true, "{w}");
        let want = "{\n  \"$schema\": \"s\",\n  \"model\": \"opus\",\n  \"hooks\": {\n    \"Stop\": [\n      {\n        \"hooks\": [\n          {\n            \"type\": \"command\",\n            \"command\": \"say done\"\n          }\n        ]\n      }\n    ],\n    \"Before\": []\n  },\n  \"env\": {\n    \"Z\": \"1\",\n    \"A\": \"2\"\n  },\n  \"n\": 1.5\n}\n";
        assert_eq!(file(&path), want);

        // A new key goes last; an empty object (or nothing) removes the key.
        write("c1", &msg("configWrite", "plugins", "user", "", Some(r#"{"x@y": true}"#)), &folders);
        assert!(file(&path).ends_with("\"enabledPlugins\": {\n    \"x@y\": true\n  }\n}\n"));
        write("c1", &msg("configWrite", "hooks", "user", "", Some("{}")), &folders);
        write("c1", &msg("configWrite", "plugins", "user", "", Some("  ")), &folders);
        assert_eq!(file(&path), "{\n  \"$schema\": \"s\",\n  \"model\": \"opus\",\n  \"env\": {\n    \"Z\": \"1\",\n    \"A\": \"2\"\n  },\n  \"n\": 1.5\n}\n");

        // A key that holds no object reads as {}; an array is shown as it is.
        std::fs::write(&path, r#"{"hooks":"oops","enabledPlugins":[1]}"#).unwrap();
        assert_eq!(read("c1", &msg("configRead", "hooks", "user", "", None), &folders)["content"], "{}");
        assert_eq!(read("c1", &msg("configRead", "plugins", "user", "", None), &folders)["content"], "[\n  1\n]");
    }

    #[test]
    fn a_write_backs_up_the_old_file_owner_only() {
        let t = Tmp::new("backup");
        let (home, proj) = (t.home(), t.proj());
        let set = opened(&[proj.as_str()]);
        let folders = Folders { home: &home, own: None, opened: &set };
        let path = Path::new(&proj).join("CLAUDE.md");
        let bak = Path::new(&proj).join("CLAUDE.md.bak");

        write("c1", &msg("configWrite", "claudemd", "project", &proj, Some("one")), &folders);
        assert!(!bak.exists(), "nothing to back up the first time");
        std::fs::write(&bak, "stale").unwrap();
        std::fs::set_permissions(&bak, std::fs::Permissions::from_mode(0o644)).unwrap();
        write("c1", &msg("configWrite", "claudemd", "project", &proj, Some("two")), &folders);
        assert_eq!(file(&path), "two");
        assert_eq!(file(&bak), "one");
        assert_eq!(std::fs::metadata(&bak).unwrap().permissions().mode() & 0o777, 0o600);

        let mcp = home.join(".claude.json");
        std::fs::write(&mcp, r#"{"oauthAccount":{"id":"x"}}"#).unwrap();
        write("c1", &msg("configWrite", "mcp", "user", "", Some(r#"{"s":{"command":"x"}}"#)), &folders);
        assert_eq!(file(home.join(".claude.json.bak")), r#"{"oauthAccount":{"id":"x"}}"#);
        assert_eq!(std::fs::metadata(home.join(".claude.json.bak")).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn only_folders_opened_in_this_run_are_touched() {
        let t = Tmp::new("opened");
        let (home, proj) = (t.home(), t.proj());
        let other = t.0.join("other");
        std::fs::create_dir_all(&other).unwrap();
        let other = other.to_string_lossy().into_owned();

        // Not opened, and the chat has no folder of its own: refused.
        let none = opened(&[]);
        let folders = Folders { home: &home, own: None, opened: &none };
        let w = write("c1", &msg("configWrite", "hooks", "project", &other, Some(r#"{"a":{}}"#)), &folders);
        assert_eq!(w["ok"], false);
        assert_eq!(w["error"], "No project folder selected.");
        assert!(w.get("path").is_none());
        assert!(!Path::new(&other).join(".claude").exists());
        let r = read("c1", &msg("configRead", "claudemd", "project", &other, None), &folders);
        assert_eq!(r["ok"], false);
        assert_eq!(r["error"], "No project folder selected.");

        // Not opened, but the chat has its own folder: the write goes there instead.
        let folders = Folders { home: &home, own: Some(proj.as_str()), opened: &none };
        let w = write("c1", &msg("configWrite", "claudemd", "project", &other, Some("mine")), &folders);
        assert_eq!(w["ok"], true);
        assert_eq!(file(Path::new(&proj).join("CLAUDE.md")), "mine");
        assert!(!Path::new(&other).join("CLAUDE.md").exists());

        // Opened in this run: the panel's folder counts.
        let both = opened(&[proj.as_str(), other.as_str()]);
        let folders = Folders { home: &home, own: Some(proj.as_str()), opened: &both };
        write("c1", &msg("configWrite", "claudemd", "project", &other, Some("theirs")), &folders);
        assert_eq!(file(Path::new(&other).join("CLAUDE.md")), "theirs");

        // The user's own files need no folder at all.
        let folders = Folders { home: &home, own: None, opened: &none };
        let w = write("c1", &msg("configWrite", "claudemd", "user", "", Some("me")), &folders);
        assert_eq!(w["ok"], true);
        assert_eq!(file(home.join(".claude/CLAUDE.md")), "me");
    }

    #[test]
    fn bad_json_is_refused_and_nothing_changes() {
        let t = Tmp::new("invalid");
        let (home, proj) = (t.home(), t.proj());
        let set = opened(&[proj.as_str()]);
        let folders = Folders { home: &home, own: None, opened: &set };
        let path = Path::new(&proj).join(".mcp.json");

        let w = write("c1", &msg("configWrite", "mcp", "project", &proj, Some("{nope")), &folders);
        assert_eq!(w["ok"], false);
        assert!(w["error"].as_str().unwrap().starts_with("Invalid JSON: "), "{w}");
        assert!(w.get("path").is_none());
        for top in ["[1]", "3", "\"s\"", "null"] {
            let w = write("c1", &msg("configWrite", "mcp", "project", &proj, Some(top)), &folders);
            assert_eq!(w["error"], "Expected a JSON object ({ … }) at the top level.", "{top}");
        }
        assert!(!path.exists());

        std::fs::write(&path, "{broken").unwrap();
        let w = write("c1", &msg("configWrite", "mcp", "project", &proj, Some(r#"{"a":{}}"#)), &folders);
        assert_eq!(w["ok"], false);
        assert!(w["error"].as_str().unwrap().starts_with("The existing file isn't valid JSON — fix it by hand first: "), "{w}");
        assert_eq!(file(&path), "{broken");
        assert!(!Path::new(&proj).join(".mcp.json.bak").exists());

        let r = read("c1", &msg("configRead", "mcp", "project", &proj, None), &folders);
        assert_eq!(r["ok"], false);
        assert_eq!(r["exists"], true);
        assert_eq!(r["path"], path.to_str().unwrap());
        assert!(r["error"].as_str().unwrap().starts_with("Couldn't read this file: "), "{r}");

        // A file that holds no object can't take a key.
        std::fs::write(&path, "[]").unwrap();
        let w = write("c1", &msg("configWrite", "mcp", "project", &proj, Some(r#"{"a":{}}"#)), &folders);
        assert_eq!(w["ok"], false);
        assert_eq!(file(&path), "[]");

        // An empty file is an empty object.
        std::fs::write(&path, "").unwrap();
        let w = write("c1", &msg("configWrite", "mcp", "project", &proj, Some(r#"{"a":{}}"#)), &folders);
        assert_eq!(w["ok"], true, "{w}");
        assert_eq!(file(&path), "{\n  \"mcpServers\": {\n    \"a\": {}\n  }\n}\n");
    }

    #[test]
    fn replies_echo_the_request() {
        let t = Tmp::new("echo");
        let (home, proj) = (t.home(), t.proj());
        let set = opened(&[proj.as_str()]);
        let folders = Folders { home: &home, own: None, opened: &set };
        let r = read("tab-7", &msg("configRead", "hooks", "project", &proj, None), &folders);
        assert_eq!(r["type"], "configRead");
        assert_eq!(r["id"], "tab-7");
        assert_eq!(r["key"], "hooks");
        assert_eq!(r["scope"], "project");
        assert_eq!(r["agent"], "claude");
        assert_eq!(r["cwd"], proj.as_str());
        assert_eq!(r["requestId"], "r1");
        let w = write("tab-7", &msg("configWrite", "hooks", "project", &proj, Some("{}")), &folders);
        assert_eq!(w["type"], "configWrite");
        assert_eq!(w["requestId"], "r1");
        assert!(w.get("exists").is_none());
        // No cwd or requestId in the request: none in the reply.
        let bare = read("c1", &json!({ "type": "configRead", "key": "claudemd", "scope": "user" }), &folders);
        assert!(bare.get("cwd").is_none() && bare.get("requestId").is_none());
        assert_eq!(bare["ok"], true);
    }
}

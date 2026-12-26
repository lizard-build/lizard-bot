//! What every `claude` this host starts gets: its environment and its briefing.
//!
//! The same as Lizard Studio's host (claude-host.mjs `buildChildEnv`, `withAgentEnv`, the
//! hints), so a chat behaves the same in Lizard Crew as in Studio.

use crate::util::{home, read_json};
use serde_json::Value;
use std::path::{Path, PathBuf};
use tokio::process::Command;

/// Gives a `claude` command the host's environment plus what Claude Code expects, and the
/// agent logins connected on the Lizard project's Agents page.
pub fn apply_env(cmd: &mut Command) {
    for (k, v) in child_env() {
        cmd.env(k, v);
    }
}

pub fn child_env() -> Vec<(String, String)> {
    let home = home();
    let mut env: Vec<(String, String)> = Vec::new();
    let path = std::env::var("PATH").unwrap_or_default();
    let mut parts: Vec<String> = path.split(':').filter(|p| !p.is_empty()).map(str::to_owned).collect();
    for extra in ["/usr/local/bin".to_owned(), "/usr/bin".into(), "/bin".into(), home.join(".local/bin").to_string_lossy().into_owned()] {
        if !parts.contains(&extra) {
            parts.push(extra);
        }
    }
    env.push(("PATH".into(), parts.join(":")));
    env.push(("HOME".into(), home.to_string_lossy().into_owned()));
    if std::env::var_os("TERM").is_none() {
        env.push(("TERM".into(), "xterm-256color".into()));
    }
    if std::env::var_os("SHELL").is_none() {
        env.push(("SHELL".into(), "/bin/bash".into()));
    }
    env.push(("CLAUDE_CODE_ENTRYPOINT".into(), "lizard-chat".into()));
    if let Some(file) = TOOL_ENV.get().filter(|_| std::env::var_os("CLAUDE_ENV_FILE").is_none()) {
        env.push(("CLAUDE_ENV_FILE".into(), file.to_string_lossy().into_owned()));
    }
    env.push(("IS_SANDBOX".into(), "1".into()));
    env.push(("LIZARD_STUDIO_CLOUD".into(), "1".into()));
    env.extend(agent_env(&home));
    env
}

/// The CLAUDE_CODE_ENTRYPOINT of what an agent runs in its shell. A `claude -p` there would take
/// the chat's own "lizard-chat" and look like a chat of the user's in the list
/// (transcript::message_chats).
pub const TOOL_ENTRYPOINT: &str = "lizard-tool";
static TOOL_ENV: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Writes the script Claude Code sources before each shell command (CLAUDE_ENV_FILE).
pub fn mark_tools(state: &Path) {
    let file = state.join("tool-env.sh");
    match std::fs::write(&file, format!("export CLAUDE_CODE_ENTRYPOINT={TOOL_ENTRYPOINT}\n")) {
        Ok(()) => { let _ = TOOL_ENV.set(file); }
        Err(e) => crate::log!("tool env: {e}"),
    }
}

/// ~/.lizard-studio/agent-env.json, written by Lizard (POST /api/studio/agent-env, which the
/// app calls on every connect): the logins connected on the project's Agents page, e.g.
/// CLAUDE_CODE_OAUTH_TOKEN. Read at each start, so a login connected later counts from the
/// next chat without a host restart.
pub fn agent_env(home: &Path) -> Vec<(String, String)> {
    let Ok(text) = std::fs::read_to_string(home.join(".lizard-studio").join("agent-env.json")) else { return Vec::new() };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    map.into_iter()
        .filter(|(k, _)| is_env_name(k))
        .filter_map(|(k, v)| v.as_str().map(|v| (k, v.to_owned())))
        .collect()
}

fn is_env_name(k: &str) -> bool {
    let mut chars = k.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_uppercase() || c == '_')
        && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

// ---- the briefing (one --append-system-prompt) ----------------------------------------------

const MAC_AND_BROWSER: &str = "You run in the user's Lizard Crew sandbox, a Linux machine in the cloud; the user talks to you from Lizard Crew, a Mac app. \
The mcp__mac__* tools act on that Mac, not on this sandbox: shell runs zsh there, applescript runs AppleScript or JavaScript for Automation, screenshot / click / drag / scroll / type / key see and drive the screen (click with the pixel coordinates of the last screenshot), open opens URLs, files and apps, apps lists displays, apps and windows, clipboard reads or writes the clipboard, file_get copies a file from the Mac into this sandbox and file_put copies one back. \
The mcp__browser__browser_* tools drive Chrome on the same Mac through AppleScript: tabs, page text, snapshot with @refs, clicks, typing, navigation and screenshots; there are no console or network logs, dialogs or file uploads. \
For known browser sequences prefer browser_run: send one plan with steps {op,args}; the local runner handles actions, wait_for, assert and if branches without model turns between steps. Use selectors across page changes. browser_open_page opens/waits/observes; browser_fill_form fills all fields and can submit with a waitFor postcondition; browser_click_and_observe clicks once, waits and observes. browser_observe returns compact text or mode:changes; request full text or browser_snapshot only when needed. browser_check_pages checks independent URLs with bounded parallelism in new background tabs and closes only its own tabs. If a run pauses, browser_resume continues its next unfinished step; browser_run_result reads retained step results; browser_cancel stops future steps. Do not repeat a failed action without checking the page. A workflow needs the same user authorization as its individual actions; do not hide writes in a batch. \
Files and programs on the Mac are not in this sandbox, and the reverse. Prefer shell and applescript when an app can be scripted; use the screen tools for the rest. \
Keys and clicks go to the app in front, which is often Lizard Crew itself: pass app to type, key and click to bring the right app forward first. \
The user may approve or refuse each action on the Mac; a refusal is final for that action. Never run a destructive command on the Mac (deleting files, changing system settings, sending messages or mail) unless the user asked for exactly that. \
When the Mac is not connected those tools fail at once: continue with what you can do here and say what you could not. \
Only /workspace (and ~/.claude, ~/.config, ~/.ssh) survive if this sandbox is replaced; keep projects in /workspace.";

const CLOUD_BROWSER: &str = "The mcp__camoufox__* tools drive a browser in this sandbox: Camoufox, a Firefox that hides automation, on the sandbox's desktop. It goes out through the sandbox's proxy when the user set one, and it works whether or not the Mac is on. \
Use it for ordinary web work: reading pages, searching, filling forms, sites that block bots. Use Chrome on the Mac (mcp__browser__*) only when the task needs the user's own sign-ins there or the user asks for their Chrome. \
navigate, click, type and the other actions answer with the page's snapshot, whose elements carry refs (ref=e12): pass ref to click, type, hover and select; take a new snapshot when a ref no longer works. Its profile keeps sign-ins and cookies between chats.";

/// What the agent builds on Lizard goes in the workspace the app made. Part of every chat's
/// system prompt, so a user can't lose it by editing CLAUDE.md.
const LIZARD_WORK: &str = include_str!("hints/lizard-work.txt");
static CONFIG: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// config.json, where the setup script (Web/pwa/setup-script.js) puts the names of the app's
/// workspace and project.
pub fn use_config(state: &Path) {
    let _ = CONFIG.set(state.join("config.json"));
}

/// The names as the account has them. A config without them is from before 2026-12-27, when the
/// app and its workspace were called Lizard Bot.
fn lizard_work(config: &Value) -> String {
    let name = |key: &str| config.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("Lizard Bot");
    // Commands get the id: an account can have two workspaces of one name.
    let of = |key: &str, id: &str| config.get(id).and_then(Value::as_str).filter(|s| !s.is_empty()).map_or_else(|| format!("\"{}\"", name(key)), str::to_string);
    LIZARD_WORK
        .replace("{workspaceRef}", &of("workspace", "workspaceId"))
        .replace("{projectRef}", &of("project", "projectId"))
        .replace("{workspace}", name("workspace"))
        .replace("{project}", name("project"))
}

const SANDBOX: &str = include_str!("hints/sandbox.txt");
const A2UI: &str = include_str!("hints/a2ui.txt");

pub fn system_prompt(with_skill: bool, cloud_browser: bool) -> String {
    let work = lizard_work(&CONFIG.get().map(|f| read_json(f)).unwrap_or_default());
    let mut parts = vec![MAC_AND_BROWSER, work.as_str()];
    if cloud_browser {
        parts.push(CLOUD_BROWSER);
    }
    if with_skill {
        parts.push(SANDBOX);
    }
    parts.push(A2UI);
    parts.join("\n\n")
}

// ---- the bundled lizard skill (--plugin-dir) ----------------------------------------------

const SKILL_FILES: [(&str, &str); 3] = [
    ("SKILL.md", include_str!("../skills/lizard/SKILL.md")),
    ("README.md", include_str!("../skills/lizard/README.md")),
    ("skills.sh.json", include_str!("../skills/lizard/skills.sh.json")),
];

/// Writes the `lizard` skill (Lizard's own CLI guide, as Studio ships it) to the state folder
/// and returns its folder for --plugin-dir. Ephemeral per process: it never touches the
/// user's own Claude config.
pub fn install_skill(state: &Path) -> Option<PathBuf> {
    let dir = state.join("skills").join("lizard");
    std::fs::create_dir_all(&dir).ok()?;
    for (name, text) in SKILL_FILES {
        std::fs::write(dir.join(name), text).ok()?;
    }
    Some(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_env_takes_only_env_names_and_strings() {
        let home = std::env::temp_dir().join(format!("lb-agentenv-{}", std::process::id()));
        std::fs::create_dir_all(home.join(".lizard-studio")).unwrap();
        std::fs::write(home.join(".lizard-studio/agent-env.json"),
            r#"{"CLAUDE_CODE_OAUTH_TOKEN":"tok","lower":"x","BAD-NAME":"y","NUM":3,"OPENAI_API_KEY":"k"}"#).unwrap();
        let mut env = agent_env(&home);
        env.sort();
        assert_eq!(env, vec![("CLAUDE_CODE_OAUTH_TOKEN".into(), "tok".into()), ("OPENAI_API_KEY".into(), "k".into())]);
        std::fs::remove_dir_all(&home).unwrap();
        assert!(agent_env(&home).is_empty());
    }

    #[test]
    fn briefing() {
        let p = system_prompt(true, false);
        assert!(!p.contains("mcp__camoufox__") && system_prompt(false, true).contains("mcp__camoufox__"));
        assert!(p.contains("mcp__mac__") && p.contains("Lizard Sandboxes") && p.contains("A2UI") && p.contains("--schedule-name") && p.contains("codex exec"));
        assert!(!system_prompt(false, false).contains("Lizard Sandboxes"));
    }

    #[test]
    fn briefing_names_the_accounts_own_project() {
        let old = lizard_work(&serde_json::json!({ "sandboxId": "s1" }));
        assert!(old.contains(r#"-p "Lizard Bot""#) && old.contains(r#"-w "Lizard Bot""#) && !old.contains("{project}") && !old.contains("{workspace}"));
        let new = lizard_work(&serde_json::json!({ "workspace": "Lizard Crew", "project": "Lizard Crew" }));
        assert!(new.contains(r#"-p "Lizard Crew""#) && new.contains(r#"-w "Lizard Crew""#) && !new.contains("Lizard Bot"));
        let ids = lizard_work(&serde_json::json!({ "workspace": "Lizard Crew", "workspaceId": "w1", "projectId": "p1" }));
        assert!(ids.contains("workspace \"Lizard Crew\"") && ids.contains("create -p p1 ") && ids.contains("-w w1`") && !ids.contains("Ref}"));
    }

    #[test]
    fn skill_is_written() {
        let dir = std::env::temp_dir().join(format!("lb-skill-{}", std::process::id()));
        let skill = install_skill(&dir).unwrap();
        assert!(std::fs::read_to_string(skill.join("SKILL.md")).unwrap().contains("name: lizard"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

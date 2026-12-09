//! What every `claude` this host starts gets: its environment and its briefing.
//!
//! The same as Lizard Studio's host (claude-host.mjs `buildChildEnv`, `withAgentEnv`, the
//! hints), so a chat behaves the same in Lizard Bot as in Studio.

use crate::util::home;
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
    env.push(("IS_SANDBOX".into(), "1".into()));
    env.push(("LIZARD_STUDIO_CLOUD".into(), "1".into()));
    env.extend(agent_env(&home));
    env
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

const MAC_AND_BROWSER: &str = "You run in the user's Lizard Bot sandbox, a Linux machine in the cloud; the user talks to you from Lizard Bot, a Mac app. \
The mcp__mac__* tools act on that Mac, not on this sandbox: shell runs zsh there, applescript runs AppleScript or JavaScript for Automation, screenshot / click / drag / scroll / type / key see and drive the screen (click with the pixel coordinates of the last screenshot), open opens URLs, files and apps, apps lists displays, apps and windows, clipboard reads or writes the clipboard, file_get copies a file from the Mac into this sandbox and file_put copies one back. \
The mcp__browser__browser_* tools drive Chrome on the same Mac through AppleScript: tabs, page text, snapshot with @refs, clicks, typing, navigation and screenshots; there are no console or network logs, dialogs or file uploads. \
For known browser sequences prefer browser_run: send one plan with steps {op,args}; the local runner handles actions, wait_for, assert and if branches without model turns between steps. Use selectors across page changes. browser_open_page opens/waits/observes; browser_fill_form fills all fields and can submit with a waitFor postcondition; browser_click_and_observe clicks once, waits and observes. browser_observe returns compact text or mode:changes; request full text or browser_snapshot only when needed. browser_check_pages checks independent URLs with bounded parallelism in new background tabs and closes only its own tabs. If a run pauses, browser_resume continues its next unfinished step; browser_run_result reads retained step results; browser_cancel stops future steps. Do not repeat a failed action without checking the page. A workflow needs the same user authorization as its individual actions; do not hide writes in a batch. \
Files and programs on the Mac are not in this sandbox, and the reverse. Prefer shell and applescript when an app can be scripted; use the screen tools for the rest. \
Keys and clicks go to the app in front, which is often Lizard Bot itself: pass app to type, key and click to bring the right app forward first. \
The user may approve or refuse each action on the Mac; a refusal is final for that action. Never run a destructive command on the Mac (deleting files, changing system settings, sending messages or mail) unless the user asked for exactly that. \
When the Mac is not connected those tools fail at once: continue with what you can do here and say what you could not. \
Only /workspace (and ~/.claude, ~/.config, ~/.ssh) survive if this sandbox is replaced; keep projects in /workspace.";

const SANDBOX: &str = include_str!("hints/sandbox.txt");
const A2UI: &str = include_str!("hints/a2ui.txt");

pub fn system_prompt(with_skill: bool) -> String {
    let mut parts = vec![MAC_AND_BROWSER];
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

// ---- browser reads allowed without an ask ------------------------------------------------

/// The browser reads pre-allowed where claude would otherwise not ask at all (dontAsk would
/// deny them); in modes that ask, every browser tool goes through the user's permission.
pub fn allowed_tools(mode: &str) -> Option<String> {
    const READS: [&str; 4] = ["browser_info", "browser_dom", "browser_screenshot", "browser_snapshot"];
    matches!(mode, "bypassPermissions" | "dontAsk" | "auto")
        .then(|| READS.iter().map(|n| format!("mcp__browser__{n}")).collect::<Vec<_>>().join(","))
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
    fn briefing_and_tools() {
        let p = system_prompt(true);
        assert!(p.contains("mcp__mac__") && p.contains("Lizard Sandboxes") && p.contains("A2UI"));
        assert!(!system_prompt(false).contains("Lizard Sandboxes"));
        assert!(allowed_tools("default").is_none());
        assert_eq!(allowed_tools("auto").unwrap().split(',').count(), 4);
    }

    #[test]
    fn skill_is_written() {
        let dir = std::env::temp_dir().join(format!("lb-skill-{}", std::process::id()));
        let skill = install_skill(&dir).unwrap();
        assert!(std::fs::read_to_string(skill.join("SKILL.md")).unwrap().contains("name: lizard"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

//! Which account each agent is signed in with, for Settings → Agents (`agentAccounts`). Only
//! what the page shows leaves the sandbox: an email, a plan's name or "API key", never a token.

use crate::util::{home, str_of};
use base64::Engine;
use serde_json::{json, Value};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

fn read(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// The agent has a key of its own: saved from the app, given to the project, or in the environment.
fn has_key(state: &Path, agent: &str, names: &[&str]) -> bool {
    let full = |v: &str| !v.trim().is_empty();
    std::fs::read_to_string(state.join(format!("{agent}.key"))).is_ok_and(|k| full(&k))
        || crate::briefing::agent_env(&home()).iter().any(|(k, v)| names.contains(&k.as_str()) && full(v))
        || names.iter().any(|n| std::env::var(n).is_ok_and(|v| full(&v)))
}

fn account(signed: bool, email: Option<&str>, plan: Option<&str>) -> Value {
    json!({ "signedIn": signed, "email": email.filter(|e| !e.is_empty()), "plan": plan.filter(|p| !p.is_empty()) })
}
fn key_or_none(key: bool) -> Value {
    account(key, None, key.then_some("API key"))
}

/// `claude auth status` answers in JSON. Null when it can't say.
async fn claude() -> Value {
    let mut cmd = Command::new("claude");
    cmd.args(["auth", "status"]).current_dir(home()).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
    crate::briefing::apply_env(&mut cmd);
    let out = match tokio::time::timeout(Duration::from_secs(20), cmd.output()).await {
        Ok(Ok(out)) => out.stdout,
        _ => return Value::Null,
    };
    serde_json::from_slice::<Value>(&out).map(|v| claude_account(&v)).unwrap_or(Value::Null)
}

fn claude_account(v: &Value) -> Value {
    match v["loggedIn"].as_bool() {
        Some(true) => account(true, str_of(v, "email"),
            str_of(v, "subscriptionType").or_else(|| str_of(v, "authMethod").filter(|m| m.contains("api_key")).map(|_| "API key"))),
        Some(false) => account(false, None, None),
        None => Value::Null,
    }
}

fn codex(auth: Option<Value>, key: bool) -> Value {
    let Some(auth) = auth else { return key_or_none(key) };
    let claims = auth["tokens"]["id_token"].as_str().and_then(|t| t.split('.').nth(1))
        .and_then(|b| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(b.trim_end_matches('=')).ok())
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
    match claims {
        Some(c) => account(true, str_of(&c, "email"), str_of(&c["https://api.openai.com/auth"], "chatgpt_plan_type")),
        None => key_or_none(key || str_of(&auth, "OPENAI_API_KEY").is_some_and(|k| !k.is_empty())),
    }
}

/// Grok's auth.json: one entry for each place it signed in to.
fn grok(auth: Option<Value>, key: bool) -> Value {
    match auth.as_ref().and_then(Value::as_object).and_then(|m| m.values().find(|e| str_of(e, "key").is_some_and(|k| !k.is_empty()))) {
        Some(e) => account(true, str_of(e, "email"), None),
        None => key_or_none(key),
    }
}

pub async fn frame(state: &Path) -> Value {
    let h = home();
    let codex_home = std::env::var_os("CODEX_HOME").map(Into::into).unwrap_or_else(|| h.join(".codex"));
    json!({ "type": "agentAccounts", "agents": {
        "claude": claude().await,
        "codex": codex(read(&codex_home.join("auth.json")), has_key(state, "codex", &["OPENAI_API_KEY"])),
        "grok": grok(read(&crate::acp::grok_home(state).unwrap_or_else(|| h.join(".grok")).join("auth.json")), has_key(state, "grok", &["XAI_API_KEY"])),
        "gemini": key_or_none(has_key(state, "gemini", &["GEMINI_API_KEY"])),
    } })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accounts_say_who_and_never_a_token() {
        assert_eq!(claude_account(&json!({ "loggedIn": true, "email": "a@b.c", "subscriptionType": "max" })), json!({ "signedIn": true, "email": "a@b.c", "plan": "max" }));
        assert_eq!(claude_account(&json!({ "loggedIn": false }))["signedIn"], false);
        assert_eq!(claude_account(&json!({})), Value::Null);

        let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(json!({ "email": "me@x.y", "https://api.openai.com/auth": { "chatgpt_plan_type": "pro" } }).to_string());
        let auth = json!({ "tokens": { "id_token": format!("h.{claims}.s"), "refresh_token": "secret" } });
        assert_eq!(codex(Some(auth), false), json!({ "signedIn": true, "email": "me@x.y", "plan": "pro" }));
        assert_eq!(codex(Some(json!({ "OPENAI_API_KEY": "sk-1" })), false), json!({ "signedIn": true, "email": null, "plan": "API key" }));
        assert_eq!(codex(None, false)["signedIn"], false);

        assert_eq!(grok(Some(json!({ "https://auth.x.ai::1": { "key": "secret", "email": "g@x.y" } })), false), json!({ "signedIn": true, "email": "g@x.y", "plan": null }));
        assert_eq!(grok(Some(json!({})), false)["signedIn"], false);
        assert_eq!(grok(None, true)["plan"], "API key");
    }
}

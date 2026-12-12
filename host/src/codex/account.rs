//! The host-wide side of Codex: skills for the "/" menu, the model catalog, plan usage,
//! sign-in, and the settings files Codex keeps (AGENTS.md, hooks.json, config.toml).

use super::flows::{merge, put, real_path};
use super::translate::*;
use super::turns;
use super::{Inner, State};
use crate::log;
use crate::util::{obj, string_of};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

impl Inner {
    // ---- skills, models, usage, sign-in ---------------------------------------------------

    /// Codex has no slash commands but it has skills, and the panel's "/" menu is their place.
    pub(super) async fn load_skills(&self, id: &str, cwd: &str) {
        let frame = match self.rpc("skills/list", json!({ "cwds": [real_path(cwd)] }), 15_000).await {
            Ok(res) => {
                let mut names: Vec<String> = Vec::new();
                for entry in array(&res, "data") {
                    for skill in array(entry, "skills") {
                        let Some(name) = text(skill, "name") else { continue };
                        if skill.get("enabled") != Some(&json!(false)) && !names.iter().any(|n| n == name) {
                            names.push(name.to_owned());
                        }
                    }
                }
                json!({ "type": "commands", "id": id, "agent": "codex", "cwd": cwd, "list": names, "skills": names })
            }
            Err(e) => {
                log!("codex: skills/list failed: {e}");
                json!({ "type": "commands", "id": id, "agent": "codex", "cwd": cwd, "list": [], "skills": [], "error": "Could not load skills." })
            }
        };
        self.lock().out.send(frame);
    }

    /// Refreshes the catalog unless a refresh is already on its way (it will answer).
    pub(super) fn load_models(self: &Arc<Self>) {
        {
            let mut st = self.lock();
            if st.models_loading {
                return;
            }
            st.models_loading = true;
        }
        let me = self.clone();
        tokio::spawn(async move {
            me.refresh_models().await;
            me.lock().models_loading = false;
        });
    }

    /// Codex's own list, with the efforts each model supports: the panel's picker comes from
    /// here, not from a file kept in step by hand.
    pub(super) async fn refresh_models(self: &Arc<Self>) {
        let (rows, cfg) = tokio::join!(self.list_models(), self.config_defaults());
        let rows = match rows {
            Ok(r) => r,
            Err(e) => {
                log!("codex: model/list failed: {e}");
                self.lock().out.send(json!({ "type": "modelsError", "agent": "codex", "error": "Couldn’t refresh models. Try again." }));
                return;
            }
        };
        {
            let mut g = self.lock();
            let st = &mut *g;
            let windows = read_model_windows(&st.app.codex_home.clone().unwrap_or_else(|| st.codex_home.clone()));
            st.models = model_rows(&rows, &windows, cfg.2);
            st.default_model = pick_default_model(&st.models, cfg.0.as_deref());
            st.default_effort = cfg.1;
            st.out.send(json!({ "type": "models", "agent": "codex", "models": st.models, "defaultModel": st.default_model,
                "defaultEffort": st.default_effort }));
            log!("codex: model catalog: {} models, default {}", st.models.len(), st.default_model);
        }
        self.check_sign_in().await;
    }

    pub(super) async fn list_models(&self) -> Result<Vec<Value>, String> {
        let mut rows: Vec<(String, Value)> = Vec::new();
        let mut seen = HashSet::new();
        let mut cursor = Value::Null;
        loop {
            let p = if truthy(&cursor) { json!({ "cursor": cursor }) } else { json!({}) };
            let page = self.rpc("model/list", p, 30_000).await?;
            let Some(data) = page.get("data").and_then(Value::as_array) else { return Err("Invalid model catalog".into()) };
            for row in data {
                let Some(id) = field(row, "id") else { continue };
                let key = id.to_string();
                match rows.iter_mut().find(|(k, _)| *k == key) {
                    Some(slot) => slot.1 = row.clone(),
                    None => rows.push((key, row.clone())),
                }
            }
            cursor = field(&page, "nextCursor").cloned().unwrap_or(Value::Null);
            if cursor.is_null() {
                break;
            }
            if !seen.insert(cursor.to_string()) {
                return Err("Repeated model catalog cursor".into());
            }
        }
        Ok(rows.into_iter().map(|(_, v)| v).collect())
    }

    /// config.toml's model, effort and window: the CLI and the desktop app open on them, so the
    /// panel does too.
    pub(super) async fn config_defaults(&self) -> (Option<String>, Value, Option<f64>) {
        match self.rpc("config/read", json!({}), 15_000).await {
            Ok(res) => {
                let cfg = res.get("config").cloned().unwrap_or(json!({}));
                (text(&cfg, "model").map(str::to_owned), field(&cfg, "model_reasoning_effort").cloned().unwrap_or(Value::Null),
                    positive(cfg.get("model_context_window")).and_then(|v| v.as_f64()))
            }
            Err(e) => {
                log!("codex: config/read failed: {e}");
                (None, Value::Null, None)
            }
        }
    }

    /// model/list answers even when ChatGPT no longer takes our token (Codex falls back to its
    /// built-in catalog); the account says why, under the list.
    pub(super) async fn check_sign_in(&self) {
        let error = match self.rpc("account/read", json!({}), 20_000).await {
            Ok(res) => (truthy(&res) && field(&res, "account").is_none() && field(&res, "requiresOpenaiAuth").is_some())
                .then_some("Not signed in to ChatGPT. Type /login to sign in."),
            Err(e) if is_unauthorized(&e) => Some("ChatGPT sign-in expired. Type /login to sign in again."),
            Err(e) => {
                log!("codex: account/read failed: {e}");
                None
            }
        };
        if let Some(error) = error {
            self.lock().out.send(json!({ "type": "modelsError", "agent": "codex", "error": error }));
        }
    }

    pub(super) async fn refresh_plan_usage(self: Arc<Self>) {
        let res = async {
            self.start_app_server().await?;
            self.rpc("account/rateLimits/read", json!({}), 20_000).await
        }.await;
        let mut st = self.lock();
        let empty = json!({});
        match res {
            Ok(r) => turns::publish_plan_usage(&mut st, if r.is_null() { &empty } else { &r }, true),
            Err(e) => {
                log!("codex: rateLimits/read failed: {e}");
                st.out.send(json!({ "type": "planUsage", "agent": "codex", "error": "Couldn't refresh usage." }));
            }
        }
    }

    /// The panel's /login, answered by Codex's own sign-in.
    pub(super) async fn start_login(self: Arc<Self>, id: String) {
        let res = async {
            self.start_app_server().await?;
            self.rpc("account/login/start", json!({ "type": "chatgpt", "codexStreamlinedLogin": true, "useHostedLoginSuccessPage": true }), 30_000).await
        }.await;
        let mut st = self.lock();
        match res {
            Ok(r) if text(&r, "type") == Some("chatgpt") && field(&r, "authUrl").is_some() => {
                st.login_id = field(&r, "loginId").cloned();
                // paste: the page it ends on is in the sandbox; the app asks for its address.
                st.out.send(json!({ "type": "authUrl", "id": id, "url": r["authUrl"], "paste": true }));
            }
            Ok(r) if text(&r, "type") == Some("chatgptDeviceCode") => {
                st.login_id = field(&r, "loginId").cloned();
                st.out.send(obj(vec![("type", json!("authUrl")), ("id", json!(id)), ("url", r.get("verificationUrl").cloned().unwrap_or(Value::Null)),
                    ("code", r.get("userCode").cloned().unwrap_or(Value::Null))]));
            }
            // An API-key sign-in needs nothing from the browser.
            Ok(_) => st.out.send(json!({ "type": "authDone", "id": id, "ok": true, "message": "" })),
            Err(e) => st.out.send(json!({ "type": "authDone", "id": id, "ok": false, "message": format!("Couldn't start sign-in: {e}") })),
        }
    }

    pub(super) async fn cancel_login(self: Arc<Self>, id: String) {
        let login = self.lock().login_id.clone();
        let Some(login) = login else {
            self.lock().out.send(json!({ "type": "authDone", "id": id, "ok": false, "message": "No sign-in is in progress." }));
            return;
        };
        if let Err(e) = self.rpc("account/login/cancel", json!({ "loginId": login }), 15_000).await {
            log!("codex: login cancel failed: {e}");
        }
        let mut st = self.lock();
        st.login_id = None;
        st.out.send(json!({ "type": "authDone", "id": id, "ok": false, "message": "Sign-in cancelled." }));
    }

    // ---- settings files ----------------------------------------------------------------------
    // The Settings modal edits files the panel can't reach. Codex keeps its own: AGENTS.md (the
    // project memory), hooks.json (the whole file) and config.toml (everything else). Writes go
    // only to folders opened as a chat this run, so a crafted message can't drop a hooks file
    // into a folder that would run it later.

    pub(super) fn config_target(&self, st: &State, id: &str, msg: &Value) -> Option<(PathBuf, bool)> {
        let own = st.sessions.get(id).map(|s| s.cwd.clone());
        let cwd = string_of(msg, "cwd").filter(|c| st.opened_cwds.contains(c)).or(own);
        let project = text(msg, "scope") == Some("project");
        if project && !cwd.as_deref().map(|c| Path::new(&real_path(c)).exists()).unwrap_or(false) {
            return None;
        }
        let dir = cwd.map(|c| PathBuf::from(real_path(&c))).unwrap_or_default();
        match text(msg, "key") {
            Some("agents") => Some((if project { dir.join("AGENTS.md") } else { st.codex_home.join("AGENTS.md") }, false)),
            Some("hooks") => Some((if project { dir.join(".codex").join("hooks.json") } else { st.codex_home.join("hooks.json") }, true)),
            // There is no project config.toml: Codex reads one, in its home.
            Some("config") if !project => Some((st.codex_home.join("config.toml"), false)),
            _ => None,
        }
    }

    pub(super) fn config_base(kind: &str, id: &str, msg: &Value) -> Value {
        let mut base = json!({ "type": kind, "id": id, "agent": "codex" });
        for k in ["key", "scope", "cwd", "requestId"] {
            put(&mut base, k, msg.get(k).cloned().unwrap_or(Value::Null));
        }
        base
    }

    pub(super) fn config_read(&self, id: &str, msg: &Value) {
        let st = self.lock();
        let mut f = Self::config_base("configRead", id, msg);
        let Some((path, is_json)) = self.config_target(&st, id, msg) else {
            let why = if text(msg, "key") == Some("config") { "ChatGPT keeps one config.toml, in its own folder." } else { "No project folder selected." };
            merge(&mut f, json!({ "ok": false, "error": why }));
            st.out.send(f);
            return;
        };
        let exists = path.exists();
        let read = if exists { std::fs::read_to_string(&path).map_err(|e| e.to_string()) } else { Ok(String::new()) };
        match read {
            Ok(mut content) => {
                // JSON comes back as it is on disk (re-printing would sort its keys), or "{}" for
                // an empty or missing file.
                if is_json && content.trim().is_empty() {
                    content = "{}".into();
                }
                merge(&mut f, json!({ "ok": true, "content": content, "path": path, "exists": exists }));
            }
            Err(e) => merge(&mut f, json!({ "ok": false, "path": path, "exists": exists, "error": format!("Couldn't read this file: {e}") })),
        }
        st.out.send(f);
    }

    pub(super) fn config_write(&self, id: &str, msg: &Value) {
        let st = self.lock();
        let mut f = Self::config_base("configWrite", id, msg);
        let Some((path, is_json)) = self.config_target(&st, id, msg) else {
            merge(&mut f, json!({ "ok": false, "error": "No project folder selected." }));
            st.out.send(f);
            return;
        };
        let raw = match msg.get("content") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) => s.clone(),
            Some(v) => v.to_string(),
        };
        if is_json {
            if let Err(e) = serde_json::from_str::<Value>(if raw.is_empty() { "{}" } else { &raw }) {
                merge(&mut f, json!({ "ok": false, "path": path, "error": format!("That isn't valid JSON: {e}") }));
                st.out.send(f);
                return;
            }
        }
        let written = (|| -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            // The last good copy stays next to the file: an editor with no undo loses trust.
            if path.exists() {
                let _ = std::fs::copy(&path, path.with_file_name(format!("{}.bak", path.file_name().unwrap_or_default().to_string_lossy())));
            }
            let tmp = path.with_file_name(format!("{}.tmp", path.file_name().unwrap_or_default().to_string_lossy()));
            std::fs::write(&tmp, raw.as_bytes())?;
            std::fs::rename(&tmp, &path)
        })();
        match written {
            Ok(()) => merge(&mut f, json!({ "ok": true, "path": path })),
            Err(e) => merge(&mut f, json!({ "ok": false, "path": path, "error": format!("Couldn't save: {e}") })),
        }
        st.out.send(f);
    }
}

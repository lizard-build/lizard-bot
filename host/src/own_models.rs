//! The user's own models in Claude Code chats: an open model on a GPU that runs only while it is
//! used (Modal), or any server that speaks Anthropic's Messages API.
//!
//! A model's id in the panel begins with `own-`. Its chats are ordinary Claude Code chats whose
//! `claude` talks to the proxy here (127.0.0.1) instead of Anthropic: same tools, history and
//! permissions. The proxy waits while a sleeping model wakes, keeps the provider's token away
//! from the chats, and knows when each model was last used.
//!
//! modal_server.py puts a model on the user's Modal account: weights on a volume, llama.cpp on a
//! GPU, no container while idle. Modal's own `scaledown_window` ends it, so a model also goes to
//! sleep when this sandbox is off.

use crate::log;
use crate::util::{home, now_ms, read_json, same_secret, str_of, string_of, write_private};
use anyhow::{bail, Context, Result};
use axum::body::{Body, Bytes};
use axum::extract::{Path as UrlPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdout, Command};
use tokio::sync::mpsc;

const SCRIPT: &str = include_str!("own_models/modal_server.py");
/// The version modal_server.py was written against.
const MODAL: &str = "modal==1.7.1";
/// llama.cpp's own image; not every build number has one.
const IMAGE: &str = "ghcr.io/ggml-org/llama.cpp:server-cuda-b13709";
const PORT: u16 = 8794;
const WAKE: Duration = Duration::from_secs(15 * 60);
/// Modal's GPUs for one model: name, memory (GB), dollars an hour (modal.com/pricing, 2026-12-25).
const GPUS: &[(&str, f64, f64)] = &[
    ("A10", 24.0, 0.99), ("L40S", 48.0, 1.99), ("A100-80GB", 80.0, 2.69), ("RTX-PRO-6000", 96.0, 3.39),
    ("H200", 141.0, 4.99), ("B200", 180.0, 7.49), ("B300", 288.0, 8.99),
];
/// Room for the conversation. Longer ones are compacted by Claude Code, as with Claude.
const CONTEXT: u64 = 131_072;

/// A model may be on for both agents. Its chats on Claude Code then say so in the model's id.
const IN_CLAUDE: &str = "@claude";
fn bare(id: &str) -> &str { id.strip_suffix(IN_CLAUDE).unwrap_or(id) }

/// The agents a model is on for: at least one. `agent` is how versions before 0.1.241 kept it.
fn agents(m: &Value) -> Vec<&'static str> {
    let on = |a: &str| m["agents"].as_array().map_or(m["agent"] == a, |l| l.iter().any(|x| x == a));
    let list: Vec<_> = ["pi", "claude"].into_iter().filter(|a| on(a)).collect();
    if list.is_empty() { vec!["pi"] } else { list }
}

pub fn is(model: Option<&str>) -> bool {
    model.is_some_and(|m| m.starts_with("own-"))
}

/// Auto mode's safety check runs on Anthropic's servers, which these chats never reach: there
/// edits go through and the rest asks.
pub fn mode<'a>(model: Option<&str>, mode: &'a str) -> &'a str {
    if is(model) && mode == "auto" { "acceptEdits" } else { mode }
}

#[derive(Clone, Default)]
struct Live {
    /// "" (asleep or not known), setup, waking, awake, stopping, removing, error
    phase: &'static str,
    since: u64,
    detail: String,
    progress: Option<(u64, u64)>,
    inflight: u32,
    used: u64,
}

struct Shared {
    state: PathBuf,
    tx: mpsc::UnboundedSender<Value>,
    data: Mutex<Value>,
    live: Mutex<HashMap<String, Live>>,
    port: Mutex<u16>,
    /// One Modal job at a time: they share the tool's folder.
    jobs: tokio::sync::Mutex<()>,
}

#[derive(Clone)]
pub struct OwnModels(Arc<Shared>);

impl OwnModels {
    /// `tx` takes frames for every app.
    pub fn open(state: PathBuf, tx: mpsc::UnboundedSender<Value>) -> OwnModels {
        let mut data = read_json(&state.join("own-models.json"));
        if !data.is_object() { data = json!({}); }
        if !data["models"].is_array() { data["models"] = json!([]); }
        if str_of(&data, "secret").is_none() { data["secret"] = json!(random()); }
        let mut live = HashMap::new();
        for m in data["models"].as_array().into_iter().flatten() {
            if m["ready"] != true {
                live.insert(id_of(m), Live { phase: "error", detail: "The setup was interrupted. Press Set up again.".into(), ..Live::default() });
            }
        }
        let own = OwnModels(Arc::new(Shared { state, tx, data: Mutex::new(data), live: Mutex::new(live), port: Mutex::new(PORT), jobs: Default::default() }));
        own.save();
        own
    }

    /// The proxy for the chats' claudes. A fixed port, so one that outlives the host still finds it.
    pub async fn serve(&self) {
        if self.0.data.lock().unwrap()["models"].as_array().is_some_and(|l| l.iter().any(|m| agents(m).contains(&"pi"))) { self.fetch_pi(); }
        let app = axum::Router::new().route("/m/{id}/{*rest}", axum::routing::any(proxy))
            .layer(axum::extract::DefaultBodyLimit::max(256 << 20)).with_state(self.clone());
        let listener = match tokio::net::TcpListener::bind(("127.0.0.1", PORT)).await {
            Ok(l) => Ok(l),
            Err(_) => tokio::net::TcpListener::bind(("127.0.0.1", 0)).await,
        };
        match listener {
            Ok(l) => {
                if let Ok(at) = l.local_addr() { *self.0.port.lock().unwrap() = at.port(); }
                tokio::spawn(async move { let _ = axum::serve(l, app).await; });
            }
            Err(e) => log!("own models: no proxy port: {e}"),
        }
    }

    fn save(&self) {
        let text = self.0.data.lock().unwrap().to_string();
        if let Err(e) = write_private(&self.0.state.join("own-models.json"), text.as_bytes()) { log!("own-models.json: {e}"); }
    }

    fn get(&self, id: &str) -> Option<Value> {
        self.0.data.lock().unwrap()["models"].as_array()?.iter().find(|m| m["id"] == bare(id)).cloned()
    }

    fn put(&self, model: Value) {
        {
            let mut data = self.0.data.lock().unwrap();
            let list = data["models"].as_array_mut().unwrap();
            match list.iter_mut().find(|m| m["id"] == model["id"]) { Some(m) => *m = model, None => list.push(model) }
        }
        self.save();
    }

    fn drop_model(&self, id: &str) {
        if let Some(list) = self.0.data.lock().unwrap()["models"].as_array_mut() { list.retain(|m| m["id"] != id); }
        self.0.live.lock().unwrap().remove(id);
        let _ = std::fs::remove_file(self.0.state.join(format!("{id}.headers")));
        self.save();
    }

    /// Which agent a chat with this model runs on: Pi, unless its id or the model says Claude Code.
    pub fn on_pi(&self, id: &str) -> bool { bare(id) == id && self.get(id).is_none_or(|m| agents(&m).contains(&"pi")) }

    /// Pi, ready before the first chat needs it.
    fn fetch_pi(&self) {
        let state = self.0.state.clone();
        tokio::spawn(async move { if let Err(e) = crate::pi::install(&state).await { log!("own models: {e:#}"); } });
    }

    /// What a chat's claude needs to talk to this model, or None when the model is gone.
    pub fn env(&self, id: &str) -> Option<Vec<(String, String)>> {
        let m = self.get(id)?;
        let secret = self.0.data.lock().unwrap()["secret"].as_str().unwrap_or("").to_owned();
        let context = m["context"].as_u64().unwrap_or(CONTEXT);
        let mut env = vec![
            ("ANTHROPIC_BASE_URL".to_owned(), format!("http://127.0.0.1:{}/m/{}", *self.0.port.lock().unwrap(), bare(id))),
            ("ANTHROPIC_AUTH_TOKEN".into(), secret),
            // Asleep, the model takes a while to answer; the proxy sends pings meanwhile.
            ("API_TIMEOUT_MS".into(), (WAKE.as_millis() + 600_000).to_string()),
            ("CLAUDE_CODE_AUTO_COMPACT_WINDOW".into(), context.to_string()),
            ("CLAUDE_CODE_MAX_CONTEXT_TOKENS".into(), context.to_string()),
            ("CLAUDE_CODE_MAX_OUTPUT_TOKENS".into(), (context / 4).min(32_000).to_string()),
            // A header that changes with each request would undo the server's prompt cache.
            ("CLAUDE_CODE_ATTRIBUTION_HEADER".into(), "0".into()),
            ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(), "1".into()),
        ];
        env.push(("LIZARD_BOT_STATE".into(), self.0.state.to_string_lossy().into_owned()));
        env.push(("LIZARD_BOT_MODEL_NAME".into(), str_of(&m, "label").unwrap_or(id).to_owned()));
        if m["provider"] != "modal" || m["mmproj"].is_string() || m["mmproj"].is_object() { env.push(("LIZARD_BOT_MODEL_IMAGES".into(), "1".into())); }
        // Agents and small jobs (titles, summaries) use the same model: there is no other.
        for name in ["ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"] {
            env.push((name.into(), id.to_owned()));
        }
        Some(env)
    }

    /// Settings → Models. Keys stay here: the app only learns whether there is one.
    pub fn frame(&self) -> Value {
        let data = self.0.data.lock().unwrap();
        let live = self.0.live.lock().unwrap();
        let models: Vec<Value> = data["models"].as_array().into_iter().flatten().map(|m| {
            let l = live.get(&id_of(m)).cloned().unwrap_or_default();
            let mut row = m.clone();
            for key in ["apiKey", "hfToken"] {
                let has = str_of(m, key).is_some_and(|k| !k.is_empty());
                row[key] = json!(has);
            }
            row["agents"] = json!(agents(m));
            row["price"] = json!(price(str_of(m, "gpu").unwrap_or("")));
            row["phase"] = json!(if l.phase.is_empty() { "asleep" } else { l.phase });
            row["since"] = json!(l.since);
            row["detail"] = json!(l.detail);
            row["progress"] = json!(l.progress);
            row
        }).collect();
        json!({ "type": "ownModels", "models": models, "modal": modal_login(&data).is_some(), "now": now_ms(),
            "gpus": GPUS.iter().map(|(n, gb, usd)| json!({ "name": n, "gb": gb, "price": usd })).collect::<Vec<_>>() })
    }

    fn tell(&self) { let _ = self.0.tx.send(self.frame()); }

    fn set(&self, id: &str, change: impl FnOnce(&mut Live)) {
        change(self.0.live.lock().unwrap().entry(id.to_owned()).or_default());
        self.tell();
    }

    fn phase(&self, id: &str, phase: &'static str, detail: &str) {
        self.set(id, |l| *l = Live { phase, since: now_ms(), detail: detail.to_owned(), inflight: l.inflight, used: now_ms(), progress: None });
    }

    fn phase_of(&self, id: &str) -> &'static str {
        self.0.live.lock().unwrap().get(id).map_or("", |l| l.phase)
    }

    /// A frame from the panel. `reply` answers the app that asked.
    pub fn handle(&self, msg: &Value, reply: impl Fn(Value) + Send + Sync + 'static) {
        let own = self.clone();
        let id = string_of(msg, "model").unwrap_or_default();
        match str_of(msg, "type").unwrap_or("") {
            "ownModels" => reply(self.frame()),
            "ownModelLook" => {
                let (repo, token) = (string_of(msg, "repo").unwrap_or_default(), string_of(msg, "hfToken"));
                tokio::spawn(async move {
                    reply(match look(&repo, token.as_deref()).await {
                        Ok(found) => json!({ "type": "ownModelFiles", "repo": repo, "found": found }),
                        Err(e) => json!({ "type": "ownModelFiles", "repo": repo, "error": format!("{e:#}") }),
                    });
                });
            }
            "ownModelSave" => {
                let row = msg.get("row").cloned().unwrap_or(Value::Null);
                tokio::spawn(async move {
                    let saved = own.add(row).await;
                    reply(json!({ "type": "ownModelSaved", "error": saved.err().map(|e| format!("{e:#}")) }));
                });
            }
            "ownModelSetup" => if let Some(m) = self.get(&id) { tokio::spawn(async move { own.setup(m).await; }); },
            "ownModelSleep" => { tokio::spawn(async move {
                let Some(m) = own.get(&id) else { return };
                if own.phase_of(&id) == "stopping" { return; }
                own.phase(&id, "stopping", "");
                let done = own.modal(&m, "sleep").await;
                // Someone wrote to it meanwhile: it wakes again.
                if own.phase_of(&id) != "stopping" { return; }
                match done {
                    Ok(_) => own.phase(&id, "", ""),
                    Err(e) => own.phase(&id, "awake", &format!("Not stopped: {e:#}")),
                }
            }); }
            "ownModelRemove" => { tokio::spawn(async move {
                let Some(m) = own.get(&id) else { return };
                if m["provider"] == "modal" {
                    own.phase(&id, "removing", "Deleting it from Modal");
                    // Nothing was put there: nothing to delete.
                    if let Err(e) = own.modal(&m, "remove").await {
                        if m["ready"] == true || msg_says_running(&format!("{e:#}")) {
                            return own.phase(&id, "error", &format!("Not removed from Modal: {e:#}"));
                        }
                    }
                }
                own.drop_model(&id);
                own.tell();
            }); }
            _ => {}
        }
    }

    async fn add(&self, row: Value) -> Result<()> {
        let old = str_of(&row, "id").and_then(|id| self.get(id));
        let label = string_of(&row, "label").context("Give it a name.")?.chars().take(60).collect::<String>();
        let id = match &old { Some(m) => id_of(m), None => self.free_id(&label) };
        let kept = |key: &str| string_of(&row, key).or_else(|| old.as_ref().and_then(|m| string_of(m, key))).unwrap_or_default();
        let mut m = json!({ "id": id, "label": label, "provider": str_of(&row, "provider").unwrap_or("modal"),
            "agents": agents(&row) });
        if agents(&m).contains(&"pi") { self.fetch_pi(); }
        if m["provider"] == "url" {
            let base = string_of(&row, "baseUrl").context("Enter the server's address.")?;
            if !base.starts_with("http://") && !base.starts_with("https://") { bail!("The address has to start with http:// or https://."); }
            m["baseUrl"] = json!(base.trim_end_matches('/').trim_end_matches("/v1"));
            m["name"] = json!(string_of(&row, "name").context("Enter the model id the server uses.")?);
            m["apiKey"] = json!(kept("apiKey"));
            m["context"] = json!(row["context"].as_u64().filter(|c| *c >= 8192).unwrap_or(CONTEXT));
            m["ready"] = json!(true);
            self.0.live.lock().unwrap().remove(&id);
            self.put(m);
            self.tell();
            return Ok(());
        }
        if let (Some(key), Some(secret)) = (string_of(&row, "modalId"), string_of(&row, "modalSecret")) {
            if !key.starts_with("ak-") || !secret.starts_with("as-") { bail!("A Modal token has two parts: ak-… and as-…"); }
            let mut data = self.0.data.lock().unwrap();
            data["modal"] = json!({ "id": key.trim(), "secret": secret.trim() });
            // Another account has other tokens for its servers.
            data.as_object_mut().unwrap().remove("proxy");
        }
        if modal_login(&self.0.data.lock().unwrap()).is_none() { bail!("Connect your Modal account: paste a token."); }
        let (repo, token) = (repo_of(str_of(&row, "repo").unwrap_or("")).context("Paste a Hugging Face link.")?, kept("hfToken"));
        let found = look(&repo, Some(&token)).await?;
        let want = str_of(&row, "file").unwrap_or("");
        let file = found["options"].as_array().and_then(|o| o.iter().find(|o| o["name"] == want).or_else(|| o.iter().find(|o| o["name"] == found["pick"])))
            .context("Pick a file.")?;
        let gpu = str_of(&row, "gpu").filter(|g| GPUS.iter().any(|(n, ..)| n == g)).or(str_of(file, "gpu")).context("No single GPU has room for this file.")?;
        for (key, value) in [("repo", json!(repo)), ("file", file["name"].clone()), ("files", file["files"].clone()), ("mmproj", found["mmproj"].clone()),
            ("draft", found["draft"].clone()), ("draftType", found["draftType"].clone()), ("gpu", json!(gpu)), ("context", found["context"].clone()),
            ("hfToken", json!(token)), ("idle", json!(row["idle"].as_u64().unwrap_or(300).clamp(60, 3600))), ("ready", json!(false))] {
            m[key] = value;
        }
        // A new name or agent only: the server stays as it is.
        if let Some(o) = old.filter(|o| o["ready"] == true && ["repo", "file", "files", "mmproj", "draft", "gpu", "context", "hfToken", "idle"].iter().all(|k| o[*k] == m[*k])) {
            (m["ready"], m["baseUrl"]) = (json!(true), o["baseUrl"].clone());
            self.put(m);
            self.tell();
            return Ok(());
        }
        self.put(m.clone());
        let own = self.clone();
        tokio::spawn(async move { own.setup(m).await; });
        Ok(())
    }

    fn free_id(&self, label: &str) -> String {
        let slug: String = label.to_lowercase().split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).collect::<Vec<_>>().join("-");
        let slug = if slug.is_empty() { "model" } else { slug.get(..32).unwrap_or(&slug).trim_end_matches('-') };
        (1..).map(|n| if n == 1 { format!("own-{slug}") } else { format!("own-{slug}-{n}") }).find(|id| self.get(id).is_none()).unwrap()
    }

    /// Puts the model on Modal and wakes it once, so "ready" means it has answered.
    async fn setup(&self, mut m: Value) {
        let id = id_of(&m);
        self.phase(&id, "setup", "Waiting for Modal");
        let done = async {
            let _turn = self.0.jobs.lock().await;
            let url = self.modal(&m, "deploy").await?.context("Modal gave no address for the server")?;
            self.modal_token().await?;
            anyhow::Ok(url)
        }.await;
        let url = match done {
            Ok(u) => u,
            Err(e) => return self.phase(&id, "error", &format!("{e:#}")),
        };
        // Removed meanwhile.
        if self.get(&id).is_none() { return; }
        m["baseUrl"] = json!(url);
        self.put(m.clone());
        self.phase(&id, "setup", "Starting it for the first time");
        let probe = json!({ "model": id, "max_tokens": 16, "messages": [{ "role": "user", "content": "Say hi." }] });
        match self.ask(&m, "v1/messages", Bytes::from(probe.to_string()), &|| false, false).await {
            Ok(mut a) if a.status == 200 => {
                let mut rest = Vec::new();
                let _ = a.out.read_to_end(&mut rest).await;
                m["ready"] = json!(true);
                self.put(m);
                self.phase(&id, "awake", "");
                self.rest_later(&id);
            }
            Ok(mut a) => {
                let mut rest = Vec::new();
                let _ = a.out.read_to_end(&mut rest).await;
                self.phase(&id, "error", &format!("The server answered {}: {}", a.status, String::from_utf8_lossy(&rest).chars().take(300).collect::<String>()));
            }
            Err(e) => self.phase(&id, "error", &format!("It did not start: {e:#}. A bigger GPU may help.")),
        }
    }

    /// The address and headers for a request to this model. The headers go in an owner-only
    /// file: argv is readable by every process.
    fn headers(&self, m: &Value) -> Result<PathBuf> {
        let mut text = String::from("content-type: application/json\nanthropic-version: 2023-06-01\nExpect:\n");
        if m["provider"] == "modal" {
            let data = self.0.data.lock().unwrap();
            let (key, secret) = (data.pointer("/proxy/id").and_then(Value::as_str), data.pointer("/proxy/secret").and_then(Value::as_str));
            text += &format!("Modal-Key: {}\nModal-Secret: {}\n", key.context("no Modal token")?, secret.context("no Modal token")?);
        } else if let Some(key) = string_of(m, "apiKey") {
            text += &format!("Authorization: Bearer {key}\nx-api-key: {key}\n");
        }
        let path = self.0.state.join(format!("{}.headers", id_of(m)));
        if std::fs::read_to_string(&path).ok().as_deref() != Some(&text) { write_private(&path, text.as_bytes())?; }
        Ok(path)
    }

    /// One request. While the model sleeps or loads (503) it is sent again until it answers.
    /// `once`: give back the first 503 instead.
    async fn ask(&self, m: &Value, path: &str, body: Bytes, gone: &(dyn Fn() -> bool + Send + Sync), once: bool) -> Result<Answer> {
        let (id, headers) = (id_of(m), self.headers(m)?);
        let url = format!("{}/{path}", str_of(m, "baseUrl").context("The model has no server yet")?);
        let modal = m["provider"] == "modal";
        let began = std::time::Instant::now();
        let mut lost = 0;
        loop {
            match send(&url, &headers, &body).await {
                Ok(a) if a.status == 503 && modal => {
                    if once { return Ok(a); }
                    if !matches!(self.phase_of(&id), "waking" | "setup") { self.phase(&id, "waking", ""); }
                }
                // A token takes a few seconds to reach Modal's proxy.
                Ok(a) if a.status == 401 && modal && self.phase_of(&id) == "setup" && began.elapsed() < Duration::from_secs(90) => {}
                Ok(a) => {
                    if a.status < 400 && !matches!(self.phase_of(&id), "awake" | "setup") { self.phase(&id, "awake", ""); }
                    return Ok(a);
                }
                Err(e) => {
                    lost += 1;
                    if lost > 5 { return Err(e); }
                }
            }
            if gone() { bail!("stopped"); }
            if began.elapsed() > WAKE { bail!("the model did not wake up in 15 minutes"); }
            tokio::time::sleep(Duration::from_millis(1000)).await;
        }
    }

    /// Modal ends the container by itself; this only says so in the panel.
    fn rest_later(&self, id: &str) {
        let Some(idle) = self.get(id).filter(|m| m["provider"] == "modal").and_then(|m| m["idle"].as_u64()) else { return };
        let (own, id) = (self.clone(), id.to_owned());
        let used = own.0.live.lock().unwrap().get(&id).map_or(0, |l| l.used);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(idle + 10)).await;
            let still = own.0.live.lock().unwrap().get(&id).is_some_and(|l| l.phase == "awake" && l.inflight == 0 && l.used == used);
            if still { own.phase(&id, "", ""); }
        });
    }

    /// Runs modal_server.py. The address it prints comes back.
    async fn modal(&self, m: &Value, what: &str) -> Result<Option<String>> {
        let id = id_of(m);
        let python = self.tool().await?;
        let dir = self.0.state.join("modal");
        let script = dir.join("modal_server.py");
        std::fs::write(&script, SCRIPT)?;
        let spec = json!({ "app": format!("lizard-bot-{}", id.trim_start_matches("own-")), "repo": m["repo"], "files": m["files"], "mmproj": m["mmproj"],
            "draft": m["draft"], "draftType": m["draftType"], "gpu": m["gpu"], "context": m["context"], "idle": m["idle"], "image": IMAGE });
        let mut cmd = Command::new(python);
        cmd.arg(&script).arg(what).current_dir(&dir).env("LIZARD_MODEL_SPEC", spec.to_string()).envs(self.modal_env()?);
        if let Some(t) = string_of(m, "hfToken") { cmd.env("HF_TOKEN", t); }
        let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn()?;
        let mut stderr = child.stderr.take().unwrap();
        let errors = tokio::spawn(async move { let mut t = String::new(); let _ = stderr.read_to_string(&mut t).await; t });
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let (mut url, mut error) = (None, None);
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            if let Some(e) = string_of(&v, "error") { error = Some(e); }
            if let Some(u) = string_of(&v, "url") { url = Some(u); }
            if what != "deploy" { continue; }
            if let Some(s) = string_of(&v, "step") { self.set(&id, |l| (l.detail, l.progress) = (s, None)); }
            if let (Some(p), Some(t)) = (v["progress"].as_u64(), v["total"].as_u64()) { self.set(&id, |l| l.progress = Some((p, t))); }
        }
        let ok = child.wait().await?.success();
        if let Some(e) = error { bail!("{e}"); }
        if !ok { bail!("{}", last_line(&errors.await.unwrap_or_default())); }
        Ok(url)
    }

    /// Modal's tool in a folder of its own, installed at the first use.
    async fn tool(&self) -> Result<PathBuf> {
        let dir = self.0.state.join("modal");
        let (venv, mark) = (dir.join("venv"), dir.join("version"));
        let python = venv.join("bin/python");
        if python.exists() && std::fs::read_to_string(&mark).is_ok_and(|v| v == MODAL) { return Ok(python); }
        std::fs::create_dir_all(&dir)?;
        let script = r#"set -e
PATH="$PATH:$HOME/.local/bin:$1/bin"
command -v uv >/dev/null || curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR="$1/bin" UV_NO_MODIFY_PATH=1 sh
uv venv --clear --python '>=3.10' "$1/venv"
uv pip install --python "$1/venv/bin/python" "$2""#;
        let out = Command::new("bash").args(["-c", script, "modal"]).arg(&dir).arg(MODAL).stdin(Stdio::null()).kill_on_drop(true).output().await?;
        if !out.status.success() { bail!("Could not install Modal's tool: {}", last_line(&String::from_utf8_lossy(&out.stderr))); }
        std::fs::write(mark, MODAL)?;
        Ok(python)
    }

    fn modal_env(&self) -> Result<Vec<(String, String)>> {
        let (id, secret) = modal_login(&self.0.data.lock().unwrap()).context("Connect your Modal account: paste a token.")?;
        Ok(vec![("MODAL_TOKEN_ID".into(), id), ("MODAL_TOKEN_SECRET".into(), secret), ("MODAL_CONFIG_PATH".into(), "/dev/null".into())])
    }

    /// The token Modal's proxy wants from us: one for all models. A new token opens nothing until
    /// an environment allows it.
    async fn modal_token(&self) -> Result<()> {
        if self.0.data.lock().unwrap().pointer("/proxy/secret").is_some() { return Ok(()); }
        let made = self.modal_cli(&["workspace", "proxy-tokens", "create", "--name", "lizard-bot", "--json"]).await?;
        let made: Value = serde_json::from_str(&made).context("Modal gave no token for the server")?;
        let (id, secret) = (string_of(&made, "Modal-Key").context("Modal gave no token for the server")?, string_of(&made, "Modal-Secret").context("Modal gave no token for the server")?);
        let list: Value = serde_json::from_str(&self.modal_cli(&["environment", "list", "--json"]).await?).unwrap_or(Value::Null);
        let envs = list.as_array().cloned().unwrap_or_default();
        let env = envs.iter().find(|e| e["active"] == true).or(envs.first()).and_then(|e| string_of(e, "name")).unwrap_or_else(|| "main".into());
        self.modal_cli(&["workspace", "proxy-tokens", "allow", &id, &env]).await?;
        self.0.data.lock().unwrap()["proxy"] = json!({ "id": id, "secret": secret });
        self.save();
        Ok(())
    }

    async fn modal_cli(&self, args: &[&str]) -> Result<String> {
        let out = Command::new(self.tool().await?).args(["-m", "modal"]).args(args).envs(self.modal_env()?).stdin(Stdio::null()).kill_on_drop(true).output().await?;
        if !out.status.success() { bail!("Modal: {}", last_line(&String::from_utf8_lossy(&out.stderr))); }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    fn busy(&self, id: &str) -> Busy {
        self.0.live.lock().unwrap().entry(id.to_owned()).or_default().inflight += 1;
        Busy(self.clone(), id.to_owned())
    }
}

/// A request in progress: when it ends, the idle time starts.
struct Busy(OwnModels, String);

impl Drop for Busy {
    fn drop(&mut self) {
        if let Some(l) = self.0 .0.live.lock().unwrap().get_mut(&self.1) {
            l.inflight = l.inflight.saturating_sub(1);
            l.used = now_ms();
        }
        self.0.rest_later(&self.1);
    }
}

// ---- the proxy --------------------------------------------------------------------------------

struct Answer {
    status: u16,
    kind: String,
    out: BufReader<ChildStdout>,
    _child: Child,
}

/// curl, as everywhere in this host (push.rs): it brings TLS and the sandbox's proxy settings.
async fn send(url: &str, headers: &std::path::Path, body: &Bytes) -> Result<Answer> {
    let mut child = Command::new("curl").args(["-sS", "-N", "-i", "--http1.1", "--connect-timeout", "20", "-X", "POST", "--data-binary", "@-", "-H"])
        .arg(format!("@{}", headers.display())).arg(url)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let body = body.clone();
    tokio::spawn(async move { let _ = stdin.write_all(&body).await; });
    let mut out = BufReader::new(child.stdout.take().unwrap());
    let (mut status, mut kind) = (0, String::new());
    loop {
        let mut line = String::new();
        if out.read_line(&mut line).await? == 0 {
            let mut why = String::new();
            if let Some(mut e) = child.stderr.take() { let _ = e.read_to_string(&mut why).await; }
            bail!("no answer from the server: {}", last_line(&why));
        }
        let line = line.trim_end();
        if line.starts_with("HTTP/") {
            status = line.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
        } else if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-type") { kind = value.trim().to_owned(); }
        } else if line.is_empty() && (status >= 200 || status == 0) {
            break;
        }
    }
    Ok(Answer { status, kind, out, _child: child })
}

fn failure(status: u16, message: &str) -> Response {
    let kind = if status == 400 { "invalid_request_error" } else { "api_error" };
    (StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
        axum::Json(json!({ "type": "error", "error": { "type": kind, "message": message } }))).into_response()
}

/// An error in words Claude Code acts on: it shortens a conversation when told the prompt is too long.
fn error_text(status: u16, body: &str) -> String {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let error = v.get("error").unwrap_or(&v);
    if let (Some(n), Some(max)) = (error["n_prompt_tokens"].as_u64(), error["n_ctx"].as_u64()) {
        return format!("prompt is too long: {n} tokens > {max} maximum");
    }
    match (status, str_of(error, "message").or(error.as_str())) {
        (404, _) => "The model's server is gone. Set it up again in Settings → Models.".into(),
        (_, Some(m)) => m.chars().take(500).collect(),
        _ => format!("The model's server answered {status}: {}", body.chars().take(300).collect::<String>()),
    }
}

/// What the model's server should get of Claude Code's request.
fn fit(body: &[u8], m: &Value) -> Bytes {
    let Ok(mut v) = serde_json::from_slice::<Value>(body) else { return Bytes::copy_from_slice(body) };
    if m["provider"] != "modal" {
        v["model"] = m["name"].clone();
    } else if let Some(effort) = v.pointer("/output_config/effort").and_then(Value::as_str) {
        // The chat's effort, for models whose template knows it.
        let effort = if effort == "max" { "xhigh" } else { effort }.to_owned();
        v["chat_template_kwargs"] = json!({ "reasoning_effort": effort });
    }
    Bytes::from(v.to_string())
}

async fn proxy(State(own): State<OwnModels>, UrlPath((id, rest)): UrlPath<(String, String)>, headers: HeaderMap, body: Bytes) -> Response {
    let given = headers.get("authorization").and_then(|h| h.to_str().ok()).and_then(|h| h.strip_prefix("Bearer ")).unwrap_or("");
    let secret = own.0.data.lock().unwrap()["secret"].as_str().unwrap_or("").to_owned();
    if !same_secret(given, &secret) { return failure(401, "Not a chat of this sandbox"); }
    let Some(m) = own.get(&id) else { return failure(404, "This model was removed. Pick another one.") };
    match rest.as_str() {
        "v1/messages" => {}
        // Counting must never wake a model: about four bytes a token.
        "v1/messages/count_tokens" => return axum::Json(json!({ "input_tokens": body.len() / 4 })).into_response(),
        "" => return StatusCode::OK.into_response(),
        _ => return failure(404, "Not found"),
    }
    let stream = serde_json::from_slice::<Value>(&body).is_ok_and(|v| v["stream"] == true);
    let body = fit(&body, &m);
    let busy = own.busy(&id);
    // An answer at once keeps its own status, which Claude Code acts on.
    let first = own.ask(&m, "v1/messages", body.clone(), &|| false, stream).await;
    let asleep = m["provider"] == "modal" && matches!(&first, Ok(a) if a.status == 503);
    match first {
        Err(e) => return failure(502, &format!("{e:#}")),
        Ok(mut a) if !asleep => {
            if a.status != 200 {
                let mut text = Vec::new();
                let _ = a.out.read_to_end(&mut text).await;
                return failure(a.status, &error_text(a.status, &String::from_utf8_lossy(&text)));
            }
            let kind = a.kind.clone();
            let (tx, rx) = mpsc::channel(16);
            tokio::spawn(async move { pump(a, &tx).await; drop(busy); });
            return ([("content-type", kind)], streamed(rx)).into_response();
        }
        Ok(_) => {}
    }
    // Asleep: the reply starts now with pings, and goes on once the model is up.
    let (tx, rx) = mpsc::channel(16);
    tokio::spawn(async move {
        let _busy = busy;
        let pings = async {
            let mut every = tokio::time::interval(Duration::from_secs(5));
            loop {
                every.tick().await;
                if tx.send(Bytes::from_static(b"event: ping\ndata: {\"type\": \"ping\"}\n\n")).await.is_err() { return; }
            }
        };
        let gone = || tx.is_closed();
        let answer = tokio::select! {
            a = own.ask(&m, "v1/messages", body, &gone, false) => a,
            _ = pings => return, // the chat was stopped
        };
        let error = match answer {
            Ok(a) if a.status == 200 => return pump(a, &tx).await,
            Ok(mut a) => {
                let mut text = Vec::new();
                let _ = a.out.read_to_end(&mut text).await;
                error_text(a.status, &String::from_utf8_lossy(&text))
            }
            Err(e) => { own.phase(&id, "", &format!("{e:#}")); format!("{e:#}") }
        };
        let event = json!({ "type": "error", "error": { "type": "api_error", "message": error } });
        let _ = tx.send(Bytes::from(format!("event: error\ndata: {event}\n\n"))).await;
    });
    ([("content-type", "text/event-stream")], streamed(rx)).into_response()
}

/// Copies the answer; ends (and with it curl, and the work on the GPU) when the chat hangs up.
async fn pump(mut a: Answer, tx: &mpsc::Sender<Bytes>) {
    let mut buf = vec![0u8; 16 << 10];
    loop {
        let n = tokio::select! { n = a.out.read(&mut buf) => n.unwrap_or(0), _ = tx.closed() => 0 };
        if n == 0 || tx.send(Bytes::copy_from_slice(&buf[..n])).await.is_err() { return; }
    }
}

fn streamed(rx: mpsc::Receiver<Bytes>) -> Body {
    Body::from_stream(futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|b| (Ok::<_, std::io::Error>(b), rx)) }))
}

// ---- Hugging Face -----------------------------------------------------------------------------

/// `owner/name` from a link or from itself.
fn repo_of(text: &str) -> Option<String> {
    let text = text.trim().trim_start_matches("https://").trim_start_matches("http://").trim_start_matches("www.")
        .trim_start_matches("huggingface.co/").trim_start_matches("hf.co/");
    let mut parts = text.split(['/', '?', '#']).filter(|p| !p.is_empty());
    let (owner, name) = (parts.next()?, parts.next()?);
    let fine = |s: &str| s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
    (fine(owner) && fine(name)).then(|| format!("{owner}/{name}"))
}

async fn look(repo: &str, token: Option<&str>) -> Result<Value> {
    let repo = repo_of(repo).context("Paste a Hugging Face link, like huggingface.co/owner/model-GGUF.")?;
    let mut cmd = Command::new("curl");
    cmd.args(["-sSL", "-m", "30", "-H", "@-", "-w", "\n%{http_code}", &format!("https://huggingface.co/api/models/{repo}?blobs=true")]);
    let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let auth = token.filter(|t| !t.is_empty()).map(|t| format!("Authorization: Bearer {}\n", t.trim())).unwrap_or_default();
    stdin.write_all(auth.as_bytes()).await?;
    drop(stdin);
    let out = child.wait_with_output().await?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let (body, status) = text.rsplit_once('\n').unwrap_or(("", "0"));
    match status.trim() {
        "200" => {}
        "401" | "403" | "404" => bail!("Hugging Face doesn't show {repo}. Check the link; a private model needs a Hugging Face token."),
        s => bail!("Hugging Face did not answer ({s}). Try again."),
    }
    choose(&repo, &serde_json::from_str(body).context("Hugging Face sent something unreadable")?)
}

/// The smallest GPU with room for this many bytes of files and a long conversation.
fn gpu_for(bytes: u64) -> Option<&'static str> {
    let need = bytes as f64 / 1e9 * 1.08 + 4.0;
    GPUS.iter().find(|(_, gb, _)| *gb >= need).map(|(n, ..)| *n)
}

fn price(gpu: &str) -> Option<f64> { GPUS.iter().find(|(n, ..)| *n == gpu).map(|(.., usd)| *usd) }

/// Bits a weight, from a name such as Q4_K_M, IQ3_S or BF16.
fn bits(name: &str) -> u32 {
    let up = name.to_uppercase();
    up.split(['-', '.', '_', '/']).filter_map(|w| {
        let digits = w.strip_prefix("BF").or(w.strip_prefix("IQ")).or(w.strip_prefix("UD")).or(w.strip_prefix('Q')).or(w.strip_prefix('F'))?;
        digits.parse().ok().filter(|b| (1..=32).contains(b))
    }).next_back().unwrap_or(0)
}

/// The files of a repository a server can run, and the one to take: 8-bit where a cheap GPU
/// holds it, else the largest from 4 bits up on the cheapest GPU that does.
fn choose(repo: &str, info: &Value) -> Result<Value> {
    let files: Vec<(&str, u64)> = info["siblings"].as_array().into_iter().flatten()
        .filter_map(|f| Some((str_of(f, "rfilename")?, f["size"].as_u64().unwrap_or(0)))).filter(|(n, _)| n.to_lowercase().ends_with(".gguf")).collect();
    if files.is_empty() { bail!("{repo} has no GGUF files. Look for the same model with -GGUF in its name."); }
    let base = |n: &str| n.rsplit('/').next().unwrap_or(n).to_lowercase();
    let extra = |n: &str| { let b = base(n); ["mmproj", "dflash", "imatrix", "mtp-", "draft"].iter().any(|p| b.starts_with(p)) || b.contains("lora") || b.contains("dspark") };
    let small = |test: &dyn Fn(&str) -> bool, like: &str| {
        let mut all: Vec<_> = files.iter().filter(|(n, _)| test(&base(n)) && !n.contains('/')).collect();
        all.sort_by_key(|(n, size)| (!base(n).contains(like), *size));
        all.first().map(|(n, size)| ((*n).to_owned(), *size))
    };
    let mmproj = small(&|n| n.starts_with("mmproj"), "f16");
    let dflash = small(&|n| n.starts_with("dflash"), "q8");
    let dspark = small(&|n| n.contains("dspark"), "");
    let draft_type = if dflash.is_some() { "draft-dflash" } else { "draft-dspark" };
    let draft = dflash.or(dspark);
    let beside: u64 = mmproj.iter().chain(draft.iter()).map(|(_, s)| s).sum();

    let mut groups: std::collections::BTreeMap<String, (Vec<&str>, u64)> = Default::default();
    for (n, size) in files.iter().filter(|(n, _)| !extra(n)) {
        let stem = &n[..n.len() - 5];
        // model-00001-of-00003.gguf
        let stem = match stem.rsplit_once("-of-") {
            Some((a, b)) if b.len() == 5 && b.bytes().all(|c| c.is_ascii_digit()) => a.rsplit_once('-').map_or(a, |(s, _)| s),
            _ => stem,
        };
        let g = groups.entry(stem.to_owned()).or_default();
        g.0.push(n);
        g.1 += size;
    }
    // Copies in folders ("old/…") only when the top has nothing.
    if groups.keys().any(|k| !k.contains('/')) { groups.retain(|k, _| !k.contains('/')); }
    let mut options: Vec<Value> = groups.iter_mut().map(|(name, (parts, size))| {
        parts.sort_unstable();
        json!({ "name": name, "files": parts, "size": size, "gpu": gpu_for(*size + beside), "bits": bits(name) })
    }).collect();
    options.sort_by_key(|o| std::cmp::Reverse(o["size"].as_u64()));
    let dollars = |o: &Value| str_of(o, "gpu").and_then(price);
    let eight = options.iter().find(|o| o["bits"] == 8 && dollars(o).is_some_and(|d| d < 2.0));
    let cheapest = |min: u64| {
        let fit: Vec<&Value> = options.iter().filter(|o| o["bits"].as_u64().is_some_and(|b| b >= min && b <= 8) && dollars(o).is_some()).collect();
        let least = fit.iter().filter_map(|o| dollars(o)).fold(f64::MAX, f64::min);
        fit.into_iter().find(|o| dollars(o) == Some(least))
    };
    let pick = eight.or_else(|| cheapest(4)).or_else(|| cheapest(1)).or_else(|| options.iter().find(|o| dollars(o).is_some()))
        .context("Every file of this model needs more memory than one GPU has (288 GB).")?["name"].clone();
    let context = info.pointer("/gguf/context_length").and_then(Value::as_u64).unwrap_or(CONTEXT).min(CONTEXT);
    let label = repo.rsplit('/').next().unwrap_or(repo).trim_end_matches("-GGUF").trim_end_matches("-gguf").replace(['-', '_'], " ");
    Ok(json!({ "repo": repo, "label": label, "options": options, "pick": pick, "mmproj": mmproj.map(|m| m.0), "draftType": draft.as_ref().map(|_| draft_type),
        "draft": draft.map(|d| d.0), "context": context }))
}

// ---- small things -----------------------------------------------------------------------------

/// The token pasted in Settings, or the one `modal token` keeps in this sandbox.
fn modal_login(data: &Value) -> Option<(String, String)> {
    if let (Some(id), Some(secret)) = (data.pointer("/modal/id").and_then(Value::as_str), data.pointer("/modal/secret").and_then(Value::as_str)) {
        return Some((id.into(), secret.into()));
    }
    [home().join(".modal.toml"), home().join(".config/modal.toml")].iter().find_map(|p| toml_login(&std::fs::read_to_string(p).ok()?))
}

/// The active profile's token in Modal's config file.
fn toml_login(text: &str) -> Option<(String, String)> {
    let mut found = None;
    for part in format!("\n{text}").split("\n[").skip(1) {
        let value = |key: &str| part.lines().find_map(|l| l.split_once('=').filter(|(k, _)| k.trim() == key).map(|(_, v)| v.trim().trim_matches(['"', '\'']).to_owned()));
        let Some(login) = value("token_id").zip(value("token_secret")) else { continue };
        if value("active").as_deref() == Some("true") { return Some(login); }
        found.get_or_insert(login);
    }
    found
}

fn msg_says_running(e: &str) -> bool { !e.to_lowercase().contains("not found") }

fn id_of(m: &Value) -> String { str_of(m, "id").unwrap_or("").to_owned() }

fn last_line(text: &str) -> String {
    text.lines().rev().find(|l| l.chars().any(char::is_alphanumeric)).unwrap_or("no reason given").trim().chars().take(400).collect()
}

fn random() -> String {
    use rand_core::RngCore;
    let mut b = [0u8; 24];
    rand_core::OsRng.fill_bytes(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(files: &[(&str, f64)]) -> Value {
        json!({ "gguf": { "context_length": 1_048_576 }, "siblings": files.iter().map(|(n, gb)| json!({ "rfilename": n, "size": (gb * 1e9) as u64 })).collect::<Vec<_>>() })
    }

    #[test]
    fn takes_eight_bits_where_a_cheap_gpu_holds_them() {
        let found = choose("a/Muse-30B-GGUF", &repo(&[("Muse-30B-Q4_K_M.gguf", 16.9), ("Muse-30B-Q8_0.gguf", 29.6), ("Muse-30B-LoRA.gguf", 0.01),
            ("dflash-Muse-30B-Q4_0.gguf", 1.6), ("dflash-Muse-30B-Q8_0.gguf", 3.0), ("mmproj-Muse-30B-F16.gguf", 3.8), ("README.md", 0.0)])).unwrap();
        assert_eq!(found["pick"], "Muse-30B-Q8_0");
        assert_eq!(found["options"].as_array().unwrap().len(), 2);
        assert_eq!(found["options"][0]["gpu"], "L40S");
        assert_eq!((&found["draft"], &found["draftType"]), (&json!("dflash-Muse-30B-Q8_0.gguf"), &json!("draft-dflash")));
        assert_eq!((&found["mmproj"], &found["context"], &found["label"]), (&json!("mmproj-Muse-30B-F16.gguf"), &json!(131_072), &json!("Muse 30B")));
    }

    #[test]
    fn joins_parts_and_stays_at_four_bits_or_more() {
        let found = choose("a/Big", &repo(&[("Big-IQ2_XS-00002-of-00002.gguf", 20.0), ("Big-IQ2_XS-00001-of-00002.gguf", 20.0), ("Big-Q4_K_M.gguf", 70.0),
            ("Big-Q5_K_M.gguf", 85.0), ("Big-Q8_0.gguf", 130.0), ("old/Big-Q4_K_M.gguf", 70.0)])).unwrap();
        assert_eq!(found["pick"], "Big-Q4_K_M");
        let two = found["options"].as_array().unwrap().iter().find(|o| o["name"] == "Big-IQ2_XS").unwrap();
        assert_eq!(two["files"], json!(["Big-IQ2_XS-00001-of-00002.gguf", "Big-IQ2_XS-00002-of-00002.gguf"]));
        assert!(choose("a/b", &repo(&[("model.safetensors", 60.0)])).unwrap_err().to_string().contains("no GGUF"));
        assert!(choose("a/b", &repo(&[("x-Q4_K_M.gguf", 700.0)])).is_err());
    }

    #[test]
    fn reads_links_quantizations_and_modal_tokens() {
        assert_eq!(repo_of(" https://huggingface.co/a/b-GGUF/tree/main ").as_deref(), Some("a/b-GGUF"));
        assert_eq!(repo_of("a/b").as_deref(), Some("a/b"));
        assert_eq!(repo_of("a"), None);
        assert_eq!(repo_of("a/$(x)"), None);
        assert_eq!((bits("M-1.5-30B-Q4_K_M"), bits("M-UD-IQ3_S"), bits("M-BF16"), bits("M")), (4, 3, 16, 0));
        let toml = "[old]\ntoken_id = \"ak-1\"\ntoken_secret = \"as-1\"\n\n[me]\ntoken_id = \"ak-2\"\ntoken_secret = \"as-2\"\nactive = true\n";
        assert_eq!(toml_login(toml), Some(("ak-2".into(), "as-2".into())));
    }

    #[test]
    fn a_full_context_reads_as_claude_code_expects() {
        let body = r#"{"error":{"code":400,"message":"the request exceeds the available context size","type":"exceed_context_size_error","n_prompt_tokens":140000,"n_ctx":131072}}"#;
        assert_eq!(error_text(400, body), "prompt is too long: 140000 tokens > 131072 maximum");
    }

    #[test]
    fn auto_asks_and_the_page_gets_no_keys() {
        assert_eq!((mode(Some("own-x"), "auto"), mode(Some("opus"), "auto"), mode(Some("own-x"), "plan")), ("acceptEdits", "auto", "plan"));
        let dir = std::env::temp_dir().join(format!("lb-own-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let own = OwnModels::open(dir.clone(), mpsc::unbounded_channel().0);
        own.put(json!({ "id": "own-a", "label": "A", "provider": "modal", "gpu": "L40S", "idle": 300, "context": 1000, "ready": true, "hfToken": "hf_x" }));
        own.put(json!({ "id": "own-b", "label": "B", "provider": "modal", "ready": false }));
        let shown = own.frame();
        assert_eq!((&shown["models"][0]["phase"], &shown["models"][0]["price"], &shown["models"][0]["hfToken"]), (&json!("asleep"), &json!(1.99), &json!(true)));
        assert!(!own.frame().to_string().contains("hf_x"));
        assert_eq!(own.free_id("A"), "own-a-2");
        assert!(own.env("own-gone").is_none());
        // On for both: the id tells which one a chat runs on, and both reach the same model.
        own.put(json!({ "id": "own-c", "label": "C", "provider": "url", "agents": ["pi", "claude"] }));
        own.put(json!({ "id": "own-d", "label": "D", "provider": "url", "agent": "claude" }));
        assert_eq!(["own-a", "own-c", "own-c@claude", "own-d", "own-d@claude"].map(|id| own.on_pi(id)), [true, true, false, false, false]);
        assert_eq!(own.env("own-c@claude").unwrap()[0].1, own.env("own-c").unwrap()[0].1);
        assert_eq!(own.frame()["models"][3]["agents"], json!(["claude"]));
        std::fs::remove_dir_all(dir).unwrap();
    }
}

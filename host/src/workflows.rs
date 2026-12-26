//! Browser plans that run here, in the MCP server, on top of the primitive ops, so a known
//! sequence costs one model turn instead of one per step: browser_run and the tools built on it
//! (open_page, fill_form, click_and_observe, observe, wait_for, assert, check_pages), plus
//! resume, run_result and cancel. A port of Lizard Studio's browser-workflows.mjs with the same
//! tools, limits and results. Only the listed ops and two fixed page probes run; JavaScript the
//! model writes never runs through a plan.
//!
//! Lizard Crew drives Chrome through AppleScript, so console and network are no plan steps here.
//!
//! Runs live in this process, one per chat. When the chat's claude is killed, this process loses
//! its stdin and exits, and its runs stop with it; `cancel_all` covers the cases where the
//! process stays (the daemon's `workflowCancel` line, or the daemon going away).

use futures_util::future::join_all;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::watch;

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
/// Runs one primitive op (`click`, `eval`, ...) and returns the daemon's `{ok, data, error}`.
pub type Exec = Arc<dyn Fn(String, Value) -> BoxFuture<Value> + Send + Sync>;

/// Time in milliseconds, swappable so tests run on a fake clock.
pub trait Clock: Send + Sync {
    fn now(&self) -> u64;
    fn sleep(&self, ms: u64) -> BoxFuture<()>;
}

/// Monotonic, so a change of the wall clock can't cut a wait short.
pub struct SystemClock(Instant);

impl SystemClock {
    pub fn new() -> Self {
        Self(Instant::now())
    }
}

impl Clock for SystemClock {
    fn now(&self) -> u64 {
        self.0.elapsed().as_millis() as u64
    }
    fn sleep(&self, ms: u64) -> BoxFuture<()> {
        Box::pin(tokio::time::sleep(Duration::from_millis(ms)))
    }
}

/// A call returns after this long; a longer run pauses and waits for browser_resume.
const SLICE_MS: u64 = 15_000;
/// Finished and paused runs stay readable this long.
const RETAIN_MS: u64 = 300_000;
const MAX_RUNS: usize = 10;
const MAX_STEPS: usize = 60;
const MAX_DEPTH: usize = 3;
const RUN_MS: u64 = 60_000;
const WAIT_MS: u64 = 10_000;
const POLL_MS: u64 = 200;
const BATCH_MS: u64 = 120_000;
/// A step result kept for browser_run_result is cut past this many characters of JSON.
const KEEP_CHARS: usize = 16_000;
const MAX_OBSERVATIONS: usize = 100;
const CANCELLED: &str = "Run cancelled. An in-flight action may already have run.";
const ALLOWED: [&str; 11] = ["tab_open", "tab_activate", "navigate", "reload", "info", "dom", "snapshot", "click", "fill", "type", "key"];
const WRITES: [&str; 8] = ["tab_open", "tab_activate", "navigate", "reload", "click", "fill", "type", "key"];

// Both probes run in the page and return only the fields the runner needs. Kept word for word
// with Lizard Studio's, so a plan means the same in both hosts.
const CONDITION_PROBE: &str = r#"function conditionProbe(c) {
  const nodes = c.selector ? document.querySelectorAll(c.selector) : null;
  const el = nodes ? nodes[0] : document.body;
  let matched = true;
  if (c.ready !== undefined) matched &&= (document.readyState !== "loading" && !!document.body && location.href !== "about:blank") === c.ready;
  if (c.urlIncludes !== undefined) matched &&= location.href.includes(c.urlIncludes);
  if (c.count !== undefined) matched &&= nodes.length === c.count;
  if (c.state) {
    const style = el ? getComputedStyle(el) : null;
    const visible = !!el && el.getClientRects().length > 0 && style.visibility !== "hidden" && style.display !== "none";
    matched &&= c.state === "attached" ? !!el : c.state === "absent" ? !el : c.state === "visible" ? visible : !visible;
  }
  if (c.textIncludes !== undefined) matched &&= !!el && (el.innerText || el.textContent || "").includes(c.textIncludes);
  if (c.valueEquals !== undefined) matched &&= !!el && String(el.value ?? "") === c.valueEquals;
  return { matched, url: location.href, title: document.title };
}"#;
const OBSERVATION_PROBE: &str = r#"function observationProbe(c) {
  const el = c.selector ? document.querySelector(c.selector) : document.body;
  if (c.selector && !el) return { error: "No element matched selector: " + c.selector };
  const text = (el?.innerText || "").trim();
  return { url: location.href, title: document.title, readyState: document.readyState,
    text: text.slice(0, c.maxChars), truncated: text.length > c.maxChars };
}"#;

// ---- tool definitions ----------------------------------------------------------------------

fn string() -> Value {
    json!({ "type": "string", "maxLength": 10000 })
}

fn object(properties: Value, required: &[&str]) -> Value {
    json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false })
}

struct Schemas {
    condition: Value,
    observation: Value,
    target: Value,
    wait: Value,
    steps: Value,
    branch: Value,
}

fn schemas() -> &'static Schemas {
    static S: OnceLock<Schemas> = OnceLock::new();
    S.get_or_init(|| {
        let condition = object(json!({
            "selector": string(), "state": { "type": "string", "enum": ["visible", "hidden", "attached", "absent"] },
            "textIncludes": string(), "valueEquals": string(), "urlIncludes": string(),
            "count": { "type": "integer", "minimum": 0 }, "ready": { "type": "boolean" },
        }), &[]);
        let observation = object(json!({
            "mode": { "type": "string", "enum": ["summary", "changes", "full"] }, "selector": string(),
            "maxChars": { "type": "integer", "minimum": 100, "maximum": 12000 },
        }), &[]);
        let target = object(json!({ "selector": string(), "ref": string() }), &[]);
        let wait = object(json!({ "condition": condition, "timeoutMs": { "type": "integer", "minimum": 100, "maximum": 60000 } }), &["condition"]);
        let step = object(json!({ "op": { "type": "string" }, "args": { "type": "object" } }), &["op"]);
        let steps = json!({ "type": "array", "items": step, "minItems": 1, "maxItems": 60 });
        let branch = object(json!({ "condition": condition, "then": steps, "otherwise": steps }), &["condition", "then"]);
        Schemas { condition, observation, target, wait, steps, branch }
    })
}

/// The workflow tools, as tools/list shows them. Descriptions follow Lizard Studio's: they teach
/// the model how to plan. browser_run lists no console or network steps (Lizard Crew has neither).
pub fn tools() -> Vec<Value> {
    let s = schemas();
    let tab = json!({ "type": "integer", "minimum": 1 });
    let timeout = json!({ "type": "integer", "minimum": 1000, "maximum": 120000 });
    let tool = |name: &str, description: &str, schema: Value| json!({ "name": name, "description": description, "inputSchema": schema });
    let mut observe = s.observation["properties"].clone();
    observe["tabId"] = tab.clone();
    let mut wait = s.wait["properties"].clone();
    wait["tabId"] = tab.clone();
    vec![
        tool("browser_run", "Execute a browser plan locally without a model turn between steps. Prefer this for known sequences. Each step is {op,args}; ops: tab_open, tab_activate, navigate, reload, info, dom, snapshot, click, fill, type, key, wait_for, assert, observe, if. wait_for/assert args: {condition:{selector?,state?:visible|hidden|attached|absent,textIncludes?,valueEquals?,urlIncludes?,count?,ready?},timeoutMs?}. Predicates combine with AND. if args: {condition,then:[steps],otherwise?:[steps]}. Observe args: {mode?:summary|changes|full,selector?,maxChars?}. Use selectors across page changes; snapshot refs can expire. Stops at the first failure; never repeats actions. Long runs pause between steps (or during a read-only wait); use browser_resume with runId. Returns compact status/timings and the last observation; browser_run_result retrieves step results. Each run uses one tab; tab_open changes that run's tab. Actions require the same user authorization as their single-call forms.",
            object(json!({ "tabId": tab, "timeoutMs": timeout, "steps": s.steps }), &["steps"])),
        tool("browser_open_page", "Open a new tab, wait for the document (or waitFor condition), and return a compact observation in one call. Defaults to a background tab. Clicks and keys work in the background. Use active:true only when the user asks to see the tab.",
            object(json!({ "url": string(), "active": { "type": "boolean" }, "waitFor": s.condition, "observe": s.observation, "timeoutMs": timeout }), &["url"])),
        tool("browser_click_and_observe", "Click once, wait locally for the supplied postcondition, and return the changed page. A failed wait does not replay the click. Works in background tabs without switching the user's active tab.",
            object(json!({ "tabId": tab, "timeoutMs": timeout, "target": s.target, "waitFor": s.condition, "observe": s.observation }), &["target", "waitFor"])),
        tool("browser_fill_form", "Fill multiple fields in one call; optionally click submit once, wait for confirmation, and observe. Supply waitFor when submitting. Never retries submission. Fields and targets use selectors or current snapshot refs.",
            object(json!({ "tabId": tab, "timeoutMs": timeout,
                "fields": { "type": "array", "minItems": 1, "maxItems": 30, "items": object(json!({ "selector": string(), "ref": string(), "value": string() }), &["value"]) },
                "submit": s.target, "waitFor": s.condition, "observe": s.observation }), &["fields"])),
        tool("browser_wait_for", "Wait for a page condition locally, without repeated model calls. Conditions combine with AND. Returns matched or an explicit timeout; never changes the page.",
            object(wait, &["condition"])),
        tool("browser_assert", "Check a page condition once and return pass/fail. Never changes the page.",
            object(json!({ "tabId": tab, "condition": s.condition }), &["condition"])),
        tool("browser_observe", "Return scoped page text and metadata. Defaults to a compact summary; mode:changes returns a text diff against this session's previous observation of that tab, or a full baseline when none exists. Does not rebuild snapshot refs. Use browser_snapshot when you need interactive refs.",
            object(observe, &[])),
        tool("browser_check_pages", "Check independent URLs in parallel (1–4 workers). Each URL gets a new background tab; waits for ready, evaluates optional conditions, and returns a short report. No clicks or form submissions. Closes only tabs created by this call, and preserves the conversation's working tab. Page loads share the user's browser profile, so this is not account/storage isolation. Up to 12 pages per call.",
            object(json!({
                "pages": { "type": "array", "minItems": 1, "maxItems": 12, "items": object(json!({ "url": string(), "checks": { "type": "array", "items": s.condition, "maxItems": 20 } }), &["url"]) },
                "concurrency": { "type": "integer", "minimum": 1, "maximum": 4 },
                "timeoutMs": { "type": "integer", "minimum": 1000, "maximum": 20000 },
            }), &["pages"])),
        tool("browser_resume", "Resume a paused plan at its next unfinished step. Completed actions are not replayed. Failed/cancelled plans cannot resume; inspect their result first.",
            object(json!({ "runId": string() }), &["runId"])),
        tool("browser_run_result", "Read a retained plan's status and a page of step results. Stored locally in this MCP session, for five minutes after completion (at most ten runs). fromStep is zero-based; a step's result may be capped with an explicit truncated marker.",
            object(json!({ "runId": string(), "fromStep": { "type": "integer", "minimum": 0 }, "limit": { "type": "integer", "minimum": 1, "maximum": 20 } }), &["runId"])),
        tool("browser_cancel", "Cancel this session's run by runId, or all its runs if omitted. Stops scheduling further steps. An in-flight browser action may already have run; inspect the page before repeating it.",
            object(json!({ "runId": string() }), &[])),
    ]
}

// ---- argument checks -----------------------------------------------------------------------

/// The small JSON Schema subset the tool definitions use, with Lizard Studio's messages.
fn validate(value: &Value, schema: Option<&Value>, path: &str) -> Result<(), String> {
    let Some(schema) = schema else { return Err(format!("Unknown operation at {path}")) };
    let ty = schema.get("type").and_then(Value::as_str).unwrap_or("");
    match ty {
        "object" => {
            let Some(map) = value.as_object() else { return Err(format!("{path} must be an object")) };
            for key in schema.get("required").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                if !map.contains_key(key) {
                    return Err(format!("{path}.{key} is required"));
                }
            }
            for (key, v) in map {
                match schema.get("properties").and_then(|p| p.get(key)) {
                    Some(p) => validate(v, Some(p), &format!("{path}.{key}"))?,
                    None if schema.get("additionalProperties") == Some(&Value::Bool(false)) => {
                        return Err(format!("Unknown field {path}.{key}"));
                    }
                    None => {}
                }
            }
        }
        "array" => {
            let Some(items) = value.as_array() else { return Err(format!("{path} must be an array")) };
            let min = schema.get("minItems").and_then(Value::as_u64).unwrap_or(0) as usize;
            let max = schema.get("maxItems").and_then(Value::as_u64).map_or(usize::MAX, |n| n as usize);
            if items.len() < min || items.len() > max {
                return Err(format!("{path} has too many or too few items"));
            }
            for (i, v) in items.iter().enumerate() {
                validate(v, schema.get("items"), &format!("{path}[{i}]"))?;
            }
        }
        "integer" | "number" => {
            let n = value.as_f64().filter(|n| n.is_finite() && (ty == "number" || n.fract() == 0.0));
            let Some(n) = n else { return Err(format!("{path} must be a {ty}")) };
            let min = schema.get("minimum").and_then(Value::as_f64).unwrap_or(f64::NEG_INFINITY);
            let max = schema.get("maximum").and_then(Value::as_f64).unwrap_or(f64::INFINITY);
            if n < min || n > max {
                return Err(format!("{path} is out of range"));
            }
        }
        _ => {
            let fits = match ty {
                "string" => value.is_string(),
                "boolean" => value.is_boolean(),
                _ => false,
            };
            if !fits {
                return Err(format!("{path} must be a {ty}"));
            }
        }
    }
    if let Some(options) = schema.get("enum").and_then(Value::as_array) {
        if !options.contains(value) {
            return Err(format!("{path} has an unsupported value"));
        }
    }
    if let Some(s) = value.as_str() {
        let max = schema.get("maxLength").and_then(Value::as_u64).unwrap_or(100_000) as usize;
        if s.chars().count() > max {
            return Err(format!("{path} is too long"));
        }
    }
    Ok(())
}

fn has_text(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|s| !s.is_empty())
}

fn validate_condition(c: &Value) -> Result<(), String> {
    validate(c, Some(&schemas().condition), "arguments")?;
    let m = c.as_object().map(|m| m.len()).unwrap_or(0);
    if m == 0 {
        return Err("A condition must contain at least one check".into());
    }
    if ["state", "valueEquals", "count"].iter().any(|k| c.get(k).is_some()) && !has_text(c.get("selector")) {
        return Err("state, valueEquals and count require a selector".into());
    }
    if m == 1 && c.get("selector").is_some() {
        return Err("Add a state, text or count check to the selector".into());
    }
    Ok(())
}

fn validate_target(t: &Value) -> Result<(), String> {
    if has_text(t.get("selector")) == has_text(t.get("ref")) {
        return Err("Supply exactly one selector or ref".into());
    }
    Ok(())
}

fn valid_url(url: &str) -> Result<(), String> {
    let bad = || "Provide an absolute http(s) URL".to_owned();
    let lower = url.trim().to_ascii_lowercase();
    let rest = lower.strip_prefix("https://").or_else(|| lower.strip_prefix("http://")).ok_or_else(bad)?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() || host.chars().any(char::is_whitespace) {
        return Err(bad());
    }
    Ok(())
}

fn int(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| v.as_f64().filter(|f| f.is_finite() && f.fract() == 0.0).map(|f| f as i64))
}

/// The tab id an op returned; never guessed from a URL or focus.
fn tab_id_of(data: &Value) -> Option<i64> {
    int(&data["tabId"]).filter(|t| *t >= 1)
}

/// Navigation can replace the page between two reads; the next read sees the new one.
fn page_moved(error: &str) -> bool {
    let e = error.to_lowercase();
    e.find("context").is_some_and(|i| e[i..].contains("destroyed"))
        || e.contains("cannot find context")
        || e.contains("inspected target navigated")
        // Lizard Crew's answer while a page is still loading.
        || e.contains("did not answer. it may still be loading")
}

fn error_text(v: &Value) -> Option<String> {
    match v.get("error") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(other) => Some(other.to_string()),
    }
}

/// A step result as kept for browser_run_result: capped, with an explicit marker.
fn retained(data: Value) -> Value {
    let text = data.to_string();
    if text.chars().count() > KEEP_CHARS {
        return json!({ "truncated": true, "preview": text.chars().take(KEEP_CHARS).collect::<String>() });
    }
    data
}

/// Lines in first-seen order, each once (a JS Set of the split text).
fn unique_lines(text: &str) -> Vec<&str> {
    let mut seen = HashSet::new();
    text.split('\n').filter(|l| seen.insert(*l)).collect()
}

fn base36(mut n: u64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    loop {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---- runs ----------------------------------------------------------------------------------

/// Why a run stopped before its end: a pause between steps, or a failure with its message.
enum Stop {
    Pause,
    Fail(String),
}

impl From<String> for Stop {
    fn from(s: String) -> Self {
        Stop::Fail(s)
    }
}

impl From<&str> for Stop {
    fn from(s: &str) -> Self {
        Stop::Fail(s.to_owned())
    }
}

impl Stop {
    fn text(self) -> String {
        match self {
            Stop::Pause => "paused".into(),
            Stop::Fail(e) => e,
        }
    }
}

type Step<T> = Result<T, Stop>;

struct Run {
    id: String,
    cancelled: AtomicBool,
    /// Flips to true on cancel, so a step waiting on the Mac stops waiting at once.
    stop: watch::Sender<bool>,
    st: Mutex<RunState>,
}

struct RunState {
    plan: Vec<Value>,
    pc: usize,
    status: &'static str,
    tab_id: Option<i64>,
    started: u64,
    touched: u64,
    deadline: u64,
    host_calls: u64,
    host_ms: u64,
    /// When each pending wait began, so a resumed wait keeps its original time limit.
    waits: HashMap<String, u64>,
    log: Vec<Value>,
    error: Option<String>,
    observation: Option<Value>,
    /// The MCP request driving the run, for notifications/cancelled.
    request: Value,
    batch: Option<Batch>,
}

/// browser_check_pages' work list.
struct Batch {
    pages: Vec<Value>,
    concurrency: usize,
    timeout: u64,
    results: Vec<Option<Value>>,
    next: usize,
}

/// What one line of work needs: the main run's tab and limits, or one check_pages tab.
struct Ctx {
    run: Arc<Run>,
    tab_id: Option<i64>,
    deadline: u64,
    /// check_pages tabs: no op may move the chat's working tab.
    detached: bool,
    waits: HashMap<String, u64>,
    host_calls: u64,
    host_ms: u64,
}

#[derive(Default)]
struct Shared {
    /// Oldest first.
    runs: Vec<Arc<Run>>,
    /// Last observation per tab, selector and size, oldest first.
    observations: Vec<(String, Value)>,
    /// Tabs a plan is driving right now.
    locks: HashSet<i64>,
    serial: u64,
}

pub struct Runner {
    exec: Exec,
    clock: Arc<dyn Clock>,
    slice_ms: u64,
    /// Primitive op name → its input schema, for checking plan steps.
    ops: HashMap<String, Value>,
    tools: Vec<Value>,
    shared: Mutex<Shared>,
}

impl Runner {
    /// `primitives` are the browser tools from tools.json; plan steps are checked against them.
    pub fn new(exec: Exec, clock: Arc<dyn Clock>, primitives: &[Value]) -> Self {
        let ops = primitives.iter().filter_map(|t| {
            let name = t["name"].as_str()?.strip_prefix("browser_")?;
            Some((name.to_owned(), t["inputSchema"].clone()))
        }).collect();
        Runner { exec, clock, slice_ms: SLICE_MS, ops, tools: tools(), shared: Mutex::new(Shared::default()) }
    }

    pub fn handles(&self, name: &str) -> bool {
        self.tools.iter().any(|t| t["name"] == name)
    }

    /// Cancels every run of this chat. Returns how many were running or paused.
    pub fn cancel_all(&self) -> usize {
        self.cancel(None).unwrap_or(0)
    }

    /// notifications/cancelled: stop the runs that MCP request started or resumed.
    pub fn cancel_request(&self, request: &Value) {
        if request.is_null() {
            return;
        }
        let runs: Vec<Arc<Run>> = lock(&self.shared).runs.clone();
        for run in runs {
            if lock(&run.st).request == *request {
                let _ = self.cancel(Some(&run.id));
            }
        }
    }

    pub async fn execute(&self, name: &str, args: Value, request: Value) -> Result<Value, String> {
        let def = self.tools.iter().find(|t| t["name"] == name).ok_or("Unknown workflow tool")?;
        validate(&args, Some(&def["inputSchema"]), "arguments")?;
        match name {
            "browser_cancel" => return self.cancel(args["runId"].as_str()).map(|n| json!({ "cancelled": n })),
            "browser_run_result" | "browser_resume" => {
                let run = self.find(args["runId"].as_str().unwrap_or("")).ok_or("Unknown or expired runId")?;
                if name == "browser_resume" {
                    let batch = {
                        let mut st = lock(&run.st);
                        if st.status != "paused" {
                            return Err("Only paused runs can resume".into());
                        }
                        st.status = "running";
                        st.request = request;
                        st.batch.is_some()
                    };
                    return Ok(if batch { self.drive_pages(&run).await } else { self.drive(&run).await });
                }
                let from = int(&args["fromStep"]).unwrap_or(0).max(0) as usize;
                let limit = int(&args["limit"]).unwrap_or(10).max(1) as usize;
                let st = lock(&run.st);
                let mut out = self.summary(&run, &st);
                out["steps"] = Value::Array(st.log.iter().skip(from).take(limit).cloned().collect());
                out["nextStep"] = if from + limit < st.log.len() { json!(from + limit) } else { Value::Null };
                return Ok(out);
            }
            "browser_check_pages" => {
                let pages = args["pages"].as_array().cloned().unwrap_or_default();
                for p in &pages {
                    valid_url(p["url"].as_str().unwrap_or(""))?;
                    for c in p["checks"].as_array().into_iter().flatten() {
                        validate_condition(c)?;
                    }
                }
                let run = self.make(Vec::new(), None, BATCH_MS)?;
                {
                    let mut st = lock(&run.st);
                    st.request = request;
                    st.batch = Some(Batch {
                        results: vec![None; pages.len()],
                        concurrency: int(&args["concurrency"]).unwrap_or(3) as usize,
                        timeout: int(&args["timeoutMs"]).map_or(WAIT_MS, |t| t as u64),
                        pages,
                        next: 0,
                    });
                }
                return Ok(self.drive_pages(&run).await);
            }
            _ => {}
        }
        let observe_step = json!({ "op": "observe", "args": args.get("observe").cloned().unwrap_or(json!({ "mode": "changes" })) });
        let plan: Vec<Value> = match name {
            "browser_run" => args["steps"].as_array().cloned().unwrap_or_default(),
            "browser_open_page" => vec![
                json!({ "op": "tab_open", "args": { "url": args["url"], "active": args.get("active").cloned().unwrap_or(json!(false)) } }),
                json!({ "op": "wait_for", "args": { "condition": args.get("waitFor").cloned().unwrap_or(json!({ "ready": true })) } }),
                observe_step,
            ],
            "browser_click_and_observe" => {
                validate_target(&args["target"])?;
                vec![json!({ "op": "click", "args": args["target"] }), json!({ "op": "wait_for", "args": { "condition": args["waitFor"] } }), observe_step]
            }
            "browser_fill_form" => {
                let fields = args["fields"].as_array().cloned().unwrap_or_default();
                for f in &fields {
                    validate_target(f)?;
                }
                let mut plan: Vec<Value> = fields.into_iter().map(|f| json!({ "op": "fill", "args": f })).collect();
                if let Some(submit) = args.get("submit") {
                    validate_target(submit)?;
                    if args.get("waitFor").is_none() {
                        return Err("Submitting a form requires waitFor".into());
                    }
                    plan.push(json!({ "op": "click", "args": submit }));
                }
                if let Some(w) = args.get("waitFor") {
                    plan.push(json!({ "op": "wait_for", "args": { "condition": w } }));
                }
                plan.push(observe_step);
                plan
            }
            "browser_wait_for" | "browser_assert" => {
                let mut a = json!({ "condition": args["condition"] });
                if let Some(t) = args.get("timeoutMs") {
                    a["timeoutMs"] = t.clone();
                }
                vec![json!({ "op": &name["browser_".len()..], "args": a })]
            }
            "browser_observe" => {
                let mut rest = args.clone();
                if let Some(m) = rest.as_object_mut() {
                    m.remove("tabId");
                }
                vec![json!({ "op": "observe", "args": rest })]
            }
            _ => return Err("Unknown workflow tool".into()),
        };
        // The whole tree, branches included, is checked before the first side effect.
        self.validate_plan(&Value::Array(plan.clone()), 0, &mut 0)?;
        let timeout = int(&args["timeoutMs"]).map_or(RUN_MS, |t| t as u64);
        let run = self.make(plan, int(&args["tabId"]), timeout)?;
        lock(&run.st).request = request;
        Ok(self.drive(&run).await)
    }

    fn validate_plan(&self, plan: &Value, depth: usize, count: &mut usize) -> Result<(), String> {
        validate(plan, Some(&schemas().steps), "arguments")?;
        if depth > MAX_DEPTH {
            return Err("Conditions may nest at most three levels".into());
        }
        for s in plan.as_array().into_iter().flatten() {
            *count += 1;
            if *count > MAX_STEPS {
                return Err("A plan may contain at most 60 steps including branches".into());
            }
            let args = s.get("args").cloned().unwrap_or(json!({}));
            let op = s["op"].as_str().unwrap_or("");
            match op {
                "if" => {
                    validate(&args, Some(&schemas().branch), "arguments")?;
                    validate_condition(&args["condition"])?;
                    self.validate_plan(&args["then"], depth + 1, count)?;
                    if let Some(otherwise) = args.get("otherwise") {
                        self.validate_plan(otherwise, depth + 1, count)?;
                    }
                }
                "wait_for" | "assert" => {
                    validate(&args, Some(&schemas().wait), "arguments")?;
                    validate_condition(&args["condition"])?;
                }
                "observe" => validate(&args, Some(&schemas().observation), "arguments")?,
                _ => {
                    if !ALLOWED.contains(&op) {
                        return Err(format!("Unsupported plan operation: {op}"));
                    }
                    let schema = self.ops.get(op).map(|p| {
                        let mut p = p.clone();
                        if let Some(req) = p.get_mut("required").and_then(Value::as_array_mut) {
                            req.retain(|k| k != "tabId");
                        }
                        p
                    });
                    validate(&args, schema.as_ref(), "arguments")?;
                    if args.get("tabId").is_some() {
                        return Err("Set tabId on the run, not individual steps".into());
                    }
                    if op == "tab_open" || op == "navigate" {
                        valid_url(args["url"].as_str().unwrap_or(""))?;
                    }
                    if op == "fill" {
                        validate_target(&args)?;
                    }
                    if op == "click" && !has_text(args.get("ref")) && !has_text(args.get("selector"))
                        && !(args["x"].is_number() && args["y"].is_number()) {
                        return Err("click needs a target".into());
                    }
                }
            }
        }
        Ok(())
    }

    fn make(&self, plan: Vec<Value>, tab_id: Option<i64>, timeout_ms: u64) -> Result<Arc<Run>, String> {
        let now = self.clock.now();
        let mut sh = lock(&self.shared);
        sh.runs.retain(|r| {
            let st = lock(&r.st);
            st.status == "running" || now.saturating_sub(st.touched) <= RETAIN_MS
        });
        if sh.runs.len() >= MAX_RUNS {
            match sh.runs.iter().position(|r| !matches!(lock(&r.st).status, "running" | "paused")) {
                Some(i) => {
                    sh.runs.remove(i);
                }
                None => return Err("Too many retained runs. Cancel or finish a run first.".into()),
            }
        }
        sh.serial += 1;
        // Wall time in the id, so a runId from before a restart never names a new run.
        let id = format!("run-{}-{}", base36(crate::util::now_ms()), sh.serial);
        let run = Arc::new(Run {
            id,
            cancelled: AtomicBool::new(false),
            stop: watch::Sender::new(false),
            st: Mutex::new(RunState {
                plan, pc: 0, status: "running", tab_id, started: now, touched: now, deadline: now + timeout_ms,
                host_calls: 0, host_ms: 0, waits: HashMap::new(), log: Vec::new(), error: None, observation: None,
                request: Value::Null, batch: None,
            }),
        });
        sh.runs.push(run.clone());
        Ok(run)
    }

    fn find(&self, id: &str) -> Option<Arc<Run>> {
        let now = self.clock.now();
        let run = lock(&self.shared).runs.iter().find(|r| r.id == id).cloned()?;
        let st = lock(&run.st);
        let expired = now.saturating_sub(st.touched) > RETAIN_MS && st.status != "running";
        drop(st);
        (!expired).then_some(run)
    }

    fn cancel(&self, run_id: Option<&str>) -> Result<usize, String> {
        let targets: Vec<Arc<Run>> = {
            let sh = lock(&self.shared);
            sh.runs.iter().filter(|r| run_id.is_none_or(|id| r.id == id)).cloned().collect()
        };
        if run_id.is_some() && targets.is_empty() {
            return Err("Unknown or expired runId".into());
        }
        let mut cancelled = 0;
        for run in targets {
            let mut st = lock(&run.st);
            if matches!(st.status, "running" | "paused") {
                run.cancelled.store(true, Ordering::SeqCst);
                run.stop.send_replace(true);
                cancelled += 1;
                if st.status == "paused" {
                    st.status = "cancelled";
                    st.error = Some("Run cancelled".into());
                }
            }
        }
        Ok(cancelled)
    }

    fn summary(&self, run: &Run, st: &RunState) -> Value {
        let end = if st.status == "running" { self.clock.now() } else { st.touched };
        let mut m = Map::new();
        m.insert("runId".into(), json!(run.id));
        m.insert("status".into(), json!(st.status));
        m.insert("completedSteps".into(), json!(st.pc));
        m.insert("totalSteps".into(), json!(st.batch.as_ref().map_or(st.plan.len(), |b| b.pages.len())));
        if let Some(t) = st.tab_id {
            m.insert("tabId".into(), json!(t));
        }
        m.insert("elapsedMs".into(), json!(end.saturating_sub(st.started)));
        m.insert("hostCalls".into(), json!(st.host_calls));
        m.insert("hostMs".into(), json!(st.host_ms));
        if let Some(e) = &st.error {
            m.insert("error".into(), json!(e));
            m.insert("failedStep".into(), json!(st.pc));
        }
        if let Some(o) = &st.observation {
            m.insert("observation".into(), o.clone());
        }
        if st.status == "paused" {
            m.insert("next".into(), json!("Call browser_resume with this runId. Completed actions will not repeat."));
        }
        Value::Object(m)
    }

    // ---- ops ---------------------------------------------------------------------------------

    fn check(&self, cx: &Ctx) -> Step<()> {
        if cx.run.cancelled.load(Ordering::SeqCst) {
            return Err(CANCELLED.into());
        }
        if self.clock.now() >= cx.deadline {
            return Err("Run deadline exceeded".into());
        }
        Ok(())
    }

    /// One primitive op. `cleanup` ops (opening and closing check_pages tabs) run even after a
    /// cancel, so the exact tab Chrome made can be closed.
    async fn send(&self, cx: &mut Ctx, op: &str, args: Value, cleanup: bool) -> Step<Value> {
        if !cleanup {
            self.check(cx)?;
        }
        let started = self.clock.now();
        cx.host_calls += 1;
        // The op runs to its end in its own task: a cancel stops the wait for it, but never cuts
        // a request half-written to the daemon. The action may still happen after a cancel.
        let work = tokio::spawn((self.exec)(op.to_owned(), args));
        let answer = if cleanup {
            work.await.ok()
        } else {
            let mut stop = cx.run.stop.subscribe();
            tokio::select! {
                res = work => res.ok(),
                _ = stop.wait_for(|s| *s) => {
                    cx.host_ms += self.clock.now().saturating_sub(started);
                    return Err(CANCELLED.into());
                }
            }
        };
        cx.host_ms += self.clock.now().saturating_sub(started);
        let answer = answer.unwrap_or(Value::Null);
        if !answer.is_object() || answer.get("ok") == Some(&Value::Bool(false)) {
            return Err(error_text(&answer).unwrap_or_else(|| format!("{op} failed")).into());
        }
        if !cleanup {
            self.check(cx)?;
        }
        Ok(answer.get("data").cloned().unwrap_or(Value::Null))
    }

    /// Runs one of the fixed probes in the page and returns its object.
    async fn eval_read(&self, cx: &mut Ctx, probe: &str, args: &Value) -> Step<Value> {
        let mut call = json!({ "preserveWorkingTab": cx.detached, "expression": format!("({probe})({args})") });
        if let Some(t) = cx.tab_id {
            call["tabId"] = json!(t);
        }
        let data = self.send(cx, "eval", call, false).await?;
        if let Some(e) = error_text(&data) {
            return Err(e.into());
        }
        let result = data.get("result").filter(|r| r.is_object() || r.is_array()).ok_or("Page read returned no result")?;
        if let Some(e) = error_text(result) {
            return Err(e.into());
        }
        Ok(result.clone())
    }

    /// Polls a condition until it holds, its time is up, or the slice ends (a pause).
    async fn wait_for(&self, cx: &mut Ctx, args: &Value, key: String, slice_end: Option<u64>) -> Step<Value> {
        let started = *cx.waits.entry(key.clone()).or_insert_with(|| self.clock.now());
        let timeout = int(&args["timeoutMs"]).filter(|t| *t > 0).map_or(WAIT_MS, |t| t as u64);
        let deadline = cx.deadline.min(started + timeout);
        loop {
            self.check(cx)?;
            if slice_end.is_some_and(|end| self.clock.now() >= end) {
                return Err(Stop::Pause);
            }
            let last_error = match self.eval_read(cx, CONDITION_PROBE, &args["condition"]).await {
                Ok(r) if r["matched"] == true => {
                    cx.waits.remove(&key);
                    return Ok(r);
                }
                Ok(_) => None,
                Err(Stop::Pause) => return Err(Stop::Pause),
                Err(Stop::Fail(e)) => {
                    self.check(cx)?;
                    if !page_moved(&e) {
                        return Err(Stop::Fail(e));
                    }
                    Some(e)
                }
            };
            let now = self.clock.now();
            if now >= deadline {
                let why = last_error.map(|e| format!(": {e}")).unwrap_or_default();
                return Err(format!("Condition timed out after {} ms{why}", now - started).into());
            }
            self.clock.sleep(POLL_MS.min(deadline - now)).await;
        }
    }

    /// Page text and metadata; mode "changes" diffs it against the last read of the same scope.
    async fn observe(&self, cx: &mut Ctx, args: &Value) -> Step<Value> {
        let mode = args["mode"].as_str().unwrap_or("summary").to_owned();
        let max_chars = int(&args["maxChars"]).filter(|n| *n > 0).unwrap_or(if mode == "full" { 12000 } else { 2000 });
        let mut probe = json!({ "maxChars": max_chars });
        if let Some(s) = args.get("selector").filter(|s| !s.is_null()) {
            probe["selector"] = s.clone();
        }
        let current = self.eval_read(cx, OBSERVATION_PROBE, &probe).await?;
        let tab = cx.tab_id.map_or("undefined".to_owned(), |t| t.to_string());
        let key = format!("{tab}:{}:{max_chars}", args["selector"].as_str().unwrap_or(""));
        let previous = {
            let mut sh = lock(&self.shared);
            match sh.observations.iter().position(|(k, _)| *k == key) {
                Some(i) => Some(std::mem::replace(&mut sh.observations[i].1, current.clone())),
                None => {
                    if sh.observations.len() >= MAX_OBSERVATIONS {
                        sh.observations.remove(0);
                    }
                    sh.observations.push((key, current.clone()));
                    None
                }
            }
        };
        let same_page = previous.as_ref().is_some_and(|p| p["url"] == current["url"]);
        let mut result = current.clone();
        result["mode"] = json!(mode);
        result["baseline"] = json!(!same_page);
        if let (true, Some(prev)) = (mode == "changes" && same_page, previous) {
            let (before_text, after_text) = (prev["text"].as_str().unwrap_or(""), current["text"].as_str().unwrap_or(""));
            let (before, after) = (unique_lines(before_text), unique_lines(after_text));
            let added: Vec<&str> = after.iter().copied().filter(|l| !before.contains(l)).collect();
            let removed: Vec<&str> = before.iter().copied().filter(|l| !after.contains(l)).collect();
            if let Some(m) = result.as_object_mut() {
                m.remove("text");
            }
            result["changed"] = json!(before_text != after_text || prev["title"] != current["title"]);
            // Line sets hide reordered or repeated lines: return the text so no change is hidden.
            if before_text != after_text && added.is_empty() && removed.is_empty() {
                result["text"] = json!(after_text);
            }
            result["added"] = json!(added);
            result["removed"] = json!(removed);
        }
        Ok(result)
    }

    // ---- plans -------------------------------------------------------------------------------

    async fn drive(&self, run: &Arc<Run>) -> Value {
        let until = self.clock.now() + self.slice_ms;
        let mut cx = {
            let mut st = lock(&run.st);
            st.status = "running";
            Ctx { run: run.clone(), tab_id: st.tab_id, deadline: st.deadline, detached: false,
                waits: std::mem::take(&mut st.waits), host_calls: 0, host_ms: 0 }
        };
        let mut locked = None;
        let outcome = self.run_steps(&mut cx, &mut locked, until).await;
        if let Some(t) = locked {
            lock(&self.shared).locks.remove(&t);
        }
        let now = self.clock.now();
        let mut st = lock(&run.st);
        st.tab_id = cx.tab_id;
        st.waits = std::mem::take(&mut cx.waits);
        st.host_calls += cx.host_calls;
        st.host_ms += cx.host_ms;
        match outcome {
            Ok(()) => st.status = "completed",
            Err(Stop::Pause) => st.status = "paused",
            Err(Stop::Fail(e)) => {
                st.status = if run.cancelled.load(Ordering::SeqCst) { "cancelled" } else { "failed" };
                let op = st.plan.get(st.pc).and_then(|s| s["op"].as_str()).map(str::to_owned);
                let mut entry = json!({ "step": st.pc, "status": st.status, "error": e,
                    "actionMayHaveRun": op.as_deref().is_some_and(|o| WRITES.contains(&o)) });
                if let Some(op) = op {
                    entry["op"] = json!(op);
                }
                st.log.push(entry);
                st.error = Some(e);
            }
        }
        st.touched = now;
        self.summary(run, &st)
    }

    async fn run_steps(&self, cx: &mut Ctx, locked: &mut Option<i64>, until: u64) -> Step<()> {
        let run = cx.run.clone();
        // A paused plan keeps its exact tab id. It never follows the user's focus.
        let first = {
            let st = lock(&run.st);
            st.plan.get(st.pc).and_then(|s| s["op"].as_str()).map(str::to_owned)
        };
        if first.as_deref() != Some("tab_open") {
            self.resolve_tab(cx).await?;
        }
        if let Some(t) = cx.tab_id {
            if !lock(&self.shared).locks.insert(t) {
                return Err(format!("Another plan is using tab {t}").into());
            }
            *locked = Some(t);
        }
        loop {
            let (pc, step) = {
                let st = lock(&run.st);
                match st.plan.get(st.pc) {
                    Some(s) => (st.pc, s.clone()),
                    None => break,
                }
            };
            self.check(cx)?;
            if self.clock.now() >= until {
                return Err(Stop::Pause);
            }
            let op = step["op"].as_str().unwrap_or("").to_owned();
            let args = step.get("args").cloned().unwrap_or(json!({}));
            let started = self.clock.now();
            let result = match op.as_str() {
                "if" => {
                    let r = self.eval_read(cx, CONDITION_PROBE, &args["condition"]).await?;
                    let branch = if r["matched"] == true { &args["then"] } else { &args["otherwise"] };
                    let mut st = lock(&run.st);
                    let at = st.pc + 1;
                    st.plan.splice(at..at, branch.as_array().cloned().unwrap_or_default());
                    r
                }
                "wait_for" => self.wait_for(cx, &args, pc.to_string(), Some(until)).await?,
                "assert" => {
                    let r = self.eval_read(cx, CONDITION_PROBE, &args["condition"]).await?;
                    if r["matched"] != true {
                        return Err(format!("Assertion failed at step {pc}").into());
                    }
                    r
                }
                "observe" => {
                    let r = self.observe(cx, &args).await?;
                    lock(&run.st).observation = Some(r.clone());
                    r
                }
                _ => {
                    let mut call = args.clone();
                    if op == "tab_open" {
                        if call["active"].is_null() {
                            call["active"] = json!(false);
                        }
                    } else {
                        call["tabId"] = json!(cx.tab_id);
                    }
                    let r = self.send(cx, &op, call, false).await?;
                    if op == "tab_open" {
                        let t = tab_id_of(&r).ok_or("tab_open returned no tab id")?;
                        let mut sh = lock(&self.shared);
                        if let Some(old) = locked.take() {
                            sh.locks.remove(&old);
                        }
                        sh.locks.insert(t);
                        *locked = Some(t);
                        cx.tab_id = Some(t);
                    }
                    r
                }
            };
            let elapsed = self.clock.now().saturating_sub(started);
            let mut st = lock(&run.st);
            st.log.push(json!({ "step": pc, "op": op, "status": "completed", "elapsedMs": elapsed, "result": retained(result) }));
            st.pc += 1;
            st.tab_id = cx.tab_id;
            st.host_calls += std::mem::take(&mut cx.host_calls);
            st.host_ms += std::mem::take(&mut cx.host_ms);
        }
        Ok(())
    }

    async fn resolve_tab(&self, cx: &mut Ctx) -> Step<()> {
        if cx.tab_id.is_some() {
            return Ok(());
        }
        let data = self.send(cx, "tabs", json!({}), false).await?;
        cx.tab_id = int(&data["workingTabId"]).or_else(|| int(&data["activeTabId"]));
        if cx.tab_id.is_none() {
            return Err("No working tab. Start with tab_open or provide tabId.".into());
        }
        lock(&cx.run.st).tab_id = cx.tab_id;
        Ok(())
    }

    // ---- check_pages -------------------------------------------------------------------------

    async fn drive_pages(&self, run: &Arc<Run>) -> Value {
        let until = self.clock.now() + self.slice_ms;
        let (pages, concurrency, timeout) = {
            let mut st = lock(&run.st);
            st.status = "running";
            let b = st.batch.as_ref().expect("a batch run");
            (b.pages.clone(), b.concurrency, b.timeout)
        };
        join_all((0..concurrency.min(pages.len())).map(|_| self.page_worker(run, &pages, timeout, until))).await;
        let now = self.clock.now();
        let cancelled = run.cancelled.load(Ordering::SeqCst);
        let mut st = lock(&run.st);
        let expired = now >= st.deadline;
        let b = st.batch.as_mut().expect("a batch run");
        if cancelled || expired {
            for (i, slot) in b.results.iter_mut().enumerate() {
                if slot.is_none() {
                    *slot = Some(json!({ "index": i, "url": pages[i]["url"], "status": "not_run" }));
                }
            }
        }
        let done: Vec<Value> = b.results.iter().flatten().cloned().collect();
        let more = b.next < pages.len();
        let passed = done.iter().filter(|p| p["status"] == "passed").count();
        st.status = if cancelled { "cancelled" } else if expired { "failed" } else if more { "paused" }
            else if passed == done.len() { "completed" } else { "failed" };
        if expired {
            st.error = Some("Run deadline exceeded".into());
        }
        st.log = done.iter().map(|r| json!({ "step": r["index"], "op": "check_page", "result": r })).collect();
        st.pc = done.len();
        st.touched = now;
        let mut out = self.summary(run, &st);
        out["pages"] = Value::Array(done);
        out["passed"] = json!(passed);
        out
    }

    /// Takes pages off the list until none are left, the run stops or the slice ends.
    async fn page_worker(&self, run: &Arc<Run>, pages: &[Value], timeout: u64, until: u64) {
        loop {
            let now = self.clock.now();
            let (index, deadline) = {
                let mut st = lock(&run.st);
                let run_deadline = st.deadline;
                let b = st.batch.as_mut().expect("a batch run");
                if b.next >= pages.len() || run.cancelled.load(Ordering::SeqCst) || now >= until || now >= run_deadline {
                    return;
                }
                b.next += 1;
                (b.next - 1, run_deadline.min(now + timeout))
            };
            let mut cx = Ctx { run: run.clone(), tab_id: None, deadline, detached: true, waits: HashMap::new(), host_calls: 0, host_ms: 0 };
            let mut result = json!({ "index": index, "url": pages[index]["url"], "status": "failed" });
            let mut created = None;
            if let Err(e) = self.check_page(&mut cx, &pages[index], timeout, &mut result, &mut created).await {
                result["error"] = json!(e.text());
                result["status"] = json!(if run.cancelled.load(Ordering::SeqCst) { "cancelled" } else { "failed" });
            }
            if let Some(tab) = created {
                match self.send(&mut cx, "tab_close", json!({ "tabId": tab, "preserveWorkingTab": true }), true).await {
                    Ok(_) => result["closed"] = json!(true),
                    Err(e) => {
                        result["closed"] = json!(false);
                        result["cleanupError"] = json!(e.text());
                        if result["status"] == "passed" {
                            result["status"] = json!("failed");
                        }
                    }
                }
            }
            let mut st = lock(&run.st);
            st.host_calls += cx.host_calls;
            st.host_ms += cx.host_ms;
            st.batch.as_mut().expect("a batch run").results[index] = Some(result);
        }
    }

    async fn check_page(&self, cx: &mut Ctx, page: &Value, timeout: u64, result: &mut Value, created: &mut Option<i64>) -> Step<()> {
        // Await the open reply even on cancellation so the exact tab Chrome created can be
        // closed. Never close a tab guessed from URL or focus.
        let opened = self.send(cx, "tab_open", json!({ "url": page["url"], "active": false, "preserveWorkingTab": true }), true).await?;
        let tab = tab_id_of(&opened).ok_or("tab_open returned no tab id")?;
        *created = Some(tab);
        cx.tab_id = Some(tab);
        self.check(cx)?;
        self.wait_for(cx, &json!({ "condition": { "ready": true }, "timeoutMs": timeout }), "ready".into(), None).await?;
        let checks = page["checks"].as_array().cloned().unwrap_or_default();
        for (i, condition) in checks.iter().enumerate() {
            result["checkIndex"] = json!(i);
            self.wait_for(cx, &json!({ "condition": condition, "timeoutMs": timeout }), i.to_string(), None).await?;
        }
        if let Some(m) = result.as_object_mut() {
            m.remove("checkIndex");
        }
        let observed = self.observe(cx, &json!({ "maxChars": 500 })).await?;
        result["status"] = json!("passed");
        result["title"] = observed["title"].clone();
        result["finalUrl"] = observed["url"].clone();
        result["checksPassed"] = json!(checks.len());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicU64, AtomicUsize};
    use tokio::sync::Semaphore;

    /// Moves only when the runner calls the browser (2 ms a call) or sleeps.
    struct FakeClock(AtomicU64);

    impl Clock for FakeClock {
        fn now(&self) -> u64 {
            self.0.load(Ordering::SeqCst)
        }
        fn sleep(&self, ms: u64) -> BoxFuture<()> {
            self.0.fetch_add(ms, Ordering::SeqCst);
            Box::pin(tokio::task::yield_now())
        }
    }

    #[derive(Clone)]
    struct Node {
        value: String,
        text: String,
    }

    struct Page {
        url: String,
        title: String,
        text: String,
        ready: bool,
        submits: u32,
        nodes: HashMap<String, Node>,
    }

    fn page(url: &str) -> Page {
        let node = || Node { value: String::new(), text: String::new() };
        let nodes = [("#name", node()), ("#result", node()), ("#save", node())].into_iter().map(|(k, n)| (k.to_owned(), n)).collect();
        Page { url: url.into(), title: "Test".into(), text: "Test form".into(), ready: true, submits: 0, nodes }
    }

    #[derive(Default)]
    struct Browser {
        pages: BTreeMap<i64, Page>,
        next_tab: i64,
        pinned: i64,
        calls: Vec<(String, Value)>,
        closes: Vec<i64>,
    }

    /// Chrome as the Mac app answers it, with gates that hold an op until a test lets it go.
    struct Fake {
        clock: Arc<FakeClock>,
        step_ms: AtomicU64,
        browser: Mutex<Browser>,
        gates: Mutex<HashMap<String, Arc<Semaphore>>>,
        blocked: AtomicUsize,
        max_blocked: AtomicUsize,
        /// Errors the next evals answer with, first one first.
        eval_errors: Mutex<Vec<String>>,
    }

    impl Fake {
        fn new() -> Arc<Fake> {
            let mut browser = Browser { next_tab: 10, pinned: 1, ..Default::default() };
            browser.pages.insert(1, page("https://test.invalid/"));
            Arc::new(Fake {
                clock: Arc::new(FakeClock(AtomicU64::new(0))),
                step_ms: AtomicU64::new(2),
                browser: Mutex::new(browser),
                gates: Mutex::new(HashMap::new()),
                blocked: AtomicUsize::new(0),
                max_blocked: AtomicUsize::new(0),
                eval_errors: Mutex::new(Vec::new()),
            })
        }

        fn gate(&self, op: &str) -> Arc<Semaphore> {
            lock(&self.gates).entry(op.into()).or_insert_with(|| Arc::new(Semaphore::new(0))).clone()
        }

        fn ops(&self, op: &str) -> usize {
            lock(&self.browser).calls.iter().filter(|(o, _)| o == op).count()
        }

        async fn call(self: Arc<Self>, op: String, args: Value) -> Value {
            lock(&self.browser).calls.push((op.clone(), args.clone()));
            self.clock.0.fetch_add(self.step_ms.load(Ordering::SeqCst), Ordering::SeqCst);
            let gate = lock(&self.gates).get(&op).cloned();
            if let Some(gate) = gate {
                let n = self.blocked.fetch_add(1, Ordering::SeqCst) + 1;
                self.max_blocked.fetch_max(n, Ordering::SeqCst);
                gate.acquire().await.unwrap().forget();
                self.blocked.fetch_sub(1, Ordering::SeqCst);
            }
            let preserve = args["preserveWorkingTab"] == true;
            let mut b = lock(&self.browser);
            match op.as_str() {
                "tabs" => return json!({ "ok": true, "data": { "activeTabId": 1, "workingTabId": b.pinned } }),
                "tab_open" => {
                    b.next_tab += 1;
                    let tab = b.next_tab;
                    b.pages.insert(tab, page(args["url"].as_str().unwrap()));
                    if !preserve {
                        b.pinned = tab;
                    }
                    return json!({ "ok": true, "data": { "tabId": tab } });
                }
                "tab_close" => {
                    let tab = args["tabId"].as_i64().unwrap();
                    b.closes.push(tab);
                    b.pages.remove(&tab);
                    return json!({ "ok": true, "data": { "closed": true } });
                }
                _ => {}
            }
            let Some(tab) = args["tabId"].as_i64().filter(|t| b.pages.contains_key(t)) else {
                return json!({ "ok": false, "error": "No tab" });
            };
            if !preserve {
                b.pinned = tab;
            }
            let p = b.pages.get_mut(&tab).unwrap();
            match op.as_str() {
                "fill" => {
                    p.nodes.get_mut(args["selector"].as_str().unwrap()).unwrap().value = args["value"].as_str().unwrap().into();
                    json!({ "ok": true, "data": { "filled": true } })
                }
                "click" => {
                    p.submits += 1;
                    p.text = format!("Saved {}", p.nodes["#name"].value);
                    p.nodes.get_mut("#result").unwrap().text = p.text.clone();
                    json!({ "ok": true, "data": { "clicked": true } })
                }
                "dom" => json!({ "ok": true, "data": { "text": "x".repeat(20_000) } }),
                "eval" => {
                    let mut errors = lock(&self.eval_errors);
                    if !errors.is_empty() {
                        return json!({ "ok": false, "error": errors.remove(0) });
                    }
                    json!({ "ok": true, "data": fake_eval(p, args["expression"].as_str().unwrap()) })
                }
                _ => json!({ "ok": true, "data": { "done": true } }),
            }
        }
    }

    /// The probes, done in Rust over the fake page (the JS itself runs only in Chrome).
    fn fake_eval(p: &Page, expression: &str) -> Value {
        let arg = |probe: &str| expression.strip_prefix(&format!("({probe})(")).and_then(|r| r.strip_suffix(')'))
            .map(|r| serde_json::from_str::<Value>(r).unwrap());
        if let Some(c) = arg(CONDITION_PROBE) {
            let node = c["selector"].as_str().and_then(|s| p.nodes.get(s));
            let text = if c["selector"].is_string() { node.map(|n| n.text.clone()) } else { Some(p.text.clone()) };
            let mut matched = true;
            if let Some(r) = c["ready"].as_bool() {
                matched &= (p.ready && p.url != "about:blank") == r;
            }
            if let Some(u) = c["urlIncludes"].as_str() {
                matched &= p.url.contains(u);
            }
            if let Some(n) = c["count"].as_u64() {
                matched &= node.is_some() as u64 == n;
            }
            if let Some(state) = c["state"].as_str() {
                matched &= match state { "attached" | "visible" => node.is_some(), _ => node.is_none() };
            }
            if let Some(t) = c["textIncludes"].as_str() {
                matched &= text.is_some_and(|x| x.contains(t));
            }
            if let Some(v) = c["valueEquals"].as_str() {
                matched &= node.is_some_and(|n| n.value == v);
            }
            return json!({ "result": { "matched": matched, "url": p.url, "title": p.title } });
        }
        if let Some(c) = arg(OBSERVATION_PROBE) {
            let max = c["maxChars"].as_u64().unwrap() as usize;
            let text = match c["selector"].as_str() {
                Some(s) => match p.nodes.get(s) {
                    Some(n) => n.text.clone(),
                    None => return json!({ "result": { "error": format!("No element matched selector: {s}") } }),
                },
                None => p.text.clone(),
            };
            let text = text.trim();
            return json!({ "result": { "url": p.url, "title": p.title, "readyState": "complete",
                "text": text.chars().take(max).collect::<String>(), "truncated": text.chars().count() > max } });
        }
        json!({ "error": "not a probe" })
    }

    fn primitives() -> Vec<Value> {
        let v: Value = serde_json::from_str(include_str!("tools.json")).unwrap();
        v["browser"].as_array().unwrap().clone()
    }

    fn runner_for(fake: &Arc<Fake>, slice_ms: u64, exec: Option<Exec>) -> Arc<Runner> {
        let exec = exec.unwrap_or_else(|| {
            let f = fake.clone();
            Arc::new(move |op, args| Box::pin(f.clone().call(op, args)) as BoxFuture<Value>)
        });
        let mut r = Runner::new(exec, fake.clock.clone(), &primitives());
        r.slice_ms = slice_ms;
        Arc::new(r)
    }

    fn fixture() -> (Arc<Fake>, Arc<Runner>) {
        let fake = Fake::new();
        let runner = runner_for(&fake, SLICE_MS, None);
        (fake, runner)
    }

    fn spawn(runner: &Arc<Runner>, name: &'static str, args: Value, request: Value) -> tokio::task::JoinHandle<Result<Value, String>> {
        let r = runner.clone();
        tokio::spawn(async move { r.execute(name, args, request).await })
    }

    /// Lets spawned work run until it blocks.
    async fn settle() {
        for _ in 0..200 {
            tokio::task::yield_now().await;
        }
    }

    async fn ok(runner: &Runner, name: &str, args: Value) -> Value {
        runner.execute(name, args, Value::Null).await.unwrap()
    }

    #[tokio::test]
    async fn a_form_fills_submits_waits_and_observes_in_one_call() {
        let (fake, runner) = fixture();
        let r = ok(&runner, "browser_fill_form", json!({ "tabId": 1,
            "fields": [{ "selector": "#name", "value": "Studio" }], "submit": { "selector": "#save" },
            "waitFor": { "selector": "#result", "textIncludes": "Saved Studio" } })).await;
        assert_eq!(r["status"], "completed");
        assert_eq!(r["completedSteps"], 4);
        assert_eq!(r["observation"]["text"], "Saved Studio");
        assert_eq!(lock(&fake.browser).pages[&1].submits, 1);
        assert_eq!(r["hostCalls"], 4);
        let log = ok(&runner, "browser_run_result", json!({ "runId": r["runId"], "limit": 2 })).await;
        assert_eq!(log["steps"].as_array().unwrap().len(), 2);
        assert_eq!(log["nextStep"], 2);
        assert!(!log["steps"].to_string().contains(r#""value":"Studio""#), "the log should not echo form inputs");
    }

    #[tokio::test]
    async fn the_whole_plan_and_both_branches_validate_before_any_side_effect() {
        let (fake, runner) = fixture();
        let e = runner.execute("browser_run", json!({ "tabId": 1, "steps": [
            { "op": "click", "args": { "selector": "#save" } },
            { "op": "if", "args": { "condition": { "ready": true }, "then": [{ "op": "eval", "args": { "expression": "danger()" } }] } },
        ] }), Value::Null).await.unwrap_err();
        assert!(e.contains("Unsupported"), "{e}");
        // Lizard Crew has no console or network: no plan step either.
        let e = runner.execute("browser_run", json!({ "steps": [{ "op": "console" }] }), Value::Null).await.unwrap_err();
        assert_eq!(e, "Unsupported plan operation: console");
        let e = runner.execute("browser_fill_form", json!({ "fields": [{ "selector": "#name", "value": "x" }], "submit": { "selector": "#save" } }), Value::Null).await.unwrap_err();
        assert!(e.contains("requires waitFor"), "{e}");
        let e = runner.execute("browser_run", json!({ "steps": [{ "op": "click", "args": { "selector": "#save", "tabId": 1 } }] }), Value::Null).await.unwrap_err();
        assert_eq!(e, "Set tabId on the run, not individual steps");
        let e = runner.execute("browser_run", json!({ "steps": [{ "op": "click", "args": {} }] }), Value::Null).await.unwrap_err();
        assert_eq!(e, "click needs a target");
        let e = runner.execute("browser_run", json!({ "steps": [{ "op": "wait_for", "args": { "condition": { "selector": "#a" } } }] }), Value::Null).await.unwrap_err();
        assert_eq!(e, "Add a state, text or count check to the selector");
        let e = runner.execute("browser_run", json!({ "steps": [{ "op": "assert", "args": { "condition": { "count": 1 } } }] }), Value::Null).await.unwrap_err();
        assert_eq!(e, "state, valueEquals and count require a selector");
        let e = runner.execute("browser_run", json!({ "steps": [{ "op": "navigate", "args": { "url": "javascript:alert(1)" } }] }), Value::Null).await.unwrap_err();
        assert_eq!(e, "Provide an absolute http(s) URL");
        assert!(lock(&fake.browser).calls.is_empty());
    }

    #[tokio::test]
    async fn step_count_and_nesting_have_limits() {
        let (fake, runner) = fixture();
        let key = json!({ "op": "key", "args": { "key": "Tab" } });
        let e = runner.execute("browser_run", json!({ "steps": vec![key.clone(); 61] }), Value::Null).await.unwrap_err();
        assert_eq!(e, "arguments.steps has too many or too few items");
        // 30 at the top and 31 in a branch: over 60 counted together.
        let mut steps = vec![key.clone(); 29];
        steps.push(json!({ "op": "if", "args": { "condition": { "ready": true }, "then": vec![key.clone(); 31] } }));
        let e = runner.execute("browser_run", json!({ "steps": steps }), Value::Null).await.unwrap_err();
        assert_eq!(e, "A plan may contain at most 60 steps including branches");
        let mut nested = key.clone();
        for _ in 0..5 {
            nested = json!({ "op": "if", "args": { "condition": { "ready": true }, "then": [nested] } });
        }
        let e = runner.execute("browser_run", json!({ "steps": [nested] }), Value::Null).await.unwrap_err();
        assert_eq!(e, "Conditions may nest at most three levels");
        let e = runner.execute("browser_run", json!({ "steps": [key], "timeoutMs": 500 }), Value::Null).await.unwrap_err();
        assert_eq!(e, "arguments.timeoutMs is out of range");
        assert!(lock(&fake.browser).calls.is_empty());
    }

    #[tokio::test]
    async fn if_picks_a_branch_locally_and_a_failed_assertion_stops_later_writes() {
        let (fake, runner) = fixture();
        let r = ok(&runner, "browser_run", json!({ "tabId": 1, "steps": [
            { "op": "if", "args": { "condition": { "selector": "#missing", "state": "absent" },
                "then": [{ "op": "fill", "args": { "selector": "#name", "value": "A" } }],
                "otherwise": [{ "op": "click", "args": { "selector": "#save" } }] } },
            { "op": "assert", "args": { "condition": { "textIncludes": "not here" } } },
            { "op": "click", "args": { "selector": "#save" } },
        ] })).await;
        assert_eq!(r["status"], "failed");
        assert_eq!(r["error"], "Assertion failed at step 2");
        assert_eq!(r["failedStep"], 2);
        let b = lock(&fake.browser);
        assert_eq!(b.pages[&1].nodes["#name"].value, "A");
        assert_eq!(b.pages[&1].submits, 0);
    }

    #[tokio::test]
    async fn a_plan_without_tab_id_uses_the_chats_working_tab() {
        let (fake, runner) = fixture();
        let r = ok(&runner, "browser_assert", json!({ "condition": { "textIncludes": "Test form" } })).await;
        assert_eq!(r["status"], "completed");
        assert_eq!(r["tabId"], 1);
        assert_eq!(lock(&fake.browser).calls[0].0, "tabs");
    }

    #[tokio::test]
    async fn waits_pause_and_resume_at_the_predicate_without_replaying_the_click() {
        let fake = Fake::new();
        let runner = runner_for(&fake, 100, None);
        let r = ok(&runner, "browser_run", json!({ "tabId": 1, "steps": [
            { "op": "click", "args": { "selector": "#save" } },
            { "op": "wait_for", "args": { "condition": { "textIncludes": "Ready now" }, "timeoutMs": 1000 } },
            { "op": "observe" },
        ] })).await;
        assert_eq!(r["status"], "paused");
        assert_eq!(r["completedSteps"], 1);
        assert!(r["next"].as_str().unwrap().contains("browser_resume"));
        lock(&fake.browser).pages.get_mut(&1).unwrap().text = "Ready now".into();
        let resumed = ok(&runner, "browser_resume", json!({ "runId": r["runId"] })).await;
        assert_eq!(resumed["status"], "completed");
        assert_eq!(resumed["completedSteps"], 3);
        assert_eq!(lock(&fake.browser).pages[&1].submits, 1);
    }

    #[tokio::test]
    async fn a_resumed_wait_keeps_its_first_time_limit() {
        let fake = Fake::new();
        let runner = runner_for(&fake, 100, None);
        // Its own limit, under the run's: browser_wait_for's timeoutMs would be the run's deadline too.
        let mut r = ok(&runner, "browser_run", json!({ "tabId": 1, "steps": [
            { "op": "wait_for", "args": { "condition": { "textIncludes": "Never" }, "timeoutMs": 1000 } }] })).await;
        let mut resumes = 0;
        while r["status"] == "paused" {
            r = ok(&runner, "browser_resume", json!({ "runId": r["runId"] })).await;
            resumes += 1;
        }
        assert_eq!(r["status"], "failed");
        assert!(r["error"].as_str().unwrap().starts_with("Condition timed out after 10"), "{}", r["error"]);
        assert!(resumes >= 3 && resumes < 10, "{resumes}");
    }

    #[tokio::test]
    async fn a_wait_times_out_and_a_failed_run_cannot_resume() {
        let (fake, runner) = fixture();
        let r = ok(&runner, "browser_click_and_observe", json!({ "tabId": 1, "target": { "selector": "#save" }, "waitFor": { "textIncludes": "Never" } })).await;
        assert_eq!(r["status"], "failed");
        assert!(r["error"].as_str().unwrap().starts_with("Condition timed out"), "{}", r["error"]);
        assert_eq!(lock(&fake.browser).pages[&1].submits, 1);
        let e = runner.execute("browser_resume", json!({ "runId": r["runId"] }), Value::Null).await.unwrap_err();
        assert_eq!(e, "Only paused runs can resume");
    }

    #[tokio::test]
    async fn a_wait_reads_again_after_the_page_moved() {
        let (fake, runner) = fixture();
        lock(&fake.eval_errors).push("Execution context was destroyed: the page in tab 1 navigated or reloaded before the expression finished.".into());
        let r = ok(&runner, "browser_wait_for", json!({ "tabId": 1, "condition": { "textIncludes": "Test form" } })).await;
        assert_eq!(r["status"], "completed");
        assert_eq!(fake.ops("eval"), 2);
        // Any other page error ends the wait at once.
        lock(&fake.eval_errors).push("Invalid selector".into());
        let r = ok(&runner, "browser_wait_for", json!({ "tabId": 1, "condition": { "textIncludes": "Test form" } })).await;
        assert_eq!(r["status"], "failed");
        assert_eq!(r["error"], "Invalid selector");
    }

    #[tokio::test]
    async fn the_run_deadline_stops_the_plan_between_steps() {
        let (fake, runner) = fixture();
        fake.step_ms.store(600, Ordering::SeqCst);
        let click = json!({ "op": "click", "args": { "selector": "#save" } });
        let r = ok(&runner, "browser_run", json!({ "tabId": 1, "timeoutMs": 1000, "steps": [click.clone(), click.clone(), click] })).await;
        assert_eq!(r["status"], "failed");
        assert_eq!(r["error"], "Run deadline exceeded");
        assert_eq!(r["failedStep"], 1);
        assert_eq!(lock(&fake.browser).pages[&1].submits, 2);
        let log = ok(&runner, "browser_run_result", json!({ "runId": r["runId"] })).await;
        assert_eq!(log["steps"][1]["actionMayHaveRun"], true);
    }

    #[tokio::test]
    async fn changes_are_scoped_by_tab_and_selector_and_mark_truncation() {
        let (fake, runner) = fixture();
        let a = ok(&runner, "browser_observe", json!({ "tabId": 1, "mode": "changes", "maxChars": 100 })).await;
        assert_eq!(a["observation"]["baseline"], true);
        assert_eq!(a["observation"]["text"], "Test form");
        lock(&fake.browser).pages.get_mut(&1).unwrap().text = format!("Updated\n{}", "x".repeat(200));
        let b = ok(&runner, "browser_observe", json!({ "tabId": 1, "mode": "changes", "maxChars": 100 })).await;
        let o = &b["observation"];
        assert_eq!(o["changed"], true);
        assert_eq!(o["truncated"], true);
        assert!(o.get("text").is_none());
        assert_eq!(o["removed"], json!(["Test form"]));
        assert_eq!(o["added"][0], "Updated");
        let c = ok(&runner, "browser_observe", json!({ "tabId": 1, "selector": "#result", "mode": "changes", "maxChars": 100 })).await;
        assert_eq!(c["observation"]["baseline"], true);
        // Reordered lines show no added or removed line, so the text comes back whole.
        lock(&fake.browser).pages.get_mut(&1).unwrap().text = "b\na".into();
        ok(&runner, "browser_observe", json!({ "tabId": 1, "mode": "changes" })).await;
        lock(&fake.browser).pages.get_mut(&1).unwrap().text = "a\nb".into();
        let d = ok(&runner, "browser_observe", json!({ "tabId": 1, "mode": "changes" })).await;
        assert_eq!(d["observation"]["changed"], true);
        assert_eq!(d["observation"]["text"], "a\nb");
        let summary = ok(&runner, "browser_observe", json!({ "tabId": 1 })).await;
        assert_eq!(summary["observation"]["mode"], "summary");
        assert_eq!(summary["observation"]["text"], "a\nb");
    }

    #[tokio::test]
    async fn open_page_opens_in_the_background_waits_and_observes() {
        let (fake, runner) = fixture();
        let r = ok(&runner, "browser_open_page", json!({ "url": "https://test.invalid/new" })).await;
        assert_eq!(r["status"], "completed");
        assert_eq!(r["tabId"], 11);
        assert_eq!(r["observation"]["url"], "https://test.invalid/new");
        assert_eq!(r["observation"]["baseline"], true);
        let b = lock(&fake.browser);
        assert_eq!(b.calls[0].0, "tab_open");
        assert_eq!(b.calls[0].1["active"], false);
        // Like a single browser_tab_open, the new tab becomes the chat's working tab.
        assert_eq!(b.pinned, 11);
        assert!(b.calls[1..].iter().all(|(_, a)| a["tabId"] == 11));
    }

    #[tokio::test]
    async fn cancellation_stops_further_steps_after_an_in_flight_action() {
        let (fake, runner) = fixture();
        let gate = fake.gate("click");
        let running = spawn(&runner, "browser_run", json!({ "tabId": 1, "steps": [
            { "op": "click", "args": { "selector": "#save" } }, { "op": "fill", "args": { "selector": "#name", "value": "should not run" } },
        ] }), json!(42));
        settle().await;
        runner.cancel_request(&json!(41));
        settle().await;
        assert!(!running.is_finished());
        runner.cancel_request(&json!(42));
        let r = running.await.unwrap().unwrap();
        assert_eq!(r["status"], "cancelled");
        gate.add_permits(1);
        settle().await;
        assert_eq!(fake.ops("fill"), 0);
        // The click still reached the page after the cancel: the log says it may have run.
        assert_eq!(lock(&fake.browser).pages[&1].submits, 1);
        let log = ok(&runner, "browser_run_result", json!({ "runId": r["runId"] })).await;
        assert_eq!(log["steps"][0]["actionMayHaveRun"], true);
        // The tab is free again.
        assert_eq!(ok(&runner, "browser_assert", json!({ "tabId": 1, "condition": { "ready": true } })).await["status"], "completed");
    }

    #[tokio::test]
    async fn cancel_ends_paused_runs_and_names_unknown_ones() {
        let fake = Fake::new();
        let runner = runner_for(&fake, 1, None);
        let wait = json!({ "tabId": 1, "condition": { "textIncludes": "Never" } });
        let a = ok(&runner, "browser_wait_for", wait.clone()).await;
        let b = ok(&runner, "browser_wait_for", json!({ "tabId": 1, "condition": { "textIncludes": "Nope" } })).await;
        assert_eq!((a["status"].as_str(), b["status"].as_str()), (Some("paused"), Some("paused")));
        assert_eq!(ok(&runner, "browser_cancel", json!({ "runId": a["runId"] })).await, json!({ "cancelled": 1 }));
        let read = ok(&runner, "browser_run_result", json!({ "runId": a["runId"] })).await;
        assert_eq!(read["status"], "cancelled");
        assert_eq!(read["error"], "Run cancelled");
        let e = runner.execute("browser_resume", json!({ "runId": a["runId"] }), Value::Null).await.unwrap_err();
        assert_eq!(e, "Only paused runs can resume");
        // The daemon's workflowCancel, or the daemon going away: everything of this chat stops.
        assert_eq!(runner.cancel_all(), 1);
        assert_eq!(ok(&runner, "browser_run_result", json!({ "runId": b["runId"] })).await["status"], "cancelled");
        let e = runner.execute("browser_cancel", json!({ "runId": "run-nope-1" }), Value::Null).await.unwrap_err();
        assert_eq!(e, "Unknown or expired runId");
    }

    #[tokio::test]
    async fn retained_runs_are_capped_and_expire() {
        let fake = Fake::new();
        let runner = runner_for(&fake, 1, None);
        let wait = json!({ "tabId": 1, "condition": { "textIncludes": "Never" } });
        let mut ids = Vec::new();
        for _ in 0..10 {
            let r = ok(&runner, "browser_wait_for", wait.clone()).await;
            assert_eq!(r["status"], "paused");
            ids.push(r["runId"].clone());
        }
        let e = runner.execute("browser_wait_for", wait.clone(), Value::Null).await.unwrap_err();
        assert_eq!(e, "Too many retained runs. Cancel or finish a run first.");
        ok(&runner, "browser_cancel", json!({ "runId": ids[3] })).await;
        // A finished run makes room: the oldest one goes.
        assert_eq!(ok(&runner, "browser_wait_for", wait).await["status"], "paused");
        let e = runner.execute("browser_run_result", json!({ "runId": ids[3] }), Value::Null).await.unwrap_err();
        assert_eq!(e, "Unknown or expired runId");
        assert_eq!(ok(&runner, "browser_run_result", json!({ "runId": ids[4] })).await["status"], "paused");
        fake.clock.0.fetch_add(RETAIN_MS + 1, Ordering::SeqCst);
        let e = runner.execute("browser_resume", json!({ "runId": ids[4] }), Value::Null).await.unwrap_err();
        assert_eq!(e, "Unknown or expired runId");
    }

    #[tokio::test]
    async fn big_step_results_are_kept_with_a_truncated_marker() {
        let (_fake, runner) = fixture();
        let r = ok(&runner, "browser_run", json!({ "tabId": 1, "steps": [{ "op": "dom" }] })).await;
        assert_eq!(r["status"], "completed");
        let log = ok(&runner, "browser_run_result", json!({ "runId": r["runId"] })).await;
        let kept = &log["steps"][0]["result"];
        assert_eq!(kept["truncated"], true);
        assert_eq!(kept["preview"].as_str().unwrap().chars().count(), KEEP_CHARS);
    }

    #[tokio::test]
    async fn one_run_cannot_race_another_plan_on_the_same_tab() {
        let (fake, runner) = fixture();
        let gate = fake.gate("click");
        let first = spawn(&runner, "browser_run", json!({ "tabId": 1, "steps": [{ "op": "click", "args": { "selector": "#save" } }] }), json!(1));
        settle().await;
        let second = ok(&runner, "browser_run", json!({ "tabId": 1, "steps": [{ "op": "fill", "args": { "selector": "#name", "value": "race" } }] })).await;
        assert_eq!(second["status"], "failed");
        assert_eq!(second["error"], "Another plan is using tab 1");
        gate.add_permits(1);
        assert_eq!(first.await.unwrap().unwrap()["status"], "completed");
        assert_eq!(lock(&fake.browser).pages[&1].nodes["#name"].value, "");
    }

    #[tokio::test]
    async fn parallel_page_checks_bound_concurrency_close_owned_tabs_and_keep_the_working_tab() {
        let (fake, runner) = fixture();
        let gate = fake.gate("tab_open");
        let pages: Vec<Value> = ["a", "b", "c"].iter().map(|x| json!({ "url": format!("https://test.invalid/{x}"), "checks": [{ "textIncludes": "Test form" }] })).collect();
        let running = spawn(&runner, "browser_check_pages", json!({ "concurrency": 2, "pages": pages }), Value::Null);
        settle().await;
        assert_eq!(fake.blocked.load(Ordering::SeqCst), 2);
        gate.add_permits(2);
        settle().await;
        assert_eq!(fake.blocked.load(Ordering::SeqCst), 1);
        gate.add_permits(1);
        let r = running.await.unwrap().unwrap();
        assert_eq!(r["status"], "completed");
        assert_eq!(r["passed"], 3);
        assert_eq!(fake.max_blocked.load(Ordering::SeqCst), 2);
        let b = lock(&fake.browser);
        assert_eq!(b.pinned, 1);
        assert_eq!(b.closes.len(), 3);
        assert_eq!(b.pages.keys().copied().collect::<Vec<_>>(), vec![1]);
        assert_eq!(r["hostCalls"], b.calls.len());
        assert!(r["pages"].as_array().unwrap().iter().all(|p| p["closed"] == true && p["checksPassed"] == 1));
        assert!(b.calls.iter().all(|(_, a)| a["preserveWorkingTab"] == true));
    }

    #[tokio::test]
    async fn a_failed_check_names_its_index_and_still_closes_the_tab() {
        let (fake, runner) = fixture();
        let r = ok(&runner, "browser_check_pages", json!({ "timeoutMs": 1000, "pages": [
            { "url": "https://test.invalid/a", "checks": [{ "ready": true }, { "textIncludes": "Missing" }] },
        ] })).await;
        assert_eq!(r["status"], "failed");
        let p = &r["pages"][0];
        assert_eq!(p["checkIndex"], 1);
        // The page's time limit is the run's for that tab, so it ends the wait (as in Node).
        assert_eq!(p["error"], "Run deadline exceeded");
        assert_eq!(p["closed"], true);
        assert_eq!(lock(&fake.browser).closes, vec![11]);
    }

    #[tokio::test]
    async fn cancelling_while_a_batch_tab_opens_still_closes_that_exact_tab() {
        let (fake, runner) = fixture();
        let gate = fake.gate("tab_open");
        let running = spawn(&runner, "browser_check_pages", json!({ "concurrency": 1, "pages": [{ "url": "https://test.invalid/a" }, { "url": "https://test.invalid/b" }] }), Value::Null);
        settle().await;
        runner.cancel_all();
        gate.add_permits(1);
        let r = running.await.unwrap().unwrap();
        assert_eq!(r["status"], "cancelled");
        assert_eq!(r["pages"][0]["status"], "cancelled");
        assert_eq!(r["pages"][1]["status"], "not_run");
        let b = lock(&fake.browser);
        assert_eq!(b.closes, vec![11]);
        assert_eq!(b.calls.iter().filter(|(o, _)| o == "tab_open").count(), 1);
        assert_eq!(b.pages.keys().copied().collect::<Vec<_>>(), vec![1]);
    }

    #[tokio::test]
    async fn invalid_bulk_requests_create_no_tabs_and_no_tool_takes_code() {
        let (fake, runner) = fixture();
        let e = runner.execute("browser_check_pages", json!({ "pages": [{ "url": "https://test.invalid" }, { "url": "file:///etc/passwd" }] }), Value::Null).await.unwrap_err();
        assert!(e.contains("http"), "{e}");
        let e = runner.execute("browser_check_pages", json!({ "pages": [{ "url": "https://test.invalid" }], "concurrency": 5 }), Value::Null).await.unwrap_err();
        assert_eq!(e, "arguments.concurrency is out of range");
        assert!(lock(&fake.browser).calls.is_empty());
        let e = runner.execute("browser_run", json!({ "steps": [{ "op": "observe" }], "unexpected": true }), Value::Null).await.unwrap_err();
        assert_eq!(e, "Unknown field arguments.unexpected");
        assert!(tools().iter().all(|t| t["inputSchema"]["properties"].get("code").is_none()));
    }

    #[tokio::test]
    async fn long_page_batches_resume_remaining_urls_without_opening_completed_ones_twice() {
        let fake = Fake::new();
        let runner = runner_for(&fake, 3, None);
        let pages: Vec<Value> = ["a", "b", "c"].iter().map(|x| json!({ "url": format!("https://test.invalid/{x}") })).collect();
        let mut r = ok(&runner, "browser_check_pages", json!({ "pages": pages, "concurrency": 1 })).await;
        assert_eq!(r["status"], "paused");
        assert_eq!(r["totalSteps"], 3);
        while r["status"] == "paused" {
            r = ok(&runner, "browser_resume", json!({ "runId": r["runId"] })).await;
        }
        assert_eq!(r["status"], "completed");
        assert_eq!(r["passed"], 3);
        assert_eq!(fake.ops("tab_open"), 3);
    }

    #[tokio::test]
    async fn a_missing_created_tab_id_never_falls_back_to_the_working_tab() {
        let fake = Fake::new();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        let exec: Exec = Arc::new(move |op, _| {
            lock(&s).push(op);
            Box::pin(async { json!({ "ok": true, "data": {} }) })
        });
        let runner = runner_for(&fake, SLICE_MS, Some(exec));
        let r = ok(&runner, "browser_check_pages", json!({ "pages": [{ "url": "https://test.invalid/" }] })).await;
        assert_eq!(r["status"], "failed");
        assert_eq!(r["pages"][0]["error"], "tab_open returned no tab id");
        assert_eq!(*lock(&seen), vec!["tab_open".to_owned()]);
        let r = ok(&runner, "browser_open_page", json!({ "url": "https://test.invalid/" })).await;
        assert_eq!(r["error"], "tab_open returned no tab id");
    }

    #[tokio::test]
    async fn cleanup_failures_stay_visible_and_fail_the_page() {
        let fake = Fake::new();
        let f = fake.clone();
        let exec: Exec = Arc::new(move |op, args| {
            if op == "tab_close" {
                return Box::pin(async { json!({ "ok": false, "error": "Close failed" }) }) as BoxFuture<Value>;
            }
            Box::pin(f.clone().call(op, args))
        });
        let runner = runner_for(&fake, SLICE_MS, Some(exec));
        let r = ok(&runner, "browser_check_pages", json!({ "pages": [{ "url": "https://test.invalid/" }] })).await;
        assert_eq!(r["status"], "failed");
        assert_eq!(r["passed"], 0);
        assert_eq!(r["pages"][0]["closed"], false);
        assert_eq!(r["pages"][0]["cleanupError"], "Close failed");
    }

    #[test]
    fn the_validator_follows_the_schema_subset() {
        let s = json!({ "type": "object", "properties": { "n": { "type": "integer", "minimum": 1 }, "e": { "type": "string", "enum": ["a"] },
            "s": { "type": "string", "maxLength": 3 } }, "required": ["n"], "additionalProperties": false });
        assert!(validate(&json!({ "n": 2.0 }), Some(&s), "arguments").is_ok());
        assert_eq!(validate(&json!({}), Some(&s), "arguments").unwrap_err(), "arguments.n is required");
        assert_eq!(validate(&json!({ "n": 1.5 }), Some(&s), "arguments").unwrap_err(), "arguments.n must be a integer");
        assert_eq!(validate(&json!({ "n": 0 }), Some(&s), "arguments").unwrap_err(), "arguments.n is out of range");
        assert_eq!(validate(&json!({ "n": 1, "e": "b" }), Some(&s), "arguments").unwrap_err(), "arguments.e has an unsupported value");
        assert_eq!(validate(&json!({ "n": 1, "s": "abcd" }), Some(&s), "arguments").unwrap_err(), "arguments.s is too long");
        assert_eq!(validate(&json!([]), Some(&s), "arguments").unwrap_err(), "arguments must be an object");
        assert!(valid_url("https://example.com/x?y").is_ok());
        assert!(valid_url("HTTP://Example.com").is_ok());
        assert!(valid_url("https:///nohost").is_err());
        assert!(valid_url("chrome://settings").is_err());
        assert!(page_moved("Execution context was destroyed: the page navigated"));
        assert!(!page_moved("No element matched selector: #x"));
    }
}

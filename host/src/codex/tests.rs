//! End to end against a fake `codex app-server` (tests/fake-codex.mjs, run with node): the
//! panel's messages go in through Codex::handle, frames come out of the channel, and what the
//! fake received is read back from its log.

use super::*;
use std::path::Path;

struct Harness {
    codex: Codex,
    rx: mpsc::UnboundedReceiver<Value>,
    /// Frames received but not yet taken by `next`.
    buffer: VecDeque<Value>,
    /// Every frame, in order.
    all: Vec<Value>,
    dir: PathBuf,
    cwd: String,
    log: PathBuf,
}

fn node_missing() -> bool {
    let found = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).any(|d| d.join("node").is_file())).unwrap_or(false);
    if !found {
        eprintln!("skipped: node is not installed, and the fake app-server needs it");
    }
    !found
}

fn ty(kind: &'static str) -> impl Fn(&Value) -> bool {
    move |f| f["type"] == kind
}

fn event(id: &'static str, data_type: &'static str) -> impl Fn(&Value) -> bool {
    move |f| f["type"] == "event" && f["id"] == id && f["data"]["type"] == data_type
}

impl Harness {
    fn new(name: &str) -> Harness {
        let dir = std::env::temp_dir().join(format!("codex-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let home = dir.join("home");
        let work = dir.join("work");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        std::fs::write(home.join("models_cache.json"),
            r#"{"models":[{"slug":"gpt-a","context_window":272000,"max_context_window":872000,"effective_context_window_percent":95}]}"#).unwrap();
        let fake = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fake-codex.mjs");
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755));
        }
        let log = dir.join("fake.log");
        let (tx, rx) = mpsc::unbounded_channel();
        let opts = Options {
            codex: Some(fake),
            relay: Some(Relay { exe: "/usr/local/bin/lizard-bot-host".into(), socket: "/tmp/lizard-bot-8790.sock".into(), token: "relay-token".into() }),
            skill_root: None,
            codex_home: home.clone(),
            env: vec![("FAKE_CODEX_LOG".into(), log.to_string_lossy().into_owned()), ("FAKE_CODEX_HOME".into(), home.to_string_lossy().into_owned())],
        };
        let codex = Codex::new(opts, tx);
        Harness { codex, rx, buffer: VecDeque::new(), all: Vec::new(), cwd: work.to_string_lossy().into_owned(), dir, log }
    }

    fn send(&mut self, msg: Value) {
        self.codex.handle(&msg);
    }

    /// The first frame (taken in order) that matches, waiting up to 10 s for it.
    async fn next(&mut self, what: &str, pred: impl Fn(&Value) -> bool) -> Value {
        if let Some(i) = self.buffer.iter().position(&pred) {
            return self.buffer.remove(i).unwrap();
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            match tokio::time::timeout_at(deadline, self.rx.recv()).await {
                Ok(Some(f)) => {
                    self.all.push(f.clone());
                    if pred(&f) {
                        return f;
                    }
                    self.buffer.push_back(f);
                }
                _ => panic!("no {what} frame; got {:#?}", self.all),
            }
        }
    }

    /// Takes whatever arrived within `ms`.
    async fn drain(&mut self, ms: u64) {
        while let Ok(Some(f)) = tokio::time::timeout(Duration::from_millis(ms), self.rx.recv()).await {
            self.all.push(f.clone());
            self.buffer.push_back(f);
        }
    }

    fn received(&self) -> Vec<Value> {
        std::fs::read_to_string(&self.log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    }

    /// The requests the fake got for `method`, waiting up to 5 s for at least `n`.
    async fn requests(&self, method: &str, n: usize) -> Vec<Value> {
        for _ in 0..100 {
            let found: Vec<Value> = self.received().into_iter().filter(|m| m["method"] == method).collect();
            if found.len() >= n {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the fake never got {n} {method}; it got {:#?}", self.received());
    }

    /// Starts a chat and waits until its thread is open.
    async fn open(&mut self, id: &'static str) -> Value {
        let cwd = self.cwd.clone();
        self.send(json!({ "type": "start", "id": id, "agent": "codex", "cwd": cwd, "permissionMode": "default" }));
        self.next("init", move |f| f["type"] == "event" && f["id"] == id && f["data"]["subtype"] == "init").await
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn start_prompt_and_stream() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("stream");
    let ready = h.next("agentReady", ty("agentReady")).await;
    assert_eq!(ready["ok"], true);
    assert_eq!(ready["version"], VERSION);
    assert!(ready["codexPath"].as_str().unwrap().ends_with("fake-codex.mjs"));

    // A prompt typed while the thread opens waits for it.
    let cwd = h.cwd.clone();
    h.send(json!({ "type": "start", "id": "c1", "agent": "codex", "cwd": cwd, "permissionMode": "default" }));
    h.send(json!({ "type": "prompt", "id": "c1", "text": "hi", "promptRequestId": "p1", "messageId": "m1" }));
    let started = h.next("started", ty("started")).await;
    assert_eq!(started["cwd"], h.cwd);
    assert!(started["pid"].is_u64());
    let init = h.next("init", |f| f["data"]["subtype"] == "init").await;
    assert_eq!(init["data"]["agent"], "codex");
    let thread = init["data"]["session_id"].as_str().unwrap().to_owned();
    assert!(thread.starts_with("thr-"));

    let models = h.next("models", ty("models")).await;
    assert_eq!(models["agent"], "codex");
    let rows = models["models"].as_array().unwrap();
    assert_eq!(rows.iter().map(|m| m["id"].as_str().unwrap()).collect::<Vec<_>>(), ["gpt-a", "gpt-b"]);
    assert_eq!(rows[0]["contextWindow"], 258_400);
    assert_eq!(rows[0]["effortInfo"]["high"], "Deep");
    assert_eq!(rows[1]["upgrade"]["note"], "Use A");
    assert_eq!(models["defaultModel"], "gpt-b");
    assert_eq!(models["defaultEffort"], "high");

    let turn = h.next("turnStarted", ty("turnStarted")).await;
    let turn_id = turn["turnId"].as_str().unwrap().to_owned();
    let result = h.next("result", event("c1", "result")).await;
    assert_eq!(result["data"]["subtype"], "success");
    assert_eq!(result["data"]["session_id"], thread);
    assert_eq!(result["turnId"], turn_id);
    let accepted = h.next("promptAccepted", ty("promptAccepted")).await;
    assert_eq!(accepted["messageId"], "m1");
    assert_eq!(accepted["turnId"], turn_id);
    let ack = h.next("promptResult", ty("promptResult")).await;
    assert_eq!(ack, json!({ "type": "promptResult", "id": "c1", "requestId": "p1", "ok": true, "startedTurn": true }));
    let usage = h.next("contextUsage", ty("contextUsage")).await;
    assert_eq!(usage["window"], 258_400);
    assert_eq!(usage["usage"], json!({ "input_tokens": 60, "output_tokens": 7, "cache_read_input_tokens": 40, "cache_creation_input_tokens": 0 }));
    let plan = h.next("planUsage", ty("planUsage")).await;
    assert_eq!(plan["usedPercent"], 13);
    h.next("commands", ty("commands")).await;

    // The stream: deltas "Hel" + "lo", topped up with "!" from the finished item, then closed.
    let stream: Vec<String> = h.all.iter().filter(|f| f["type"] == "event" && f["data"]["type"] == "stream_event").map(|f| {
        let e = &f["data"]["event"];
        match e["type"].as_str().unwrap() {
            "content_block_delta" => format!("delta:{}", e["delta"]["text"].as_str().unwrap()),
            other => other.to_owned(),
        }
    }).collect();
    assert_eq!(stream, ["message_start", "content_block_start", "delta:Hel", "delta:lo", "delta:!", "content_block_stop", "message_stop"]);
    let reply = h.all.iter().find(|f| f["type"] == "event" && f["data"]["type"] == "assistant").unwrap();
    assert_eq!(reply["data"]["message"]["content"][0]["text"], "Hello!");
    assert_eq!(reply["data"]["message"]["phase"], "final_answer");

    // What Codex was asked: a thread with our tools and briefing, a turn in the workspace profile.
    let start = &h.requests("thread/start", 1).await[0]["params"];
    assert_eq!(start["cwd"], h.cwd);
    assert_eq!(start["sandbox"], "danger-full-access");
    assert!(start["developerInstructions"].as_str().unwrap().contains("A2UI"));
    let browser = &start["config"]["mcp_servers"]["browser"];
    assert_eq!(browser["env"]["LIZARD_BOT_RELAY_TOKEN"], "relay-token");
    let args: Vec<&str> = browser["args"].as_array().unwrap().iter().map(|a| a.as_str().unwrap()).collect();
    assert_eq!(&args[..3], ["mcp", "--toolset", "browser"]);
    let session = args[4].to_owned();
    assert!(session.starts_with("codex-"));
    assert_eq!(start["config"]["mcp_servers"]["mac"]["args"][4], session.as_str());
    assert_eq!(h.codex.browser_owner(&session).as_deref(), Some("c1"));
    assert_eq!(h.codex.browser_owner("codex-nobody"), None);
    let turn_start = &h.requests("turn/start", 1).await[0]["params"];
    assert_eq!(turn_start["input"], json!([{ "type": "text", "text": "hi" }]));
    assert_eq!(turn_start["sandboxPolicy"], json!({ "type": "dangerFullAccess" }));
    assert_eq!(turn_start["approvalPolicy"], "never");
    assert!(!h.codex.running());
    assert!(h.codex.last_busy_at() > 0);
    assert_eq!(h.requests("skills/list", 1).await[0]["params"]["cwds"], json!([h.cwd]));
}

/// What Codex's requests were answered with, in order.
fn answers(h: &Harness) -> Vec<Value> {
    h.received().into_iter().filter(|m| m.get("method").is_none()).filter_map(|m| m.get("result").cloned()).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_host_answers_approvals() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("approve");
    h.open("c2").await;

    h.send(json!({ "type": "prompt", "id": "c2", "text": "run it", "promptRequestId": "p1" }));
    let done = h.next("tool_result", |f| f["data"]["type"] == "user").await;
    assert_eq!((&done["data"]["message"]["content"][0]["content"], &done["data"]["message"]["content"][0]["is_error"]), (&json!("file1\n"), &json!(false)));
    h.next("result", event("c2", "result")).await;

    // Reading only, the same command gets a no, and the turn goes on.
    h.send(json!({ "type": "restartSession", "id": "c2", "permissionMode": "plan" }));
    h.next("started reading only", |f| f["type"] == "started" && f["permissionMode"] == "read-only").await;
    h.send(json!({ "type": "prompt", "id": "c2", "text": "run again" }));
    let done = h.next("tool_result", |f| f["data"]["type"] == "user").await;
    assert_eq!(done["data"]["message"]["content"][0]["content"], "Command declined.");
    h.next("result", event("c2", "result")).await;
    let turns = h.requests("turn/start", 2).await;
    assert_eq!(turns[1]["params"]["sandboxPolicy"], json!({ "type": "readOnly" }));
    assert_eq!(answers(&h), [json!({ "decision": "accept" }), json!({ "decision": "decline" })]);
    assert!(!h.all.iter().any(|f| f["type"] == "permission"), "an approval reached the user");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_question_waits_for_the_user() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("question");
    h.open("c2").await;
    h.send(json!({ "type": "prompt", "id": "c2", "text": "ask now" }));
    let ask = h.next("permission", ty("permission")).await;
    assert_eq!((&ask["toolName"], &ask["input"]["questions"][0]["question"]), (&json!("AskUserQuestion"), &json!("Which color?")));
    assert_eq!(h.codex.chats()[0].1["waiting"], true);
    h.send(json!({ "type": "permissionResult", "id": "c2", "requestId": ask["requestId"], "behavior": "allow", "updatedInput": { "answers": { "Which color?": "Blue" } } }));
    h.next("result", event("c2", "result")).await;
    assert_eq!(answers(&h), [json!({ "answers": { "q1": { "answers": ["Blue"] } } })]);

    // Closing the chat withdraws a waiting card and refuses the request.
    h.send(json!({ "type": "prompt", "id": "c2", "text": "ask now, once more" }));
    let ask = h.next("permission", ty("permission")).await;
    h.send(json!({ "type": "stop", "id": "c2" }));
    let cancel = h.next("permissionCancel", ty("permissionCancel")).await;
    assert_eq!(cancel["requestId"], ask["requestId"]);
    let exit = h.next("exit", ty("exit")).await;
    assert_eq!(exit, json!({ "type": "exit", "id": "c2", "code": 0 }));
    h.requests("thread/unsubscribe", 1).await;
    for _ in 0..100 {
        if h.received().iter().any(|m| m["id"] == ask["requestId"] && m["error"]["message"] == "session closed") {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the waiting request was never refused");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn steer_interrupt_and_failure() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("interrupt");
    h.open("c3").await;
    h.send(json!({ "type": "prompt", "id": "c3", "text": "hang on" }));
    h.next("delta", |f| f["data"]["event"]["delta"]["text"] == "Thinking").await;
    assert!(h.codex.running());

    // A prompt during the turn steers it.
    h.send(json!({ "type": "prompt", "id": "c3", "text": "and also this", "promptRequestId": "s1" }));
    let ack = h.next("promptResult", ty("promptResult")).await;
    assert_eq!(ack["ok"], true);
    assert_eq!(ack["startedTurn"], false);
    let steer = &h.requests("turn/steer", 1).await[0]["params"];
    assert_eq!(steer["input"][0]["text"], "and also this");
    assert!(steer["expectedTurnId"].as_str().unwrap().starts_with("turn-"));

    h.send(json!({ "type": "interrupt", "id": "c3" }));
    let result = h.next("result", event("c3", "result")).await;
    assert_eq!(result["data"]["result"], "Stopped.");
    assert_eq!(result["data"]["is_error"], false);
    // The streamed message was closed before the result.
    assert!(h.all.iter().any(|f| f["data"]["event"]["type"] == "message_stop"));
    h.requests("turn/interrupt", 1).await;
    assert!(!h.codex.running());

    h.send(json!({ "type": "prompt", "id": "c3", "text": "fail please" }));
    let result = h.next("result", event("c3", "result")).await;
    assert_eq!(result["data"]["is_error"], true);
    assert_eq!(result["data"]["result"], "boom");
    assert_eq!(h.codex.chats()[0].1["failed"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn history_pages_and_resume() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("history");
    let cwd = h.cwd.clone();
    h.send(json!({ "type": "start", "id": "h", "agent": "codex", "cwd": cwd, "resume": "thr-old" }));
    let init = h.next("init", |f| f["data"]["subtype"] == "init").await;
    assert_eq!(init["data"]["session_id"], "thr-old");
    let resume = &h.requests("thread/resume", 1).await[0]["params"];
    assert_eq!(resume["threadId"], "thr-old");
    assert!(resume["config"]["mcp_servers"]["browser"].is_object());

    h.send(json!({ "type": "loadTranscript", "id": "h", "sessionId": "thr-old", "requestId": "r1", "paged": true }));
    let page = h.next("transcript", ty("transcript")).await;
    assert_eq!(page["paged"], true);
    assert_eq!(page["done"], true);
    assert_eq!(page["requestId"], "r1");
    let events = page["events"].as_array().unwrap();
    assert_eq!(events.len(), 10);
    assert_eq!(events[0]["historyTurnId"], "thr-old-t3");
    assert_eq!(events[0]["type"], "user");
    assert_eq!(events[0]["timestamp"], "2023-11-14T22:13:23.000Z");
    assert_eq!(events[9]["message"]["content"][0]["text"], "answer 7");
    assert_eq!(page["nextCursor"], json!({ "kind": "turns", "value": "5" }));

    h.send(json!({ "type": "loadTranscript", "id": "h", "sessionId": "thr-old", "requestId": "r2", "cursor": page["nextCursor"],
        "excludeTurnIds": ["thr-old-t1"] }));
    let page = h.next("transcript", ty("transcript")).await;
    assert_eq!(page["events"].as_array().unwrap().len(), 2);
    assert_eq!(page["events"][0]["historyItemId"], "thr-old-u2");
    assert_eq!(page["nextCursor"], Value::Null);

    // A compact first page still leaves the full scrollback accessible.
    h.send(json!({ "type": "loadTranscript", "id": "h", "sessionId": "thr-old", "recent": true }));
    let page = h.next("transcript", ty("transcript")).await;
    assert_eq!(page["events"].as_array().unwrap().len(), 6);
    assert_eq!(page["events"][0]["historyTurnId"], "thr-old-t5");
    assert_eq!(page["nextCursor"], json!({ "kind": "turns", "value": "3" }));
    h.send(json!({ "type": "loadTranscript", "id": "h", "sessionId": "thr-old", "cursor": page["nextCursor"], "recent": true }));
    let page = h.next("transcript", ty("transcript")).await;
    assert_eq!(page["events"].as_array().unwrap().len(), 8);
    assert_eq!(page["events"][7]["historyTurnId"], "thr-old-t4");
    assert_eq!(page["nextCursor"], Value::Null);

    h.send(json!({ "type": "loadTranscript", "id": "h", "sessionId": "thr-old", "recent": true, "excludeTurnIds": ["thr-old-t7"] }));
    let page = h.next("transcript", ty("transcript")).await;
    assert_eq!(page["events"].as_array().unwrap().len(), 6);
    assert_eq!(page["events"][0]["historyTurnId"], "thr-old-t4");
    assert_eq!(page["events"][5]["historyTurnId"], "thr-old-t6");

    // A thread with no rollout says so with a code the panel acts on.
    let cwd = h.cwd.clone();
    h.send(json!({ "type": "start", "id": "gone", "agent": "codex", "cwd": cwd, "resume": "missing" }));
    let err = h.next("error", ty("error")).await;
    assert_eq!(err["code"], "CHAT_HISTORY_MISSING");
    assert!(err["message"].as_str().unwrap().starts_with("Couldn't open a ChatGPT session: Couldn't resume this chat:"));
    let exit = h.next("exit", ty("exit")).await;
    assert_eq!(exit, json!({ "type": "exit", "agent": "codex", "id": "gone", "code": 1, "quiet": true }));
}

/// The phone and the Mac open one chat at once: two starts, the second before the first one's
/// thread is there. The first used to drop the connection's only subscription on its way out,
/// and the turn ran with nobody listening.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_starts_at_once_still_hear_the_turn() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("twice");
    let cwd = h.cwd.clone();
    // The app-server is up, so the first resume is on its way before the second start.
    h.open("warm").await;
    h.send(json!({ "type": "start", "id": "c", "agent": "codex", "cwd": cwd, "permissionMode": "default", "resume": "slow-old" }));
    h.drain(100).await;
    h.send(json!({ "type": "start", "id": "c", "agent": "codex", "cwd": cwd, "permissionMode": "full-access", "resume": "slow-old" }));
    h.next("init", |f| f["id"] == "c" && f["data"]["subtype"] == "init").await;
    // Whatever the first start still had to say to Codex is said by now.
    h.drain(200).await;
    h.send(json!({ "type": "prompt", "id": "c", "text": "hi" }));
    let result = h.next("result", event("c", "result")).await;
    assert_eq!(result["data"]["subtype"], "success");
    assert!(!h.codex.running());

    // The thread was opened again for the second start, and its tools belong to the chat.
    let loaded: Vec<Value> = h.received().into_iter().filter(|m| m["loaded"]["threadId"] == "slow-old").collect();
    assert_eq!(loaded.len(), 2);
    for l in &loaded {
        assert_eq!(h.codex.browser_owner(l["loaded"]["session"].as_str().unwrap()).as_deref(), Some("c"));
    }
}

/// Codex unloads a thread in the middle of a turn: the turn ends, and the chat can go on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_thread_codex_dropped_ends_its_turn() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("dropped");
    let cwd = h.cwd.clone();
    let start = json!({ "type": "start", "id": "d", "agent": "codex", "cwd": cwd, "resume": "thr-old" });
    let quiet_exit = json!({ "type": "exit", "agent": "codex", "id": "d", "code": 1, "quiet": true });

    // It says so.
    h.send(start.clone());
    h.next("init", |f| f["data"]["subtype"] == "init").await;
    h.send(json!({ "type": "prompt", "id": "d", "text": "close it" }));
    let result = h.next("result", event("d", "result")).await;
    assert_eq!(result["data"]["is_error"], true);
    assert!(result["data"]["result"].as_str().unwrap().starts_with("ChatGPT no longer has this chat loaded."));
    assert_eq!(h.next("exit", ty("exit")).await, quiet_exit);
    assert!(!h.codex.running());

    // It doesn't, and the next message finds out.
    h.send(start.clone());
    h.next("init", |f| f["data"]["subtype"] == "init").await;
    h.send(json!({ "type": "prompt", "id": "d", "text": "lose it" }));
    h.next("turnStarted", ty("turnStarted")).await;
    h.drain(100).await;
    assert!(h.codex.running());
    h.send(json!({ "type": "prompt", "id": "d", "text": "well?", "promptRequestId": "s1" }));
    let ack = h.next("promptResult", ty("promptResult")).await;
    assert_eq!(ack["ok"], false);
    assert_eq!(ack["error"], "ChatGPT had closed this chat.");
    h.next("result", event("d", "result")).await;
    assert_eq!(h.next("exit", ty("exit")).await, quiet_exit);
    assert!(!h.codex.running());

    // The chat goes on from its saved history.
    h.send(start);
    h.next("init", |f| f["data"]["subtype"] == "init").await;
    h.send(json!({ "type": "prompt", "id": "d", "text": "hi" }));
    assert_eq!(h.next("result", event("d", "result")).await["data"]["subtype"], "success");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rewind_edits_a_sent_message() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("rewind");
    h.open("c6").await;
    let mut turns = Vec::new();
    for (text, mid) in [("first", "m1"), ("second", "m2")] {
        h.send(json!({ "type": "prompt", "id": "c6", "text": text, "messageId": mid }));
        let accepted = h.next("promptAccepted", ty("promptAccepted")).await;
        turns.push(accepted["turnId"].as_str().unwrap().to_owned());
        h.next("result", event("c6", "result")).await;
    }

    h.send(json!({ "type": "rewind", "id": "c6", "requestId": "e1", "turnId": turns[1], "text": "edited" }));
    let done = h.next("rewindResult", ty("rewindResult")).await;
    assert_eq!(done, json!({ "type": "rewindResult", "id": "c6", "requestId": "e1", "ok": true, "previousTurnId": turns[0], "historyCursor": null }));
    let accepted = h.next("promptAccepted", ty("promptAccepted")).await;
    assert_eq!(accepted["messageId"], "e1");
    h.next("result", event("c6", "result")).await;
    let revert = &h.requests("thread/revert", 1).await[0]["params"];
    assert_eq!(revert["beforeTurnId"], turns[1]);
    let starts = h.requests("turn/start", 3).await;
    assert_eq!(starts[2]["params"]["input"], json!([{ "type": "text", "text": "edited" }]));

    h.send(json!({ "type": "rewind", "id": "c6", "requestId": "e2", "turnId": "nope", "text": "x" }));
    let failed = h.next("rewindResult", ty("rewindResult")).await;
    assert_eq!(failed["ok"], false);
    assert_eq!(failed["error"], "Couldn't edit this message: This message is no longer in the chat. Reopen the chat and try again.");
    h.send(json!({ "type": "rewind", "id": "c6", "requestId": "e3", "turnId": turns[0] }));
    let refused = h.next("rewindResult", ty("rewindResult")).await;
    assert_eq!(refused["error"], "This chat isn't ready to edit. Wait for it to open, then try again.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn crash_then_restart_resumes() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("crash");
    let init = h.open("c7").await;
    let thread = init["data"]["session_id"].clone();
    h.send(json!({ "type": "prompt", "id": "c7", "text": "crash now" }));
    let result = h.next("result", event("c7", "result")).await;
    assert_eq!(result["data"]["result"], "ChatGPT stopped unexpectedly.");
    let exit = h.next("exit", ty("exit")).await;
    assert_eq!(exit, json!({ "type": "exit", "agent": "codex", "id": "c7", "code": 3 }));

    h.send(json!({ "type": "prompt", "id": "c7", "text": "hi", "promptRequestId": "p" }));
    let ack = h.next("promptResult", ty("promptResult")).await;
    assert_eq!(ack["error"], "This session isn't running. Reopen it and try again.");

    // A restart resumes the same thread on a new server.
    h.send(json!({ "type": "restartSession", "id": "c7", "model": "gpt-a", "effort": "high" }));
    let init = h.next("init", |f| f["data"]["subtype"] == "init").await;
    assert_eq!(init["data"]["session_id"], thread);
    assert_eq!(init["data"]["model"], "gpt-a");
    let resume = &h.requests("thread/resume", 1).await[0]["params"];
    assert_eq!(resume["threadId"], thread);
    assert_eq!(resume["model"], "gpt-a");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn account_catalog_and_misc() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("account");
    h.send(json!({ "type": "refreshModels", "agent": "codex" }));
    let models = h.next("models", ty("models")).await;
    assert_eq!(models["models"].as_array().unwrap().len(), 2);

    h.send(json!({ "type": "planUsage", "agent": "codex", "id": "x" }));
    let plan = h.next("planUsage", ty("planUsage")).await;
    assert_eq!(plan["usedPercent"], 12);
    assert_eq!(plan["planType"], "plus");
    assert_eq!(plan["limits"][0]["limitId"], "codex");

    h.send(json!({ "type": "authLogin", "id": "x" }));
    let url = h.next("authUrl", ty("authUrl")).await;
    assert_eq!(url, json!({ "type": "authUrl", "id": "x", "url": "https://auth.example/login", "paste": true }));
    h.send(json!({ "type": "authCancel", "id": "x" }));
    assert_eq!(h.next("authDone", ty("authDone")).await["message"], "Sign-in cancelled.");
    assert_eq!(h.requests("account/login/cancel", 1).await[0]["params"]["loginId"], "login-1");
    h.send(json!({ "type": "authCancel", "id": "x" }));
    assert_eq!(h.next("authDone", ty("authDone")).await["message"], "No sign-in is in progress.");
    h.send(json!({ "type": "authCode", "id": "x", "code": "123" }));
    assert!(h.next("authDone", ty("authDone")).await["message"].as_str().unwrap().starts_with("Paste the whole address"));

    // A sign-in that finishes on its own clears the usage and tells whoever is open.
    super::app::on_message(&mut h.codex.inner.lock(), json!({ "method": "account/login/completed", "params": { "success": true } }));
    assert_eq!(h.next("planUsage", ty("planUsage")).await["limits"], json!([]));
    assert_eq!(h.next("authDone", ty("authDone")).await, json!({ "type": "authDone", "ok": true, "message": "" }));

    let cwd = h.cwd.clone();
    h.send(json!({ "type": "listSkills", "id": "x", "agent": "codex", "cwd": cwd }));
    let cmds = h.next("commands", ty("commands")).await;
    assert_eq!(cmds["list"], json!(["lizard"]));
    assert_eq!(cmds["cwd"], h.cwd);

    h.send(json!({ "type": "remoteControl", "id": "x", "enabled": true }));
    assert_eq!(h.next("remoteControl", ty("remoteControl")).await["ok"], false);

    h.send(json!({ "type": "prompt", "id": "nochat", "text": "hi", "promptRequestId": "q" }));
    assert_eq!(h.next("promptResult", ty("promptResult")).await["error"], "This chat has no session. Reopen it and try again.");
    assert_eq!(h.next("result", event("nochat", "result")).await["data"]["result"], "No session.");

    h.send(json!({ "type": "start", "id": "nf", "agent": "codex", "cwd": "/no/such/folder" }));
    assert_eq!(h.next("needsFolder", ty("needsFolder")).await["id"], "nf");
    h.drain(100).await;
    assert!(!h.all.iter().any(|f| f["type"] == "modelsError"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn prewarmed_thread_is_used() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("prewarm");
    let cwd = h.cwd.clone();
    h.send(json!({ "type": "prewarm", "agent": "codex", "cwd": cwd }));
    for _ in 0..100 {
        if h.codex.inner.lock().prewarmed.contains_key(&h.cwd) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let spare = h.codex.inner.lock().prewarmed.get(&h.cwd).map(|s| (s.thread_id.clone(), s.browser_session.clone())).expect("a spare thread");
    // Nobody owns the spare's tools yet.
    assert_eq!(h.codex.browser_owner(&spare.1), None);
    let init = h.open("p").await;
    assert_eq!(init["data"]["session_id"], spare.0.as_str());
    assert_eq!(h.codex.browser_owner(&spare.1).as_deref(), Some("p"));
    assert_eq!(h.requests("thread/start", 1).await.len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settings_files() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("config");
    h.open("c8").await;
    let cwd = h.cwd.clone();
    h.send(json!({ "type": "configWrite", "id": "c8", "agent": "codex", "key": "hooks", "scope": "project", "cwd": cwd, "content": "{\"b\":1,\"a\":2}", "requestId": "w1" }));
    let w = h.next("configWrite", ty("configWrite")).await;
    assert_eq!(w["ok"], true);
    let path = Path::new(&h.cwd).join(".codex/hooks.json");
    assert_eq!(w["path"], path.to_string_lossy().as_ref());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"b\":1,\"a\":2}");

    h.send(json!({ "type": "configWrite", "id": "c8", "key": "hooks", "scope": "project", "cwd": cwd, "content": "{nope" }));
    let bad = h.next("configWrite", ty("configWrite")).await;
    assert!(bad["error"].as_str().unwrap().starts_with("That isn't valid JSON"));

    h.send(json!({ "type": "configRead", "id": "c8", "key": "hooks", "scope": "project", "cwd": cwd, "requestId": "r1" }));
    let r = h.next("configRead", ty("configRead")).await;
    assert_eq!(r["content"], "{\"b\":1,\"a\":2}");
    assert_eq!(r["exists"], true);
    assert_eq!(r["requestId"], "r1");

    h.send(json!({ "type": "configRead", "id": "c8", "key": "config", "scope": "project", "cwd": cwd }));
    assert_eq!(h.next("configRead", ty("configRead")).await["error"], "ChatGPT keeps one config.toml, in its own folder.");

    h.send(json!({ "type": "configWrite", "id": "c8", "key": "agents", "scope": "user", "content": "Be brief." }));
    assert_eq!(h.next("configWrite", ty("configWrite")).await["ok"], true);
    assert_eq!(std::fs::read_to_string(h.dir.join("home/AGENTS.md")).unwrap(), "Be brief.");

    // A folder nobody opened as a chat is not writable.
    h.send(json!({ "type": "configWrite", "id": "other", "key": "agents", "scope": "project", "cwd": "/tmp", "content": "x" }));
    assert_eq!(h.next("configWrite", ty("configWrite")).await["error"], "No project folder selected.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn provider_key_restarts_the_server() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("provider");
    h.open("a").await;
    h.next("commands", ty("commands")).await;
    let cwd = h.cwd.clone();
    let provider = json!({ "id": "local", "baseUrl": "http://127.0.0.1:9/v1", "model": "local-model", "apiKey": "sekrit" });
    h.send(json!({ "type": "start", "id": "b", "agent": "codex", "cwd": cwd, "model": "ignored", "provider": provider }));
    // The key only reaches Codex through its environment: the server is replaced, and the
    // other chat hears a quiet exit (its next prompt resumes it).
    let exit = h.next("exit", |f| f["type"] == "exit" && f["id"] == "a").await;
    assert_eq!(exit["quiet"], true);
    let init = h.next("init", |f| f["id"] == "b" && f["data"]["subtype"] == "init").await;
    assert_eq!(init["data"]["model"], "local-model");
    let starts: Vec<Value> = h.received().into_iter().filter_map(|m| m.get("started").cloned()).collect();
    assert_eq!(starts.len(), 2);
    assert_eq!(starts[0]["keys"], json!({}));
    assert_eq!(starts[1]["keys"], json!({ "LZS_KEY_LOCAL": "sekrit" }));
    let thread = &h.requests("thread/start", 2).await[1]["params"];
    assert_eq!(thread["model"], "local-model");
    assert_eq!(thread["modelProvider"], "local");
    assert_eq!(thread["config"]["model_providers"]["local"],
        json!({ "name": "local", "base_url": "http://127.0.0.1:9/v1", "env_key": "LZS_KEY_LOCAL", "wire_api": "responses" }));
    assert!(thread["config"]["mcp_servers"]["browser"].is_object());
    // The api key itself never travels in a request.
    assert!(!h.received().iter().any(|m| m.get("method").is_some() && m.to_string().contains("sekrit")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stale_server_is_replaced_when_idle() {
    if node_missing() {
        return;
    }
    let mut h = Harness::new("stale");
    h.open("a").await;
    h.next("commands", ty("commands")).await;
    h.requests("account/read", 1).await;
    for _ in 0..100 {
        if h.codex.inner.lock().app.pending.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // Nothing changed on disk: nothing to do.
    h.codex.inner.retire_stale().await;
    assert_eq!(h.requests("initialize", 1).await.len(), 1);
    // A new sign-in from the CLI rewrote auth.json.
    std::fs::write(h.dir.join("home").join("auth.json"), "{}").unwrap();
    h.codex.inner.retire_stale().await;
    assert_eq!(h.requests("initialize", 2).await.len(), 2);
    let exit = h.next("exit", ty("exit")).await;
    assert_eq!(exit, json!({ "type": "exit", "agent": "codex", "id": "a", "code": 0, "quiet": true }));
    // The chat's next prompt finds no thread: the panel restarts it, which resumes.
    h.send(json!({ "type": "prompt", "id": "a", "text": "hi", "promptRequestId": "p" }));
    assert_eq!(h.next("promptResult", ty("promptResult")).await["ok"], false);
}

#[test]
fn oversized_frames_are_cut_and_pages_split() {
    let big = "x".repeat(1_000_000);
    let cut = fit(json!({ "type": "event", "id": "c", "data": { "text": big } }));
    let text = cut["data"]["text"].as_str().unwrap();
    assert!(text.starts_with(&"x".repeat(60_000)) && text.ends_with("[truncated 940000 chars]"));
    let many: Vec<Value> = (0..20).map(|_| json!("y".repeat(60_000))).collect();
    assert_eq!(fit(json!({ "type": "event", "id": "c", "data": many }))["message"], "[message too large to display]");

    let (tx, mut rx) = mpsc::unbounded_channel();
    let page = json!({ "type": "transcript", "id": "c", "sessionId": "t", "requestId": "r", "events": [{ "text": "é".repeat(600_000) }] });
    super::history::send_transcript_page(&Out(tx), page.clone());
    let mut parts = Vec::new();
    while let Ok(p) = rx.try_recv() {
        parts.push(p);
    }
    assert_eq!(parts.len(), 7);
    assert!(parts.iter().enumerate().all(|(i, p)| p["type"] == "transcriptPart" && p["index"] == i && p["total"] == 7 && p["requestId"] == "r"));
    let joined: String = parts.iter().map(|p| p["text"].as_str().unwrap()).collect();
    assert_eq!(serde_json::from_str::<Value>(&joined).unwrap(), page);
}

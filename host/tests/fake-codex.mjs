#!/usr/bin/env node
// A stand-in for `codex app-server`, for the Codex harness tests (src/codex/tests.rs).
//
// It speaks the same JSON-RPC over stdio, keeps threads in memory, and plays a turn by the
// prompt's text:
//   "run ..."   a command that needs approval; waits for the answer
//   "ask now"   a question; waits for the answer
//   "hang ..."  starts streaming and waits for turn/interrupt
//   "fail ..."  the turn fails
//   "crash ..." the process exits with code 3
//   "close ..." the thread is unloaded in the middle of the turn, and Codex says so
//   "lose ..."  the same, without a word
//   anything else: a short streamed reply, "Hello!", of which the deltas carry only "Hello"
// Every message it receives is appended to $FAKE_CODEX_LOG, one JSON object per line, after a
// { started: { keys } } line naming the LZS_KEY_* variables it was started with.
// thread/resume of "missing" fails as Codex does for a thread with no rollout; any other
// unknown thread is created with $FAKE_CODEX_SEED (default 7) finished turns. A thread whose id
// ends in "-old" is on its disk: its history can be read before it is resumed, as Codex's can.
// As in Codex: requests about one thread are answered in order; the connection has one
// subscription to a thread, and nobody hears a turn without it; a resume of a thread that is
// loaded and subscribed ignores the new config. Resuming "slow..." takes 300 ms. The log gets
// { loaded: { threadId, session } } with the browser session a thread's tools really carry.

import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv[2] !== "app-server") {
  console.error("usage: fake-codex app-server");
  process.exit(2);
}

const LOG = process.env.FAKE_CODEX_LOG || "";
const HOME = process.env.FAKE_CODEX_HOME || "/tmp";
const SEED = Number(process.env.FAKE_CODEX_SEED || 7);

// Which provider keys this process started with, so a test can see a restart picked one up.
if (LOG) {
  const keys = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("LZS_KEY_")));
  appendFileSync(LOG, JSON.stringify({ started: { keys } }) + "\n");
}

const threads = new Map(); // id -> { id, turns: [] }
let nextThread = 1, nextTurn = 1, nextReq = 1;
const active = new Map(); // threadId -> { turn, onInterrupt }
const waiting = new Map(); // our request id -> resolve

const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const note = (method, params) => {
  if (params.threadId && method !== "thread/closed" && !threads.get(params.threadId)?.subscribed) return;
  write({ method, params });
};
const reply = (id, result) => write({ id, result });
const fail = (id, message) => write({ id, error: { code: -32600, message } });
const ask = (method, params) => new Promise((resolve) => {
  const id = nextReq++;
  waiting.set(id, resolve);
  write({ id, method, params });
});

function thread(id) {
  if (!threads.has(id)) {
    const turns = [];
    for (let i = 1; i <= SEED; i++) {
      turns.push({ id: `${id}-t${i}`, startedAt: 1700000000 + i, status: "completed", items: [
        { type: "userMessage", id: `${id}-u${i}`, content: [{ type: "text", text: `question ${i}` }] },
        { type: "agentMessage", id: `${id}-m${i}`, text: `answer ${i}` },
      ] });
    }
    threads.set(id, { id, turns });
  }
  return threads.get(id);
}

function load(t, config) {
  if (!t.subscribed) {
    t.session = config?.mcp_servers?.browser?.args?.[4];
    if (LOG) appendFileSync(LOG, JSON.stringify({ loaded: { threadId: t.id, session: t.session } }) + "\n");
  }
  t.subscribed = true;
}

const known = (id) => (String(id).endsWith("-old") ? thread(id) : threads.get(id));

const MODELS = [
  { id: "gpt-a", model: "gpt-a", displayName: "GPT A", description: "Fast", isDefault: true, defaultReasoningEffort: "low",
    supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Quick" }, { reasoningEffort: "high", description: "Deep" }] },
  { id: "gpt-b", model: "gpt-b", displayName: "GPT B", upgradeInfo: { model: "gpt-a", migrationMarkdown: "Use A" },
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
  { id: "hidden-x", hidden: true },
];

const LIMITS = { limitId: "codex", primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1700000999 }, planType: "plus" };

async function playTurn(t, turn, text) {
  const threadId = t.id, turnId = turn.id;
  note("turn/started", { threadId, turn: { id: turnId, status: "inProgress", items: [] } });
  note("item/started", { threadId, turnId, item: turn.items[0] });
  const done = (status, error) => {
    turn.status = status;
    active.delete(threadId);
    note("turn/completed", { threadId, turn: { id: turnId, status, items: [], ...(error ? { error } : {}) } });
  };
  if (text.startsWith("crash")) {
    process.exit(3);
  }
  if (text.startsWith("close") || text.startsWith("lose")) {
    active.delete(threadId);
    threads.delete(threadId);
    if (text.startsWith("close")) note("thread/closed", { threadId });
    return;
  }
  if (text.startsWith("fail")) return done("failed", { message: "boom" });
  if (text.startsWith("hang")) {
    note("item/started", { threadId, turnId, item: { type: "agentMessage", id: `m-${turnId}`, text: "" } });
    note("item/agentMessage/delta", { threadId, turnId, itemId: `m-${turnId}`, delta: "Thinking" });
    active.get(threadId).onInterrupt = () => done("interrupted");
    return;
  }
  if (text.startsWith("ask later")) {
    // A question for later (delivery "async"): the panel shows it as a card to answer when ready.
    const q = { type: "agentMessage", id: `q-${turnId}`, text: "", delivery: "async",
      questions: [{ title: "Where to publish?", options: ["Test site", "Live site"] }] };
    note("item/started", { threadId, turnId, item: q });
    note("item/completed", { threadId, turnId, item: q });
    turn.items.push(q);
    return done("completed");
  }
  if (text.startsWith("ask now")) {
    const answer = await ask("item/tool/requestUserInput", { threadId, turnId, itemId: `u-${turnId}`,
      questions: [{ id: "q1", header: "Color", question: "Which color?", options: [{ label: "Red", description: "" }, { label: "Blue", description: "" }] }] });
    if (!answer) return done("interrupted");
  }
  if (text.startsWith("run")) {
    const cmd = { type: "commandExecution", id: `c-${turnId}`, command: "/bin/bash -lc 'ls -la'",
      commandActions: [{ type: "listFiles", command: "ls -la", path: "." }], status: "inProgress" };
    note("item/started", { threadId, turnId, item: cmd });
    const answer = await ask("item/commandExecution/requestApproval", { threadId, turnId, itemId: cmd.id,
      command: "/bin/bash -lc 'rm -rf build'", reason: "Needs write access" });
    if (answer && (answer.decision === "accept" || answer.decision === "acceptForSession")) {
      note("item/commandExecution/outputDelta", { threadId, turnId, itemId: cmd.id, delta: "file1\n" });
      Object.assign(cmd, { status: "completed", exitCode: 0, aggregatedOutput: "file1\n" });
    } else {
      Object.assign(cmd, { status: "declined", exitCode: null, aggregatedOutput: "" });
    }
    note("item/completed", { threadId, turnId, item: cmd });
    turn.items.push(cmd);
  }
  const msg = { type: "agentMessage", id: `m-${turnId}`, text: "Hello!", phase: "final_answer" };
  note("item/started", { threadId, turnId, item: { ...msg, text: "" } });
  note("item/agentMessage/delta", { threadId, turnId, itemId: msg.id, delta: "Hel" });
  note("item/agentMessage/delta", { threadId, turnId, itemId: msg.id, delta: "lo" });
  note("item/completed", { threadId, turnId, item: msg });
  turn.items.push(msg);
  note("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { last: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 7 },
    total: { inputTokens: 900 }, modelContextWindow: 258400 } });
  done("completed");
  note("account/rateLimits/updated", { rateLimits: { ...LIMITS, primary: { ...LIMITS.primary, usedPercent: 13 } } });
}

const busy = new Map(); // threadId -> the requests that wait for a slow resume of it

function receive(msg) {
  const tid = msg.method && msg.params?.threadId;
  if (tid && busy.has(tid)) return busy.get(tid).push(msg);
  if (msg.method === "thread/resume" && String(tid).startsWith("slow")) {
    busy.set(tid, []);
    setTimeout(() => {
      const rest = busy.get(tid);
      busy.delete(tid);
      handle(msg);
      rest.forEach(receive);
    }, 300);
    return;
  }
  handle(msg);
}

function handle(msg) {
  if (LOG) appendFileSync(LOG, JSON.stringify(msg) + "\n");
  if (msg.id != null && !msg.method) {
    const resolve = waiting.get(msg.id);
    waiting.delete(msg.id);
    if (resolve) resolve(msg.error ? null : msg.result);
    return;
  }
  const { id, method, params = {} } = msg;
  if (id == null) return; // notifications: initialized
  switch (method) {
    case "initialize": return reply(id, { userAgent: "fake-codex/0.0.1", codexHome: HOME });
    case "skills/extraRoots/set": return reply(id, {});
    case "config/read": return reply(id, { config: { model: "gpt-b", model_reasoning_effort: "high" } });
    case "model/list":
      return params.cursor === "p2"
        ? reply(id, { data: MODELS.slice(1), nextCursor: null })
        : reply(id, { data: MODELS.slice(0, 1), nextCursor: "p2" });
    case "account/read": return reply(id, { account: { type: "chatgpt", email: "a@b.c" }, requiresOpenaiAuth: true });
    case "account/rateLimits/read": return reply(id, { rateLimits: LIMITS, rateLimitsByLimitId: { codex: LIMITS } });
    case "account/login/start": return reply(id, { type: "chatgpt", loginId: "login-1", authUrl: "https://auth.example/login" });
    case "account/login/cancel": return reply(id, {});
    case "skills/list":
      return reply(id, { data: [{ cwd: params.cwds?.[0], skills: [{ name: "lizard", enabled: true }, { name: "off", enabled: false }], errors: [] }] });
    case "thread/start": {
      const tid = `thr-${nextThread++}`;
      threads.set(tid, { id: tid, turns: [] });
      load(threads.get(tid), params.config);
      return reply(id, { thread: { id: tid } });
    }
    case "thread/resume":
      if (params.threadId === "missing") return fail(id, "no rollout found for thread id missing");
      load(thread(params.threadId), params.config);
      return reply(id, { thread: { id: params.threadId } });
    case "thread/unsubscribe":
      if (threads.has(params.threadId)) threads.get(params.threadId).subscribed = false;
      return reply(id, {});
    case "thread/turns/list": {
      const t = known(params.threadId);
      if (!t) return fail(id, "thread not found: " + params.threadId);
      const newest = t.turns.slice().reverse();
      const from = Number(params.cursor || 0);
      const to = from + (params.limit || 5);
      return reply(id, { data: newest.slice(from, to), nextCursor: to < newest.length ? String(to) : null });
    }
    case "thread/read": {
      const t = known(params.threadId);
      return t ? reply(id, { thread: { id: t.id, turns: t.turns } }) : fail(id, "thread not found: " + params.threadId);
    }
    case "thread/revert": {
      const t = threads.get(params.threadId);
      const at = t ? t.turns.findIndex((x) => x.id === params.beforeTurnId) : -1;
      if (at < 0) return fail(id, "turn not found");
      t.turns = t.turns.slice(0, at);
      return reply(id, { thread: { id: t.id, turns: t.turns } });
    }
    case "turn/start": {
      const t = threads.get(params.threadId);
      if (!t) return fail(id, "thread not found: " + params.threadId);
      const turn = { id: `turn-${nextTurn++}`, startedAt: 1700001000 + nextTurn, status: "inProgress",
        items: [{ type: "userMessage", id: `u-${nextTurn}`, content: params.input }] };
      t.turns.push(turn);
      active.set(t.id, { turn });
      reply(id, { turn: { id: turn.id, status: "inProgress", items: [] } });
      const text = (params.input.find((p) => p.type === "text") || {}).text || "";
      playTurn(t, turn, text);
      return;
    }
    case "turn/steer": {
      const a = active.get(params.threadId);
      if (!threads.has(params.threadId)) return fail(id, "thread not found: " + params.threadId);
      if (!a || a.turn.id !== params.expectedTurnId) return fail(id, "no active turn to steer");
      return reply(id, { turnId: a.turn.id });
    }
    case "turn/interrupt": {
      const a = active.get(params.threadId);
      if (!a || a.turn.id !== params.turnId) return fail(id, "no active turn to interrupt");
      reply(id, {});
      if (a.onInterrupt) a.onInterrupt();
      return;
    }
    default:
      return fail(id, "unknown method " + method);
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  receive(msg);
});
process.stdin.on("end", () => process.exit(0));

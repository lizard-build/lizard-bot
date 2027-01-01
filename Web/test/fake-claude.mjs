#!/usr/bin/env node
// A stand-in for the `claude` CLI in stream-json mode, for testing the panel and host without
// a Claude account: it answers each prompt with a short reply, asks for one tool when the
// prompt says "run", and keeps a session file where the real CLI does.
// "ask …", "limit …", "api error": fake-asks.mjs.
//   FAKE_CLAUDE_START_MS   how long it takes to come up (hooks, plugins, MCP servers): it reads nothing before
//   FAKE_CLAUDE_LOG        a file that gets a line per start, control request and prompt (warm.mjs)
//   FAKE_CLAUDE_REFUSE     control requests it does not know, by subtype, with commas
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fakeTasks } from "./fake-tasks.mjs";
import { fakeAsks } from "./fake-asks.mjs";

const args = process.argv.slice(2);
const note = (o) => { if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ pid: process.pid, at: Date.now(), ...o }) + "\n"); };
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args.includes("--version")) { console.log("2.1.999 (Claude Code)"); process.exit(0); }
if (args[0] === "auth" && args[1] === "status") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "me@example.com", subscriptionType: "max" })); process.exit(0); }
let cwd = process.cwd();
const sessionId = opt("--resume") || randomUUID();
let model = opt("--model") || "claude-opus-5-5";
let mode = opt("--permission-mode") || "default";
const mayBypass = mode === "bypassPermissions" || args.includes("--allow-dangerously-skip-permissions");
const home = process.env.HOME || "/root";
const dir = join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
mkdirSync(dir, { recursive: true });
const file = join(dir, sessionId + ".jsonl");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const save = (o) => appendFileSync(file, JSON.stringify({ ...o, sessionId, cwd, timestamp: new Date().toISOString() }) + "\n");
let pendingTool = null, n = 0, streaming = false, stop = false, context = 10;
note({ start: true, cwd, model, mode, effort: opt("--effort"), resume: opt("--resume"), flag: args.includes("--mcp-config"),
  config: process.env.CLAUDE_CONFIG_DIR, memory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== "1" });
if (args.includes("--resume") && process.env.FAKE_CLAUDE_LOG && !existsSync(file)) { console.error("No conversation found with session ID: " + sessionId); process.exit(1); }

const LEVELS = ["low", "medium", "high", "xhigh", "max"], levels = (list) => ({ supportsEffort: true, supportedEffortLevels: list });
const MODELS = [
  { value: "default", displayName: "Default (recommended)", description: "Opus 5.5 · Most capable", ...levels(LEVELS) },
  { value: "sonnet", displayName: "Sonnet", description: "Sonnet 5.5 · Fast", ...levels(LEVELS) },
  { value: "claude-opus-4-6", displayName: "Opus 4.6", description: "Opus 4.6 · Older", ...levels(LEVELS.filter((l) => l !== "xhigh")) },
  { value: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", description: "Haiku 4.5 · Fastest" },
];
// As the real one: at the start of every turn.
function init() {
  out({ type: "system", subtype: "init", session_id: sessionId, cwd, model, permissionMode: mode, tools: ["Bash", "Read", "Edit"],
    mcp_servers: [], slash_commands: ["compact", "usage", "review"], skills: [], plugins: [], apiKeySource: "none", claude_code_version: "2.1.999" });
}
async function reply(text, delayMs = 0) {
  streaming = true; stop = false;
  const id = "msg_" + (++n);
  out({ type: "stream_event", session_id: sessionId, event: { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], usage: { input_tokens: context, output_tokens: 0 } } } });
  out({ type: "stream_event", session_id: sessionId, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  for (const word of text.match(/\S+\s*/g) || []) {
    out({ type: "stream_event", session_id: sessionId, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: word } } });
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (stop) return stopped();
  }
  streaming = false;
  out({ type: "stream_event", session_id: sessionId, event: { type: "content_block_stop", index: 0 } });
  out({ type: "stream_event", session_id: sessionId, event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } } });
  out({ type: "stream_event", session_id: sessionId, event: { type: "message_stop" } });
  const message = { id, type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: context, output_tokens: 12 } };
  out({ type: "assistant", session_id: sessionId, message });
  save({ type: "assistant", uuid: randomUUID(), message });
  out({ type: "result", subtype: "success", is_error: false, duration_ms: 420, num_turns: 1, result: text, session_id: sessionId, total_cost_usd: 0.001,
    usage: { input_tokens: context, output_tokens: 12 } });
}
function stopped() {
  streaming = false; pendingTool = null;
  const message = { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] };
  out({ type: "user", session_id: sessionId, message }); save({ type: "user", uuid: randomUUID(), message });
  out({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sessionId, num_turns: 1 });
}
const tasks = fakeTasks({ out, save, reply, init, file, sessionId, model, busy: () => streaming || !!pendingTool, cwd: () => cwd, setCwd: (to) => { cwd = to; } });
function control(id, req) {
  note({ control: req.subtype, request: req });
  if (req.subtype === "stop_task") {
    const ok = tasks.stop(req.task_id);
    return out({ type: "control_response", response: { subtype: ok ? "success" : "error", request_id: id, ...(ok ? { response: {} } : { error: `No task found with ID: ${req.task_id}` }) } });
  }
  if (req.subtype === "interrupt") tasks.interrupt();
  if ((process.env.FAKE_CLAUDE_REFUSE || "").split(",").includes(req.subtype) || req.subtype === "set_permission_mode" && req.mode === "bypassPermissions" && !mayBypass)
    return out({ type: "control_response", response: { subtype: "error", request_id: id, error: "refused" } });
  if (req.subtype === "set_model") model = req.model || "claude-opus-5-5";
  if (req.subtype === "set_permission_mode") mode = req.mode;
  out({ type: "control_response", response: { subtype: "success", request_id: id, response: {} } });
  if (req.subtype === "interrupt" && !/\bstubborn\b/.test(lastText)) { if (streaming) stop = true; else if (pendingTool) stopped(); }
}
let lastText = "";
function promptText(msg) {
  const c = msg.message?.content;
  return typeof c === "string" ? c : (c || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
}
await new Promise((r) => setTimeout(r, Number(process.env.FAKE_CLAUDE_START_MS || 0)));
const asks = fakeAsks({ out, save, reply, sessionId, model, cwd: () => cwd, setMode: (to) => { mode = to; } });
createInterface({ input: process.stdin }).on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { models: MODELS, commands: [{ name: "compact", description: "Compact the chat" }, { name: "review", description: "Review a pull request" }], account: {} } } });
    return;
  }
  if (msg.type === "control_request") { control(msg.request_id, msg.request || {}); return; }
  if (msg.type === "control_response" && pendingTool && msg.response?.request_id === pendingTool.req) {
    const said = msg.response.response || {}, allowed = said.behavior === "allow";
    const tool = pendingTool; pendingTool = null;
    note({ answer: said.behavior, tool: tool.name });
    if (tool.done) { if (!tool.done(said)) stopped(); return; }
    // A plan: out of plan mode, into the mode the answer names, or claude's own.
    if (tool.name === "ExitPlanMode" && allowed) {
      const to = (said.updatedPermissions || []).find((p) => p.type === "setMode")?.mode;
      mode = to === "bypassPermissions" && !mayBypass || !to ? "default" : to;
      out({ type: "system", subtype: "status", status: null, permissionMode: mode, session_id: sessionId });
    }
    const result = { type: "user", session_id: sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: tool.id, content: allowed ? "hello from the fake tool" : "The user denied this.", is_error: !allowed }] } };
    out(result); save({ type: "user", uuid: randomUUID(), message: result.message });
    reply(!allowed ? "You said no, so I did not run it." : tool.name === "AskUserQuestion" ? "You picked " + Object.values(said.updatedInput?.answers || {}).join() + "."
      : tool.name === "ExitPlanMode" ? "The plan is carried out." : "The command printed hello.");
    return;
  }
  if (msg.type !== "user") return;
  const text = promptText(msg);
  // Dictated words to put in order (host/src/tidy.rs): one answer, no session.
  if (opt("--system-prompt")?.includes("clean up dictated text")) {
    note({ tidy: text });
    setTimeout(() => out({ type: "result", subtype: "success", is_error: false, result: "First tell Mike, then deploy it.", session_id: sessionId }), /very slowly/.test(text) ? 7500 : /slowly/.test(text) ? 4000 : 300);
    return;
  }
  if (/\bdie before\b/.test(text) && process.env.FAKE_CLAUDE_LOG && !existsSync(process.env.FAKE_CLAUDE_LOG + ".died")) { appendFileSync(process.env.FAKE_CLAUDE_LOG + ".died", ""); process.exit(1); }
  note({ prompt: text, model, mode });
  lastText = text;
  init();
  // "background": a job that goes on after the reply.
  if (/\bbackground\b/.test(text)) out({ type: "system", subtype: "background_tasks_changed", session_id: sessionId, tasks: [{ task_id: "b1", task_type: "local_bash" }] });
  save({ type: "user", uuid: randomUUID(), message: { role: "user", content: text } });
  if (tasks.prompt(text)) return; // agents and background commands (fake-tasks.mjs)
  if ((pendingTool = asks.ask(text)) || asks.trouble(text)) return; // fake-asks.mjs
  // "run": asks for Bash; "use the mac": asks for a Mac tool; a prompt that starts with "ask me": a question; with "make a plan": a plan.
  const wants = /\buse the mac\b/i.test(text) ? ["mcp__mac__apps", {}]
    : /^ask me twice\b/i.test(text) ? ["AskUserQuestion", { questions: [
      { question: "Which day?", header: "Day", multiSelect: false, options: [{ label: "Tuesday (Recommended)", description: "Most people are in" }, { label: "Wednesday", description: "A day more to test" }] },
      { question: "Which hour?", header: "Hour", multiSelect: false, options: [{ label: "Nine in the morning", description: "" }, { label: "Noon", description: "" }] }] }]
    : /^ask me\b/i.test(text) ? ["AskUserQuestion", { questions: [{ question: "Which color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "Warm" }, { label: "Blue", description: "Cold" }] }] }]
    : /^make a plan\b/i.test(text) ? ["ExitPlanMode", { plan: "# Add a page\n\n1. Write `page.html`\n2. Link it from the menu" }]
    : /\brun\b/i.test(text) ? ["Bash", { command: "echo hello", description: "Say hello" }] : null;
  if (wants) {
    const id = "toolu_" + (++n), req = "req_" + n, [name, input] = wants;
    const message = { id: "msg_" + n, type: "message", role: "assistant", model, content: [{ type: "tool_use", id, name, input }] };
    out({ type: "assistant", session_id: sessionId, message }); save({ type: "assistant", uuid: randomUUID(), message });
    pendingTool = { id, req, name };
    out({ type: "control_request", request_id: req, request: { subtype: "can_use_tool", tool_name: name, input, tool_use_id: id } });
    return;
  }
  // "dev server": a command left running in the background, so the bar over the composer has a task.
  if (/\bdev server\b/i.test(text)) {
    const id = "toolu_" + (++n);
    const message = { id: "msg_" + n, type: "message", role: "assistant", model, content: [{ type: "tool_use", id, name: "Bash", input: { command: "npm run dev", description: "Start it", run_in_background: true } }] };
    const result = { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Command running in background with ID: bash_1." }] };
    out({ type: "assistant", session_id: sessionId, message }); save({ type: "assistant", uuid: randomUUID(), message });
    out({ type: "user", session_id: sessionId, message: result }); save({ type: "user", uuid: randomUUID(), message: result });
    reply("The server runs on its own now.");
    return;
  }
  // "background": the reply ends, and a turn nobody asked for starts a moment later, as when a
  // background task of claude's ends.
  if (/\bbackground\b/i.test(text)) {
    reply("Started it in the background.").then(() => setTimeout(() => {
      out({ type: "system", subtype: "init", session_id: sessionId, cwd, model, permissionMode: mode, tools: [], mcp_servers: [], slash_commands: [] });
      reply("The background task ended and this reply came by itself, one word at a time.", 300);
    }, 3000));
    return;
  }
  // "usage 182k 78 94": this many tokens of context, and these percents of the plan's windows.
  const plan = /\busage (\d+)k (\d+) (\d+)\b/.exec(text);
  if (plan) {
    const now = Math.floor(Date.now() / 1000);
    context = Number(plan[1]) * 1000;
    out({ type: "rate_limit_event", session_id: sessionId, rate_limit_info: { status: "allowed", unifiedWindows: {
      five_hour: { utilization: plan[2] / 100, resetsAt: now + 7200 }, seven_day: { utilization: plan[3] / 100, resetsAt: now + 3 * 86400 } } } });
  }
  // "slow": a reply that takes a few seconds, for reconnects in the middle of a turn.
  // "stream N words": a long Markdown reply at about 120 words a second (perf.mjs).
  const many = /\bstream (\d+) words\b/i.exec(text);
  if (many) {
    const lines = ["streamword\n\n"];
    for (let i = 0; i < Number(many[1]); i += 10) lines.push(i % 200 === 0 ? `\n\n## Part ${i / 200 + 1}\n\n` : "", i % 50 === 20 ? "\n- **item** with `code` and a few more words in this row\n" : "some more words that make the reply longer as it goes ", i % 300 === 100 ? "\n\n```js\nconst a = await read(1);\nconsole.log(a);\n```\n\n" : "");
    reply(lines.join("") + "\n\nstreamend", 8);
    return;
  }
  // "long turn N steps": a turn that has read N files and still writes (perf.mjs, the wire).
  const steps = /\blong turn (\d+) steps\b/i.exec(text);
  if (steps) {
    const event = (e) => out({ type: "stream_event", session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), event: e });
    for (let i = 0; i < Number(steps[1]); i++) {
      const id = "msg_long_" + i, tool = "toolu_long_" + i, input = { file_path: `/workspace/src/file-${i}.js` };
      event({ type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], usage: { input_tokens: 10, output_tokens: 0 } } });
      event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: tool, name: "Read", input: {} } });
      event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
      const message = { id, type: "message", role: "assistant", model, content: [{ type: "tool_use", id: tool, name: "Read", input }] };
      out({ type: "assistant", session_id: sessionId, message });
      event({ type: "content_block_stop", index: 0 });
      event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 40 } });
      event({ type: "message_stop" });
      const body = Array.from({ length: 200 }, (_, l) => `${l + 1}\tconst value${(i * 7919 + l * 104729) % 99991} = read("${(i * l * 31) % 9973}");`).join("\n");
      out({ type: "user", session_id: sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: tool, content: body }] }, tool_use_result: { file: body } });
    }
    event({ type: "message_start", message: { id: "msg_long", type: "message", role: "assistant", model, content: [], usage: { input_tokens: 10, output_tokens: 0 } } });
    event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    for (let i = 0; i < 400; i++) event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "still writing " } });
    return;
  }
  // "quiet turn N": a turn in several messages with nothing said between the tool calls, for an app
  // that opens the chat in the middle of it: its third call takes N ms.
  const quiet = /\bquiet turn (\d+)\b/i.exec(text);
  if (quiet) {
    const event = (e) => out({ type: "stream_event", session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), event: e });
    const turn = ++n, wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const part = (k, blocks) => {
      const id = `msg_steps_${turn}_${k}`;
      event({ type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], usage: { input_tokens: 10, output_tokens: 0 } } });
      blocks.forEach((block, index) => {
        event({ type: "content_block_start", index, content_block: block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} } });
        if (block.type === "text") event({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
        const message = { id, type: "message", role: "assistant", model, content: [block] };
        out({ type: "assistant", session_id: sessionId, message }); save({ type: "assistant", uuid: randomUUID(), message });
        event({ type: "content_block_stop", index });
      });
      event({ type: "message_stop" });
    };
    const did = (id) => {
      const message = { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done " + id }] };
      out({ type: "user", session_id: sessionId, message }); save({ type: "user", uuid: randomUUID(), message });
    };
    const call = (k, name = "Bash") => ({ type: "tool_use", id: `toolu_steps_${turn}_${k}`, name, input: name === "Skill" ? { skill: "names" } : { command: "echo " + k, description: "Step " + k } });
    (async () => {
      part(1, [{ type: "text", text: "First the names, then the numbers." }, call(1, "Skill"), call(2), call(3)]);
      did(call(1).id); did(call(2).id);
      await wait(Number(quiet[1]));
      did(call(3).id);
      for (const k of [4, 5, 6]) { part(k, [call(k)]); await wait(700); did(call(k).id); }
      await wait(1500);
      reply("The steps are finished.");
    })();
    return;
  }
  if (/\bslow\b/i.test(text)) { reply("This slow reply arrives one word at a time and ends with the word done.", 400); return; }
  reply(`You said: ${text.slice(0, 200)}. This is a test reply from the fake Claude.`);
});

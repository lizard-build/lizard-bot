#!/usr/bin/env node
// A stand-in for the `claude` CLI in stream-json mode, for testing the panel and host without
// a Claude account: it answers each prompt with a short reply, asks for one tool when the
// prompt says "run", and keeps a session file where the real CLI does.
import { appendFileSync, mkdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args.includes("--version")) { console.log("2.1.999 (Claude Code)"); process.exit(0); }
const cwd = process.cwd();
const sessionId = opt("--resume") || randomUUID();
const model = opt("--model") || "claude-opus-5-5";
const mode = opt("--permission-mode") || "default";
const home = process.env.HOME || "/root";
const dir = join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
mkdirSync(dir, { recursive: true });
const file = join(dir, sessionId + ".jsonl");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const save = (o) => appendFileSync(file, JSON.stringify({ ...o, sessionId, cwd, timestamp: new Date().toISOString() }) + "\n");
let inited = false, pendingTool = null, n = 0;

const MODELS = [
  { value: "default", displayName: "Default (recommended)", description: "Opus 5.5 · Most capable" },
  { value: "sonnet", displayName: "Sonnet", description: "Sonnet 5.5 · Fast" },
  { value: "haiku", displayName: "Haiku", description: "Haiku 4.5 · Fastest" },
];
function init() {
  if (inited) return;
  inited = true;
  out({ type: "system", subtype: "init", session_id: sessionId, cwd, model, permissionMode: mode, tools: ["Bash", "Read", "Edit"],
    mcp_servers: [], slash_commands: ["compact", "usage", "review"], skills: [], plugins: [], apiKeySource: "none", claude_code_version: "2.1.999" });
}
async function reply(text, delayMs = 0) {
  const id = "msg_" + (++n);
  out({ type: "stream_event", session_id: sessionId, event: { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], usage: { input_tokens: 10, output_tokens: 0 } } } });
  out({ type: "stream_event", session_id: sessionId, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  for (const word of text.match(/\S+\s*/g) || []) {
    out({ type: "stream_event", session_id: sessionId, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: word } } });
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  }
  out({ type: "stream_event", session_id: sessionId, event: { type: "content_block_stop", index: 0 } });
  out({ type: "stream_event", session_id: sessionId, event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } } });
  out({ type: "stream_event", session_id: sessionId, event: { type: "message_stop" } });
  const message = { id, type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 12 } };
  out({ type: "assistant", session_id: sessionId, message });
  save({ type: "assistant", uuid: randomUUID(), message });
  out({ type: "result", subtype: "success", is_error: false, duration_ms: 420, num_turns: 1, result: text, session_id: sessionId, total_cost_usd: 0.001,
    usage: { input_tokens: 10, output_tokens: 12 } });
}
function promptText(msg) {
  const c = msg.message?.content;
  return typeof c === "string" ? c : (c || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
}
createInterface({ input: process.stdin }).on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { models: MODELS, commands: [{ name: "compact", description: "Compact the chat" }, { name: "review", description: "Review a pull request" }], account: {} } } });
    return;
  }
  if (msg.type === "control_request") { out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } }); return; }
  if (msg.type === "control_response" && pendingTool && msg.response?.request_id === pendingTool.req) {
    const allowed = msg.response?.response?.behavior === "allow";
    const tool = pendingTool; pendingTool = null;
    const result = { type: "user", session_id: sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: tool.id, content: allowed ? "hello from the fake tool" : "The user denied this.", is_error: !allowed }] } };
    out(result); save({ type: "user", uuid: randomUUID(), message: result.message });
    reply(allowed ? "The command printed hello." : "You said no, so I did not run it.");
    return;
  }
  if (msg.type !== "user") return;
  init();
  const text = promptText(msg);
  save({ type: "user", uuid: randomUUID(), message: { role: "user", content: text } });
  // "run": asks for Bash; "use the mac": asks for a Mac tool (the Mac app's own ask may follow).
  const mac = /\buse the mac\b/i.test(text);
  if (mac || /\brun\b/i.test(text)) {
    const id = "toolu_" + (++n), req = "req_" + n;
    const [name, input] = mac ? ["mcp__mac__apps", {}] : ["Bash", { command: "echo hello", description: "Say hello" }];
    const message = { id: "msg_" + n, type: "message", role: "assistant", model, content: [{ type: "tool_use", id, name, input }] };
    out({ type: "assistant", session_id: sessionId, message }); save({ type: "assistant", uuid: randomUUID(), message });
    pendingTool = { id, req };
    out({ type: "control_request", request_id: req, request: { subtype: "can_use_tool", tool_name: name, input, tool_use_id: id } });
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
  // "slow": a reply that takes a few seconds, for reconnects in the middle of a turn.
  // "stream N words": a long Markdown reply at about 120 words a second (perf.mjs).
  const many = /\bstream (\d+) words\b/i.exec(text);
  if (many) {
    const lines = ["streamword\n\n"];
    for (let i = 0; i < Number(many[1]); i += 10) lines.push(i % 200 === 0 ? `\n\n## Part ${i / 200 + 1}\n\n` : "", i % 50 === 20 ? "\n- **item** with `code` and a few more words in this row\n" : "some more words that make the reply longer as it goes ", i % 300 === 100 ? "\n\n```js\nconst a = await read(1);\nconsole.log(a);\n```\n\n" : "");
    reply(lines.join("") + "\n\nstreamend", 8);
    return;
  }
  if (/\bslow\b/i.test(text)) { reply("This slow reply arrives one word at a time and ends with the word done.", 400); return; }
  reply(`You said: ${text.slice(0, 200)}. This is a test reply from the fake Claude.`);
});

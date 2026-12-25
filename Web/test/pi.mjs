#!/usr/bin/env node
// `lizard-bot-host pi` with the real Pi and a stand-in for the model's server: replies, asks,
// a stop, a compaction, and a conversation that goes on in another process.
//   node Web/test/pi.mjs [host binary]
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const HOST = process.argv[2] || new URL("../../host/target/debug/lizard-bot-host", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "pi-test-")), work = join(root, "work"), home = join(root, "home");
const state = process.env.PI_TEST_STATE || "/tmp/lizard-bot-pi-test"; // Pi is installed once
for (const d of [work, state, join(home, ".claude")]) mkdirSync(d, { recursive: true });
writeFileSync(join(home, ".claude/CLAUDE.md"), "The code word is HERON.\n");

// The model: does what the last user text says.
const asked = [];
let hang = 0;
const server = createServer(async (req, res) => {
  let body = ""; for await (const c of req) body += c;
  const q = JSON.parse(body); asked.push({ q, auth: req.headers.authorization });
  const last = q.messages.at(-1), blocks = [last.content].flat().map((b) => typeof b === "string" ? { type: "text", text: b } : b);
  const result = blocks.find((b) => b.type === "tool_result"), text = blocks.filter((b) => b.type === "text").map((b) => b.text).join(" ");
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ev = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
  ev("message_start", { message: { id: "m", type: "message", role: "assistant", model: "x", content: [], usage: { input_tokens: 900, output_tokens: 0 } } });
  const call = /call (\w+) (\{.*\})/.exec(text);
  const sums = /summar/i.test(text) && text.includes("<conversation>");
  if (/^hang$/.test(text)) { hang++; ev("ping", {}); req.on("close", () => hang--); res.on("close", () => hang--); return; }
  if (!result && call && !sums) {
    ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_" + asked.length, name: call[1], input: {} } });
    ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: call[2] } });
  } else {
    const say = result ? "The tool said: " + JSON.stringify(result.content) : sums ? "SUMMARY of it" : "You said: " + text;
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    for (const part of say.match(/.{1,9}/gs)) ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: part } });
  }
  ev("content_block_stop", { index: 0 });
  ev("message_delta", { delta: { stop_reason: !result && call && !sums ? "tool_use" : "end_turn" }, usage: { output_tokens: 7 } });
  ev("message_stop", {}); res.end();
}).listen(0, "127.0.0.1");
await new Promise((r) => server.on("listening", r));

function chat(mode, resume) {
  const env = { ...process.env, HOME: home, LIZARD_BOT_STATE: state, LIZARD_BOT_MODEL_NAME: "Test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_AUTH_TOKEN: "s3cret" };
  delete env.CLAUDE_CONFIG_DIR;
  const p = spawn(HOST, ["pi", "-p", "--permission-mode", mode, "--model", "own-test", "--append-system-prompt", "BRIEFING", ...(resume ? ["--resume", resume] : [])], { cwd: work, env });
  const seen = []; let rest = "", err = "", code = null, wake = () => {};
  p.stdout.on("data", (d) => { rest += d; const l = rest.split("\n"); rest = l.pop(); for (const x of l) seen.push(JSON.parse(x)); wake(); });
  p.stderr.on("data", (d) => { err += d; });
  p.on("exit", (c) => { code = c ?? -1; wake(); });
  const c = { p, seen, err: () => err, code: () => code, at: 0,
    put: (o) => p.stdin.write(JSON.stringify(o) + "\n"),
    say: (text) => c.put({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }),
    control: (request) => c.put({ type: "control_request", request_id: "r" + Math.random(), request }),
    async until(test, ms = 60000) {
      const end = Date.now() + ms;
      for (;;) {
        for (; c.at < seen.length;) { const l = seen[c.at++]; if (test(l)) return l; }
        if (code !== null || Date.now() > end) throw Error(`no such line (exit ${code}) ${err}\n` + seen.slice(-6).map((x) => JSON.stringify(x).slice(0, 300)).join("\n"));
        await new Promise((r) => { wake = r; setTimeout(r, 200); });
      }
    },
    result: () => c.until((l) => l.type === "result"),
    ask: () => c.until((l) => l.type === "control_request"),
    answer: (ask, response) => c.put({ type: "control_response", response: { subtype: "success", request_id: ask.request_id, response } }),
    async close() { p.stdin.end(); while (code === null) await new Promise((r) => setTimeout(r, 50)); } };
  c.control({ subtype: "mcp_set_servers", servers: {} });
  return c;
}
const need = (ok, what) => { if (!ok) throw Error(what); };
const file = (sid) => readFileSync(join(home, ".claude/projects", work.replace(/[^A-Za-z0-9]/g, "-"), sid + ".jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
let failed = 0;
const step = async (name, fn) => { try { await fn(); console.log("ok  ", name); } catch (e) { failed++; console.log("FAIL", name, "\n    ", e.message); } };

let c = chat("default"), sid;
await step("it answers, streamed, with the user's instructions and only its own key", async () => {
  c.say("hello there");
  const init = await c.until((l) => l.subtype === "init"); sid = init.session_id;
  need(!init.slash_commands, "init names commands");
  await c.until((l) => l.event?.delta?.type === "text_delta");
  const r = await c.result();
  need(r.result === "You said: hello there" && !r.is_error, JSON.stringify(r));
  need(r.modelUsage["own-test"].contextWindow === 131072, "no context window");
  const { q, auth } = asked[0], prompt = JSON.stringify(q.system);
  need(auth === "Bearer s3cret" && prompt.includes("HERON") && prompt.includes("BRIEFING"), "prompt or key");
  console.log("     system", prompt.length, "chars, tools", q.tools.map((t) => t.name).join(" "), JSON.stringify(q.tools).length, "chars;", JSON.stringify(q.output_config), JSON.stringify(q.thinking));
});
await step("a change asks first; yes runs it, no does not", async () => {
  c.say('call write {"path":"a.txt","content":"one"}');
  let ask = await c.ask();
  need(ask.request.tool_name === "Write" && ask.request.input.file_path === join(work, "a.txt") && !existsSync(join(work, "a.txt")), JSON.stringify(ask));
  c.answer(ask, { behavior: "allow", updatedInput: ask.request.input });
  await c.result();
  need(readFileSync(join(work, "a.txt"), "utf8") === "one", "not written");
  c.say('call bash {"command":"rm a.txt"}');
  ask = await c.ask();
  c.answer(ask, { behavior: "deny", message: "Leave it." });
  need((await c.result()).result.includes("Leave it."), "the model did not hear why");
  need(existsSync(join(work, "a.txt")), "deleted");
});
await step("reads and looks do not ask; an edit shows as a diff", async () => {
  const from = c.seen.length;
  c.say('call bash {"command":"ls | head -3"}'); need((await c.result()).result.includes("a.txt"), "ls");
  c.say('call read {"path":"a.txt"}'); need((await c.result()).result.includes("one"), "read");
  need(!c.seen.slice(from).some((l) => l.type === "control_request"), "it asked");
  c.control({ subtype: "set_permission_mode", mode: "acceptEdits" });
  c.say('call edit {"path":"a.txt","edits":[{"oldText":"one","newText":"two"}]}'); await c.result();
  need(!c.seen.slice(from).some((l) => l.type === "control_request"), "it asked for an edit");
  const edit = c.seen.flatMap((l) => l.message?.content || []).find((b) => b.name === "Edit");
  need(edit.input.old_string === "one" && edit.input.new_string === "two" && readFileSync(join(work, "a.txt"), "utf8") === "two", "edit");
});
await step("a stop ends the request and the chat goes on", async () => {
  c.say("hang"); while (!hang) await new Promise((r) => setTimeout(r, 30));
  c.control({ subtype: "interrupt" });
  need((await c.result()).subtype === "error_during_execution", "result");
  c.say('call bash {"command":"rm a.txt"}'); await c.ask();
  c.control({ subtype: "interrupt" });
  await c.until((l) => l.type === "control_cancel_request"); await c.result();
  need(existsSync(join(work, "a.txt")), "deleted");
  c.say("still here"); need((await c.result()).result === "You said: still here", "after");
});
await step("another process goes on with the conversation", async () => {
  await c.close(); need(c.code() === 0, "exit " + c.code() + c.err());
  need(!readdirSync(join(state, "pi-run")).length, "its folder stayed");
  c = chat("bypassPermissions", sid);
  c.say('call bash {"command":"rm a.txt && echo gone"}');
  need((await c.result()).result.includes("gone") && !existsSync(join(work, "a.txt")), "bypass");
  const told = JSON.stringify(asked.at(-1).q.messages);
  need(told.includes("hello there") && told.includes("Leave it.") && told.includes("still here"), "forgot: " + told.slice(0, 500));
  let parent = null;
  for (const l of file(sid)) { need(l.parentUuid === parent, "chain"); parent = l.uuid; }
});
await step("a compaction leaves a summary Claude Code reads too", async () => {
  for (let i = 0; i < 3; i++) { c.say("long " + i + " " + "word ".repeat(9000)); await c.result(); }
  c.say("/compact");
  await c.until((l) => l.status === "compacting");
  const r = await c.result(); need(!r.is_error, JSON.stringify(r));
  const lines = file(sid), cut = lines.findIndex((l) => l.subtype === "compact_boundary");
  need(cut > 0 && lines[cut + 1].isCompactSummary && lines[cut].piKeptFrom && lines[cut].parentUuid === null, JSON.stringify(lines[cut]));
  await c.close();
  c = chat("default", sid);
  c.say("after it"); await c.result();
  const told = JSON.stringify(asked.at(-1).q.messages);
  need(told.includes("SUMMARY of it") && told.includes("long 2") && !told.includes("hello there"), "context: " + told.slice(0, 400));
});
await step("an unknown conversation and a dead server say so", async () => {
  await c.close();
  const lost = chat("default", "00000000-0000-4000-8000-000000000000");
  await lost.until(() => false).catch(() => {});
  need(lost.err().includes("No conversation found with session ID"), lost.err());
  c = chat("default"); server.closeAllConnections(); server.close();
  c.say("anyone?"); const r = await c.result();
  need(r.is_error && r.result, JSON.stringify(r)); console.log("     it said:", r.result);
  await c.close();
});
process.exit(failed ? 1 : 0);

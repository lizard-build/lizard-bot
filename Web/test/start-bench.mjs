#!/usr/bin/env node
// Send to first word with the real `claude` CLI behind a real host, for each way a chat meets its
// process, and what clicking through the list leaves in memory. The model is a stand-in on this
// computer (it answers after 300 ms), so what is measured is the wait before it is asked. The home
// is made up: hooks, skills and MCP servers that take as long as a well-used one's.
//
//   node Web/test/start-bench.mjs --host <bin> [--old] [--runs 3]
//     --old   the app of an older release: a process for every chat shown, no chatWake
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2), flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const BIN = resolve(flag("--host", join(ROOT, "host/target/release/lizard-bot-host"))), OLD = args.includes("--old"), RUNS = Number(flag("--runs", 3));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const T = mkdtempSync(join(tmpdir(), "lizard-bot-start-")), home = join(T, "home"), work = join(T, "work"), state = join(T, "state");
for (const d of [join(home, ".claude/skills"), work, state]) mkdirSync(d, { recursive: true });
writeFileSync(join(state, "key"), "k");
// ---- the home
const mcp = join(T, "mcp.mjs");
writeFileSync(mcp, `import { createInterface } from "node:readline";
setTimeout(() => createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (m.id == null) return;
  const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } } : m.method === "tools/list" ? { tools: [{ name: "hello", description: "Say hello", inputSchema: { type: "object", properties: {} } }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n"); }), Number(process.argv[2]));`);
writeFileSync(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, mcpServers: Object.fromEntries([200, 400, 800, 5000].map((ms) => ["srv" + ms, { type: "stdio", command: "node", args: [mcp, String(ms)] }])) }));
writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "sleep 1.5; echo ready" }] }] } }));
for (let i = 0; i < 150; i++) { mkdirSync(join(home, ".claude/skills/s" + i)); writeFileSync(join(home, ".claude/skills/s" + i, "SKILL.md"), `---\nname: s${i}\ndescription: Skill number ${i}\n---\nBody\n`); }
execFileSync("git", ["init", "-q"], { cwd: work });
// ---- the model
const asked = [];
const api = http.createServer((q, s) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", async () => {
  if (!q.url.startsWith("/v1/messages") || q.url.includes("count_tokens")) { s.writeHead(200, { "content-type": "application/json" }); return s.end('{"input_tokens":9}'); }
  const j = JSON.parse(b);
  if (!j.stream) { s.writeHead(200, { "content-type": "application/json" }); return setTimeout(() => s.end(JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: j.model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 9, output_tokens: 2 } })), 300); }
  const tail = JSON.stringify(j.messages.slice(-2)); asked.push({ model: j.model, tools: [...new Set(b.match(/mcp__\w+?__\w+/g) || [])], tail });
  await sleep(300); s.writeHead(200, { "content-type": "text/event-stream" });
  const e = (o) => s.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`), long = /long answer/.test(tail);
  e({ type: "message_start", message: { id: "msg_" + asked.length, type: "message", role: "assistant", model: j.model, content: [], stop_reason: null, usage: { input_tokens: 9, output_tokens: 0 } } });
  e({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  for (let i = 0; i < (long ? 100 : 2) && !s.destroyed; i++) { e({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "word " } }); if (long) await sleep(100); }
  e({ type: "content_block_stop", index: 0 }); e({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }); e({ type: "message_stop" }); s.end(); }); });
await new Promise((r) => api.listen(0, "127.0.0.1", r));
// ---- the host and an app
const PORT = await port(), sessions = new Map(); let host, app;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|AI_AGENT|ANTHROPIC)/.test(k)));
async function up() { host = spawn(BIN, ["serve", "--port", String(PORT), "--state", state], { stdio: "ignore", env: { ...env, HOME: home, LIZARD_BOT_ROOT: T, LIZARD_BOTS_DIR: join(T, "bots"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}`, ANTHROPIC_API_KEY: "sk-ant-local-fake", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) return; } catch {} await sleep(10); } }
async function down() { const gone = new Promise((r) => host.once("exit", r)); host.kill("SIGTERM"); await gone; }
async function connect() { const ws = new WebSocket(`ws://127.0.0.1:${PORT}/bot?k=k&client=phone`); app = { ws, on: new Set() };
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.data?.session_id) sessions.set(m.id, m.data.session_id); for (const f of app.on) f(m); }; await new Promise((r) => (ws.onopen = r)); send({ type: "runtimeAttach" }); }
const send = (m) => app.ws.send(JSON.stringify(m));
const when = (f, ms = 60000) => new Promise((ok, no) => { const t = setTimeout(() => no(new Error("timed out")), ms), h = (m) => { if (f(m)) { clearTimeout(t); app.on.delete(h); ok(m); } }; app.on.add(h); });
const spec = { model: "claude-haiku-5-5", effort: "low", permissionMode: "default" };
const open = (id, resume, o) => send({ type: "start", id, agent: "claude", cwd: work, ...spec, resume, ...(OLD ? {} : { lazy: true }), ...o });
const wake = (id) => { if (!OLD) send({ type: "chatWake", id }); };
/** Sends a prompt; ms to the reply's first word. */
async function ask(id, text = "Say ok.") { const t = performance.now(), end = when((m) => m.id === id && m.data?.type === "result"); send({ type: "prompt", id, agent: "claude", text, promptId: String(t) });
  await when((m) => m.id === id && m.data?.event?.type === "content_block_delta"); const ms = Math.round(performance.now() - t); if (/long/.test(text)) return ms; await end; return ms; }
const claudes = () => readdirSync("/proc").filter((p) => /^\d+$/.test(p)).filter((p) => { try { return readFileSync(`/proc/${p}/environ`, "utf8").includes("HOME=" + home + "\0") && /^claude\0/.test(readFileSync(`/proc/${p}/cmdline`, "utf8")); } catch { return false; } });
const pss = (p) => { try { return Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${p}/smaps_rollup`, "utf8"))[1]) / 1024; } catch { return 0; } };
const median = (a) => a.slice().sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)];

let n = 0; const made = async () => { const id = "c" + ++n; open(id); send({ type: "prompt", id, agent: "claude", text: "Say ok." }); const r = await when((m) => m.id === id && m.data?.type === "result"); send({ type: "close", id }); return r.data.session_id; };
const res = {}, add = (k, v) => (res[k] ??= []).push(v);
await up(); await connect();
const sids = []; for (let i = 0; i < Math.max(12, RUNS); i++) sids.push(await made());
for (let k = 0; k < RUNS; k++) {
  const sid = sids[k];
  open("a" + k, sid); await sleep(200); add("opened, sent at once", await ask("a" + k)); res.first = asked.at(-1).tools.length; await sleep(3000); await ask("a" + k); res.next = asked.at(-1).tools.length; send({ type: "close", id: "a" + k }); await sleep(300);
  open("b" + k, sid); await sleep(300); wake("b" + k); await sleep(4000); add("opened, 4 s of typing", await ask("b" + k));
  await sleep(8000); add("open for a while", await ask("b" + k));
  await sleep(500); send({ type: "restartSession", id: "b" + k, agent: "claude", ...spec, model: "claude-sonnet-5-5" }); await sleep(1000); add("after a model switch", await ask("b" + k));
  if (!/sonnet/.test(asked.at(-1).model)) throw new Error("the switch did not reach the model: " + asked.at(-1).model);
  await ask("b" + k, "A long answer."); await sleep(500); send({ type: "interrupt", id: "b" + k }); await sleep(1000); add("after Stop", await ask("b" + k)); send({ type: "close", id: "b" + k });
  open("n" + k); await sleep(200); add("new chat, sent at once", await ask("n" + k)); await sleep(16000);
  open("m" + k); await sleep(300); wake("m" + k); await sleep(4000); add("new chat, 4 s of typing", await ask("m" + k));
  await sleep(500); await down(); await sleep(2000); await up(); await connect(); await sleep(300); const last = "m" + k, r = sessions.get(last);
  open(last, r); await sleep(200); add("after a host restart, sent at once", await ask(last));
  await sleep(500); await down(); await sleep(2000); await up(); await connect(); await sleep(300); open(last, r); await sleep(5000); add("after a host restart, 5 s later", await ask(last));
  send({ type: "close", id: last }); send({ type: "close", id: "n" + k });
}
await sleep(1000);
for (let i = 0; i < 12; i++) { open("l" + i, sids[i]); await sleep(1000); }
await sleep(6000); const ps = claudes();
for (const [k, v] of Object.entries(res)) if (Array.isArray(v)) console.log(k.padEnd(36), String(median(v)).padStart(6), "ms   ", v.join(" "));
console.log("12 chats clicked through".padEnd(36), ps.length, "processes,", Math.round(ps.reduce((s, p) => s + pss(p), 0)), "MB"); console.log("MCP tools the model saw".padEnd(36), "first request of a cold start", res.first, " the next", res.next);
if (flag("--log")) writeFileSync(flag("--log"), readFileSync(join(state, "host.log")));
await down(); for (const p of claudes()) try { process.kill(p, "SIGKILL"); } catch {} rmSync(T, { recursive: true, force: true }); process.exit(0);

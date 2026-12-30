#!/usr/bin/env node
// A new version of an agent's CLI, the way a sandbox gets it (host/src/agents.rs): the real host, an
// older version in its home, a turn under way on it, and a list that names the new one. The host
// brings the new one in, the turn ends on the old one, and the new one must then do all the panel
// asks of it: the model list, the model and effort that reach the API, a reply, the context figures,
// a command, plan mode, the chat the old version began. The APIs are stand-ins: no model runs and no
// account is needed. Lizard CLI comes the same way, but runs no chats: see cli().
//
//   node Web/test/agents.mjs <claude|codex|grok|gemini|pi|lizard> <version> [--from <older>] [--host <bin>]
//                            [--pi <package files of that Pi, from scripts/agents.mjs>]
//                            [--result <file for {agent, version, ok, why}>]
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2), flag = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1]; };
const BIN = resolve(flag("--host") || join(ROOT, "host/target/debug/lizard-bot-host")), older = flag("--from"), piFiles = flag("--pi"), result = flag("--result");
const [agent, version] = args;
const NPM = { codex: "@openai/codex", grok: "@xai-official/grok", gemini: "@google/gemini-cli", lizard: "@lizard-build/cli" };
if (!["claude", "pi", ...Object.keys(NPM)].includes(agent) || !/^\d+\.\d+\.\d+$/.test(version || "")) throw new Error("usage: agents.mjs <agent> <version>");
// The host brings a missing Codex by itself, and Pi's older version is the host's own. With no older
// version of the others, the one under test is there from the start.
const from = older || (["codex", "pi"].includes(agent) ? undefined : version);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const note = (ok, why) => { if (result) writeFileSync(result, JSON.stringify({ agent, version, ok, why })); };
let checks = 0;
const check = (ok, what, seen) => { if (!ok) throw Object.assign(new Error("not true: " + what), { seen }); checks++; console.log("  ok  " + what); };

// Not in /tmp: Codex makes no helpers for a home there. It takes up to 1.5 GB for its minutes.
const T = mkdtempSync(join(process.env.AGENTS_TEST_DIR || "/var/tmp", "lizard-bot-agent-")), at = (...p) => join(T, ...p);
for (const d of ["home/.claude", "home/.codex", "home/.grok", "home/.gemini", "work", "state", "tmp", "list"]) mkdirSync(at(d), { recursive: true });
const HOME = at("home"), W = at("work"), local = at("home/.local/bin", agent);
// The machine's own agents stay out: only what this home has counts.
const PATH = [at("home/.local/bin"), dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":");
const plain = { PATH, HOME, TMPDIR: at("tmp"), LANG: "C.UTF-8" };

// ---- the stand-in for every API ---------------------------------------------------------------
// "run[…]" in a prompt has the agent run that command, "write[…]" write that file with its own tool
// for files; "hold" waits until `free` is called.

const asked = [];
let free; const held = new Promise((r) => { free = r; });
const USED = 41000, CACHED = 30000;
const read = {
  messages(q) {
    const since = q.messages.slice(q.messages.findLastIndex((m) => m.role === "assistant") + 1);
    const blocks = since.flatMap((m) => [m.content].flat()).map((b) => typeof b === "string" ? { type: "text", text: b } : b);
    return { model: q.model, effort: q.output_config?.effort, main: (q.tools || []).some((t) => /^bash$/i.test(t.name)), after: blocks.some((b) => b.type === "tool_result"),
      text: blocks.filter((b) => b.type === "text").map((b) => b.text).join(" "), tools: q.tools || [] };
  },
  responses(q) {
    // What came since the last reply. Grok puts notes of its own after the prompt.
    const items = q.input || [], since = items.slice(items.findLastIndex((i) => i.role === "assistant") + 1);
    const tools = [...(q.tools || []), ...items.filter((i) => i.type === "additional_tools").flatMap((i) => i.tools)].flatMap((t) => t.tools ? t.tools.map((x) => ({ ...x, ns: t.name })) : [t]);
    return { model: q.model, effort: q.reasoning?.effort, main: tools.length > 2, after: since.some((i) => /_output$/.test(i.type || "")), text: since.filter((i) => i.role === "user").map((i) => JSON.stringify(i.content)).join(" "), tools };
  },
  gemini(q) {
    const c = q.contents || [], last = c.findLastIndex((x) => x.role === "user" && x.parts.some((p) => p.text)), tools = (q.tools || []).flatMap((t) => t.functionDeclarations || []);
    return { main: tools.length > 2, after: c.slice(last).some((x) => x.parts.some((p) => p.functionResponse)), text: JSON.stringify(c[last]?.parts || ""), tools };
  },
};
const SHELL = /^(bash|exec_command|shell|shell_command|run_shell_command|run_terminal_(cmd|command))$/i, WRITE = /^(write|write_file)$/i;
/** The call the prompt has it make: [tool, arguments]. Codex writes files with commands. */
function wanted({ text, tools }) {
  const [, what, arg] = /(run|write)\[(.*?)\]/.exec(text) || [];
  if (!what) return null;
  const file = what === "write" && tools.find((t) => WRITE.test(t.name)), cmd = what === "write" ? `echo x > ${arg}` : arg;
  if (file) return [file, { [agent === "pi" ? "path" : "file_path"]: join(W, arg), content: "x" }];
  const tool = tools.find((t) => SHELL.test(t.name));
  return tool ? [tool, tool.name === "exec_command" ? { cmd } : tool.name === "shell" ? { command: ["bash", "-lc", cmd] } : { command: cmd, description: "test" }] : null;
}
const GROK = ["grok-4.7", "grok-4.6"].map((id) => ({ id, model: id, object: "model", owned_by: "xai", model_family: "xai", name: id, description: id, api_backend: "responses", auth_scheme: "bearer", extra_headers: {},
  context_window: 256000, auto_compact_threshold_percent: 80, system_prompt_label: id, agent_type: "grok-build-plan", hidden: false, supported_in_api: true, reasoning_effort: "high", supports_reasoning_effort: true,
  reasoning_efforts: ["high", "medium", "low"].map((v) => ({ id: v, value: v, label: v, description: v, default: v === "high" })) }));
const server = createServer(async (req, res) => {
  let body = ""; for await (const c of req) body += c;
  const json = (o, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  const url = req.url.split("?")[0], google = /models\/([^:/]+):(\w+)$/.exec(url), base = `http://127.0.0.1:${server.address().port}`;
  if (/\/models$/.test(url) && agent === "grok") { const data = GROK.map((m) => ({ ...m, base_url: base + "/v1" })); return json({ object: "list", data, models: data }); }
  if (/count_tokens$/.test(url)) return json({ input_tokens: 5 });
  if (google?.[2] === "countTokens") return json({ totalTokens: 100 });
  const kind = /\/messages$/.test(url) ? "messages" : /\/responses$/.test(url) ? "responses" : google ? "gemini" : null;
  if (!kind) return json({}, 404);
  const q = JSON.parse(body), a = read[kind](q); if (google) a.model = google[1];
  asked.push({ ...a, tools: a.tools.map((t) => t.name), by: req.headers["user-agent"] || "", all: body });
  if (a.main && !a.after && /\bhold\b/.test(a.text)) await held;
  const [tool, call] = a.main && !a.after && wanted(a) || [], n = asked.length, say = "ok";
  if (kind === "gemini") {
    const part = q.generationConfig?.responseMimeType === "application/json" ? { text: '{"reasoning":"x","model_choice":"flash","complexity_score":10,"complexity_reasoning":"x","next_speaker":"user"}' }
      : call ? { functionCall: { name: tool.name, args: call } } : { text: say };
    const out = { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }], modelVersion: a.model, usageMetadata: { promptTokenCount: USED, candidatesTokenCount: 9, totalTokenCount: USED + 9, cachedContentTokenCount: CACHED } };
    if (google[2] === "generateContent") return json(out);
    res.writeHead(200, { "content-type": "text/event-stream" }); return res.end(`data: ${JSON.stringify(out)}\n\n`);
  }
  if (kind === "messages") {
    const content = call ? { type: "tool_use", id: "toolu_" + n, name: tool.name, input: call } : { type: "text", text: say }, stop_reason = call ? "tool_use" : "end_turn";
    const usage = { input_tokens: USED - CACHED, cache_read_input_tokens: CACHED, cache_creation_input_tokens: 0, output_tokens: 7 }, message = { id: "m" + n, type: "message", role: "assistant", model: a.model, content: [], usage };
    if (!q.stream) return json({ ...message, content: [content], stop_reason });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
    ev("message_start", { message });
    ev("content_block_start", { index: 0, content_block: call ? { ...content, input: {} } : { type: "text", text: "" } });
    ev("content_block_delta", { index: 0, delta: call ? { type: "input_json_delta", partial_json: JSON.stringify(call) } : { type: "text_delta", text: say } });
    ev("content_block_stop", { index: 0 }); ev("message_delta", { delta: { stop_reason }, usage: { output_tokens: 7 } }); ev("message_stop", {}); return res.end();
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ev = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: 0, ...o })}\n\n`);
  const response = { id: "r" + n, object: "response", created_at: 1, model: a.model, status: "in_progress", output: [] };
  const item = call ? { type: "function_call", id: "fc" + n, call_id: "c" + n, name: tool.name, ...(tool.ns ? { namespace: tool.ns } : {}), arguments: JSON.stringify(call), status: "completed" }
    : { type: "message", role: "assistant", id: "m" + n, status: "completed", content: [{ type: "output_text", text: say, annotations: [] }] };
  const place = { item_id: item.id, output_index: 0 };
  ev("response.created", { response });
  ev("response.output_item.added", { output_index: 0, item: call ? { ...item, arguments: "" } : { ...item, content: [] } });
  if (call) { ev("response.function_call_arguments.delta", { ...place, delta: item.arguments }); ev("response.function_call_arguments.done", { ...place, arguments: item.arguments }); }
  else { ev("response.content_part.added", { ...place, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }); ev("response.output_text.delta", { ...place, content_index: 0, delta: say }); }
  ev("response.output_item.done", { output_index: 0, item });
  ev("response.completed", { response: { ...response, status: "completed", output: [item], usage: { input_tokens: USED, input_tokens_details: { cached_tokens: CACHED }, output_tokens: 9, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: USED + 9 } } });
  res.end();
}).listen(0, "127.0.0.1");
await new Promise((r) => server.on("listening", r));
const API = `http://127.0.0.1:${server.address().port}`;

// ---- the sandbox: an older version, sign-ins that are none ------------------------------------

const env = { claude: { ANTHROPIC_BASE_URL: API, ANTHROPIC_API_KEY: "sk-test", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }, pi: { PI_OFFLINE: "1" }, codex: { STANDIN_KEY: "x" },
  grok: { GROK_CLI_CHAT_PROXY_BASE_URL: API + "/v1", GROK_TELEMETRY_ENABLED: "0" }, gemini: { GEMINI_API_KEY: "test", GOOGLE_GEMINI_BASE_URL: API } }[agent];
writeFileSync(at("home/.claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
if (from) {
  console.log(`${agent} ${from}, as the setup leaves it`);
  const sh = (cmd) => execFileSync("bash", ["-c", cmd], { cwd: HOME, env: plain, stdio: ["ignore", "ignore", "inherit"] });
  if (agent === "claude") sh(`set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash -s ${from}`);
  if (NPM[agent]) sh(`npm install -g --no-audit --no-fund --prefix "$HOME/.local" ${NPM[agent]}@${from}`);
}
if (agent === "pi") { // the host's own version, which a first chat brings
  const p = spawn(BIN, ["pi", "-p", "--permission-mode", "plan", "--model", "own-test"], { cwd: W, stdio: ["pipe", "pipe", "ignore"], env: { ...plain, ...env, LIZARD_BOT_STATE: at("state"), LIZARD_BOT_MODEL_NAME: "Test", ANTHROPIC_BASE_URL: API, ANTHROPIC_AUTH_TOKEN: "k" } });
  p.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } }) + "\n");
  await new Promise((r) => { let out = ""; p.stdout.on("data", (d) => { out += d; if (/"type":"result"/.test(out)) r(); }); p.on("exit", r); });
  p.kill();
}
// Codex takes another server only with a model list of its own: the one it ships, with the plain
// command tool in place of the one that runs code.
function codexHome() {
  const { models } = JSON.parse(execFileSync(local, ["debug", "models", "--bundled"], { cwd: HOME, env: plain, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 28 }));
  writeFileSync(at("home/.codex/models.json"), JSON.stringify({ models: models.map(({ tool_mode, ...m }) => m) }));
  writeFileSync(at("home/.codex/config.toml"), `model_provider = "standin"\nmodel_catalog_json = "${at("home/.codex/models.json")}"\n[model_providers.standin]\nname = "standin"\nbase_url = "${API}/v1"\nwire_api = "responses"\nenv_key = "STANDIN_KEY"\n`);
  return models.find((m) => m.visibility === "list").slug;
}
if (agent === "grok") { // a token nobody signed
  const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url"), id = "00000000-0000-4000-8000-000000000001", client = "b1a00492-073a-47ea-816f-4c329264a828", iss = "https://auth.x.ai";
  writeFileSync(at("home/.grok/auth.json"), JSON.stringify({ [`${iss}::${client}`]: { key: `${b({ alg: "none", typ: "JWT" })}.${b({ sub: id, exp: 4102444800, iat: 1700000000, iss })}.x`, auth_mode: "oidc", create_time: "2026-01-01T00:00:00Z", user_id: id,
    email: "test@example.com", first_name: "Test", principal_type: "User", principal_id: id, team_id: id, team_zero_data_retention: false, coding_data_retention_opt_out: true, refresh_token: "none", expires_at: "2099-01-01T00:00:00Z", oidc_issuer: iss, oidc_client_id: client } }));
}
// From a newer one: that one was taken back.
writeFileSync(at("list/agents.json"), JSON.stringify({ [agent]: { version, not: from && from.localeCompare(version, "en", { numeric: true }) > 0 ? [from] : [] } }));
if (piFiles) copyFileSync(piFiles, at("list", `pi-${version}.json`));
writeFileSync(at("state/key"), "k");

// ---- the host and the panel's side of it ------------------------------------------------------

const port = await new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
let first = agent === "codex" && from ? codexHome() : { claude: "sonnet", grok: GROK[0].id, gemini: "gemini-3.8-flash" }[agent];
const host = spawn(BIN, ["serve", "--port", String(port), "--state", at("state")], { cwd: W, stdio: ["ignore", "ignore", process.env.VERBOSE ? "inherit" : "ignore"],
  env: { ...plain, ...env, LIZARD_BOT_ROOT: T, LIZARD_BOTS_DIR: at("bots"), IS_SANDBOX: "1", LIZARD_BOT_AGENTS: at("list/agents.json") } });
const seen = [];
let ws, mark = 0;
const put = (o) => ws.send(JSON.stringify(o));
async function until(test, what, secs = 60) {
  for (const end = Date.now() + secs * 1000; Date.now() < end; await sleep(20)) for (; mark < seen.length;) { const f = seen[mark++]; if (test(f)) return f; }
  throw new Error(`${what} never came`);
}
const face = agent === "pi" ? "claude" : agent, BYPASS = agent === "codex" ? "full-access" : "bypassPermissions", PLAN = agent === "codex" ? "read-only" : "plan";
// The panel says /workspace, which is LIZARD_BOT_ROOT here.
const chat = (id, o) => put({ type: "start", id, agent: face, cwd: "/workspace/work", model: first, effort: agent === "gemini" ? undefined : "low", permissionMode: BYPASS, ...o });
const say = (id, text) => put({ type: "prompt", id, agent: face, text, promptId: id + text });
async function reply(id, what, secs = 90) {
  const f = await until((f) => f.id === id && (f.type === "error" || (f.type === "event" && f.data?.type === "result")), what, secs), why = f.type === "error" ? f.message : f.data.is_error && String(f.data.result);
  if (why) throw new Error(`${what}: ${why}`);
  return f.data;
}
/** A turn: its last frame and what reached the API. */
async function turn(id, text) { const start = mark = seen.length, n = asked.length; say(id, text); const end = await reply(id, `the reply to "${text}"`); await sleep(100); return { end, frames: seen.slice(start).filter((f) => f.id === id), got: asked.slice(n).filter((a) => a.main) }; }
const log = () => { try { return readFileSync(at("state/host.log"), "utf8"); } catch { return ""; } };
/** The host has it in; Pi's may be the one the host brings anyway. */
const arrived = () => from === version || log().includes(` -> ${version}`) || (agent === "pi" && existsSync(at("state/pi", version)) && !existsSync(at("state/pi/current")));

async function brought() {
  for (let i = 0; i < 6000 && !arrived(); i++) {
    const no = /agents: .*(did not go in|waits).*/.exec(log());
    if (no) throw new Error(no[0]);
    await sleep(100);
  }
  check(arrived(), `the host brought ${version} in`);
}

/** Lizard CLI, which agents build with: the one that runs is the new one, it has the guide and the
 *  commands that the host tells agents of, and `lizard upgrade`, which is npm, can still replace it. */
async function cli() {
  await brought();
  const run = (...a) => { try { return execFileSync(local, a, { cwd: W, env: plain, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 }); } catch (e) { return e.stdout || ""; } };
  const read = (...a) => { try { return JSON.parse(run(...a, "--json")); } catch { return {}; } };
  check(run("--version").trim() === version, "it is the one that runs");
  check(read("skills", "get", "core").content?.length > 1000, "its guide for agents loads");
  // A command in the hint, and the flags from there to the next one.
  const hint = readFileSync(join(ROOT, "host/src/hints/lizard-work.txt"), "utf8");
  const told = [...hint.split("\n").flatMap((line) => line.split("`lizard ").slice(1)), ...[...hint.matchAll(/ (schedule-[a-z]+) /g)].map((m) => "sandbox " + m[1])];
  for (const text of told) {
    const words = text.split("`")[0].split(" "), end = words.findIndex((w) => !/^[a-z][a-z-]*$/.test(w)), name = end < 0 ? words : words.slice(0, end);
    const { command, globalOptions = [] } = read(...name, "--help");
    check(command && name.includes(command.name), `it has "lizard ${name.join(" ")}"`, command?.name);
    const has = [...command.options, ...globalOptions].flatMap((o) => [o.long, o.short]), flags = [...new Set(text.match(/(?<![\w-])--?[a-z][a-z-]*/g))], lacks = flags.filter((f) => !has.includes(f));
    if (flags.length) check(!lacks.length, `  with ${flags.join(" ")}`, lacks);
  }
  execFileSync("npm", ["install", "-g", "--no-audit", "--no-fund", "--prefix", at("home/.local"), `${NPM.lizard}@${from}`], { cwd: HOME, env: plain, stdio: ["ignore", "ignore", "inherit"] });
  check(run("--version").trim() === from, "npm can put another in its place");
}

async function chats() {
  for (let i = 0; ; i++) { ws = new WebSocket(`ws://127.0.0.1:${port}/bot?k=k`); if (await new Promise((r) => { ws.onopen = () => r(true); ws.onerror = () => r(false); })) break; if (i > 200) throw new Error("the host did not start"); await sleep(50); }
  ws.onmessage = (e) => seen.push(JSON.parse(e.data));
  put({ type: "hello" });
  if (agent === "pi") {
    put({ type: "ownModelSave", row: { provider: "url", label: "Mine", baseUrl: API, apiKey: "k", name: "my-model", context: 65536, agents: ["pi"] } });
    first = (await until((f) => f.type === "ownModels" && f.models.length, "the user's own model")).models[0].id;
  }

  let sid;
  if (from || agent === "pi") {
    chat("before"); say("before", "hold please");
    for (let i = 0; i < 3600 && !asked.some((a) => a.main && /hold/.test(a.text)); i++) await sleep(50);
    const old = asked.find((a) => a.main && /hold/.test(a.text));
    check(old, "a turn runs on the old version", seen.slice(-3));
    if (from && agent !== "pi") check(old.by.includes(from), "it is the old one that asks the API", old.by);
  }
  await brought();
  if (from || agent === "pi") { free(); sid = (await reply("before", "the end of the turn on the old version")).session_id; check(sid, "the turn that ran meanwhile ended well"); }
  // Codex's one server for all chats is replaced once it had nothing to do for a few seconds.
  if (agent === "codex") { first = codexHome(); await sleep(from ? 8000 : 0); }

  mark = seen.length; put({ type: "refreshModels", agent: face });
  let models;
  if (agent === "pi") models = [{ id: first, efforts: ["low", "high"] }];
  else {
    const f = await until((f) => (f.type === "models" || f.type === "modelsError") && (f.agent || "claude") === face, "the model list", 90);
    check(f.type === "models" && f.models.length, "the model list loads", f.message);
    models = f.models.filter((m) => !m.hidden && m.id !== "auto");
    if (agent !== "gemini") check(models.some((m) => m.efforts?.includes("low") && m.efforts.includes("high")), "models come with their efforts", models[0]);
  }

  chat("new");
  const pick = models.filter((m) => agent === "gemini" || m.efforts?.includes("low")).slice(0, 3);
  for (const [i, m] of pick.entries()) for (const effort of agent === "gemini" ? [undefined] : i ? ["high"] : ["low", "high"]) {
    put({ type: "restartSession", id: "new", agent: face, cwd: "/workspace/work", model: m.id, effort, permissionMode: BYPASS });
    const { got, frames, end } = await turn("new", `hello ${m.id} ${effort || ""}`), a = got.at(-1) || {};
    if (agent !== "pi") check(a.by?.includes(version), "the new version asks the API", a.by);
    // Claude Code and Gemini name some models by an alias ("sonnet"), which the CLI resolves.
    const named = agent === "claude" || agent === "gemini" ? !!a.model : a.model === (agent === "pi" ? "my-model" : m.id);
    check(named && (agent === "gemini" || a.effort === effort), `${m.id}${effort ? " at " + effort : ""} reaches the API`, [a.model, a.effort]);
    const text = JSON.stringify(frames.map((f) => f.data?.message?.content || f.data?.event || "")); check(/"ok"/.test(text), "the reply comes back");
    const figures = JSON.stringify(frames.filter((f) => f.data?.type !== "user")), window = end.modelUsage && Object.values(end.modelUsage)[0]?.contextWindow || frames.findLast((f) => f.type === "contextUsage")?.window;
    check(window > 0 && [USED, USED + 9, CACHED].some((n) => figures.includes(String(n))), "the context figures come with it", window);
  }

  const m = pick[0], mode = (permissionMode) => put({ type: "restartSession", id: "new", agent: face, cwd: "/workspace/work", model: m.id, effort: agent === "gemini" ? undefined : "low", permissionMode });
  mode(BYPASS);
  const did = await turn("new", "run[echo x > made.txt]");
  check(existsSync(join(W, "made.txt")) && did.got.length > 1, "it runs a command without asking");
  mode(PLAN); await turn("new", "write[planned.txt]");
  check(!existsSync(join(W, "planned.txt")), "in plan mode it changes no file");
  mode(BYPASS); await turn("new", "write[again.txt]");
  check(existsSync(join(W, "again.txt")), "out of plan mode it does");

  if (sid) {
    chat("back", { resume: sid, model: m.id });
    const { got } = await turn("back", "and now");
    check(got.at(-1)?.all.includes("hold please"), "the chat of the old version goes on");
  }
}

try {
  await (agent === "lizard" ? cli : chats)();
  console.log(`${agent} ${version}: ${checks} checks passed`);
  note(true);
} catch (e) {
  console.log(`FAILED ${agent} ${version}: ${e.message}`);
  if (e.seen !== undefined) console.log("  got: " + JSON.stringify(e.seen)?.slice(0, 600));
  for (const a of asked.slice(-4)) console.log("  asked: " + JSON.stringify({ ...a, all: undefined, text: a.text.slice(-200), tools: a.tools.length }));
  for (const f of seen.slice(-6)) console.log("  frame: " + JSON.stringify(f).slice(0, 400));
  note(false, e.message.split("\n")[0].slice(0, 300));
  process.exitCode = 1;
} finally {
  // The host, then what it started: each has this home in its environment.
  host.kill("SIGKILL");
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p) && +p !== process.pid))
    try { if (readFileSync(`/proc/${pid}/environ`, "latin1").includes(T)) process.kill(+pid, "SIGKILL"); } catch {}
  ws?.close(); server.closeAllConnections(); server.close();
  if (!process.env.KEEP) for (let i = 0; i < 5; i++) try { rmSync(T, { recursive: true, force: true }); break; } catch { await sleep(300); } else console.log(T);
}
process.exit();

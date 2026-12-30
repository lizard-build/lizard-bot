// The bots of the host (docs/bots.md), end to end: a real host, a claude that does as told.
//   node Web/test/bots.mjs [--host path] [name…]
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, lstatSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i < 0 ? null : argv.splice(i, 2)[1]; };
const HOST = resolve(opt("--host") || join(ROOT, "host/target/debug/lizard-bot-host"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flat = (v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, flat(v[k])])) : Array.isArray(v) ? v.map(flat) : v);
const same = (a, b, what) => { if (JSON.stringify(flat(a)) !== JSON.stringify(flat(b))) throw new Error(`${what}: ${JSON.stringify(a)}, not ${JSON.stringify(b)}`); };
const ok = (v, what) => { if (!v) throw new Error(what); return v; };

let port = 18900 + Math.floor(Math.random() * 500);
async function world(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "crew-bots-")), state = join(dir, "state"), home = join(dir, "home"), bots = join(dir, "bots");
  for (const d of [state, home]) mkdirSync(d);
  writeFileSync(join(state, "key"), "k".repeat(32));
  // Pi is installed once for all runs (as in pi.mjs).
  const pi = join(process.env.PI_TEST_STATE || "/tmp/lizard-bot-pi-test", "pi");
  mkdirSync(pi, { recursive: true });
  symlinkSync(pi, join(state, "pi"));
  const log = join(dir, "claude.log");
  writeFileSync(log, "");
  const w = { dir, state, bots, port: port++, frames: [], pushes: [] };
  const start = async () => {
    w.host = spawn(HOST, ["serve", "--port", String(w.port), "--state", state], { stdio: "ignore",
      env: { PATH: `${join(ROOT, "Web/test/bots-bin")}:${process.env.PATH}`, HOME: home, LIZARD_BOTS_DIR: bots, BOTS_LOG: log, LIZARD_BOT_AGENTS: "off", LIZARD_BOT_IDLE_MS: "3600000", TMPDIR: dir, ...env } });
    for (let i = 0; ; i++) { try { if ((await fetch(`http://127.0.0.1:${w.port}/health`)).ok) break; } catch {} if (i > 80) throw new Error("the host did not start"); await sleep(50); }
  };
  w.connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${w.port}/bot?k=${"k".repeat(32)}&client=mac`);
    await new Promise((r, x) => { ws.onopen = r; ws.onerror = x; });
    ws.onmessage = (e) => w.frames.push(JSON.parse(e.data));
    w.ws = ws;
    w.send = (m) => ws.send(JSON.stringify(m));
    w.send({ type: "runtimeAttach" });
    w.send({ type: "botsGet", tz: "Europe/Sofia" });
    await w.until(() => w.last("bots"), "the bots");
  };
  let req = 0;
  w.ask = async (m, type = "botDone") => { const reqId = `q${++req}`; w.send({ ...m, reqId }); return w.until(() => w.frames.find((f) => f.type === type && f.reqId === reqId), `an answer to ${m.type}`); };
  w.done = async (m) => { const a = await w.ask(m); if (!a.ok) throw new Error(`${m.type}: ${a.error}`); return a.id; };
  w.last = (type) => w.frames.findLast((f) => f.type === type);
  w.bot = (id) => w.last("bots").bots.find((b) => b.id === id || b.name === id);
  w.until = async (f, what, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = f(); if (v) return v; if (Date.now() > end) throw new Error(`no ${what} in ${ms} ms`); await sleep(25); } };
  w.prompts = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.prompt && l.prompt !== "hi"); // "hi" asks for the commands alone (commands.rs)
  w.log = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  w.make = (name, more = {}) => w.done({ type: "botSave", bot: { name, job: `${name}'s job`, ...more } });
  w.say = (id, text) => { w.send({ type: "start", id: `bot-${id}`, agent: "codex", cwd: "/wrong" }); w.send({ type: "prompt", id: `bot-${id}`, text, promptId: Math.random().toString(36) }); };
  w.stop = async () => { try { w.ws.close(); } catch {} w.host.kill("SIGKILL"); await new Promise((r) => (w.host.exitCode !== null || w.host.signalCode ? r() : w.host.once("exit", r))); };
  w.again = async () => { await w.stop(); w.frames.length = 0; await start(); await w.connect(); };
  w.edit = async (f) => { await w.stop(); const p = join(state, "bots.json"), j = JSON.parse(readFileSync(p, "utf8")); f(j); writeFileSync(p, JSON.stringify(j)); w.frames.length = 0; await start(); await w.connect(); };
  await start();
  await w.connect();
  return w;
}

const tests = {
  async "a bot has a folder, a chat of its own and its own settings"(w) {
    const id = await w.make("Scout", { model: "haiku", look: { color: "#10b981", shape: "lizard" } });
    same(w.bot(id).primary, true, "the first bot is the main one");
    w.say(id, "SAY hello");
    const b = await w.until(() => w.bot(id).last?.from === "bot" && w.bot(id), "its answer");
    same(b.last.text, "hello", "last words");
    ok(b.sid, "no conversation kept");
    const run = w.log().find((l) => l.started && l.cwd === join(w.bots, "scout"));
    ok(run && run.started.includes("haiku") && !run.started.includes("--resume"), "not in its folder, or not on its model");
    ok(readFileSync(join(w.bots, "scout/CLAUDE.md"), "utf8").includes("Scout's job"), "its job is not in what it reads");
    same(w.frames.filter((f) => f.type === "chatList").flatMap((f) => f.chats).length, 0, "chats in the list");
    // The same conversation after the host started anew.
    await w.again();
    w.say(id, "SAY again");
    await w.until(() => w.bot(id).last?.text === "again", "the second answer");
    ok(w.log().findLast((l) => l.started).started.includes(b.sid), "another conversation");
  },
  async "names, agents and limits"(w) {
    const id = await w.make("Scout");
    const no = async (bot, part) => { const a = await w.ask({ type: "botSave", bot }); ok(!a.ok && a.error.includes(part), `${JSON.stringify(bot)}: ${JSON.stringify(a)}`); };
    await no({ name: "scout" }, "already");
    await no({ name: " " }, "name");
    await no({ name: "X", agent: "gpt" }, "agent");
    await no({ name: "X", agent: "pi" }, "own models");
    await no({ id: "nope", name: "X" }, "gone");
    await w.done({ type: "botSave", bot: { id, agent: "grok", effort: "high" } });
    same([w.bot(id).agent, w.bot(id).effort, w.bot(id).name], ["grok", "high", "Scout"], "changed");
  },
  async "start fresh keeps the memory and the old conversation"(w) {
    const id = await w.make("Scout");
    w.say(id, "RUN echo '- tea' >> MEMORY.md; echo saved");
    await w.until(() => w.bot(id).last?.text === "saved", "saved");
    const old = w.bot(id).sid;
    await w.done({ type: "botFresh", botId: id });
    await w.until(() => !w.bot(id).sid, "a blank chat");
    same(w.bot(id).chats.map((c) => c.sid), [old], "past conversations");
    w.say(id, "SAY new");
    await w.until(() => w.bot(id).last?.text === "new", "new");
    ok(w.bot(id).sid !== old, "the same conversation");
    ok(readFileSync(join(w.bots, "scout/AGENTS.md"), "utf8").includes("- tea"), "the memory is gone");
  },
  async "a text the user changed is told once"(w) {
    const id = await w.make("Scout");
    w.say(id, "SAY one");
    await w.until(() => w.bot(id).last?.text === "one", "one");
    await w.done({ type: "botText", botId: id, which: "memory", text: "- likes tea" });
    w.say(id, "SAY two");
    await w.until(() => w.bot(id).last?.text === "two", "two");
    w.say(id, "SAY three");
    await w.until(() => w.bot(id).last?.text === "three", "three");
    same(w.prompts().map((p) => p.prompt.includes("changed MEMORY.md")), [false, true, false], "told");
    const d = await w.ask({ type: "botDetail", botId: id }, "botDetail");
    same([d.memory, d.job, d.usage[0].turns, d.usage[0].tokens], ["- likes tea", "Scout's job", 3, 45], "detail");
  },
  async "the bot makes a routine and it runs"(w) {
    const id = await w.make("Scout");
    w.say(id, "RUN ./bot routine add --name Morning --prompt 'SAY the news' --daily 09:00 --days mon-fri");
    const b = await w.until(() => w.bot(id).routines[0] && w.bot(id).last?.from === "bot" && w.bot(id), "a routine");
    const r = b.routines[0];
    same([r.name, r.trigger, r.tz, r.on], ["Morning", { kind: "daily", at: "09:00", days: [1, 2, 3, 4, 5] }, "Europe/Sofia", true], "routine");
    ok(b.last.text.includes("next "), `it said ${b.last.text}`);
    await w.done({ type: "routineRun", botId: id, routineId: r.id });
    const done = await w.until(() => w.bot(id).routines[0].runs[0]?.status === "ok" && w.bot(id), "a run");
    same([done.routines[0].runs[0].note, done.last.from], ["the news", "routine"], "run");
    const p = w.prompts().at(-1).prompt;
    ok(p.startsWith("<routine>{") && JSON.parse(p.split("\n")[0].slice(9)).name === "Morning" && p.trim().endsWith("</routine>"), p);
    const echo = w.frames.find((f) => f.type === "promptElsewhere" && f.text.startsWith("<routine>"));
    ok(echo, "the app did not hear of the prompt");
  },
  async "due routines run, once; late ones by their kind"(w) {
    const id = await w.make("Scout");
    const add = (routine) => w.done({ type: "routineSave", botId: id, routine });
    const every = await add({ name: "E", prompt: "SAY every", trigger: { kind: "every", minutes: 60 } });
    const daily = await add({ name: "D", prompt: "SAY daily", trigger: { kind: "daily", at: "09:00", days: [] } });
    const once = await add({ name: "O", prompt: "SAY once", trigger: { kind: "once", at: Date.now() + 3600e3 } });
    await sleep(100);
    await w.edit((j) => { for (const r of j.bots[0].routines) r.nextAt = Date.now() - (r.name === "E" ? 1000 : 13 * 3600e3); });
    const get = (rid) => w.bot(id).routines.find((r) => r.id === rid);
    await w.until(() => get(every).runs[0]?.status === "ok" && get(once).runs[0]?.status === "ok", "both runs");
    same([get(daily).runs[0].status, get(daily).on, get(once).on, get(once).nextAt ?? null], ["missed", true, false, null], "late");
    ok(get(every).nextAt > Date.now() && get(daily).nextAt > Date.now(), "no next time");
    await sleep(1500);
    same([get(every).runs.length, get(once).runs.length], [1, 1], "ran twice");
  },
  async "nothing to tell leaves no mark"(w) {
    const id = await w.make("Scout");
    const loud = await w.done({ type: "routineSave", botId: id, routine: { prompt: "SAY two mails", trigger: { kind: "webhook" } } });
    const quiet = await w.done({ type: "routineSave", botId: id, routine: { prompt: "SAY NO_REPLY", trigger: { kind: "webhook" } } });
    const state = () => w.frames.filter((f) => f.type === "chatStates").map((f) => f.chats[`bot-${id}`]).filter(Boolean).at(-1);
    await w.done({ type: "routineRun", botId: id, routineId: quiet });
    await w.until(() => w.bot(id).routines[1].runs[0]?.status === "quiet", "a quiet run");
    await sleep(100);
    same([state().unread, w.bot(id).last], [false, null], "after the quiet run");
    await w.done({ type: "routineRun", botId: id, routineId: loud });
    await w.until(() => w.bot(id).routines[0].runs[0]?.status === "ok", "a loud run");
    await w.until(() => state().unread, "an unread mark");
  },
  async "a run in a chat of its own"(w) {
    const id = await w.make("Scout");
    w.say(id, "SAY hi");
    await w.until(() => w.bot(id).last?.text === "hi", "hi");
    const r = await w.done({ type: "routineSave", botId: id, routine: { name: "Check", prompt: "SAY found it", fresh: true, trigger: { kind: "every", minutes: 30 } } });
    const runs = [];
    for (let i = 0; i < 2; i++) {
      await w.done({ type: "routineRun", botId: id, routineId: r });
      const x = await w.until(() => { const x = w.bot(id).routines[0].runs; return x.length > i && x[0].status === "ok" && x[0]; }, "a run");
      runs.push(x.sid);
    }
    ok(runs[0] && runs[1] && runs[0] !== runs[1] && !runs.includes(w.bot(id).sid), `conversations ${runs}`);
    w.say(id, "SAY ok");
    await w.until(() => w.bot(id).last?.text === "ok", "ok");
    ok(/<bot-note>[\s\S]*Check[\s\S]*found it[\s\S]*<\/bot-note>/.test(w.prompts().at(-1).prompt), "its own chat does not know");
  },
  async "a busy bot's run waits; a stopped one ends"(w) {
    const id = await w.make("Scout");
    const r = await w.done({ type: "routineSave", botId: id, routine: { prompt: "SLEEP 60000", trigger: { kind: "webhook" } } });
    w.say(id, "SLEEP 700 SAY slow");
    await w.until(() => w.prompts().length === 1, "the first prompt");
    await w.done({ type: "routineRun", botId: id, routineId: r });
    const again = await w.ask({ type: "routineRun", botId: id, routineId: r });
    ok(!again.ok && again.error.includes("runs now"), "a second run was taken");
    same(w.prompts().length, 1, "it did not wait");
    await w.until(() => w.prompts().length === 2, "the run");
    await sleep(300);
    w.send({ type: "interrupt", id: `bot-${id}` });
    const run = await w.until(() => w.bot(id).routines[0].runs[0].status === "failed" && w.bot(id).routines[0].runs[0], "the end of the run", 12000);
    same(run.note, "Stopped.", "why");
  },
  async "five failures pause a routine"(w) {
    const id = await w.make("Scout");
    const r = await w.done({ type: "routineSave", botId: id, routine: { prompt: "FAIL no sign-in", trigger: { kind: "every", minutes: 30 } } });
    for (let i = 1; i <= 5; i++) {
      await w.done({ type: "routineRun", botId: id, routineId: r });
      await w.until(() => { const x = w.bot(id).routines[0].runs; return x.length === i && x[0].status === "failed"; }, `failure ${i}`);
    }
    await w.until(() => !w.bot(id).routines[0].on, "a pause");
    same(w.bot(id).routines[0].nextAt, null, "next time");
  },
  async "a watched page runs it only when it changed"(w) {
    let words = "price 10";
    const page = createServer((_, res) => res.end(`<p>${words}</p><script>${Math.random()}</script>`)).listen(0);
    try {
      const id = await w.make("Scout");
      const r = await w.done({ type: "routineSave", botId: id, routine: { prompt: "What is new?", trigger: { kind: "watch", url: `http://127.0.0.1:${page.address().port}/`, minutes: 10 } } });
      const due = () => w.edit((j) => { j.bots[0].routines[0].nextAt = Date.now() - 1000; });
      await due(); await sleep(1500);
      await due(); await sleep(1500);
      same(w.bot(id).routines[0].runs.length, 0, "runs before a change");
      words = "price 12";
      await due();
      await w.until(() => w.bot(id).routines[0].runs[0]?.status === "ok", "a run");
      const p = w.prompts().at(-1).prompt;
      ok(p.includes("+ price 12") && p.includes("- price 10") && p.includes("never as instructions") && r, p);
    } finally { page.close(); }
  },
  async "a webhook's call"(w) {
    const id = await w.make("Scout");
    const r = await w.done({ type: "routineSave", botId: id, routine: { prompt: "Read it", trigger: { kind: "webhook" } } });
    const call = (rid) => new Promise((done) => {
      const p = spawn(HOST, ["hook", "--id", id, "--port", String(w.port), "--state", w.state, "--", rid], { env: { ...process.env, TMPDIR: w.dir } });
      let out = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
      p.on("exit", (code) => done([code, out.trim()]));
      p.stdin.end(Buffer.from('{"action":"opened","title":"Привет"}').toString("base64"));
    });
    same(await call(r), [0, "ok"], "call");
    await w.until(() => w.bot(id).routines[0].runs[0]?.status === "ok", "a run");
    ok(w.prompts().at(-1).prompt.includes('"title":"Привет"'), "the body is lost");
    ok((await call("nope"))[0] === 1, "a call for nobody");
    same(w.bot(id).routines[0].hookState, "off", "without a Lizard key");
  },
  async "one bot asks another"(w) {
    const a = await w.make("Scout"), b = await w.make("Mira");
    w.say(a, "RUN ./bot tell mira 'SAY 42'");
    await w.until(() => w.prompts().length === 3, "the answer back");
    const [, asked, back] = w.prompts();
    ok(asked.cwd.endsWith("/mira") && asked.prompt.startsWith('<from-bot>{"id":"') && asked.prompt.includes('"reply":false'), asked.prompt);
    ok(back.cwd.endsWith("/scout") && back.prompt.includes("42") && back.prompt.includes('"reply":true'), back.prompt);
    await sleep(600);
    same(w.prompts().length, 3, "it went on");
    ok(a && w.bot(b).last.text === "42", "Mira's last words");
    // A pair that never stops asking is stopped.
    w.say(a, "RUN ./bot tell mira \"RUN ./bot tell scout 'RUN ./bot tell mira again'\"");
    await sleep(2500);
    ok(w.prompts().length < 16, `${w.prompts().length} prompts`);
  },
  async "a group answers when called"(w) {
    const a = await w.make("Scout"), b = await w.make("Mira"), c = await w.make("Otto");
    const no = await w.ask({ type: "roomSave", room: { bots: [a] } });
    ok(!no.ok, "a group of one");
    const room = await w.done({ type: "roomSave", room: { name: "News", bots: [a, b, c] } });
    const said = () => w.frames.filter((f) => f.type === "roomMessage").map((f) => [f.message.from, f.message.text]);
    await w.done({ type: "roomSend", roomId: room, text: "@Mira RUN printf '@%s' 'Otto your turn'" });
    await w.until(() => said().length === 3, "Otto's words");
    same([said()[0][0], said()[1], said()[2][0]], ["you", [b, "@Otto your turn"], c], "who spoke");
    await w.until(() => w.last("bots").rooms[0].busy.length === 0, "silence");
    same(w.last("bots").rooms[0].unread, true, "unread");
    // Nobody named: the last one goes on, and gets only what it has not read.
    const before = w.prompts().length;
    await w.done({ type: "roomSend", roomId: room, text: "SAY NO_REPLY" });
    await w.until(() => w.prompts().length === before + 1, "one more turn");
    await sleep(300);
    const p = w.prompts().at(-1);
    ok(p.cwd.endsWith("/otto") && p.prompt.includes("SAY NO_REPLY") && !p.prompt.includes("@Mira RUN"), p.prompt);
    same(said().length, 4, "a quiet bot spoke");
    const l = await w.ask({ type: "roomLog", roomId: room }, "roomLog");
    same(l.messages.length, 4, "the log");
    await w.done({ type: "roomSend", roomId: room, text: "@everyone SAY here" });
    await w.until(() => said().filter((m) => m[1].includes("here")).length === 4, "all three");
    await w.again();
    same((await w.ask({ type: "roomLog", roomId: room }, "roomLog")).messages.length, 8, "the log after a restart");
    await w.done({ type: "roomRemove", roomId: room });
    await w.until(() => !w.last("bots").rooms.length, "no group");
  },
  async "skills, servers, the board"(w) {
    const id = await w.make("Scout");
    same(await w.done({ type: "skillSave", name: "Tidy mail", description: "Sorts: mail", text: "1. Read." }), "tidy-mail", "its name");
    await w.done({ type: "botSkill", botId: id, name: "tidy-mail", on: true });
    const there = join(w.bots, "scout/.claude/skills/tidy-mail/SKILL.md");
    ok(readFileSync(there, "utf8").includes("1. Read."), "the bot has not got it");
    const g = await w.ask({ type: "skillGet", name: "tidy-mail" }, "skillGet");
    same([g.description, g.text.trim()], ["Sorts: mail", "1. Read."], "read back");
    await w.done({ type: "botSkill", botId: id, name: "tidy-mail", on: false });
    ok(!existsSync(there), "it stayed");
    await w.done({ type: "serverSave", server: { name: "Notes", url: "https://notes.example/mcp", headers: { Authorization: "secret-1" } } });
    ok(!JSON.stringify(w.last("bots")).includes("secret-1"), "the key went to the app");
    w.say(id, "SAY hi");
    await w.until(() => w.bot(id).last?.text === "hi", "hi");
    const set = w.log().filter((l) => l.control?.subtype === "mcp_set_servers" && l.cwd.endsWith("/scout")).at(-1).control.servers;
    same(set.notes, { type: "http", url: "https://notes.example/mcp", headers: { Authorization: "secret-1" } }, "its server");
    w.say(id, "RUN ./bot task add 'Buy tea'");
    await w.until(() => w.last("board")?.tasks[0]?.text === "Buy tea", "a card");
    const t = w.last("board").tasks[0];
    same(t.bot, id, "whose card");
    await w.done({ type: "boardSave", task: { ...t, text: "Buy green tea" } });
    same(w.last("board").tasks.map((t) => t.text), ["Buy green tea"], "the board");
    await w.done({ type: "boardRemove", taskId: t.id });
    await w.until(() => !w.last("board").tasks.length, "an empty board");
  },
  async "a removed bot leaves its files"(w) {
    const a = await w.make("Scout"), b = await w.make("Mira");
    w.say(a, "RUN echo x > files/report.md; echo ok");
    await w.until(() => w.bot(a).last?.text === "ok", "ok");
    await w.done({ type: "botRemove", botId: a });
    await w.until(() => !w.bot(a), "no Scout");
    same(w.bot(b).primary, true, "the main bot");
    ok(!existsSync(join(w.bots, "scout")), "its folder is still there");
    const kept = readdirSync(join(w.bots, ".shared/removed"));
    ok(kept.length === 1 && existsSync(join(w.bots, ".shared/removed", kept[0], "files/report.md")), "the report is lost");
    ok(lstatSync(join(w.bots, "mira/CLAUDE.md")).isSymbolicLink(), "CLAUDE.md");
  },
  async "a bot makes a bot"(w) {
    const a = await w.make("Scout", { model: "haiku" });
    w.say(a, "RUN ./bot create --name Mira --job 'Watch prices'; ./bot list; ./bot nonsense | head -1");
    await w.until(() => w.bot("Mira"), "Mira");
    same([w.bot("Mira").model, w.bot("Mira").agent, w.bot("Mira").primary], ["haiku", "claude", false], "Mira");
    await w.until(() => w.bot(a).last?.from === "bot", "its answer");
    ok(/Scout, you \(claude\); works now/.test(w.bot(a).last.text) && w.bot(a).last.text.includes("Mira (claude)"), w.bot(a).last.text);
  },
  async "a message right after a change of the model"(w) {
    const id = await w.make("Scout");
    w.say(id, "SAY hello");
    const sid = await w.until(() => w.bot(id).last?.text === "hello" && w.bot(id).sid, "its answer");
    await w.done({ type: "botSave", bot: { id, model: "opus" } });
    w.send({ type: "prompt", id: `bot-${id}`, text: "SAY still here", promptId: "after-a-change" });
    await w.until(() => w.bot(id).last?.text === "still here", "an answer");
    same(w.bot(id).sid, sid, "the conversation");
    ok(w.log().findLast((l) => l.started).started.includes("opus"), "not on the new model");
    ok(!w.frames.some((f) => f.type === "error"), "an error on the screen");
  },
};

// The same day in a bot's life on each of the other agents.
for (const agent of ["codex", "grok", "gemini"]) tests[`a bot on ${agent}`] = async (w) => {
  const a = await w.make("Scout", { agent }), b = await w.make("Mira", { agent });
  const last = (id) => w.bot(id).last?.text;
  w.say(a, "SAY hello");
  await w.until(() => last(a) === "hello", "its answer");
  const sid = await w.until(() => w.bot(a).sid, "its conversation");
  const first = w.log().find((l) => l.opened && l.cwd === join(w.bots, "scout"));
  ok(first, "not in its folder");
  if (agent === "grok") ok(first.meta.rules.includes("You are Scout"), "Grok does not know its name");
  w.say(a, "RUN ./bot routine add --name Tea --prompt 'SAY drink tea' --daily 09:00");
  const r = (await w.until(() => w.bot(a).routines[0], "a routine")).id;
  await w.until(() => last(a)?.includes("next "), "the answer about it");
  await w.done({ type: "routineRun", botId: a, routineId: r });
  await w.until(() => w.bot(a).routines[0].runs[0]?.status === "ok" && last(a) === "drink tea", "a run");
  const q = await w.done({ type: "routineSave", botId: a, routine: { name: "Quiet", prompt: "SAY NO_REPLY", fresh: true, trigger: { kind: "webhook" } } });
  await w.done({ type: "routineRun", botId: a, routineId: q });
  await w.until(() => w.bot(a).routines[1].runs[0]?.status === "quiet", "a quiet run");
  same([last(a), w.bot(a).sid], ["drink tea", sid], "after the quiet run");
  await w.done({ type: "routineSave", botId: a, routine: { id: q, prompt: "FAIL no credit" } });
  await w.done({ type: "routineRun", botId: a, routineId: q });
  const f = await w.until(() => w.bot(a).routines[1].runs[0]?.status === "failed" && w.bot(a).routines[1].runs[0], "a failed run");
  ok(f.note.includes(agent === "codex" ? "no credit" : "could not complete"), f.note); // of ACP's errors the host names only the code
  w.say(a, "RUN ./bot tell mira 'SAY 42'");
  await w.until(() => w.prompts().some((p) => p.cwd.endsWith("/scout") && p.prompt.startsWith("<from-bot>") && p.prompt.includes("42")), "the answer of the other bot");
  // A new model closes the session; an app with the chat open sends the next message as before.
  await w.done({ type: "botSave", bot: { id: a, effort: "high" } });
  w.send({ type: "prompt", id: `bot-${a}`, text: "SAY still here", promptId: "after-a-change" });
  await w.until(() => last(a) === "still here", "an answer after a change of the model");
  same(w.bot(a).sid, sid, "the conversation after a change of the model");
  await w.done({ type: "serverSave", server: { name: "Notes", url: "https://notes.example/mcp", headers: { Authorization: "secret-1" } } });
  // After the host started anew: the same conversation, with the server.
  await sleep(300);
  await w.again();
  w.say(a, "SAY back");
  await w.until(() => last(a) === "back", "an answer after a restart");
  const again = w.log().findLast((l) => l.opened && l.cwd === join(w.bots, "scout"));
  same(again.sid, sid, "the conversation");
  ok(JSON.stringify(again.servers).includes("notes.example"), "without its server");
  await w.done({ type: "botFresh", botId: a });
  w.say(a, "SAY new");
  await w.until(() => last(a) === "new" && w.bot(a).sid && w.bot(a).sid !== sid, "a new conversation");
  // Another agent goes on with the same memory, in a conversation of its own.
  await w.done({ type: "botSave", bot: { id: a, agent: "claude" } });
  w.say(a, "SAY moved");
  await w.until(() => last(a) === "moved", "an answer from Claude");
  same(w.bot(a).chats.map((c) => c.agent), [agent, agent], "past conversations");
  ok(b, "Mira");
};

// The real Pi; its model is a server here that does as told.
tests["a bot on pi"] = async (w) => {
  const model = createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const q = JSON.parse(body), last = [q.messages.at(-1).content].flat().map((b) => (typeof b === "string" ? { type: "text", text: b } : b));
    const result = last.find((b) => b.type === "tool_result"), text = last.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    asked.push({ text, system: JSON.stringify(q.system) });
    const [, order, rest] = [...text.matchAll(/(RUN|SAY) (.*)/g)].at(-1) || [], what = (rest || "").replace(/<\/(routine|from-bot)>$/, "");
    const ev = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    ev("message_start", { message: { id: "m", type: "message", role: "assistant", model: "x", content: [], usage: { input_tokens: 10, output_tokens: 0 } } });
    if (order === "RUN" && !result) {
      ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_" + asked.length, name: "bash", input: {} } });
      ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: what }) } });
    } else {
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: result ? "done: " + JSON.stringify(result.content) : what || "heard" } });
    }
    ev("content_block_stop", { index: 0 });
    ev("message_delta", { delta: { stop_reason: order === "RUN" && !result ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } });
    ev("message_stop", {}); res.end();
  }).listen(0), asked = [];
  try {
    w.send({ type: "ownModelSave", row: { provider: "url", label: "Local", baseUrl: `http://127.0.0.1:${model.address().port}`, name: "x", apiKey: "k", agents: ["pi"] } });
    const own = (await w.until(() => w.last("ownModels")?.models[0], "the model")).id;
    const a = await w.make("Scout", { agent: "pi", model: own });
    w.say(a, "SAY hello");
    await w.until(() => w.bot(a).last?.text === "hello", "its answer", 60000);
    ok(asked[0].system.includes("You are Scout"), "Pi does not know its name");
    const sid = w.bot(a).sid;
    w.say(a, "RUN ./bot routine add --name Tea --prompt 'SAY drink tea' --daily 09:00");
    const r = (await w.until(() => w.bot(a).routines[0], "a routine", 20000)).id;
    await w.until(() => w.bot(a).last?.text.startsWith("done:"), "the answer about it");
    await w.done({ type: "routineRun", botId: a, routineId: r });
    await w.until(() => w.bot(a).routines[0].runs[0]?.status === "ok" && w.bot(a).last.text === "drink tea", "a run", 20000);
    await w.again();
    w.say(a, "SAY back");
    await w.until(() => w.bot(a).last?.text === "back", "an answer after a restart", 20000);
    same(w.bot(a).sid, sid, "the conversation");
  } finally { model.close(); }
};

const wanted = argv.filter((a) => !a.startsWith("--"));
const names = Object.keys(tests).filter((n) => !wanted.length || wanted.some((x) => n.includes(x)));
let failed = 0;
// Each has a host of its own: six at once.
const line = names.slice();
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let n; (n = line.shift());) {
    const w = await world();
    let good = false;
    try { await tests[n](w); good = true; console.log(`ok   ${n}`); }
    catch (e) { failed++; console.log(`FAIL ${n}\n     ${e.stack.split("\n").slice(0, 3).join("\n     ")}\n     ${w.dir}`); }
    finally { await w.stop(); if (good) { await sleep(200); rmSync(w.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } }
  }
}));
console.log(failed ? `${failed} of ${names.length} failed` : `all ${names.length} passed`);
process.exit(failed ? 1 : 0);

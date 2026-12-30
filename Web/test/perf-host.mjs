#!/usr/bin/env node
// How fast the host reads chats from disk: the first page of small and huge chats, a small chat
// asked right behind a huge one, and the chat list, each on a host that just started. The chats
// are perf.mjs's made-up ones (perf-chats.mjs, /tmp/perf-home-src).
//
//   node Web/test/perf-host.mjs [--host <bin>] [--runs 3] [--drop] [--json file]
//     --drop   empty the page cache before each start (root only): the disk is read too
//
// new: a host with an empty state folder. again: the same state folder after a restart, once the
// host had the time to do its work in the background. Times are ms from the question to the answer.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COUNT, sessionId, sizeOf, writeChats } from "./perf-chats.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const flag = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const HOST = resolve(flag("--host", join(ROOT, "host/target/release/lizard-bot-host"))), RUNS = Number(flag("--runs", 3)), DROP = process.argv.includes("--drop");
const SRC = "/tmp/perf-home-src", KEY = "perf-key-123456";
if (!existsSync(join(SRC, ".done"))) { rmSync(SRC, { recursive: true, force: true }); writeChats(SRC); writeFileSync(join(SRC, ".done"), ""); }
const T = mkdtempSync(join(tmpdir(), "lizard-bot-perf-host-"));
const home = join(T, "home"), work = join(T, "workspace");
for (const d of [join(home, ".claude"), work]) mkdirSync(d, { recursive: true });
execFileSync("cp", ["-a", "--reflink=auto", join(SRC, ".claude/projects"), join(home, ".claude/projects")]);
let host = null;
process.on("exit", () => { host?.kill("SIGKILL"); rmSync(T, { recursive: true, force: true }); });
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => process.exit(1));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = await new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

async function start(state) {
  if (DROP) { execFileSync("sync"); writeFileSync("/proc/sys/vm/drop_caches", "3"); }
  const h = host = spawn(HOST, ["serve", "--port", String(port), "--state", state], { stdio: "ignore", env: { ...process.env, HOME: home, LIZARD_BOT_ROOT: work, LIZARD_BOTS_DIR: join(T, "bots"), PATH: join(ROOT, "Web/test/bin") + ":" + process.env.PATH } });
  const born = performance.now();
  let ws;
  for (;;) {
    ws = new WebSocket(`ws://127.0.0.1:${port}/bot?k=${KEY}`);
    if (await new Promise((r) => { ws.onopen = () => r(true); ws.onerror = () => r(false); })) break;
    if (performance.now() - born > 10000) throw new Error("the host did not start");
    await sleep(3);
  }
  const waits = new Set();
  let bytes = 0;
  ws.onmessage = (e) => { const m = JSON.parse(e.data); bytes = e.data.length; for (const w of [...waits]) if (w.want(m)) { waits.delete(w); w.done({ m, at: performance.now() }); } };
  const next = (want) => new Promise((done) => waits.add({ want, done }));
  let seq = 0;
  // A page as the panel asks for it; big ones come in parts, and the last part ends it.
  const page = async (i, more = {}) => {
    const requestId = "r" + ++seq, from = performance.now();
    const got = next((m) => m.requestId === requestId && (m.type === "transcript" || m.index === m.total - 1));
    ws.send(JSON.stringify({ type: "loadTranscript", id: "tab-" + i, sessionId: sessionId(i), cwd: "/workspace", requestId, cursor: null, paged: true, recent: true, pageBytes: 48000, ...more }));
    const { m, at } = await got;
    if (m.error || m.missing) throw new Error(`chat ${i}: ${m.error || "missing"}`);
    return { ms: at - from, m, bytes };
  };
  const list = async () => { // until the list says it is complete
    for (;;) { const got = next((m) => m.type === "chatList"); ws.send('{"type":"chatList"}'); const { m, at } = await got; if (m.complete) return { ms: at - born, n: m.chats.length }; await sleep(2); }
  };
  const sessions = async () => { const reqId = "s" + ++seq, from = performance.now(), got = next((m) => m.type === "cloudSessions" && m.reqId === reqId); ws.send(JSON.stringify({ type: "cloudSessions", reqId })); return (await got).at - from; };
  const memory = () => Object.fromEntries([...readFileSync(`/proc/${h.pid}/status`, "utf8").matchAll(/^Vm(HWM|RSS):\s+(\d+)/gm)].map((m) => [m[1], Math.round(m[2] / 1024)]));
  const stop = async () => { const gone = new Promise((r) => h.once("exit", r)); h.kill("SIGKILL"); await gone; };
  return { page, list, sessions, memory, stop };
}
let folders = 0;
const newState = () => { const d = join(T, "state" + ++folders); mkdirSync(d); writeFileSync(join(d, "key"), KEY); return d; };
const order = Array.from({ length: COUNT }, (_, i) => i).sort((a, b) => sizeOf(b) - sizeOf(a));
const bigs = order.slice(0, 3), smallest = order.at(-1), usual = order.filter((i) => sizeOf(i) < 12e6).filter((_, k) => k % 3 === 0);
const pick = (a, p) => { const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(1); };
const mid = (a) => pick(a, .5);
const out = {};

async function scenario(label, state) {
  const r = { list: [], sessions: [], usual: [], behind: [], unchanged: [], peakMB: [], keptMB: [], older: [] };
  const big = new Map(bigs.map((i) => [i, []]));
  for (let k = 0; k < RUNS; k++) {
    let h = await start(state());
    r.list.push((await h.list()).ms); r.sessions.push(await h.sessions());
    await h.stop(); h = await start(state());
    for (const i of usual) r.usual.push((await h.page(i)).ms);
    await h.stop();
    for (const i of bigs) {
      h = await start(state());
      const first = await h.page(i);
      big.get(i).push(first.ms);
      if (i === bigs[0]) { const m = h.memory(); r.peakMB.push(m.HWM); r.keptMB.push(m.RSS); r.older.push((await h.page(i, { cursor: first.m.nextCursor, recent: false, pageBytes: 200000 })).ms);
        r.unchanged.push((await h.page(i, { ifRevision: first.m.revision })).ms); }
      await h.stop();
    }
    h = await start(state());
    const slow = h.page(bigs[1]); r.behind.push((await h.page(smallest)).ms); await slow;
    await h.stop();
  }
  const row = { listComplete: mid(r.list), cloudSessions: mid(r.sessions), usualP50: mid(r.usual), usualP90: pick(r.usual, .9), usualWorst: pick(r.usual, 1),
    ...Object.fromEntries([...big].map(([i, a]) => [`first${Math.round(sizeOf(i) / 1e6)}MB`, mid(a)])), olderPage: mid(r.older), unchanged: mid(r.unchanged), smallBehindBig: mid(r.behind), peakMB: mid(r.peakMB), keptMB: mid(r.keptMB) };
  out[label] = row;
  console.log(label.padEnd(6), Object.entries(row).map(([k, v]) => `${k} ${v}`).join("  "));
}
await scenario("new", newState);
const kept = newState(), h = await start(kept);
await h.list();
for (const i of bigs) await h.page(i);
await sleep(Number(flag("--settle", 15000)));
await h.stop();
await scenario("again", () => kept);
if (flag("--json")) writeFileSync(flag("--json"), JSON.stringify(out, null, 2));
process.exit(0);

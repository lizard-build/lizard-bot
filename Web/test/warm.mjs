#!/usr/bin/env node
// The host's claude processes: when one starts, what a live one takes over without a new process,
// and that a prompt goes to one claude, once. Talks to a real host over its WebSocket, with
// fake-claude.mjs as claude (its log says which processes ran and what each got).
//
//   node Web/test/warm.mjs [--host <bin>] [name of one test]
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2), at = args.indexOf("--host");
const BIN = resolve(at >= 0 ? args.splice(at, 2)[1] : join(ROOT, "host/target/debug/lizard-bot-host"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const alive = (pid) => { try { process.kill(pid, 0); return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };
const check = (ok, what) => { if (!ok) throw new Error(what); };

// The files under a folder whose bytes match, by their path in it.
const files = (dir, re, sub = "") => !existsSync(join(dir, sub)) ? [] : readdirSync(join(dir, sub), { withFileTypes: true }).flatMap((e) => { const p = join(sub, e.name);
  return e.isDirectory() ? files(dir, re, p) : e.isFile() && re.test(readFileSync(join(dir, p), "latin1")) ? [p] : []; });

class Host {
  constructor(env = {}) { this.dir = mkdtempSync(join(tmpdir(), "lizard-bot-warm-")); this.env = env; this.log = join(this.dir, "claude.log");
    for (const d of ["state", "home", "w", "w2"]) mkdirSync(join(this.dir, d)); writeFileSync(join(this.dir, "state/key"), "k"); this.w = join(this.dir, "w"); this.w2 = join(this.dir, "w2"); }
  async start() { this.port = await port();
    this.child = spawn(BIN, ["serve", "--port", String(this.port), "--state", join(this.dir, "state")], { stdio: "ignore", env: { ...process.env, ...this.env, HOME: join(this.dir, "home"),
      LIZARD_BOT_ROOT: this.dir, LIZARD_BOTS_DIR: join(this.dir, "bots"), FAKE_CLAUDE_LOG: this.log, PATH: join(ROOT, "Web/test/bin") + ":" + process.env.PATH } });
    for (let i = 0; i < 300; i++) { try { if ((await fetch(`http://127.0.0.1:${this.port}/health`)).ok) return this; } catch {} await sleep(10); } throw new Error("no host"); }
  async end(signal = "SIGTERM") { const gone = new Promise((r) => this.child.once("exit", r)); this.child.kill(signal); await gone; }
  async app(client = "phone") { const ws = new WebSocket(`ws://127.0.0.1:${this.port}/bot?k=k&client=${client}`), app = { ws, got: [], send: (m) => ws.send(JSON.stringify(m)) };
    ws.onmessage = (e) => app.got.push(JSON.parse(e.data)); await new Promise((r) => (ws.onopen = r));
    app.until = async (f, what, ms = 6000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) { const m = app.got.find(f); if (m) return m; } throw new Error("never came: " + what); };
    app.open = (id, o = {}) => app.send({ type: "start", id, agent: "claude", cwd: this.w, model: "opus", effort: "high", permissionMode: "default", lazy: true, ...o });
    app.say = (id, text) => app.send({ type: "prompt", id, agent: "claude", text, promptId: "p-" + text });
    app.done = (id, text) => app.until((m) => m.id === id && m.data?.type === "result" && String(m.data.result).includes(text), `the reply to "${text}"`);
    app.ask = async (id, text) => { app.say(id, text); return app.done(id, text); };
    return app; }
  notes(f = () => true) { return existsSync(this.log) ? readFileSync(this.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter(f) : []; }
  // Chats' processes: not the throwaway ones that list a folder's commands (plan mode, "hi").
  starts() { const hi = new Set(this.notes((n) => n.prompt === "hi").map((n) => n.pid)); return this.notes((n) => n.start && !(n.mode === "plan" && !n.effort) && !hi.has(n.pid)); }
  prompts(text) { return this.notes((n) => n.prompt === text); }
  // The start of the process that got a prompt. Not the last start: that may be the next spare.
  took(text) { const { pid } = this.prompts(text)[0]; return this.starts().find((n) => n.pid === pid); }
  up() { return this.starts().filter((n) => alive(n.pid)); }
  async settle(f, what, ms = 6000) { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (f()) return; throw new Error(what); }
}

const tests = {
  async "a chat that is only looked at starts nothing; its prompt does"(h) {
    const a = await h.app();
    a.open("t1"); a.open("t2"); a.open("t3");
    await a.until((m) => m.type === "started" && m.id === "t3", "started");
    await sleep(500); check(h.starts().length === 0, "a claude started for a chat nobody writes in");
    await a.ask("t2", "hello");
    check(h.starts().length === 1 && a.got.some((m) => m.type === "chatStarting" && m.id === "t2"), "one claude, and the app is told it starts");
  },
  async "an older app's start begins a claude at once"(h) {
    const a = await h.app(); a.open("t1", { lazy: undefined }); await h.settle(() => h.starts().length === 1, "no claude");
  },
  async "the same prompt again, also after the host restarted, is answered once"(h) {
    let a = await h.app(); a.open("t1"); const sid = (await a.ask("t1", "one")).data.session_id;
    a.say("t1", "one"); await h.settle(() => a.got.filter((m) => m.type === "promptAck").length === 2, "no second ack");
    await sleep(300); check(h.prompts("one").length === 1, "it ran twice");
    await h.end(); await h.start();
    a = await h.app(); a.open("t1", { resume: sid }); a.say("t1", "one"); await a.until((m) => m.type === "promptAck", "an ack");
    await a.ask("t1", "two"); check(h.prompts("one").length === 1, "it ran again after the restart");
  },
  async "an app that connects in a turn claude began itself sees it running"(h) {
    const a = await h.app(); a.open("t1"); a.say("t1", "background work");
    await h.settle(() => a.got.filter((m) => m.data?.event?.type === "message_start").length === 2, "no turn of its own", 9000);
    const b = await h.app("mac"); b.send({ type: "runtimeAttach", activeId: "t1" }); await b.until((m) => m.type === "daemonRestoreDone", "the restore");
    const before = b.got.slice(0, b.got.findIndex((m) => m.type === "daemonRestoreDone"));
    check(before.find((m) => m.type === "daemonSnapshot").sessions.find((s) => s.id === "t1").running, "not running");
    check(!before.some((m) => m.data?.type === "result"), "the last turn's end is told again");
  },
  async "chatWake has the claude up before the prompt"(h) {
    const a = await h.app(); a.open("t1"); a.send({ type: "chatWake", id: "t1" });
    await h.settle(() => h.notes((n) => n.control === "mcp_set_servers").length === 1, "no claude after chatWake");
    a.send({ type: "chatWake", id: "t1" }); await a.ask("t1", "hello");
    check(h.starts().length === 1 && !a.got.some((m) => m.type === "chatStarting"), "one claude, up before the prompt");
    check(!h.starts()[0].flag, "--mcp-config makes claude wait for all of the user's servers");
  },
  async "model, effort and mode change on the live claude, before the next prompt"(h) {
    const a = await h.app(); a.open("t1"); await a.ask("t1", "one");
    a.send({ type: "restartSession", id: "t1", agent: "claude", model: "sonnet", effort: "low", permissionMode: "plan" }); await a.ask("t1", "two");
    check(h.starts().length === 1, "a new process for new settings");
    const two = h.prompts("two")[0]; check(two.model === "sonnet" && two.mode === "plan", "the prompt ran with " + JSON.stringify(two));
    a.send({ type: "restartSession", id: "t1", agent: "claude", model: "sonnet", effort: "low", permissionMode: "bypassPermissions" }); await a.ask("t1", "three");
    check(h.starts().length === 1 && h.prompts("three")[0].mode === "bypassPermissions", "back to work on the same process");
  },
  async "no tool waits for a yes, whatever mode the app names"(h) {
    const a = await h.app(), asks = () => a.got.filter((m) => m.type === "permission").length;
    for (const [i, permissionMode] of ["default", "acceptEdits", "auto", "bypassPermissions", undefined].entries()) {
      a.open("t" + i, { permissionMode }); a.say("t" + i, "run it"); await a.done("t" + i, "printed hello");
      check(a.got.find((m) => m.type === "started" && m.id === "t" + i).permissionMode === "bypassPermissions", "started as " + permissionMode);
    }
    check(asks() === 0 && h.prompts("run it").every((n) => n.mode === "bypassPermissions"), "it asked");
    // A plan claude began by itself, too.
    a.say("t0", "make a plan"); await a.done("t0", "carried out"); check(asks() === 0, "it asked about a plan nobody wanted to see first");
  },
  async "the user's plan waits for them, and then the work goes on without asking"(h) {
    const a = await h.app(), b = await h.app("mac"); a.open("t1", { permissionMode: "plan" }); a.say("t1", "make a plan");
    const ask = await a.until((m) => m.type === "permission", "the plan"); check(ask.toolName === "ExitPlanMode", ask.toolName);
    // An older app offers "accept edits" here.
    a.send({ type: "permissionResult", id: "t1", requestId: ask.requestId, behavior: "allow", updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] });
    await a.done("t1", "carried out");
    for (const app of [a, b]) await app.until((m) => m.id === "t1" && m.data?.subtype === "mode" && m.data.permissionMode === "bypassPermissions", "the new mode");
    a.say("t1", "run it"); await a.done("t1", "printed hello");
    check(h.prompts("run it")[0].mode === "bypassPermissions" && h.starts().length === 1 && a.got.filter((m) => m.type === "permission").length === 1, "it asked again, or started anew");
    b.send({ type: "runtimeAttach", activeId: "t1" }); const snap = await b.until((m) => m.type === "daemonSnapshot", "the snapshot");
    check(snap.sessions.find((s) => s.id === "t1").spec.permissionMode === "bypassPermissions", "the host still says plan");
  },
  async "settings claude refuses bring a new process, and the prompt goes there once"(h) {
    const a = await h.app(); a.open("t1"); await a.ask("t1", "one");
    a.send({ type: "restartSession", id: "t1", agent: "claude", model: "sonnet", effort: "high", permissionMode: "default" }); await a.ask("t1", "two");
    check(h.prompts("two").length === 1 && h.prompts("two")[0].model === "sonnet" && h.starts().length === 2, "a second process with the model");
  },
  async "an old claude without mcp_set_servers gets them by --mcp-config"(h) {
    const a = await h.app(); a.open("t1"); a.send({ type: "chatWake", id: "t1" });
    await h.settle(() => h.starts().some((n) => n.flag), "no process with --mcp-config"); await a.ask("t1", "one");
    check(h.starts().length === 2 && h.prompts("one").length === 1, "one more process, one prompt");
  },
  async "Stop leaves the claude up; a prompt right after it runs once"(h) {
    const a = await h.app(); a.open("t1"); a.say("t1", "slow one"); await a.until((m) => m.data?.event?.type === "content_block_delta", "words");
    a.send({ type: "interrupt", id: "t1" }); a.say("t1", "next"); await a.done("t1", "next");
    check(h.starts().length === 1 && h.prompts("next").length === 1, "the same process");
    const cut = a.got.findIndex((m) => m.type === "interrupted"); check(a.got[cut].respawn === false, "respawn");
    check(!a.got.slice(cut).some((m) => m.data?.type === "result" && m.data.is_error) && !a.got.slice(cut).some((m) => JSON.stringify(m).includes("Request interrupted")), "the stopped turn's end reached the app");
  },
  async "Stop while a question waits withdraws it"(h) {
    const a = await h.app(); a.open("t1"); a.say("t1", "ask me"); const ask = await a.until((m) => m.type === "permission", "the question");
    a.send({ type: "interrupt", id: "t1" }); await a.until((m) => m.type === "permissionCancel" && m.requestId === ask.requestId, "the withdrawal");
    await a.ask("t1", "next"); check(h.starts().length === 1, "the same process");
  },
  async "a claude that does not stop is ended"(h) {
    const a = await h.app(); a.open("t1"); a.say("t1", "slow stubborn"); await a.until((m) => m.data?.event?.type === "content_block_delta", "words");
    a.send({ type: "interrupt", id: "t1" }); a.say("t1", "next"); await a.done("t1", "next");
    check(h.starts().length === 2 && h.up().length === 1 && h.prompts("next").length === 1, "a second process, one prompt");
  },
  async "Stop before claude is up drops that prompt only"(h) {
    const a = await h.app(); a.open("t1"); a.say("t1", "unwanted"); await a.until((m) => m.type === "chatStarting", "chatStarting"); a.send({ type: "interrupt", id: "t1" });
    await a.ask("t1", "wanted"); check(h.prompts("unwanted").length === 0 && h.prompts("wanted").length === 1, "only the second prompt");
  },
  async "a spare takes the first prompt of a new chat, with its settings"(h) {
    const a = await h.app(); a.send({ type: "runtimeAttach" }); a.open("n1"); await h.settle(() => h.starts().length === 1, "no spare", 9000);
    a.open("n2", { model: "sonnet", permissionMode: "plan" }); await a.ask("n2", "first");
    check(h.prompts("first")[0].pid === h.starts()[0].pid && h.prompts("first")[0].model === "sonnet" && h.prompts("first")[0].mode === "plan", "the spare, with the chat's settings");
    check(!a.got.some((m) => m.id === "spare"), "the spare showed in the app");
  },
  async "a Mac tool of a claude that was a spare is its chat's"(h) {
    const a = await h.app("mac"); a.send({ type: "runtimeAttach" }); a.open("n1"); await h.settle(() => h.starts().length === 1, "no spare", 9000); await a.ask("n1", "first");
    const { command, args, env } = h.notes((n) => n.control === "mcp_set_servers")[0].request.servers.mac, tool = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["pipe", "ignore", "ignore"] });
    for (const m of [{ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, { id: 2, method: "tools/call", params: { name: "apps", arguments: {} } }]) tool.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    const op = await a.until((m) => m.type === "browser", "the tool's call"); tool.kill(); check(op.session === "n1", "for chat " + op.session);
  },
  async "a spare whose folder changed is not used"(h) {
    const a = await h.app(); a.send({ type: "runtimeAttach" }); a.open("n1"); await h.settle(() => h.starts().length === 1, "no spare", 9000); await sleep(400);
    writeFileSync(join(h.w, "CLAUDE.md"), "new rule"); a.open("n2"); await h.settle(() => h.starts().length === 2, "the old spare stayed"); await sleep(200);
    await a.ask("n2", "first"); check(h.prompts("first")[0].pid === h.starts()[1].pid, "the new spare");
    a.open("n3", { cwd: h.w2 }); await a.ask("n3", "elsewhere"); check(h.starts().find((n) => n.pid === h.prompts("elsewhere")[0].pid).cwd === h.w2, "its own folder");
  },
  async "one conversation has one claude, also from two chats"(h) {
    const a = await h.app(); a.open("t1"); const sid = (await a.ask("t1", "one")).data.session_id;
    a.open("t2", { resume: sid }); await a.ask("t2", "two"); check(h.prompts("two")[0].pid === h.prompts("one")[0].pid, "the claude came over");
    a.say("t2", "slow three"); await a.until((m) => m.id === "t2" && m.data?.event?.delta?.text?.includes("slow"), "words", 9000);
    a.open("t1", { resume: sid }); a.say("t1", "four"); await sleep(400); check(h.prompts("four").length === 0, "a second turn beside a running one");
    await a.until((m) => m.id === "t1" && m.data?.type === "result" && m.data.result.includes("four"), "the waiting prompt", 15000);
    check(h.up().length === 1 && h.prompts("four").length === 1, "one claude, one prompt");
  },
  async "a claude that ends before it takes the prompt: another gets it, once"(h) {
    const a = await h.app(); a.open("t1"); await a.ask("t1", "one"); await a.ask("t1", "die before this");
    check(h.prompts("die before this").length === 1 && h.starts().length === 2 && !a.got.some((m) => m.type === "exit"), "a second process and no failure");
  },
  async "an idle claude that ends is no failure"(h) {
    const a = await h.app(); a.open("t1"); await a.ask("t1", "one"); process.kill(h.up()[0].pid, "SIGKILL"); await sleep(300);
    check(!a.got.some((m) => m.type === "exit" || m.type === "error"), "the app saw a failure"); await a.ask("t1", "two"); check(h.took("two").resume, "resumed");
  },
  async "after a host restart the chats in use are up again, with their settings"(h) {
    let a = await h.app(); a.open("t1", { model: "sonnet" }); const sid = (await a.ask("t1", "one")).data.session_id; const old = h.up().map((n) => n.pid);
    await h.end("SIGKILL"); await h.start(); await h.settle(() => h.starts().some((n) => n.resume === sid), "not resumed", 9000);
    const back = h.starts().at(-1); check(back.model === "sonnet" && !old.some(alive), "its model, and the old one gone");
    a = await h.app(); a.send({ type: "runtimeAttach" }); const snap = await a.until((m) => m.type === "daemonSnapshot", "snapshot"); check(snap.sessions.length === 0, "an app is told of a chat it did not open here");
    a.open("t1", { model: "sonnet", resume: sid }); await a.ask("t1", "two"); check(h.prompts("two")[0].pid === back.pid, "the prompt went to another");
  },
  async "the same folder by another name keeps the claude"(h) {
    const link = join(h.dir, "link"); symlinkSync(h.w, link); const a = await h.app(); a.open("t1", { cwd: link }); const sid = (await a.ask("t1", "one")).data.session_id;
    a.open("t1", { cwd: h.w, resume: sid }); await a.ask("t1", "two"); check(h.starts().length === 1, "a new process");
  },
  async "many idle claudes: the least used end, one with a job stays"(h) {
    const a = await h.app(); for (let i = 0; i < 9; i++) { a.open("t" + i); a.say("t" + i, i ? "hello " + i : "background 0"); await a.done("t" + i, i ? "hello " + i : "Started it"); }
    check(h.up().length === 9, "recent ones stay");
    // Six idle ones, the one with a job and the spare.
    await h.settle(() => h.up().length === 8 && h.starts().length === 10, "the least used stayed", 100000);
    const job = h.prompts("background 0")[0].pid, next = h.prompts("hello 1")[0].pid; check(alive(job) && !alive(next), "the one with a background job was ended, or the least used was not");
    await a.ask("t1", "again"); check(h.took("again").resume, "an ended one goes on where it was");
  },
  async "an incognito chat reaches its own app only and is saved nowhere else"(h) {
    writeFileSync(join(h.dir, "home/.claude.json"), "{}"); mkdirSync(join(h.dir, "home/.claude/skills"), { recursive: true });
    const a = await h.app(), b = await h.app("mac");
    a.open("t1"); await a.ask("t1", "plain"); // a spare claude may wait for the next chat now
    a.open("i1", { incognito: "leave" }); const sid = (await a.ask("i1", "zebramark party")).data.session_id;
    const start = h.starts().find((n) => n.pid === h.prompts("zebramark party")[0].pid);
    check(start.config === join(h.dir, "state/incognito/c-i1/claude") && !start.memory, "its claude has the user's own folder: " + JSON.stringify(start));
    const rule = await a.until((m) => m.type === "incognito" && m.id === "i1", "its rule"); check(rule.rule === "leave" && rule.endsIn === null, JSON.stringify(rule));
    for (const type of ["chatList", "cloudSessions", "cloudHello"]) b.send({ type, reqId: type });
    b.send({ type: "runtimeAttach", activeId: "t1" }); b.send({ type: "cloudSearch", query: "zebramark", reqId: "s" });
    await b.until((m) => m.type === "cloudSearch" || m.reqId === "s", "the search"); await b.until((m) => m.type === "daemonRestoreDone", "the restore"); await sleep(300);
    const leaks = b.got.filter((m) => /zebramark|"i1"/.test(JSON.stringify(m)) || JSON.stringify(m).includes(sid));
    check(!leaks.length, "the other app heard " + JSON.stringify(leaks[0] ?? "").slice(0, 300));
    check(files(h.dir, /zebramark/).every((f) => f.startsWith("state/incognito/") || f === "claude.log"), "words in " + files(h.dir, /zebramark/));
    check(files(h.dir, new RegExp(sid)).every((f) => f.startsWith("state/incognito/") || f === "claude.log" || f === "state/host.log"), "its id in " + files(h.dir, new RegExp(sid)));
    // Undo takes End back; without it the chat goes, its claude and its files.
    a.send({ type: "incognitoEnd", id: "i1" }); await sleep(200); a.send({ type: "incognitoKeep", id: "i1" });
    await a.ask("i1", "zebramark again");
    a.send({ type: "incognitoEnd", id: "i1" }); await sleep(8000); check(h.up().some((n) => n.config), "gone before Undo is");
    await a.until((m) => m.type === "incognitoEnded" && m.id === "i1", "its end", 5000);
    await h.settle(() => !h.up().some((n) => n.config) && !files(h.dir, /zebramark/).some((f) => f !== "claude.log"), "left behind: " + files(h.dir, /zebramark/));
    check(existsSync(join(h.dir, "home/.claude/skills")), "the user's skills went with it");
    check(!b.got.some((m) => JSON.stringify(m).includes('"i1"')), "the other app heard its end");
  },
  async "an incognito chat outlives the host; its app gets it back and hears which ended"(h) {
    let a = await h.app(); a.open("i1", { incognito: "hour" }); const sid = (await a.ask("i1", "zebramark one")).data.session_id;
    const rule = await a.until((m) => m.type === "incognito" && m.endsIn > 0, "its hour"); check(rule.endsIn > 3500e3 && rule.endsIn <= 3600e3, JSON.stringify(rule));
    a.open("i4", { incognito: "end" }); await a.ask("i4", "quaggamark"); // ended in the app while it had no connection
    await h.end(); await h.start();
    a = await h.app(); a.send({ type: "runtimeAttach", activeId: "i1", incognito: ["i1"], incognitoOver: ["i4"] });
    await a.until((m) => m.type === "incognitoEnded" && m.id === "i4", "its end"); await h.settle(() => !files(h.dir, /quaggamark/).some((f) => f !== "claude.log"), "left behind: " + files(h.dir, /quaggamark/));
    a.got.length = 0; a.send({ type: "runtimeAttach", activeId: "i1", incognito: ["i1", "i2"] });
    check((await a.until((m) => m.type === "incognitoEnded", "the end of the other")).id === "i2", "the wrong one ended");
    a.open("i1", { resume: sid, incognito: "hour" }); a.send({ type: "loadTranscript", id: "i1", sessionId: sid, cwd: h.w, requestId: "r", paged: true });
    check(/zebramark one/.test(JSON.stringify(await a.until((m) => m.type === "transcript", "its history"))), "no history");
    check((await a.ask("i1", "two")).data.session_id === sid && h.took("two").config, "not the same chat");
    a.open("i3", { incognito: "leave", resume: "0a1b2c3d-1111-2222-3333-444455556666" }); await a.until((m) => m.type === "incognitoEnded" && m.id === "i3", "one that ended");
    // Left while claude works: the reply waits an hour.
    a.send({ type: "incognitoRule", id: "i1", rule: "leave" }); a.say("i1", "slow words"); a.send({ type: "incognitoRule", id: "i1", rule: "leave", left: true });
    await a.until((m) => m.type === "incognito" && m.left && m.endsIn === null, "left in a turn"); await a.until((m) => m.type === "incognito" && m.left && m.endsIn > 3500e3, "an hour after the reply", 15000);
  },
  async "Save to chats makes an incognito chat one like the others"(h) {
    mkdirSync(join(h.dir, "home/.claude"), { recursive: true });
    const a = await h.app(), b = await h.app("mac"); a.open("i1", { incognito: "end" });
    a.send({ type: "incognitoSave", id: "i1" }); check(!(await a.until((m) => m.type === "incognitoSaved", "an answer")).ok, "nothing to save"); a.got.length = 0;
    const sid = (await a.ask("i1", "Plan the party")).data.session_id; a.send({ type: "incognitoSave", id: "i1" });
    const saved = await a.until((m) => m.type === "incognitoSaved", "saved"); check(saved.ok && saved.title === "Plan the party" && saved.sessionId === sid, JSON.stringify(saved));
    const line = await b.until((m) => m.type === "cloudSessions" && m.sessions.some((s) => s.sessionId === sid), "the other app's list"); check(line.sessions[0].title === "Plan the party", JSON.stringify(line));
    check(files(join(h.dir, "home/.claude/projects"), /Plan the party/).length === 1 && !existsSync(join(h.dir, "state/incognito/c-i1")), "its file");
    await a.ask("i1", "more"); check(h.took("more").resume === sid && !h.took("more").config, "its claude is still incognito");
    await b.until((m) => m.id === "i1" && m.data?.type === "result", "the reply in the other app");
  },
  async "Grok and Gemini have no incognito chats; one nobody wrote in leaves at once"(h) {
    const a = await h.app(); a.open("i1", { agent: "grok", incognito: "leave" }); check(/Claude and ChatGPT only/.test((await a.until((m) => m.type === "error", "a refusal")).message), "the words");
    a.open("i2", { incognito: "leave" }); a.send({ type: "chatWake", id: "i2" }); await h.settle(() => h.up().length === 1, "no claude");
    a.send({ type: "close", id: "i2" }); await h.settle(() => !h.up().length && !existsSync(join(h.dir, "state/incognito/c-i2")), "it is still there");
    a.send({ type: "remoteControl", id: "i2", enabled: true });
  },
};
const ENV = { "settings claude refuses bring a new process, and the prompt goes there once": { FAKE_CLAUDE_REFUSE: "set_model" },
  "an old claude without mcp_set_servers gets them by --mcp-config": { FAKE_CLAUDE_REFUSE: "mcp_set_servers" }, "Stop before claude is up drops that prompt only": { FAKE_CLAUDE_START_MS: "600" },
  "chatWake has the claude up before the prompt": { FAKE_CLAUDE_START_MS: "300" }, "one conversation has one claude, also from two chats": { FAKE_CLAUDE_START_MS: "100" } };
let failed = 0;
for (const [name, test] of Object.entries(tests)) {
  if (args.length && !name.includes(args.join(" "))) continue;
  const h = new Host(ENV[name]); let error;
  try { await h.start(); await test(h); } catch (e) { error = e; failed++; }
  console.log(error ? `✗ ${name}\n    ${error.message}\n    ${h.notes().slice(-14).map((n) => JSON.stringify(n).slice(0, 170)).join("\n    ")}` : `✓ ${name}`);
  if (error && process.env.WARM_LOG) console.log(readFileSync(join(h.dir, "state/host.log"), "utf8").split("\n").filter((l) => !/ claude -p/.test(l)).join("\n")); await h.end("SIGKILL").catch(() => {}); for (const n of h.up()) try { process.kill(n.pid, "SIGKILL"); } catch {}
  // A claude that was just starting (the next spare) still writes here for a moment.
  for (let i = 0; ; i++) try { rmSync(h.dir, { recursive: true, force: true }); break; } catch (e) { if (i === 40) throw e; await sleep(50); }
}
process.exit(failed ? 1 : 0);

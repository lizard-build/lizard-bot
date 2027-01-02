// Lizard Crew's web app (Web/pwa) as an iPhone sees it: the site as build.sh puts it together,
// served with the server's redirect (Web/pwa/Caddyfile), in headless Chrome made to look
// like an iPhone (393 x 798 under the status bar, touch, the home bar's safe area), with a local lizard-bot-host that
// runs the fake claude. Lizard's API is answered in the page. Screenshots and logs go to OUT.
//
//   node Web/test/pwa.mjs [phone|signin|chat] [--out dir] [--host path] [--chrome 9333] [--port 18801] [--origin url]
//
// --origin: the site from elsewhere (the Docker image, say) instead of this file's own server.
//
//   startup   cached messages, draft, attachments and account boundaries
//   harness    Grok and Gemini login, selection, permission, history and reload
//   settings  the Settings window: its four pages, an update, the questions before a change, an agent's files
//   own    the user's own models: added in Settings, picked in the menu, removed. With --live, a
//          real one on Modal (the account in ~/.config/modal.toml pays) and the real claude:
//          --repo owner/model-GGUF, --keep leaves it there
//   ranges   stream video and PDF previews over the connected host
//   sync   empty and cached chat views while connecting, paging and live refresh
//   kept   chats open with the page kept on this device: before the connection, then unchanged,
//          grown, cut back or gone on the host; edits, the reading place, removal and sign-out
//   documents   Markdown, PDF, chat links and downloads
//   phone   signed in: chats, the chat list, a tool ask, settings, push's frames
//   signin  signed out: Lizard's sign-in and back, then the account's sandbox is taken over
//   firstrun  the product page and the first run, for each kind of account (first-run.mjs); a
//             computer with --width 1440
//   ios     the iPhone app's window (window.__botIOS, ios/App/Panel.swift): its storage, its
//           notifications through the relay, a chat, and a new build loaded as the app goes away
//   chat    the Mac app's chat scenario (scenarios.mjs), on the phone
//   site    a deployed site (--origin https://…): the service worker keeps the build, no CSP errors
//   pages   a chat whose last turn is long opens on its newest steps, fills the screen from the
//           pages before, and reads as one reply; a long chat reads back without a stop
//   connect  a dead line, a restart, a sleeping or moved sandbox, prompts without a connection
//   incognito  a chat that is not saved (incognito.mjs), with the Mac on the same host; a phone
//              with --width 390
//   sections  the rail, Kanban, Files as a page, and Bots beside Chats (sections.mjs); a phone with
//             --width 390
//   bots    a bot from its window to its routines, memory, skills, groups and past (bots-page.mjs);
//           a phone with --width 390
//   bar     the line over the composer (bar.mjs): the branch, the changes, agents and commands in
//           the background; a phone with --width 390
//   dictation  the microphone beside the send button (dictation.mjs); a phone with --width 390
//   drop    the connection to the host drops: in the middle of a turn, with a prompt lost on the
//           way, and with a prompt the host got before its ack came back
//   scroll    a sent message goes to the top and stays, also after a drop; the arrow to the end
//   usage     the usage panel: its numbers, the last minute, and that it is drawn once; a phone with
//             --width 390 (also at the end of chat)
//   dots      a chat's dot is the same on the phone and the Mac: running, asking, unread, read,
//             for a chat only the other one made, a turn claude starts itself, and after a reload
//   together  the phone and the Mac app's panel on one host at once: neither takes it from the
//             other, both list the sandbox's past chats, an ask shows on both and leaves both when
//             answered, and a Mac tool from the phone's chat runs on the Mac
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import net from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, existsSync, statSync } from "node:fs";
import { join, extname, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const scenario = argv.find((a) => !a.startsWith("--") && !argv[argv.indexOf(a) - 1]?.startsWith("--")) || "phone";
const OUT = resolve(flag("--out", join(tmpdir(), "lizard-bot-pwa")));
const HOST_BIN = resolve(flag("--host", join(ROOT, "host/target/debug/lizard-bot-host")));
const CHROME = Number(flag("--chrome", 9333));
const WEB_PORT = Number(flag("--port", 18801)), HOST_PORT = WEB_PORT - 10; // --port: beside another run
mkdirSync(OUT, { recursive: true });

// ---- the site, as the server serves it -------------------------------------------------------
const tmp = mkdtempSync(join(tmpdir(), "lizard-bot-pwa-"));
const SITE = join(tmp, "site");
execFileSync(join(ROOT, "Web/pwa/build.sh"), [SITE], { stdio: "inherit" });
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".webp": "image/webp", ".mp4": "video/mp4", ".json": "application/json", ".webmanifest": "application/manifest+json" };
// The site's own Content-Security-Policy (Caddyfile), so the test sees what it blocks (a video
// from a blob, say). Only the local host's port is added for the bridge's WebSocket.
const CSP = readFileSync(join(ROOT, "Web/pwa/Caddyfile"), "utf8").match(/Content-Security-Policy "([^"]+)"/)[1]
  .replace("connect-src 'self'", "connect-src 'self' ws://127.0.0.1:* http://127.0.0.1:*");
// Delay the first visit in two stages, independently of CPU and HTTP speed.
const staged = scenario === "startup" && !flag("--origin");
let releaseApp, releasePanel;
const appGate = new Promise((r) => { releaseApp = r; });
const panelGate = new Promise((r) => { releasePanel = r; });
const server = createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/callback") { res.writeHead(302, { Location: "/src/panel/panel.html?signin=1&" + u.searchParams }); res.end(); return; }
  if (staged && u.pathname.endsWith("/app.js")) await appGate;
  if (staged && /\/(panel\.js|panel\.css)$/.test(u.pathname)) await panelGate;
  const file = join(SITE, decodeURIComponent(u.pathname), u.pathname.endsWith("/") ? "index.html" : "");
  if (!file.startsWith(SITE) || !existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "Content-Type": TYPES[extname(file)] || "application/octet-stream", "Cache-Control": "no-cache",
    ...(extname(file) === ".html" ? { "Content-Security-Policy": CSP } : {}) });
  res.end(readFileSync(file));
});
const ORIGIN = flag("--origin", `http://127.0.0.1:${WEB_PORT}`).replace(/\/$/, "");
if (!flag("--origin")) await new Promise((r) => server.listen(WEB_PORT, "127.0.0.1", r));

// ---- the host ---------------------------------------------------------------------------------
const home = join(tmp, "home"), state = join(tmp, "state"), work = join(tmp, "workspace");
for (const d of [home, state, join(work, "demo-app")]) mkdirSync(d, { recursive: true });
// A chat made earlier on this sandbox (by the Mac, say): cloudSessions lists it to every app.
mkdirSync(join(home, ".claude/projects/-workspace-demo-app"), { recursive: true });
function pastChat(sessionId, content) {
  writeFileSync(join(home, ".claude/projects/-workspace-demo-app", sessionId + ".jsonl"),
    JSON.stringify({ type: "user", cwd: join(work, "demo-app"), sessionId, message: { role: "user", content } }) + "\n");
}
pastChat("0b7e3c1a-past", "Old chat from the Mac");
if (scenario === "pages") {
  const t = (k) => new Date(Date.UTC(2026, 11, 1, 10, 0, k)).toISOString();
  const lines = [
    { type: "user", message: { role: "user", content: "earlier question" }, timestamp: t(0) },
    { type: "assistant", message: { id: "m0", role: "assistant", content: [{ type: "text", text: "earlier answer" }] }, timestamp: t(1) },
    { type: "user", message: { role: "user", content: "build the long thing" }, timestamp: t(2) },
  ];
  for (let k = 1; k <= 30; k++) {
    lines.push({ type: "assistant", message: { id: "m" + k, role: "assistant", content: [{ type: "thinking", thinking: "t".repeat(4000), signature: "s".repeat(1000) }] }, timestamp: t(2 + 2 * k) });
    lines.push({ type: "assistant", message: { id: "m" + k, role: "assistant", content: [{ type: "text", text: "Step " + k + ": doing work" }] }, timestamp: t(2 + 2 * k) });
    lines.push({ type: "assistant", message: { id: "m" + k, role: "assistant", content: [{ type: "tool_use", id: "tool" + k, name: "Bash", input: { command: "echo " + k } }] }, timestamp: t(2 + 2 * k) });
    lines.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool" + k, content: "out " + k + " " + "z".repeat(6000) }] }, timestamp: t(3 + 2 * k) });
  }
  lines.push({ type: "assistant", message: { id: "m31", role: "assistant", content: [{ type: "text", text: "All 30 steps are done." }] }, timestamp: t(70) });
  writeFileSync(join(home, ".claude/projects/-workspace-demo-app", "long-turn.jsonl"), lines.map((l) => JSON.stringify({ ...l, sessionId: "long-turn", cwd: "/workspace/demo-app" })).join("\n") + "\n");
  // Turns with little to read for their size, as an agent's are: a page of them is a few screens.
  const back = [];
  for (let k = 1; k <= 60; k++) {
    const say = (id, block) => back.push({ type: "assistant", message: { id, role: "assistant", content: [block] }, timestamp: t(k) });
    back.push({ type: "user", message: { role: "user", content: "question " + k }, timestamp: t(k) });
    say("b" + k, { type: "thinking", thinking: "t".repeat(4000), signature: "s".repeat(1000) });
    say("b" + k, { type: "tool_use", id: "back" + k, name: "Bash", input: { command: "echo " + k } });
    back.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "back" + k, content: "z".repeat(6000) }] }, timestamp: t(k) });
    say("c" + k, { type: "text", text: "answer " + k + " " + "words of it ".repeat(60) });
  }
  // More chats than keep their rows, in the folder they were made in: Claude can go on with them.
  const made = join(home, ".claude/projects", join(work, "demo-app").replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(made, { recursive: true });
  for (let c = 1; c <= 16; c++) writeFileSync(join(made, "small-" + c + ".jsonl"), [1, 2].flatMap((k) => [
    { type: "user", message: { role: "user", content: `small ${c} question ${k}` }, timestamp: t(c) },
    { type: "assistant", message: { id: `s${c}-${k}`, role: "assistant", content: [{ type: "text", text: `small ${c} answer ${k}` }] }, timestamp: t(c) },
  ]).map((l) => JSON.stringify({ ...l, sessionId: "small-" + c, cwd: join(work, "demo-app") })).join("\n") + "\n");
  writeFileSync(join(home, ".claude/projects/-workspace-demo-app", "read-back.jsonl"), back.map((l) => JSON.stringify({ ...l, sessionId: "read-back", cwd: "/workspace/demo-app" })).join("\n") + "\n");
}
if (scenario === "sync") {
  for (const id of ["alpha", "beta"]) {
    const events = Array.from({ length: 12 }, (_, i) => JSON.stringify({
      type: "user", sessionId: id, cwd: "/workspace/demo-app", timestamp: new Date().toISOString(),
      message: { role: "user", content: id + " message " + (i + 1) },
    }));
    writeFileSync(join(home, ".claude/projects/-workspace-demo-app", id + ".jsonl"), events.join("\n") + "\n");
  }
}
// Chats for "kept", with a reply and a tool call in each turn. More turns are added while the app
// is not connected, as another device would.
const KEPT = ["one", "two", "three", "four", "five", "six"];
// Where the claude of these chats writes too.
const keptDir = join(home, ".claude/projects", join(work, "demo-app").replace(/[^A-Za-z0-9]/g, "-"));
const keptFile = (id) => join(keptDir, id + ".jsonl");
let keptClock = Date.UTC(2026, 11, 1, 10);
function keptTurn(id, k, { open = false, rest = false, size = 1 } = {}) {
  const line = (o) => JSON.stringify({ sessionId: id, cwd: join(work, "demo-app"), timestamp: new Date(keptClock += 1000).toISOString(), ...o }) + "\n";
  const say = (n, content) => line({ type: "assistant", message: { id: `${id}-m${k}-${n}`, role: "assistant", content: [content] } });
  const start = line({ type: "user", message: { role: "user", content: `${id} question ${k}` } }) +
    say(1, { type: "tool_use", id: `${id}-t${k}`, name: "Bash", input: { command: "echo " + k } }) +
    line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `${id}-t${k}`, content: "out " + k }] } });
  const end = say(2, { type: "text", text: (`${id} answer ${k}. ` + "Some more words to read here. ".repeat(12 * size)) });
  return (rest ? "" : start) + (open ? "" : end);
}
if (scenario === "kept") mkdirSync(keptDir, { recursive: true });
if (scenario === "kept") for (const id of KEPT) writeFileSync(keptFile(id), Array.from({ length: 6 }, (_, k) => keptTurn(id, k + 1, { open: id === "three" && k === 5 })).join(""));
// A key of this run's own: a tab left open by an earlier run can't join this host.
const KEY = "test-key-" + Math.random().toString(36).slice(2, 10);
// A one-second 1920x1080 video on the "sandbox", for the viewer's player: bigger than any viewer.
const FILM = readFileSync(join(ROOT, "Web/test/fixtures/tiny.mp4")).toString("base64");
// Two pages with different shapes, so the viewer must redraw when the page changes.
function testPDF(padding = 0) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << >> >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 400] /Resources << >> >>",
  ];
  if (padding) objects.push("<< /Length " + padding + " >>\nstream\n" + "A".repeat(padding) + "\nendstream");
  const count = objects.length + 1;
  let pdf = "%PDF-1.4\n", xref = "xref\n0 " + count + "\n0000000000 65535 f \n";
  for (const [i, obj] of objects.entries()) {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += (i + 1) + " 0 obj\n" + obj + "\nendobj\n";
  }
  return Buffer.from(pdf + xref + "trailer\n<< /Size " + count + " /Root 1 0 R >>\nstartxref\n" + pdf.length + "\n%%EOF\n");
}
const report = testPDF(), plan = Buffer.from("# Plan\n\n**Готово**\n");
writeFileSync(join(work, "demo-app", "report.pdf"), report);
writeFileSync(join(work, "demo-app", "plan.md"), plan);
writeFileSync(join(work, "demo-app", "phone-plan.md"), plan);
writeFileSync(join(work, "demo-app", "notes.txt"), "hello phone search world");
writeFileSync(join(work, "demo-app", "album.txt"), "phone gallery");
const mediaFixtures = {};
if (scenario === "ranges") {
  const free = Buffer.alloc(8 * 1024 * 1024);
  free.writeUInt32BE(free.length);
  free.write("free", 4);
  for (const [name, data, type] of [
    ["large.pdf", testPDF(4 * 1024 * 1024), "application/pdf"],
    ["large.mp4", Buffer.concat([Buffer.from(FILM, "base64"), free]), "video/mp4"],
  ]) {
    const file = join(work, "demo-app", name);
    writeFileSync(file, data);
    const st = statSync(file, { bigint: true });
    const id = [st.dev, st.ino, (st.ctimeNs / 1000000000n) + "." + String(st.ctimeNs % 1000000000n).padStart(9, "0"), st.size].join(":");
    mediaFixtures["/workspace/demo-app/" + name] = ["file", data.length, type, id].join("\t") + "\n";
  }
}
writeFileSync(join(state, "key"), KEY);
// One on Modal, as the host keeps it (saved before a model could be on for both agents). Nothing here reaches Modal.
if (["ownmodal", "newchat"].includes(scenario)) writeFileSync(join(state, "own-models.json"), JSON.stringify({ secret: "s", modal: { id: "ak-x", secret: "as-x" }, models: [{ id: "own-muse", label: "Muse", provider: "modal", agent: "pi",
  repo: "nobody/none-GGUF", file: "none-Q8_0", files: ["none-Q8_0.gguf"], gpu: "L40S", idle: 300, context: 131072, ready: true, baseUrl: "http://127.0.0.1:9" }] }));
const agentEnv = {};
const LIVE = scenario === "own" && argv.includes("--live");
if (LIVE) {
  mkdirSync(join(home, ".config"), { recursive: true });
  writeFileSync(join(home, ".config/modal.toml"), readFileSync(join(process.env.HOME, ".config/modal.toml")), { mode: 0o600 });
}
if (["harness", "firstrun", "newchat"].includes(scenario)) {
  Object.assign(agentEnv, { XAI_API_KEY: scenario === "newchat" ? "test-grok" : "", GEMINI_API_KEY: scenario === "firstrun" ? "" : "test-gemini" });
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  for (const agent of ["grok", "gemini"]) writeFileSync(join(home, ".local/bin", agent),
    '#!/bin/sh\nexec node "' + join(ROOT, "Web/test/fake-acp.mjs") + '" ' + agent + ' "$@"\n', { mode: 0o755 });
}
// The computer that falls asleep: Lizard's key for the pause, and a curl that writes down what the
// host asks Lizard for (and fails while $HOME/no-pause is there).
const curlLog = join(home, "curl.log");
if (scenario === "sleep") {
  agentEnv.LIZARD_BOT_IDLE_MS = "22000"; // an app used in the last 20 s connects again
  mkdirSync(join(home, ".lizard"), { recursive: true });
  writeFileSync(join(home, ".lizard/config.json"), JSON.stringify({ credentials: { accessToken: "session-key" } }));
  writeFileSync(join(state, "config.json"), JSON.stringify({ sandboxId: "test-box", api: "https://lizard.build" }));
  writeFileSync(curlLog, "");
  mkdirSync(join(home, "bin"));
  writeFileSync(join(home, "bin/curl"), '#!/bin/sh\nfor last; do :; done\ncat > /dev/null\necho "$last" >> "$HOME/curl.log"\ncase "$last" in */pause) [ ! -e "$HOME/no-pause" ] || exit 22;; esac\n', { mode: 0o755 });
}
// A computer from before the app asked for a Lizard key: the bots' addresses need one.
if (scenario === "bots") writeFileSync(join(state, "config.json"), JSON.stringify({ sandboxId: "test-box", projectId: "p1", api: "https://lizard.invalid" }));
let hostLog = "";
const startHost = async () => {
const host = spawn(HOST_BIN, ["serve", "--port", String(HOST_PORT), "--state", state], {
  env: { ...process.env, ...agentEnv, HOME: home, LIZARD_BOT_ROOT: work, LIZARD_BOTS_DIR: join(tmp, "bots"), CLAUDE_CODE_TMPDIR: tmp, FAKE_CLAUDE_LOG: join(state, "claude.log"), PATH: (scenario === "bots" ? join(ROOT, "Web/test/bots-bin") + ":" : "") + (scenario === "sleep" ? join(home, "bin") + ":" : "") + (LIVE ? "" : join(ROOT, "Web/test/bin") + ":") + process.env.PATH },
  stdio: ["ignore", "pipe", "pipe"],
});
host.stdout.on("data", (d) => { hostLog += d; });
host.stderr.on("data", (d) => { hostLog += d; });
for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${HOST_PORT}/health`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
return host;
};
let host = await startHost();

// The way to the host: "open", "hold" (a handshake nobody answers yet) or "refuse". gate.dead():
// the connections there are go quiet and stay open, as after a laptop slept.
const GATE_PORT = WEB_PORT - 8;
const gate = { mode: ["sync"].includes(scenario) ? "hold" : "open", tries: 0, pipes: new Set(), held: [],
  set(mode) { gate.mode = mode; if (mode === "open") for (const go of gate.held.splice(0)) go(); },
  drop() { for (const p of gate.pipes) p.end(); },
  dead() { for (const p of gate.pipes) p.dead(); } };
net.createServer((c) => {
  gate.tries++;
  c.on("error", () => {});
  if (gate.mode === "refuse") { c.destroy(); return; }
  const go = () => {
    const up = net.connect(HOST_PORT, "127.0.0.1");
    const pipe = { end() { c.destroy(); up.destroy(); gate.pipes.delete(pipe); }, dead() { c.unpipe(up); up.unpipe(c); up.destroy(); c.resume(); gate.pipes.delete(pipe); } };
    gate.pipes.add(pipe);
    up.on("error", () => pipe.end()); up.on("close", () => { if (gate.pipes.has(pipe)) pipe.end(); }); c.on("close", () => { up.destroy(); gate.pipes.delete(pipe); });
    c.pipe(up); up.pipe(c);
  };
  if (gate.mode === "hold") gate.held.push(go); else go();
}).listen(GATE_PORT, "127.0.0.1");

// ---- Lizard's API, and the signed-in start ----------------------------------------------------
const { seed } = await import("./mock.mjs");
const { mock: firstRunMock } = await import("./first-run.mjs");
const sections = await import("./sections.mjs");
const signedIn = !["signin", "site", "newaccount", "firstrun"].includes(scenario);
const folderItems = [
  { name: "demo-app", dir: true },
  ...(scenario === "files" ? [
    { name: "Clips.zip", size: 11503612 }, { name: "Design", dir: true },
    { name: "Highlights.mp4", size: 94531760 }, { name: "Launch notes.md", size: 1240 },
    { name: "Project plan.pdf", size: 3502486 }, { name: "Research", dir: true },
    { name: "Summer in Lisbon.jpg", size: 2545657 }, { name: "Team photos", dir: true },
    { name: 'The <draft> & "final" ' + "version ".repeat(12) + ".txt", size: 52 },
    ...Array.from({ length: 18 }, (_, i) => ({ name: "Wallpaper " + (i + 1) + ".png", size: 2345680 + i * 111213 })),
  ] : []),
];
const pageScript = `
(() => {
  ${signedIn ? `window.__botTestSeed = ${JSON.stringify(seed(KEY))};` : ""}
  if (${scenario === "ios"}) {
    if (sessionStorage.iosFresh) { delete sessionStorage.iosFresh; sessionStorage.setItem("__ios", "{}"); }
    const kept = JSON.parse(sessionStorage.getItem("__ios")) || window.__botTestSeed;
    window.__botPushRelay = "https://relay.test";
    window.iosCalls = [];
    let on = !!sessionStorage.getItem("__iosPush");
    const phone = { token: "ab".repeat(32), env: "production", auth: "BTBZMqHH6r4Tts7J_aSIgg",
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4" };
    window.__botIOS = Object.freeze({ version: "1.0", oauthPort: 47789, providers: true, storage: JSON.parse(JSON.stringify({ local: kept, session: {} })),
      async call(op, payload) {
        window.iosCalls.push([op, payload]);
        if (op === "storageSet") {
          if (payload.area === "session") return true;
          for (const k of payload.removed) delete kept[k];
          for (const [k, v] of Object.entries(payload.values)) if (v !== null) kept[k] = v;
          sessionStorage.setItem("__ios", JSON.stringify(kept));
          return true;
        }
        if (op === "pushState") return on ? phone : null;
        if (op === "pushEnable") { on = true; sessionStorage.setItem("__iosPush", "1"); return phone; }
        if (op === "pushDisable") { on = false; sessionStorage.removeItem("__iosPush"); return true; }
        if (["openURL", "activity", "turnDone"].includes(op)) return true;
        throw new Error("Unknown op " + op);
      } });
  }
  if (${scenario === "sync"}) {
    window.__botTestSeed.rkChatV2 = { activeId: "alpha", history: [], tabs: ["alpha", "beta"].map(id => ({
      id, sessionId: id, where: "cloud", harness: "claude", title: "Chat " + id, cwd: ${JSON.stringify(join(work, "demo-app"))},
    })) };
  }
  if (${scenario === "kept"}) {
    window.__botTestSeed.rkChatV2 = { activeId: "one", tabs: [{ id: "one", sessionId: "one", where: "cloud", harness: "claude", title: "Chat one", cwd: ${JSON.stringify(join(work, "demo-app"))} },
      { id: "gpt", sessionId: "thr-old", where: "cloud", harness: "codex", title: "Chat gpt", titleEdited: true, cwd: ${JSON.stringify(join(work, "demo-app"))} }],
      history: ${JSON.stringify(KEPT.slice(1))}.map((id, i) => ({ id: "past-" + id, sessionId: id, where: "cloud", harness: "claude", title: "Chat " + id, ts: Date.now() - i * 60000, cwd: ${JSON.stringify(join(work, "demo-app"))} })) };
  }
  if (${scenario === "pages"}) {
    window.__botTestSeed.rkChatV2 = { activeId: "long", history: [], tabs: [{ id: "long", sessionId: "long-turn", where: "cloud",
      harness: "claude", title: "Long turn", cwd: ${JSON.stringify(join(work, "demo-app"))} },
      { id: "back", sessionId: "read-back", where: "cloud", harness: "claude", title: "Read back", cwd: ${JSON.stringify(join(work, "demo-app"))} }] };
  }
  // Someone who picked a folder while there was a menu for it: it is saved, and an empty chat is in it.
  if (${scenario === "newchat"}) {
    window.__botTestSeed.rkChatV2 = { activeId: "empty", history: [], lastWhere: "cloud", lastCloudCwd: "/workspace/demo-app",
      tabs: [{ id: "empty", where: "cloud", harness: "claude", title: "New chat", cwd: "/workspace/demo-app" }] };
  }
  if (${scenario === "startup"}) {
    window.__botTestSeed.rkChatV2 = { activeId: "saved", tabs: [{ id: "saved", where: "cloud", harness: "claude",
      sessionId: "0b7e3c1a-past", cwd: ${JSON.stringify(join(work, "demo-app"))}, title: "Old chat from the Mac", draft: "draft" }] };
  }
  if (${staged}) {
    const prefs = window.__botTestSeed.rkChatV2;
    const scope = JSON.stringify(["u1", "w1", "p1"]);
    window.__botTestSeed.lizardBotLastView = {
      scope, key: JSON.stringify([scope, "claude", prefs.tabs[0].sessionId]), at: Date.now(),
      items: [{ user: true, text: "What did we decide last time?" }, { user: false, text: "We agreed to test the new sidebar on desktop and mobile." }],
    };
    prefs.activeId = "other";
    prefs.tabs.push({ id: "other", where: "cloud", harness: "claude", title: "Another chat", draft: "other draft" });
    prefs.history = [{ id: "past", where: "cloud", title: "Fix <img> sizes", sessionId: "past-older" },
      { id: "duplicate", where: "cloud", title: "Duplicate", sessionId: "0b7e3c1a-past" }];
  }
  // Opened from the Home Screen (phone, chat); signin is Safari, with the hint to install.
  ${signedIn ? `Object.defineProperty(navigator, "standalone", { get: () => true });` : ""}
  const media = ${JSON.stringify(mediaFixtures)};
  window.ranges = [];
  const realFetch = window.fetch.bind(window);
  ${scenario === "firstrun" ? firstRunMock() : ""}
  const folders = {
    "/workspace": ${JSON.stringify(folderItems)},
    "/workspace/demo-app": [{ name: "plan.md", size: ${plan.length} }, { name: "report.pdf", size: ${report.length} }],
  };
  const calls = window.__lizardCalls = [];
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
  window.fetch = async (url, opts) => {
    const u = new URL(String(url), location.href);
    if (u.host === "api.github.com") return json({ tag_name: "v" + (sessionStorage.newest || "0.0.1") });
    if (u.host !== "lizard.build") return realFetch(url, opts);
    const p = u.pathname, m = (opts?.method || "GET").toUpperCase();
    calls.push(m + " " + p);
    const own = await window.__firstRunApi?.(p, m, JSON.parse(opts?.body && p !== "/oauth/token" ? opts.body : "{}"), json);
    if (own) return own;
    if (window.holdList && p.endsWith("/exec") && opts?.body?.includes("exec python3")) {
      await new Promise(r => { window.releaseList = r; });
    }
    if (p === "/oauth/token") return json({ access_token: "signed-in-token", refresh_token: "r1", expires_in: 3600 });
    if (p === "/api/auth/me") {
      await new Promise((r) => setTimeout(r, 450));
      return json({ id: "u1", username: "yura-build" });
    }
    if (p === "/api/workspaces" && sessionStorage.holdHome) await new Promise(r => { window.releaseHome = r; });
    if (sessionStorage.twoHomes) {
      if (p === "/api/workspaces") return json(["w1", "w2"].map((id, i) => ({ id, name: ["Lizard Bot", "Lizard Crew"][i], role: "owner" })));
      if (p === "/api/projects") return json([1, 2].map(i => ({ id: "p" + i, name: ["Lizard Bot", "Lizard Crew"][i - 1], workspaceId: "w" + i })));
      if (p.endsWith("/volumes")) return json([{ name: "bot-data", lastUsedBytes: p.includes(sessionStorage.twoHomes === "moved" ? "/p2/" : "/p1/") ? 4000 : 1, attachedTo: "test-box" }]);
    }
    if (p === "/api/workspaces" && ${scenario === "newaccount"}) return json([]);
    if (p === "/api/workspaces") return json([{ id: "w1", name: "Lizard Crew", slug: "lizard-bot-w1" }, { id: "w2", name: "Other" }]);
    if (p === "/api/projects") return json([{ id: "p1", name: "Lizard Crew", slug: "lizard-bot-p1", workspaceId: "w1" }]);
    if (p === "/api/projects/p1/sandboxes") return json([{ id: "old-box", status: "paused", size: "small", createdAt: "2026-12-01" },
      { id: "test-box", status: "running", size: "big", createdAt: "2026-12-09" },
      { id: "helper-box", status: "running", size: "small", createdAt: "2026-12-25" }]); // an agent's own, newer
    if (p === "/api/projects/p1/volumes" && (opts?.method || "GET") === "GET") return json([{ name: "bot-data", lastUsedBytes: 4000, attachedTo: "test-box" }]);
    if (p === "/api/sandboxes/test-box") return json({ id: "test-box", status: "running", exposedPorts: [{ port: 8790 }], accessToken: "t", ...JSON.parse(sessionStorage.box || "{}") });
    if (p === "/api/sandboxes/test-box/resume") { delete sessionStorage.box; return json({}); }
    if (p === "/api/sandboxes/test-box/exec" && sessionStorage.holdSetup && opts?.body?.includes("lizard-bot-host")) await new Promise(r => { window.releaseSetup = r; });
    if (p === "/api/sandboxes/test-box/expose/8790") return json({ hostname: "test-box-8790.local", accessToken: "t" });
    if (p === "/api/sandboxes/test-box/exec" && opts?.body?.includes("@@UPDATE@@")) {
      (window.updates ??= []).push(opts.body.includes("'1' = 0") ? "now" : "ask");
      await new Promise((r) => setTimeout(r, 600));
      return json({ exitCode: 0, stdout: "@@UPDATE@@" + (window.updateSays || "done") + "\\n" });
    }
    if (p === "/api/sandboxes/test-box/exec") {
      // search.js: the find script, then the viewer's; anything else is the host's setup.
      const cmd = JSON.parse(opts?.body || "{}").cmd || [];
      if (cmd[3] === "search" && /-iname| rg |grep -rliF/.test(cmd[2])) window.shellSearch = true;
      // Run for real, by the test itself (testPictures).
      if (cmd[4]?.startsWith("/workspace/pictures/")) return json(await new Promise((r) => (window.shellAsks ??= []).push({ cmd, r })));
      if (media[cmd[4]]) {
        if (/dd if=/.test(cmd[2])) { window.usedExecChunk = true; return json({ exitCode: 1 }); }
        return json({ exitCode: 0, stdout: media[cmd[4]] });
      }
      if (cmd[3] === "search" && /-iname/.test(cmd[2])) return json({ exitCode: 0, stdout: "name\\tf\\t/workspace/demo-app/phone-plan.md\\nchat\\tf\\t/root/.claude/projects/-workspace-demo-app/0b7e3c1a-past.jsonl\\n" });
      if (cmd[3] === "search" && / rg /.test(cmd[2])) return json({ exitCode: 0, stdout: "text\\tf\\t/workspace/demo-app/notes.txt\\n" });
      if (cmd[3] === "search" && cmd[2].startsWith("exec python3")) {
        const [, , , , , op, path, id] = cmd;
        const ok = data => json({ exitCode: 0, stdout: JSON.stringify(data) });
        if (op === "delete") {
          const parent = path.slice(0, path.lastIndexOf("/")), list = folders[parent];
          const index = list.findIndex(item => parent + "/" + item.name === path);
          if (index < 0 || id !== "entry-" + index) return ok({ error: "This item changed." });
          list.splice(index, 1);
          delete folders[path];
          return ok({});
        }
        if (op !== "list") return ok({ error: "Unexpected operation " + op });
        const list = folders[path] || [];
        const items = list.map((item, i) => ({ id: "entry-" + i, modified: 1765212600000 - i * 61230000, ...item }));
        return ok({ items, total: items.length, writable: true });
      }
      if (cmd[3] === "search" && cmd[4] === "/workspace/demo-app/plan.md") return json({ exitCode: 0, stdout: "file\\t${plan.length}\\ttext/markdown\\tentry-0\\n" + ${JSON.stringify(plan.toString())} });
      if (cmd[3] === "search" && cmd[4] === "/workspace/demo-app/report.pdf") {
        return json({ exitCode: 0, stdout: /dd if=/.test(cmd[2]) ? "${report.toString("base64")}" : "file\\t${report.length}\\tapplication/pdf\\n" });
      }
      if (cmd[3] === "search" && /dd if=/.test(cmd[2])) return json({ exitCode: 0, stdout: cmd[5] === "0" ? "${FILM}" : "" });
      if (cmd[3] === "search" && /\\.mp4$/.test(cmd[4] || "")) return json({ exitCode: 0, stdout: "file\\t${Buffer.from(FILM, "base64").length}\\tvideo/mp4\\n" });
      if (cmd[3] === "search") return json({ exitCode: 0, stdout: "file\\t24\\ttext/plain\\nhello phone search world\\n" });
      return json({ exitCode: 0, stdout: "@@HOST@@0.1.41\\n@@KEY@@${KEY}\\n" });
    }
    if (p === "/api/sandboxes/limits") return json({ tier: "enterprise", limits: null });
    if (p === "/api/billing/subscription") return json({ plan: "enterprise", status: "active" });
    if (p === "/api/sandboxes" && m === "POST") return json({ error: "the test never makes a sandbox" }, 500);
    // Claude's sign-in on the project's Agents page (Web/bot/worker.js).
    if (p === "/api/projects/p1/agents/credentials/claude/login" && m === "POST") return json({ loginId: "login-1", url: "https://claude.ai/oauth/authorize?test=1" });
    if (p === "/api/projects/p1/agents/credentials/claude/login/login-1" && m === "POST" && JSON.parse(opts?.body || "{}").for === "sandboxes") (window.projectHas ||= ["chatgpt"]).push("claude");
    if (p === "/api/projects/p1/agents/credentials/claude/login/login-1" && m === "POST")
      return JSON.parse(opts?.body || "{}").code === "good-code-123" ? json({ connected: true, account: "me@example.com" }) : json({ error: "Invalid code" }, 400);
    if (p === "/api/studio/agent-env" && m === "POST") {
      (window.sharedLogins ||= []).push(JSON.parse(opts?.body || "{}").signedIn || "");
      return json({ written: ["CLAUDE_CODE_OAUTH_TOKEN"], connected: window.projectHas || ["chatgpt"], claudeOwn: true });
    }
    return json({});
  };
  // The ops the page asks of app.js, as mock.mjs logs them for the Mac app's scenarios.
  let native;
  Object.defineProperty(window, "__botNative", { configurable: true, get: () => native, set(v) {
    const call = v.call.bind(v);
    v.calls = [];
    v.call = (op, payload) => { v.calls.push([op, payload]); return call(op, payload); };
    native = v;
  } });
  // The host here is a development build: Settings' update needs a release.
  if (${scenario === "settings"}) {
    const parse = JSON.parse;
    JSON.parse = function () { const v = parse.apply(this, arguments); if (v?.type === "ready" && v.build) v.build = sessionStorage.build || "0.1.231"; return v; };
  }
  const RealWS = window.WebSocket;
  window.WebSocket = class extends RealWS {
    constructor(url, protocols) {
      const u = new URL(url);
      if (u.hostname === "test-box-8790.local") url = "ws://127.0.0.1:${GATE_PORT}" + u.pathname + u.search;
      super(url, protocols);
      (window.__bridges ??= []).push(this);
      // "drop": a page of history the host read at once and the line brings late.
      if (${scenario === "drop"}) this.addEventListener("message", (e) => {
        if (!window.__lateHistory || typeof e.data !== "string") return;
        const lines = e.data.split("\\n"), page = lines.filter((l) => l.startsWith('{') && JSON.parse(l).type === "transcript");
        if (!page.length) return;
        const ms = window.__lateHistory; window.__lateHistory = 0;
        e.stopImmediatePropagation();
        const rest = lines.filter((l) => !page.includes(l));
        if (rest.length) this.dispatchEvent(new MessageEvent("message", { data: rest.join("\\n") }));
        setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: page.join("\\n") })), ms);
      });
    }
    send(data) {
      const m = JSON.parse(data);
      // "drop": the connection dies with the next prompt, before it ("lost") or after it ("heard").
      if (m.type === "prompt" && window.__dropPrompt) {
        const how = window.__dropPrompt;
        window.__dropPrompt = null;
        if (how === "heard") super.send(data);
        this.close();
        return;
      }
      if (m.type === "cloudRange") window.ranges.push(m);
      (window.__sentTypes ??= []).push(m.type);
      if (m.type === "runtimeAttach") window.attachedChat = m.activeId;
      if (m.type === "loadTranscript") (window.__historyAsks ??= []).push({ cursor: m.cursor ?? null, pageBytes: m.pageBytes, sessionId: m.sessionId, ifRevision: m.ifRevision, bg: String(m.requestId).startsWith("bot-read-") });
      // "drop": the host's answer about the past comes after what the turn does now.
      if (m.type === "loadTranscript" && window.__holdHistory) { const ms = window.__holdHistory; window.__holdHistory = 0; setTimeout(() => super.send(data), ms); return; }
      if (m.type === "rewind") (window.__rewinds ??= []).push(m);
      // A host from before ifRevision never sees it.
      if (m.ifRevision && sessionStorage.oldHost) { delete m.ifRevision; data = JSON.stringify(m); }
      if (${scenario === "sync"} && m.type === "loadTranscript") {
        (window.readHistory ??= []).push(m);
        window.notifyChange = sessionId => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
          type: "cloudSessions", reqId: "live", sessions: [{ sessionId, updatedAt: Date.now(), tab: "another" }],
        }) }));
      }
      super.send(data);
    }
  };
})();`;

// ---- Chrome, as an iPhone -------------------------------------------------------------------
// Tabs an earlier run left on these ports (it was stopped halfway) go first.
for (const t of await (await fetch(`http://127.0.0.1:${CHROME}/json/list`)).json()) {
  if (t.type === "page" && [WEB_PORT - 1, WEB_PORT, WEB_PORT + 1].some((n) => t.url.startsWith(`http://127.0.0.1:${n}/`))) await fetch(`http://127.0.0.1:${CHROME}/json/close/${t.id}`).catch(() => {});
}
const target = await (await fetch(`http://127.0.0.1:${CHROME}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
let seq = 0; const waiting = new Map(); const log = []; const paused = [];
const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.rej(new Error(m.error.message)) : w.res(m.result); return; }
  if (m.method === "Runtime.consoleAPICalled") log.push(`[${m.params.type}] ` + m.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
  if (m.method === "Log.entryAdded") log.push(`[${m.params.entry.source}:${m.params.entry.level}] ${m.params.entry.text}${m.params.entry.source === "network" ? " " + (m.params.entry.url || "") : ""}`);
  if (m.method === "Runtime.exceptionThrown") log.push("[exception] " + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  if (m.method === "Input.dragIntercepted") sections.drags.shift()?.(m.params.data);
  // Lizard's sign-in page: it signs the user in at once and sends them back with a code.
  if (m.method === "Fetch.requestPaused") {
    const u = new URL(m.params.request.url);
    paused.push(u.href);
    // Google's and GitHub's sign-in goes on to the same page.
    const asked = u.searchParams.has("redirect") ? new URL(u.searchParams.get("redirect"), u) : u;
    const to = new URL(asked.searchParams.get("redirect_uri") || ORIGIN + "/callback");
    to.searchParams.set("code", "test-code");
    to.searchParams.set("state", asked.searchParams.get("state") || "");
    cdp("Fetch.fulfillRequest", { requestId: m.params.requestId, responseCode: 302, responseHeaders: [{ name: "Location", value: to.href }] }).catch(() => {});
  }
};
await new Promise((r) => (ws.onopen = r));
await cdp("Runtime.enable"); await cdp("Page.enable"); await cdp("Log.enable");
// An iPhone 15/16 Pro with the app's opaque status bar: the page starts under it (852 - 54 pt).
// "desktop": a computer's browser window, with a mouse and no notch.
const DESK = scenario === "desktop" || (["startup", "files", "sync", "ranges", "harness", "pages", "kept", "newchat", "incognito", "bar", "dictation", "own", "ownmodal", "usage", "settings", "asks", "sections", "bots"].includes(scenario) || scenario === "firstrun" && !!flag("--width")) && Number(flag("--width", 1440)) >= 900;
const W = Number(flag("--width", DESK ? 1440 : 390)), H = Number(flag("--height", DESK ? 900 : 844));
if (DESK) {
  await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
} else {
  await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 3, mobile: true });
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await cdp("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1", platform: "iPhone" });
  await cdp("Emulation.setSafeAreaInsetsOverride", { insets: { top: 47, bottom: 34, left: 0, right: 0 } }).catch(() => log.push("[note] no safe-area override in this Chrome"));
}
await cdp("Fetch.enable", { patterns: ["oauth/authorize", "api/auth/google", "api/auth/github"].map((p) => ({ urlPattern: `https://lizard.build/${p}?*`, requestStage: "Request" })) });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: pageScript });
// A fresh origin each run: no storage left from the last one.
await cdp("Storage.clearDataForOrigin", { origin: ORIGIN, storageTypes: "all" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const evaluate = async (expression) => {
  const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
let shot = 0;
// A background tab in headless Chrome may never paint: bring this one to the front first.
const front = () => fetch(`http://127.0.0.1:${CHROME}/json/activate/${target.id}`).catch(() => {});
const screenshot = async (name) => {
  await front();
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  const file = join(OUT, `${String(++shot).padStart(2, "0")}-${name}.png`);
  writeFileSync(file, Buffer.from(r.data, "base64"));
  return file;
};
const waitFor = async (expression, ms = 15000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { try { if (await evaluate(expression)) return true; } catch {} await sleep(200); }
  throw new Error("Timed out waiting for " + expression);
};
const type = async (text) => { await cdp("Input.insertText", { text }); };
// On the phone Enter makes a new line (phone.js); a phone user sends with the arrow.
// Where an element is, and whether a press in its middle reaches it.
const place = (sel) => evaluate(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => e.getClientRects().length); if (!e) return null;
  const r = e.getBoundingClientRect(), at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, free: at === e || e.contains(at) }; })()`);
// The Settings window at one of its four pages: a tab on a computer, a row of the first list on a phone.
async function openSettingsAt(label) {
  await evaluate(`(() => { if (document.getElementById("settings-overlay").classList.contains("hidden")) document.getElementById("settings-btn").click(); })()`);
  await waitFor(`!document.getElementById("settings-overlay").classList.contains("hidden")`);
  if (DESK) return evaluate(`[...document.querySelectorAll("#settings-tabs button")].find((b) => b.textContent === ${JSON.stringify(label)}).click()`);
  for (let i = 0; i < 4 && await evaluate(`!document.querySelector(".bot-set-back").hidden`); i++) await evaluate(`document.querySelector(".bot-set-back").click()`);
  await evaluate(`[...document.querySelectorAll('#settings-body [data-key^="tab:"]')].find((b) => b.querySelector(".bot-set-name").textContent === ${JSON.stringify(label)}).click()`);
}
// Every page of Settings has its own content, and nothing in it is cut off or too small for a thumb.
async function settingsTabs() {
  const pages = [];
  for (const label of ["General", "Computer", "Agents", "Models"]) {
    await openSettingsAt(label);
    const seen = await evaluate(`(() => { const body = document.getElementById("settings-body"), all = body.getBoundingClientRect(), row = document.getElementById("settings-tabs").getBoundingClientRect();
      const out = [...body.querySelectorAll("button, select, input, .bot-set-name"), ...(${DESK} ? document.querySelectorAll("#settings-tabs button") : [])].filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.right > all.right + 0.5 || r.left < all.left - 0.5); });
      const small = ${DESK} ? [] : [...body.querySelectorAll("button:not(.settings-switch), select, input")].filter((e) => { const r = e.getBoundingClientRect(); return r.height && r.height < 43.5; });
      return { cut: out.map((e) => e.outerHTML.slice(0, 90)), small: small.map((e) => e.outerHTML.slice(0, 90)), page: body.innerText, title: document.querySelector(".settings-title").textContent }; })()`);
    if (seen.cut.length) throw new Error(label + " is cut off: " + seen.cut[0]);
    if (seen.small.length) throw new Error(label + " is too small to press: " + seen.small[0]);
    if (!DESK && seen.title !== label) throw new Error("The header says " + seen.title);
    if (pages.includes(seen.page)) throw new Error(label + " shows another page");
    pages.push(seen.page);
  }
  return "four pages";
}
const key = async (k) => {
  if (k === "Enter" && await evaluate(`document.activeElement?.id === "composer-input" && document.getElementById("slash-menu").classList.contains("hidden") && !!document.getElementById("composer-input").value.trim()`)) {
    await evaluate(`document.getElementById("send-btn").click()`);
    return;
  }
  const codes = { Enter: 13 };
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: codes[k] || 0, text: k === "Enter" ? "\r" : undefined });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: codes[k] || 0 });
};
const tap = async (selectorExpr) => {
  const box = await evaluate(`(() => { const e = ${selectorExpr}; if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!box) throw new Error("nothing to tap: " + selectorExpr);
  await front();
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x, y: box.y }] });
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(350);
};

const results = [];
let failed = false;
async function step(name, fn, ms = LIVE ? 1800000 : 90000) {
  try {
    const v = await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error(`step took over ${ms / 1000} s`)), ms))]);
    results.push({ name, ok: true, v }); console.log("PASS", name, v ?? "");
  }
  catch (e) {
    failed = true; results.push({ name, ok: false, error: e.message }); console.log("FAIL", name, e.message);
    await screenshot("failed-" + name.replace(/\W+/g, "-").slice(0, 40)).catch(() => {});
  }
}
const opened = `document.getElementById("panel-startup")?.hidden && !!document.querySelector("textarea")`;

// The Mac app's window (the same site with mock.mjs's window.__botMac, as the app gives it) in a
// second tab, on the same host: for "together". Its own port: storage of its own, as in the app.
async function macPanel() {
  const { nativeMock, lizardMock } = await import("./mock.mjs");
  const MAC_PORT = WEB_PORT + 1;
  const macServer = createServer(server.listeners("request")[0]);
  await new Promise((r) => macServer.listen(MAC_PORT, "127.0.0.1", r));
  const t = await (await fetch(`http://127.0.0.1:${CHROME}/json/new?about:blank`, { method: "PUT" })).json();
  const sock = new WebSocket(t.webSocketDebuggerUrl);
  let n = 0; const wait = new Map();
  const call = (method, params = {}) => new Promise((res, rej) => { const id = ++n; wait.set(id, { res, rej }); sock.send(JSON.stringify({ id, method, params })); });
  sock.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && wait.has(m.id)) { const w = wait.get(m.id); wait.delete(m.id); m.error ? w.rej(new Error(m.error.message)) : w.res(m.result); } };
  await new Promise((r) => (sock.onopen = r));
  await call("Page.enable"); await call("Runtime.enable");
  await call("Emulation.setDeviceMetricsOverride", { width: 1180, height: 780, deviceScaleFactor: 1, mobile: false });
  // The Mac tools it runs, kept across a reload of the page.
  const ops = `(() => { const n = window.__botMac, call = n.call.bind(n);
    n.call = (op, p) => {
      if (op === "browserOp") sessionStorage.setItem("__ops", (sessionStorage.getItem("__ops") || "") + p.op + ",");
      return call(op, p);
    }; })();`;
  await call("Page.addScriptToEvaluateOnNewDocument", { source: nativeMock(KEY) + "\n" + ops + "\n" + lizardMock(HOST_PORT) });
  await call("Storage.clearDataForOrigin", { origin: `http://127.0.0.1:${MAC_PORT}`, storageTypes: "all" });
  await call("Page.navigate", { url: `http://127.0.0.1:${MAC_PORT}/src/panel/panel.html?mode=tab&sourceWindowId=1` });
  const ev = async (expression) => {
    const r = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  return {
    evaluate: ev,
    async waitFor(expression, ms = 15000) {
      const until = Date.now() + ms;
      while (Date.now() < until) { try { if (await ev(expression)) return true; } catch {} await sleep(200); }
      throw new Error("Timed out on the Mac waiting for " + expression);
    },
    async screenshot(name) {
      await fetch(`http://127.0.0.1:${CHROME}/json/activate/${t.id}`).catch(() => {});
      const r = await call("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(OUT, `${String(++shot).padStart(2, "0")}-${name}.png`), Buffer.from(r.data, "base64"));
    },
    type: (text) => call("Input.insertText", { text }),
    async key(k) {
      await call("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: k === "Enter" ? 13 : 0, text: k === "Enter" ? "\r" : undefined });
      await call("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: k === "Enter" ? 13 : 0 });
    },
    async close() { await fetch(`http://127.0.0.1:${CHROME}/json/close/${t.id}`).catch(() => {}); macServer.close(); },
  };
}

async function testDocuments() {
  await waitFor(opened, 20000);
  await waitFor('!!window.__botDownload && !!window.__botSearch', 10000);
  // Include bytes above 127 and padding. Older WebKit versions use the loop.
  await evaluate(`(() => {
    const original = Uint8Array.fromBase64;
    const check = () => {
      const bytes = window.__botSearch.bytes("  AH+A/w==  ");
      if (bytes.join(",") !== "0,127,128,255") throw new Error("Wrong decoded bytes");
    };
    check();
    if (original) {
      try { Uint8Array.fromBase64 = undefined; check(); }
      finally { Uint8Array.fromBase64 = original; }
    }
  })()`);
  await cdp("Page.setDownloadBehavior", { behavior: "allow", downloadPath: tmp });
  async function checkDownload(name, expected) {
    for (let i = 0; i < 50 && !existsSync(join(tmp, name)); i++) await sleep(100);
    if (!readFileSync(join(tmp, name)).equals(expected)) throw new Error("Wrong bytes for " + name);
  }
  const click = (selector) => evaluate(`document.querySelector('${selector}').click()`);
  await evaluate(`window.__botSearch.view("/workspace/demo-app/", true, "")`);
  await waitFor('document.querySelectorAll(".phone-viewer-entry").length === 2');
  await click('.phone-viewer-entry .files-more');
  await click('.files-menu .files-download');
  await checkDownload("plan.md", plan);
  await click('.phone-viewer-entry .phone-search-row');
  await waitFor('!!document.querySelector(".phone-viewer .md strong")');
  await click('.phone-viewer-toggle');
  if (await evaluate('document.querySelector(".phone-viewer-text").textContent') !== plan.toString()) throw new Error("Markdown source differs");
  await click('.phone-viewer-back');
  await waitFor('!!document.querySelector(".phone-viewer-entry")');
  await click('.phone-viewer-entry:last-child .phone-search-row');
  await waitFor('!!document.querySelector(".pdf-page:not([aria-busy]) canvas")');
  await click('button[aria-label="Next page"]');
  await waitFor('!!document.querySelector(".pdf-page:not([aria-busy]) canvas[aria-label=\'Page 2\']")');
  await click('button[aria-label="Zoom in"]');
  await waitFor('document.querySelector(".pdf-page canvas").offsetWidth > document.querySelector(".pdf-page").clientWidth');
  await click('.phone-viewer-actions .files-more');
  await click('.files-menu .files-download');
  await checkDownload("report.pdf", report);
  await click('.phone-viewer-back');
  await click('.phone-viewer-back');
  await evaluate(`(() => {
    const node = document.createElement("div");
    node.innerHTML = RKRender.inlineMarkdown("[**Plan**](/workspace/demo-app/plan.md)");
    document.querySelector(".chat-messages:not(.hidden)").appendChild(node);
    node.querySelector("a.path strong").click();
    node.remove();
  })()`);
  await waitFor('!!document.querySelector(".phone-viewer .md strong")');
  await click('.phone-viewer-back');
  await cdp("Page.setDownloadBehavior", { behavior: "default" });
}

// The viewer's own script in bash, on files that are there, without the file command: not every
// sandbox has it, and without it every picture had "No preview".
async function testPictures() {
  const pictures = join(work, "pictures"), bin = join(tmp, "no-file");
  mkdirSync(pictures);
  mkdirSync(bin);
  writeFileSync(join(bin, "file"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
  let done = false;
  const shell = (async () => {
    while (!done) {
      const cmds = JSON.parse(await evaluate("JSON.stringify((window.shellTaken = (window.shellAsks || []).splice(0)).map((a) => a.cmd))"));
      const answers = cmds.map(([sh, c, script, name, path, ...args]) => {
        const r = spawnSync(sh, [c, script, name, path.replace("/workspace", work), ...args], { encoding: "utf8", env: { ...process.env, PATH: bin + ":" + process.env.PATH } });
        return { exitCode: r.status, stdout: r.stdout };
      });
      if (cmds.length) await evaluate(`${JSON.stringify(answers)}.forEach((a, i) => window.shellTaken[i].r(a))`);
      await sleep(50);
    }
  })();
  const open = (name) => evaluate(`window.__botSearch.view("/workspace/pictures/${name}", false, "")`);
  const back = () => evaluate('document.querySelector(".phone-viewer-back").click()');
  try {
    const draw = (type, side) => evaluate(`(() => {
      const c = Object.assign(document.createElement("canvas"), { width: ${side}, height: ${side} }), g = c.getContext("2d"), d = g.createImageData(${side}, ${side});
      for (let i = 0; i < d.data.length; i++) d.data[i] = i % 4 === 3 ? 255 : Math.random() * 256;
      g.putImageData(d, 0, 0);
      return c.toDataURL("${type}").split(",")[1];
    })()`);
    for (const [name, type, side] of [["small.png", "image/png", 40], ["photo.JPG", "image/jpeg", 40], ["shot.webp", "image/webp", 40], ["no-ending", "image/png", 40], ["big.png", "image/png", 500]]) {
      writeFileSync(join(pictures, name), Buffer.from(await draw(type, side), "base64"));
      await open(name);
      await waitFor(`document.querySelector(".phone-viewer-title b").textContent === "${name}" && document.querySelector(".phone-viewer-body img")?.naturalWidth === ${side}`);
      if (name === "small.png") await screenshot("picture");
      await back();
    }
    writeFileSync(join(pictures, "drawing.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><path d="M0 0h40v40z"/></svg>');
    await open("drawing.svg");
    await waitFor('document.querySelector(".phone-viewer-body img")?.naturalWidth === 40');
    await back();
    writeFileSync(join(pictures, "broken.png"), Buffer.from("89504e470d0a1a0a00000000", "hex"));
    await open("broken.png");
    await waitFor('document.querySelector(".phone-viewer-body").innerText.includes("Could not show this file")');
    await back();
  } finally {
    done = true;
    await shell;
    rmSync(pictures, { recursive: true });
  }
}

async function testIncognito(mac) {
  const reload = async () => { await cdp("Page.reload", {}); await sleep(1000); await waitFor(opened, 20000); };
  if (!mac) await reload(); // the scenario before it leaves settings open, say
  await (await import("./incognito.mjs")).default({ step, evaluate, waitFor, screenshot, sleep, type, cdp, front, state, home, desk: DESK, mac, reload });
}

// The usage panel (Web/pwa/usage.inc.js) of the chat on screen.
async function usageSteps() {
  const menu = `document.getElementById("usage-menu")`;
  const click = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`);
  await step("the usage panel opens with its numbers, and nothing in it is cut off", async () => {
    await evaluate(`document.querySelector("textarea").focus()`);
    await type("usage 182k 78 94");
    if (DESK) await key("Enter"); else await click("#send-btn");
    await waitFor(`document.getElementById("usage-btn").title.includes("91%")`, 20000);
    if (!DESK) await click(".phone-more");
    await click("#usage-btn");
    await waitFor(`/^\\d+%$/.test(${menu}.querySelector(".bot-use-name.cpu b")?.textContent)`, 5000);
    await sleep(2600); // two readings make a line
    await screenshot("usage");
    const got = await evaluate(`${menu}.innerText.split(/\\n+/).map((t) => t.trim()).filter(Boolean)`);
    const want = [/^Context$/, /^91%$/, /^182k of 200k$/, /^5 hours$/, /^78%$/, /^resets (tomorrow at )?\d{1,2}:\d{2}/, /^Week$/, /^94%$/, /^resets in 3 days at \d{1,2}:\d{2}/, /^CPU$/, /^\d+%$/, /^\d+ vCPU$/, /^Memory$/, /^\d+%$/, /^[\d.]+ GB$/,
      /^1 min ago$/, /^now$/, /^Disk$/, /^[\d.]+ of [\d.]+ GB$/, /^\d+%$/];
    if (got.length !== want.length || want.some((w, i) => !w.test(got[i]))) throw new Error(got.join(" | "));
    const bars = await evaluate(`[...${menu}.querySelectorAll(".bot-use-cells .bot-use-bar i")].map((i) => i.className + " " + i.style.width).join()`);
    if (bars !== "high 91%,near 78%,high 94%") throw new Error(bars);
    if (!await evaluate(`document.getElementById("usage-btn").classList.contains("high")`)) throw new Error("the ring is not red");
    // The row's widest numbers: a busy sandbox with a lot of memory.
    await evaluate(`${menu}.querySelectorAll(".bot-use-live .bot-use-name").forEach((e, i) => { e.querySelector("b").textContent = "100%"; e.querySelector(".bot-use-dim").textContent = i ? "128 GB" : "64 vCPU"; })`);
    // And the widest time, whatever the clock says now.
    await evaluate(`[...${menu}.querySelectorAll(".bot-use-cells .bot-use-note")].filter((e) => /^resets \\d/.test(e.textContent)).forEach((e) => (e.textContent = "resets 10:08 PM"))`);
    const cut = await evaluate(`[...${menu}.querySelectorAll("*")].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX === "hidden").map((e) => e.textContent)`);
    if (cut.length) throw new Error("cut off: " + cut.join(", "));
    return got.join(" | ");
  });
  await step("the graph moves on by itself, and the panel stays the one that was drawn", async () => {
    await evaluate(`${menu}.querySelectorAll("*").forEach((e) => (e.kept = true))`);
    const d = `${menu}.querySelector("path.cpu").getAttribute("d")`, was = await evaluate(d);
    await waitFor(`${d} !== ${JSON.stringify(was)}`, 6000);
    const fresh = await evaluate(`[...${menu}.querySelectorAll("*")].filter((e) => !e.kept).length`);
    if (fresh) throw new Error(fresh + " new elements");
  });
  await step("a point in the past shows its own numbers", async () => {
    const axis = `${menu}.querySelector(".bot-use-live > .bot-use-note").innerText`;
    await evaluate(`(() => { const p = ${menu}.querySelector(".bot-use-plot"), r = p.getBoundingClientRect();
      p.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: r.left + 1, clientY: r.top + 9 })); })()`);
    const at = await evaluate(axis);
    await screenshot("usage-past");
    if (!/[1-9]\d* s ago/.test(at)) throw new Error(at);
    await evaluate(`${menu}.querySelector(".bot-use-plot").dispatchEvent(new PointerEvent("pointerleave"))`);
    if (!/now/.test(await evaluate(axis))) throw new Error("it stayed in the past");
    return at.replace(/\s*\n\s*/g, " | ");
  });
}

async function phonePages(box) {
  // Safari on an iPhone moves the chat by itself under a finger: a scroll set meanwhile makes it jump.
  await step("nothing goes in above and no scroll is set while a finger moves the chat", async () => {
    const show = '__botPhone.openChat("back")';
    await waitFor(opened, 20000);
    await evaluate(show);
    await waitFor(`${box}?.textContent.includes("answer 60 ")`, 20000); await sleep(1500); // read, so kept here
    await evaluate("window.oldPage = true");
    await cdp("Page.reload");
    await waitFor(`!window.oldPage && ${opened}`, 20000);
    await evaluate(`window.__holdHistory = 400; __botPhone.openChat("back")`);
    await waitFor(`${box}?.textContent.includes("answer 60 ")`, 20000);
    const touch = (type, y) => cdp("Input.dispatchTouchEvent", { type, touchPoints: y == null ? [] : [{ x: 200, y }] });
    const rows = `${box}.querySelectorAll(":scope > .msg").length`;
    await touch("touchStart", 200);
    await evaluate(`(() => { const own = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop"); window.__sets = []; window.__setsOff = () => Object.defineProperty(Element.prototype, "scrollTop", own);
      Object.defineProperty(Element.prototype, "scrollTop", { ...own, set(v) { if (this.classList.contains("chat-messages")) window.__sets.push((new Error().stack || "").split("\\n")[2]?.trim().slice(0, 80)); own.set.call(this, v); } }); })()`);
    const before = await evaluate(rows);
    let y = 200;
    for (let i = 0; i < 40; i++) { y += i % 20 < 10 ? 12 : 1; await touch("touchMove", y); await sleep(25); }
    await sleep(600); // held still: no scroll event, and still a finger on it
    const during = await evaluate(`({ rows: ${rows}, sets: window.__sets.slice(), end: ${box}.scrollHeight - ${box}.scrollTop - ${box}.clientHeight })`);
    const at = `(() => { const b = ${box}, top = b.getBoundingClientRect().top, m = [...b.querySelectorAll(":scope > .msg")].find((x) => x.getBoundingClientRect().bottom > top); return m.textContent.slice(0, 20) + "|" + Math.round(m.getBoundingClientRect().top); })()`;
    await touch("touchEnd");
    await sleep(30);
    const place = await evaluate(at);
    await waitFor(`${rows} > ${before}`, 5000);
    await sleep(300);
    const after = await evaluate(`(window.__setsOff(), window.__holdHistory = 0, ${at})`);
    if (during.rows !== before || during.sets.length || during.end < 50 || after.split("|")[0] !== place.split("|")[0] || Math.abs(after.split("|")[1] - place.split("|")[1]) > 1) throw new Error(JSON.stringify({ before, during, place, after }));
    return `${before} rows under the finger, ${await evaluate(rows)} after`;
  });
  await step("a picture that loads above the reader leaves the words where they are", async () => {
    const got = await evaluate(`(async () => { const b = ${box}, wait = (ms) => new Promise((r) => setTimeout(r, ms));
      b.style.overflowAnchor = "none"; // as Safari on iOS 18
      const top = b.getBoundingClientRect().top, rows = [...b.querySelectorAll(":scope > .msg")], at = rows.findIndex((x) => x.getBoundingClientRect().bottom > top);
      const pic = document.createElement("div"); pic.className = "bubble-thumbs"; rows[at - 1].append(pic); await wait(200);
      const was = rows[at].getBoundingClientRect().top; pic.style.cssText = "flex: none; width: 90px; height: 160px"; const moved = rows[at].getBoundingClientRect().top - was; await wait(200);
      const now = rows[at].getBoundingClientRect().top; pic.remove(); b.style.overflowAnchor = ""; return { moved, off: now - was }; })()`);
    if (got.moved < 40 || Math.abs(got.off) > 1) throw new Error(JSON.stringify(got));
    return JSON.stringify(got);
  });
}
const scenarios = {
  async asks() {
    const reload = async () => { await cdp("Page.reload", {}); await sleep(1000); await waitFor(opened, 20000); };
    await step("opens on the chat", async () => { await waitFor(opened, 20000); await waitFor("window.__botConnected()", 20000); await sleep(800); });
    await (await import("./asks.mjs")).default({ step, evaluate, waitFor, screenshot, sleep, type, cdp, front, work, desk: DESK, reload });
  },
  async sections() {
    const reload = async () => { await cdp("Page.reload", {}); await sleep(1000); await waitFor(opened, 20000); };
    await step("opens on the chat", async () => { await waitFor(opened, 20000); });
    await sections.default({ step, evaluate, waitFor, screenshot, sleep, type, cdp, front, desk: DESK, reload, opened });
  },
  async bots() {
    const reload = async () => { await cdp("Page.reload", {}); await sleep(1000); await waitFor(opened, 20000); };
    await step("opens on the chat", async () => { await waitFor(opened, 20000); });
    await (await import("./bots-page.mjs")).default({ step, evaluate, waitFor, screenshot, sleep, type, cdp, front, desk: DESK, reload, dir: join(tmp, "bots"), state });
  },
  async bar() {
    const reload = async () => { await cdp("Page.reload", {}); await sleep(1000); await waitFor(opened, 20000); };
    await step("opens on the chat", async () => { await waitFor(opened, 20000); });
    await (await import("./bar.mjs")).default({ step, evaluate, waitFor, screenshot, sleep, type, cdp, front, work, desk: DESK, reload });
  },
  async dictation() {
    await step("opens on the chat", async () => { await waitFor(opened, 20000); await waitFor(`window.__botSupports("tidy")`, 20000); });
    await (await import("./dictation.mjs")).default({ step, evaluate, waitFor, screenshot, sleep, type, cdp, front, desk: DESK, state, home });
  },
  async incognito() {
    await step("opens signed in and connects", async () => {
      await waitFor(opened, 20000);
      await waitFor(`!!document.getElementById("harness-btn")?.getClientRects().length`, 15000);
      await sleep(1500);
    });
    const mac = await macPanel();
    await mac.waitFor(`document.getElementById("panel-startup")?.hidden && !!document.querySelector("textarea")`, 20000);
    await testIncognito(mac);
    await mac.close();
  },
  async ranges() {
    await waitFor(opened, 20000);
    await waitFor('window.__botSupports?.("previewRanges") && !!navigator.serviceWorker.controller', 20000);
    const viewer = 'document.querySelector(".phone-viewer:not([hidden])")';
    const close = () => evaluate(`${viewer}.querySelector(".phone-viewer-back").click()`);
    await step("open a large PDF without downloading the middle", async () => {
      await evaluate('window.__botSearch.view("/workspace/demo-app/large.pdf", false, "")');
      await waitFor('!!document.querySelector(".pdf-page:not([aria-busy]) canvas")');
      await evaluate('document.querySelector(\'button[aria-label="Next page"]\').click()');
      await waitFor('!!document.querySelector(".pdf-page:not([aria-busy]) canvas[aria-label=\'Page 2\']")');
      const count = await evaluate('window.ranges.reduce((n,m) => n+m.length,0)');
      if (!count || count >= 4 * 1024 * 1024 || await evaluate("!!window.usedExecChunk")) throw Error("PDF downloaded in full");
      await screenshot("partial-pdf");
      await close();
      return count + " bytes";
    });
    await step("stream a video, seek by range, reject invalid or expired requests", async () => {
      await evaluate('window.ranges = []; window.__botSearch.view("/workspace/demo-app/large.mp4", false, "")');
      await waitFor('document.querySelector(".phone-viewer video")?.readyState >= 1', 15000);
      const state = await evaluate(`(async () => {
        const video = document.querySelector(".phone-viewer video");
        window.lastVideo = video.src;
        const get = s => fetch(video.src, {headers:{Range:s}});
        const r = await get("bytes=4-7");
        return { streamed: video.src.includes("/__preview/"), size: window.ranges.reduce((n,m) => n + m.length,0),
          width: video.videoWidth, status:r.status, bytes:await r.text(), cached:r.headers.get("Cache-Control"),
          suffix: (await (await get("bytes=-9")).arrayBuffer()).byteLength, invalid:(await get("bytes=90000000-")).status };
      })()`);
      if (!state.streamed || state.width !== 1920 || state.status !== 206 || state.bytes !== "ftyp" || state.suffix !== 9 ||
          state.cached !== "no-store" || state.invalid !== 416 || !state.size || await evaluate('!!window.usedExecChunk')) throw Error(JSON.stringify(state));
      await screenshot("partial-video");
      await close();
      if (await evaluate('fetch(lastVideo, {headers:{Range:"bytes=0-1"}}).then(r => r.ok)')) throw Error("Preview survived close");
      return JSON.stringify(state);
    });
  },
  async sync() {
    const box = 'document.querySelector(".chat-messages:not(.hidden)")';
    const preview = 'document.querySelector("#chat-stack .bot-saved-view")';
    const skeleton = 'document.querySelector("#chat-stack .bot-skeleton")';
    const saved = 'window.__botNative.storage.local.lizardBotLastView';
    const choose = async id => {
      if (!DESK) {
        await evaluate('document.getElementById("menu-btn").click()');
        await sleep(450);
      }
      const row = `document.querySelector('.chat-menu-item[data-chat-id="${id}"]')`;
      await waitFor(`!!${row}`);
      await evaluate(`${row}.click()`);
      if (!DESK) await sleep(450);
    };
    await step("only message outlines until the first history arrives", async () => {
      await waitFor(`${opened} && !!${skeleton}?.offsetHeight`);
      await sleep(1050);
      if (await evaluate(`!!document.querySelector(".phone-status, .bot-saved-view") || /Connecting|Syncing|Loading messages/.test(document.body.innerText)`)) throw Error("Visible loading text");
      await screenshot("skeleton");
      gate.set("open");
      await waitFor(`!${skeleton} && ${box}?.textContent.includes("alpha message 12")`);
      // The opening page is about a screen (3 turns at most here); the rest comes after it.
      const first = await evaluate('window.readHistory.find(m => m.sessionId === "alpha")');
      if (!first.recent || first.pageBytes !== 48000 || first.cursor) throw Error("Opening page too large: " + JSON.stringify(first));
      await waitFor(`${saved}?.sessionId === "alpha"`);
    });
    await step("the screen fills in earlier turns by itself, exactly once", async () => {
      // Three short turns leave the screen short: the page before comes without a scroll.
      await waitFor(`${box}.querySelectorAll(".msg-user").length === 12`);
      const lines = await evaluate(`[...${box}.querySelectorAll(".msg-user .md")].map(n => n.textContent.trim())`);
      if (!lines.every((s, i) => s === "alpha message " + (i + 1)) || lines.length !== 12) throw Error(JSON.stringify(lines));
      if (DESK) {
        await evaluate(`document.querySelector('.chat-menu-item[data-chat-id="beta"]').dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }))`);
        await waitFor('window.readHistory.some(m => m.sessionId === "beta")');
        if (!await evaluate(`${box}.textContent.includes("alpha message 12")`)) throw Error("Hover switched chats");
      }
      await choose("beta");
      await waitFor(`${box}.textContent.includes("beta message 12") && ${saved}?.sessionId === "beta" && ${saved}.recent.some(v => v.sessionId === "alpha")`);
      if (DESK && await evaluate('window.readHistory.filter(m => m.sessionId === "beta" && !m.cursor).length') !== 1) throw Error("Duplicate history read");
    });
    await step("a notification before the write catches up without a second notification", async () => {
      await evaluate(`window.oldBubble = ${box}.querySelector(".msg-user"); notifyChange("beta")`);
      await waitFor('window.readHistory.some(m => m.sessionId === "beta" && m.afterRevision)');
      await sleep(150);
      if (!await evaluate(`oldBubble.isConnected && ${box}.textContent.includes("beta message 12")`)) throw Error("Replaced messages before the write");
      writeFileSync(join(home, ".claude/projects/-workspace-demo-app/beta.jsonl"), JSON.stringify({
        type: "user", sessionId: "beta", cwd: "/workspace/demo-app", timestamp: new Date().toISOString(),
        message: { role: "user", content: "beta message 13" },
      }) + "\n", { flag: "a" });
      await waitFor(`${box}.textContent.includes("beta message 13")`, 1100);
      await waitFor(`${saved}.items.some(m => m.text === "beta message 13")`);
      await waitFor(`${box}.querySelectorAll(".msg-user").length >= 13`);
      await sleep(600);
      const lines = await evaluate(`[...${box}.querySelectorAll(".msg-user .md")].map(n => n.textContent.trim())`);
      if (await evaluate(`!!${skeleton}`) || lines.length !== 13 || !lines.every((s, i) => s === "beta message " + (i + 1))) throw Error("Live refresh dropped or doubled messages: " + JSON.stringify(lines));
    });
    await step("switch between previews before connecting, then sign out", async () => {
      await evaluate('window.wasOpen = true; window.__botPages.drop(() => true); Promise.all([chrome.storage.session.remove("botHome"), chrome.storage.local.remove("botVerifiedHome")])');
      gate.set("hold");
      await cdp("Page.reload");
      await waitFor(`!window.wasOpen && ${opened} && ${preview}?.innerText.includes("beta message")`);
      await choose("alpha");
      await waitFor(`${preview}?.innerText.includes("alpha message")`);
      if (await evaluate(`!!${skeleton} || ${preview}.innerText.includes("beta message") || document.querySelectorAll(".bot-saved-view").length !== 1`)) throw Error("Wrong cached chat");
      await screenshot("cached");
      await evaluate('chrome.storage.local.remove("studioCloudAuth")');
      await waitFor(`!${saved} && !${preview} && !${skeleton}`);
    });
  },
  async startup() {
    const local = "window.__botNative.storage.local";
    const cached = local + ".lizardBotLastView";
    const pane = 'document.querySelector(".bot-saved-view")';
    if (staged) {
      await step("paint the chat interface before any scripts or stylesheets arrive", async () => {
        try {
          await waitFor('document.getElementById("first-draft")?.offsetHeight && performance.getEntriesByName("first-contentful-paint").length', 5000);
          if (await evaluate(`!!window.__botNative || !!document.querySelector(".phone-mark, .panel-startup-spinner") ||
              !!document.querySelector("#first-side").offsetWidth !== ${DESK}`)) throw Error("Unexpected startup screen");
          const tools = await evaluate('[...document.querySelectorAll("#rail button")].filter(b => b.offsetWidth).map(b => b.getAttribute("aria-label")).join("/")');
          if (tools !== (DESK ? "Bots/Chats/Kanban/Files/Settings" : "")) throw Error("Initial sections " + tools);
          await screenshot("first-frame");
        } finally { releaseApp(); }
      });
      await step("select a local chat and edit its draft while the panel scripts are stalled", async () => {
        try {
          await waitFor('document.querySelectorAll("#first-list button").length === 3');
          if (await evaluate('!!window.RKPanelStartup || !!document.querySelector("#first-list img") || !!window.__lizardCalls.length')) throw Error("Panel or API ran before the local list");
          if (!DESK) {
            // The sections open from the list's name before the panel is there.
            const open = 'document.body.classList.contains("sections-open")', name = 'document.querySelector("#first-head .sections-btn")';
            await tap('document.getElementById("first-menu")');
            await tap(name);
            await waitFor(open + ' && document.querySelector("#rail [data-go=files]").getClientRects().length && getComputedStyle(document.getElementById("rail")).opacity === "1"', 3000);
            await screenshot("first-menu");
            if (await evaluate('getComputedStyle(document.querySelector("#rail [aria-current]")).backgroundColor') === "rgba(0, 0, 0, 0)") throw Error("The section the user is in is not marked");
            await tap(name);
            await waitFor("!" + open, 3000);
            await evaluate('document.getElementById("first-menu").click()');
          }
          await tap(DESK ? 'document.getElementById("first-new")' : 'document.getElementById("first-compose")');
          if (await evaluate('!!document.querySelector("#first-messages .bot-skeleton, #first-messages .bot-saved-view")')) throw Error("New chat has a placeholder");
          await evaluate('document.getElementById("first-draft").focus()');
          await type("unsent new chat");
          if (!DESK) await tap('document.getElementById("first-menu")');
          await waitFor('document.getElementById("first-list").offsetWidth > 0');
          await screenshot("local-list");
          await evaluate('[...document.querySelectorAll("#first-list button")].find(b => b.textContent.startsWith("Fix <img>")).click()');
          await waitFor('!!document.querySelector("#first-messages .bot-skeleton")?.offsetWidth && !document.querySelector("#first-messages .bot-saved-view")');
          await screenshot("early-skeleton");
          await evaluate('[...document.querySelectorAll("#first-list button")].find(b => b.textContent === "Old chat from the Mac").click()');
          await waitFor('document.getElementById("first-draft").value === "draft" && document.getElementById("first-messages").innerText.includes("new sidebar")');
          await evaluate('document.getElementById("first-draft").focus()');
          await type(" + early");
          await screenshot("local-chat");
          if (DESK) await tap('document.querySelector("#rail [data-go=files]")');
        } finally { releasePanel(); }
        await waitFor(opened);
        await waitFor(`${local}.rkChatV2.tabs.some(t => t.draft === "unsent new chat")`);
        if (await evaluate('document.getElementById("composer-input").value !== "draft + early" || !!document.querySelector("#first-draft, #first-list")')) throw Error("Initial draft or tab lost");
      });
    }
    if (staged && DESK) {
      await step("Files opens the workspace from an early click and navigates folders", async () => {
        await waitFor('document.querySelector(".files-page .files-rows")?.innerText.includes("demo-app")');
        if (await evaluate('document.querySelector(".files-page").innerText.includes(".lizard-bot")')) throw Error("Internal files in workspace");
        await tap('document.querySelector(".files-page .files-open")');
        await waitFor('document.querySelector(".files-page .files-rows")?.innerText.includes("report.pdf")');
        await tap('document.querySelector(".files-crumbs button")');
        await waitFor('document.querySelector(".files-crumbs").textContent === "Files" && document.querySelector(".files-page .files-rows")?.innerText.includes("demo-app")');
        await tap('document.querySelector("#rail [data-go=chats]")');
        await screenshot("sidebar");
      });
      await step("reopen Files while its refresh is pending", async () => {
        await evaluate(`window.releaseList = null; window.holdList = true;
          document.querySelector("#rail [data-go=files]").click()`);
        await waitFor('!!window.releaseList && document.querySelector(".files-page:not([hidden]) .files-rows")?.innerText.includes("demo-app")');
        await evaluate('window.holdList = false; window.releaseList(); document.querySelector("#rail [data-go=chats]").click()');
        await waitFor('document.querySelector(".files-page").hidden');
        if (await evaluate('document.getElementById("composer-input").value !== "draft + early"')) throw Error("Lost chat draft");
      });
    }
    await step("save only safe message text and send the foreground id", async () => {
      await waitFor(opened, 20000);
      await waitFor(`${cached}?.items.some(m => m.text.includes("Old chat from the Mac"))`, 15000);
      // The first connection opens before the panel: it names the chat that was in front then.
      if (await evaluate("window.attachedChat") !== (staged ? "other" : "saved")) throw Error("Active chat not sent to host");
      const saved = await evaluate(cached);
      if (/test-token|test-key-|accessToken|bridgeKey/.test(JSON.stringify(saved))) throw Error("Saved credentials");
      // The message as the panel drew it, so the preview shows it formatted.
      if (!saved.items.some(m => /^<p>Old chat from the Mac<\/p>$/.test(m.html || ""))) throw Error("No formatting saved: " + JSON.stringify(saved.items));
    });
    await step("read and type before workspace validation, then replace the preview", async () => {
      await evaluate(`(async () => {
        await chrome.storage.session.remove("botHome");
        await chrome.storage.local.remove("botVerifiedHome");
        sessionStorage.holdHome = "yes";
        const saved = ${cached};
        saved.items.push({ user: false, text: "<button>stale answer</button>" });
        saved.items.push({ user: false, text: "formatted", html: '<p><strong>Bold</strong> start</p><ul><li class="x">first point</li></ul>' +
          '<pre><code><span class="tok-kw">let</span> x = 1</code></pre><p><a href="javascript:window.__xss=1" onclick="window.__xss=2">a link</a>' +
          '<img src="x" onerror="window.__xss=3"><button>copy</button><svg onload="window.__xss=4"></svg><script>window.__xss=5<\/script>' +
          '<em style="color:red" onmouseover="window.__xss=6">end</em></p>' });
        await chrome.storage.local.set({ lizardBotLastView: saved });
        // Without the kept page ("kept" covers it), which would take the preview's place at once.
        window.__botPages.drop(() => true);
      })()`);
      gate.set("hold");
      await cdp("Page.reload");
      await waitFor(`!!window.releaseHome && ${opened} && ${pane}?.innerText.includes("stale answer")`, 10000);
      if (!await evaluate('performance.getEntriesByName("bot-saved-view")[0]?.startTime < window.RKPanelStartup.snapshot().timings.ready')) throw Error("Missed early preview");
      if (await evaluate(`!!${pane}.querySelector("button, a, img, svg, script") || !!window.attachedChat || window.__botConnected() || window.__lizardCalls.some(p => !p.startsWith("GET "))`)) throw Error("Unsafe preview or early connect");
      const shown = await evaluate(`(() => { const md = [...${pane}.querySelectorAll(".md.bot-saved-html")].pop();
        return { strong: md?.querySelector("p > strong")?.textContent, li: md?.querySelector("ul > li.x")?.textContent, kw: md?.querySelector("pre code .tok-kw")?.textContent,
          link: md?.textContent.includes("a link"), attrs: [...(md?.querySelectorAll("*") || [])].some(e => [...e.attributes].some(a => a.name !== "class")),
          xss: window.__xss, white: md && getComputedStyle(md).whiteSpace }; })()`);
      if (shown.strong !== "Bold" || shown.li !== "first point" || shown.kw !== "let" || !shown.link || shown.attrs || shown.xss !== undefined || shown.white !== "normal")
        throw Error("Formatted preview: " + JSON.stringify(shown));
      await evaluate('document.getElementById("composer-input").focus()');
      await type(" + edit");
      await evaluate(`(() => {
        const pick = document.getElementById("file-input");
        const dt = new DataTransfer();
        dt.items.add(new File(["%PDF-1.4"], "test.pdf", { type: "application/pdf" }));
        pick.files = dt.files;
        pick.dispatchEvent(new Event("change"));
      })()`);
      await waitFor('!!document.querySelector(".bot-pending-file")');
      await evaluate('document.getElementById("send-btn").click()');
      if (!await evaluate('document.getElementById("composer-input").value.includes("edit")')) throw Error("Sent before upload");
      await screenshot("saved-view");
      // The connection does not wait for the workspace check (connect.inc.js); a wrong one is dropped.
      gate.set("open");
      await waitFor(`!${pane} && document.querySelector(".chat-messages:not(.hidden)")?.innerText.includes("Old chat from the Mac")`, 20000);
      await waitFor('!document.querySelector(".bot-pending-file") && document.getElementById("context-chips").innerText.includes("test.pdf")');
      if (await evaluate('window.__lizardCalls.some(p => !p.startsWith("GET "))')) throw Error("Wrote to Lizard before the workspace check");
      await evaluate("sessionStorage.removeItem('holdHome'); releaseHome()");
      const draft = await evaluate('document.getElementById("composer-input").value');
      if (!draft.includes("draft") || !draft.includes("edit")) throw Error("Lost draft after restore");
      await waitFor(`${cached} && !JSON.stringify(${cached}).includes("stale answer")`);
    });
    await step("ignore a saved view from a different account, workspace or chat", async () => {
      const safe = await evaluate(`(() => {
        const local = ${local}, st = local.studioCloud, tab = local.rkChatV2.tabs.find(t => t.id === local.rkChatV2.activeId);
        const read = window.__botView.savedFor;
        if (!read(tab) || read({ ...tab, sessionId: "different" })) return false;
        const auth = local.studioCloudAuth;
        try {
          local.studioCloud = { ...st, user: { id: "other" } };
          if (read(tab)) return false;
          local.studioCloud = { ...st, workspaceId: "other" };
          if (read(tab)) return false;
          local.studioCloud = st;
          local.studioCloudAuth = { ...auth, expiresAt: Date.now() - 1 };
          return !read(tab);
        } finally { local.studioCloud = st; local.studioCloudAuth = auth; }
      })()`);
      if (!safe) throw Error("Incorrect saved view scope");
    });
    if (staged && DESK) await step("workspace buttons stay clickable after reloading a long chat history", async () => {
      for (let i = 0; i < 120; i++) pastChat("past-" + i, "Older chat " + i);
      await cdp("Page.reload");
      await waitFor(`${opened} && (() => {
        const list = document.getElementById("chat-menu-list");
        list.scrollTop = list.scrollHeight;
        return list.scrollTop > 0 && list.querySelectorAll(".chat-menu-item").length >= 100;
      })()`);
      const buttons = await evaluate(`[...document.querySelectorAll("#rail button, .desk-nav-item")].filter(b => {
        const r = b.getBoundingClientRect();
        return !b.disabled && b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }).map(b => b.getAttribute("aria-label") || b.textContent).join("/")`);
      if (buttons !== "Bots/Chats/Kanban/Files/Settings/New chat") throw Error("Clickable buttons: " + buttons);
      await screenshot("long-history");
    });
    await step("overlap previous volume reads with a fresh check of both workspaces", async () => {
      await evaluate(`(async () => {
        await chrome.storage.session.remove("botHome");
        await chrome.storage.local.set({ botVerifiedHome: { ...${local}.botVerifiedHome, at: Date.now() - 360000,
          volumes: ["/api/projects/p1/volumes", "/api/projects/p2/volumes"] } });
        sessionStorage.holdHome = sessionStorage.twoHomes = "yes";
      })()`);
      await cdp("Page.reload");
      await waitFor('!!window.releaseHome && window.__lizardCalls.filter(p => p.endsWith("/volumes")).length === 2');
      await evaluate("sessionStorage.removeItem('holdHome'); releaseHome()");
      await waitFor(`window.attachedChat && ${local}.botVerifiedHome?.at > Date.now() - 10000`, 15000);
      if (await evaluate('window.__lizardCalls.filter(p => p.endsWith("/volumes")).length !== 2')) throw Error("Read volumes twice");
      await evaluate("sessionStorage.removeItem('twoHomes')");
    });
    await step("a warm reload reuses the binding, sign-out clears the saved text", async () => {
      // The last write waits for the ones before it: the binding is on disk when the page goes.
      await evaluate('window.oldPage = true; chrome.storage.session.remove("botHome"); chrome.storage.local.set({ lizardBotSetupAt: Date.now() })');
      await cdp("Page.reload");
      await waitFor(`!window.oldPage && window.attachedChat && ${cached}`, 15000);
      if (await evaluate('window.__lizardCalls.includes("GET /api/workspaces")')) throw Error("Checked a fresh binding twice");
      await evaluate('chrome.storage.local.remove("studioCloudAuth")');
      await waitFor(`!${cached} && !${pane} && !window.__botNative.storage.session.botHome && !${local}.botVerifiedHome`);
    });
  },
  async files() {
    const click = async selector => {
      if (!await evaluate(`!!document.querySelector('${selector}')`)) throw Error("Missing " + selector);
      await evaluate(`document.querySelector('${selector}').click()`);
    };
    const count = 'document.querySelectorAll(".files-entry").length';
    const filter = text => evaluate(`(() => {
      const input = document.querySelector(".files-filter input");
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event("input"));
    })()`);
    await step("Files shows metadata and keeps actions behind More", async () => {
      await waitFor(opened);
      // The window, as a folder's link in a chat opens it. The section is in sections.mjs.
      await evaluate('window.__botSearch.view("/workspace", true, "")');
      await waitFor(`${count} === ${folderItems.length}`);
      await sleep(330);
      if (await evaluate('!!document.querySelector(".files-menu, .files-bin, .phone-viewer-download, .files-name draft") || document.querySelector(".files-rows").scrollWidth > document.querySelector(".files-rows").clientWidth')) throw Error("Unexpected layout");
      await screenshot("files");
      await click(".files-more");
      if (!await evaluate('document.querySelector(".files-menu").textContent === "DownloadDelete"')) throw Error("Missing actions");
      await screenshot("menu");
      await key("Escape");
      if (await evaluate('!!document.querySelector(".files-menu") || document.querySelector(".phone-viewer").hidden')) throw Error("Escape closed Files");
    });
    await step("sort by size, filter locally, switch views and use the path bar", async () => {
      await click(".files-columns .files-size button");
      if (!await evaluate('document.querySelector(".files-open .files-name").textContent === "Highlights.mp4"')) throw Error("Wrong order");
      await filter("DEMO");
      if (await evaluate(count) !== 1) throw Error("Filter");
      await click(".files-open");
      await waitFor(`${count} === 2`);
      await click(".files-path button");
      await waitFor(`${count} === 1 && document.querySelector(".files-filter input").value === "DEMO"`);
      await filter("");
      await click(".files-columns .files-name button");
      await click(".files-modes button:last-child");
      await screenshot("icons");
      if (!await evaluate('document.querySelector(".files-body").classList.contains("files-grid")')) throw Error("No grid");
      await click(".files-modes button:first-child");
    });
    await step("the last menu opens inside the window, Cancel keeps the file", async () => {
      await evaluate('document.querySelector(".files-entry:last-child").scrollIntoView({block:"end"})');
      await sleep(120);
      await click(".files-entry:last-child .files-more");
      const fits = await evaluate(`(() => {
        const box = document.querySelector(".phone-viewer").getBoundingClientRect();
        const m = document.querySelector(".files-menu").getBoundingClientRect();
        return m.left >= box.left && m.right <= box.right && m.top >= box.top && m.bottom <= box.bottom;
      })()`);
      if (!fits) throw Error("Menu clipped");
      await click(".files-delete");
      if (!await evaluate('document.activeElement.textContent === "Cancel" && document.querySelector(".files-confirm").textContent.includes("Permanently delete")')) throw Error("Missing warning or unsafe focus");
      await screenshot("confirm");
      await click(".files-confirm button");
      if (await evaluate(count) !== folderItems.length) throw Error("Cancel deleted an item");
    });
    await step("delete a file after confirmation and reopen the folder", async () => {
      await filter("Clips.zip");
      await click(".files-more");
      await click(".files-delete");
      await click(".files-confirm .danger");
      await waitFor(`${count} === 0`);
      await click(".phone-viewer-back");
      await evaluate('window.__botSearch.view("/workspace", true, "")');
      await waitFor(`${count} === ${folderItems.length - 1}`);
      if (await evaluate('document.querySelector(".files-rows").textContent.includes("Clips.zip")')) throw Error("File returned");
    });
    await step("close the compact top toast without closing Files", async () => {
      await waitFor('document.querySelector(".phone-toast[data-type=success] [role=status]")?.textContent === "File deleted"');
      await sleep(300);
      const box = await evaluate(`(() => {
        const r = document.querySelector(".phone-toast").getBoundingClientRect();
        const top = ${DESK} ? 0 : document.querySelector(".phone-viewer-bar").getBoundingClientRect().bottom;
        return { top: r.top - top, width: r.width, offset: r.x + r.width / 2 - innerWidth / 2 };
      })()`);
      if (box.top < 0 || box.top > 32 || box.width > 240 || Math.abs(box.offset) > 1) throw Error(JSON.stringify(box));
      await screenshot("file-deleted");
      await tap('document.querySelector(".phone-toast button")');
      await waitFor('!document.querySelector(".phone-toast")');
      if (await evaluate('document.querySelector(".phone-viewer").hidden')) throw Error("Dismissed Files");
      return box;
    });
    await step("wrap long errors and let Escape dismiss a focused notification", async () => {
      const safe = await evaluate(`(() => {
        const text = "<b>test</b> " + "x".repeat(130);
        const focus = document.activeElement;
        const finish = window.__botPhone.toast("Preparing ZIP…", "loading");
        window.__botPhone.toast(text, "error");
        finish();
        const toast = document.querySelector(".phone-toast[data-type=error]");
        const status = toast.querySelector("[role=status]");
        return document.activeElement === focus && !status.children.length && status.textContent === text &&
          toast.offsetWidth <= Math.min(384, innerWidth - 32) && status.scrollWidth <= status.clientWidth;
      })()`);
      if (!safe) throw Error("Unexpected toast layout or focus change");
      await evaluate('document.querySelector(".phone-toast button").focus()');
      await key("Escape");
      await waitFor('!document.querySelector(".phone-toast")');
      if (await evaluate('document.querySelector(".phone-viewer").hidden')) throw Error("Escape dismissed Files");
    });
    await step("delete from the preview and return to the current folder", async () => {
      await filter("demo-app");
      await click(".files-open");
      await waitFor(`${count} === 2`);
      await click(".files-open");
      await waitFor('!!document.querySelector(".phone-viewer-actions .files-more")');
      await click(".phone-viewer-actions .files-more");
      await click(".files-delete");
      await click(".files-confirm .danger");
      await waitFor(`${count} === 1 && document.querySelector(".files-open .files-name").textContent === "report.pdf"`);
      await click(".phone-viewer-back");
      await waitFor('document.querySelector(".files-open .files-name")?.textContent === "demo-app"');
    });
    await step("warn about the folder contents and delete from icon view", async () => {
      await click(".files-modes button:last-child");
      await click(".files-more");
      if (!await evaluate('document.querySelector(".files-menu").textContent === "Download ZIPDelete"')) throw Error("Missing folder actions");
      await click(".files-delete");
      if (!await evaluate('document.querySelector(".files-confirm").textContent.includes("everything in the folder")')) throw Error("Missing folder warning");
      await screenshot("confirm-folder");
      await click(".files-confirm .danger");
      await waitFor(`${count} === 0`);
      await filter("");
      await waitFor(`${count} === ${folderItems.length - 2}`);
      await click(".phone-viewer-back");
      if (await evaluate('!document.querySelector(".phone-viewer").hidden || !!document.querySelector(".files-footer, .files-menu, .files-confirm")')) throw Error("Files did not close");
    });
    await step("the latest toast replaces the previous one and goes away on its own", async () => {
      if (!await evaluate(`(() => {
        const t = document.querySelectorAll(".phone-toast");
        return t.length === 1 && t[0].querySelector("[role=status]").textContent === "Folder deleted";
      })()`)) throw Error("Expected one confirmation");
      await sleep(300);
      if (!await evaluate(`(() => {
        const inset = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--phone-top")) || 0;
        const top = document.querySelector(".phone-toast").getBoundingClientRect().top;
        return top >= inset && top <= inset + 32;
      })()`)) throw Error("Toast outside the top safe area");
      await screenshot("folder-deleted");
      await waitFor('!document.querySelector(".phone-toast")', 5500);
    });
  },
  async settings() {
    const press = (text) => evaluate(`[...document.querySelectorAll("#settings-body button")].find((b) => b.offsetWidth && b.textContent.trim() === ${JSON.stringify(text)}).click()`);
    const says = (text) => waitFor(`document.getElementById("settings-body").innerText.includes(${JSON.stringify(text)})`, 8000);
    const row = (k) => evaluate(`document.querySelector('#settings-body [data-key="${k}"]').click()`);
    const back = () => DESK ? evaluate('document.querySelector("#settings-body > .bot-own-back").click()') : evaluate('document.querySelector(".bot-set-back").click()');
    const at = () => evaluate(`document.getElementById("settings-body").innerText`);
    await step("four pages, each whole", async () => {
      await waitFor(opened, 20000);
      await evaluate('sessionStorage.newest = "0.1.231"');
      await waitFor("window.__botConnected()");
      if (!DESK) {
        await evaluate('document.getElementById("settings-btn").click()');
        await sleep(400);
        await screenshot("set-home");
      }
      for (const label of ["General", "Computer", "Agents", "Models"]) { await openSettingsAt(label); await sleep(600); await screenshot("set-" + label); }
      return settingsTabs();
    });
    await step("General: up to date, and no numbers of the protocol", async () => {
      await openSettingsAt("General");
      await says("Up to date");
      if (/Required version|Host version/.test(await at())) throw Error("Still says the protocol");
    });
    await step("an update: asked, it waits for running chats; pressed again and agreed to, it goes in", async () => {
      await evaluate(`document.getElementById("settings-close").click(); sessionStorage.newest = "0.1.300"; Date.now = ((now) => () => now() + 11 * 60000)(Date.now)`);
      await openSettingsAt("General");
      await says("0.1.231 · 0.1.300 is out");
      await screenshot("set-update");
      await evaluate('window.updateSays = "waits"');
      await press("Update");
      await says("Downloading 0.1.300");
      await says("installs when no chat is running");
      await press("Update now");
      await says("stops the replies");
      await screenshot("set-update-now");
      await evaluate('window.updateSays = "done"');
      await press("Stop and update");
      await says("Restarting…");
      await evaluate('sessionStorage.build = "0.1.300"');
      gate.drop();
      await says("Up to date");
      const asked = await evaluate("window.updates.join()");
      if (asked !== "ask,now") throw Error(asked);
    });
    await step("Computer: a bigger size asks first; Cancel and Escape leave it", async () => {
      await openSettingsAt("Computer");
      await says("Running");
      const size = await evaluate(`document.querySelector('[data-key="v:Size"]').value`);
      await evaluate(`(() => { const s = document.querySelector('[data-key="v:Size"]'); s.value = "small"; s.dispatchEvent(new Event("change")); })()`);
      await says("restarts the computer");
      await screenshot("set-size");
      await press("Cancel");
      if (await evaluate(`document.querySelector('[data-key="v:Size"]').value`) !== size) throw Error("The size changed");
      await press("Delete…");
      await says("You can't undo it");
      await evaluate('document.querySelector(".bot-set-ask").scrollIntoView()');
      await screenshot("set-delete");
      await key("Escape");
      if (/undo it/.test(await at())) throw Error("Escape left the question");
      if (await evaluate(`document.getElementById("settings-overlay").classList.contains("hidden")`)) throw Error("Escape closed the window");
      if (await evaluate(`window.__lizardCalls.some((c) => c.startsWith("DELETE") || c.includes("/resize"))`)) throw Error("Did it without a yes");
    });
    await step("Agents: who is signed in, and Claude's instructions a screen deeper", async () => {
      await openSettingsAt("Agents");
      await says("me@example.com · Max plan");
      await screenshot("set-agents");
      await row("agent:claude");
      await says("What Claude reads before every chat");
      await screenshot("set-claude");
      await row("file:claudemd");
      await waitFor('document.querySelector("#settings-body textarea")');
      await evaluate(`(() => { const t = document.querySelector("#settings-body textarea"); t.value = "Be brief."; t.dispatchEvent(new Event("input")); })()`);
      await press("Save");
      await says("Saved");
      if (readFileSync(join(home, ".claude/CLAUDE.md"), "utf8") !== "Be brief.") throw Error("Not in the file");
      await screenshot("set-instructions");
      await key("Escape");
      await says("Hooks");
      await back();
      await says("Grok");
      for (const id of ["codex", "grok", "gemini", "pi"]) { await row("agent:" + id); await sleep(200); await screenshot("set-" + id); await back(); }
    });
    await step("Other sandboxes: Claude's second sign-in, which this computer does not take", async () => {
      await row("agent:claude");
      await says("Claude needs one more sign-in");
      await screenshot("set-claude-sandboxes");
      await press("Sign in");
      await waitFor(`!!document.querySelector(".login-row:not(.hidden) .login-input")`, 15000);
      await evaluate(`(() => { const i = document.querySelector(".login-input"); i.value = "good-code-123"; document.querySelector(".login-submit").click(); })()`);
      await waitFor(`document.body.innerText.includes("Signed in.")`, 15000);
      await openSettingsAt("Agents");
      await row("agent:claude");
      await says("Signed in there too");
      await back();
      await row("agent:grok");
      if (/Other sandboxes/.test(await at())) throw Error("Grok is not signed in here");
      await back();
      // Signed in here (Grok's own file): the project has it or not.
      mkdirSync(join(home, ".grok"), { recursive: true });
      writeFileSync(join(home, ".grok/auth.json"), JSON.stringify({ "https://auth.x.ai::1": { key: "test", email: "grok@example.com" } }));
      await evaluate(`document.getElementById("settings-close").click()`);
      await openSettingsAt("Agents");
      await row("agent:grok");
      await says("Not signed in there");
      await back();
      await evaluate(`document.getElementById("settings-close").click(); (window.projectHas ||= ["chatgpt"]).push("grok"); 0`);
      await openSettingsAt("Agents");
      await row("agent:grok");
      await says("Signed in there too");
      await screenshot("set-grok-sandboxes");
      await back();
      rmSync(join(home, ".grok/auth.json"));
    });
    await step("a sign-in made here goes to the project", async () => {
      await row("agent:gemini");
      await press("Sign in");
      await waitFor('document.querySelector(".login-card")?.offsetWidth && document.querySelector("#harness-btn .harness-label").textContent === "Gemini"');
      await evaluate(`(() => { const i = [...document.querySelectorAll('.login-card input[type="password"]')].find((e) => e.offsetWidth); i.value = "AIza-test-key"; i.form.requestSubmit(); })()`);
      await waitFor('window.sharedLogins.includes("gemini")', 15000);
      await openSettingsAt("Agents");
    });
    await step("Sign in opens the agent's card in a chat", async () => {
      await row("agent:gemini");
      await press("Sign in");
      await waitFor('document.querySelector(".login-card")?.offsetWidth && document.querySelector("#harness-btn .harness-label").textContent === "Gemini"');
      if (!await evaluate(`document.getElementById("settings-overlay").classList.contains("hidden")`)) throw Error("Settings stayed over it");
      await screenshot("set-signin");
    });
    await step("sign out asks first", async () => {
      await openSettingsAt("General");
      await press("Sign out");
      await says("Your chats and files stay");
      await press("Cancel");
      if (await evaluate(`window.__lizardCalls.some((c) => c.endsWith("/pause"))`)) throw Error("Paused");
    });
  },
  async ownmodal() {
    await step("one on Modal: its row, both menus after a second agent is on, and nothing to set up again", async () => {
      await waitFor(opened, 20000);
      await waitFor("window.__botConnected()");
      await openSettingsAt("Models");
      await waitFor('/^Asleep · L40S/.test(document.querySelector(".bot-own-status")?.innerText.trim())');
      await evaluate('document.querySelector(".bot-own-open").click()');
      await waitFor('document.querySelector(".bot-own-form")');
      const save = 'document.querySelector(".bot-own-save").disabled', again = 'document.querySelector(".bot-own-form > .bot-own-note:not([hidden])")?.innerText || ""';
      if (!await evaluate(save) || await evaluate(again)) throw Error("Changed before anybody touched it");
      await evaluate(`document.querySelector('[data-key="agents-claude"]').click()`);
      if (await evaluate(save) || await evaluate(again)) throw Error("A second agent has to be saved, with nothing to set up");
      await evaluate(`(() => { const f = document.querySelector('.bot-own-form [data-key="idle"]'); f.value = "15"; f.dispatchEvent(new Event("change", { bubbles: true })); })()`);
      if (!/sets it up again/.test(await evaluate(again))) throw Error("No word that Modal sets it up again");
      await screenshot("ownmodal-edit");
      await key("Escape");
      await waitFor('document.querySelector(".bot-own-row")');
    });
  },
  async own() {
    const field = (key, value) => evaluate(`(() => { const f = document.querySelector('.bot-own-form [data-key="${key}"]'); f.value = ${JSON.stringify(value)};
      f.dispatchEvent(new Event(f.tagName === "SELECT" ? "change" : "input", { bubbles: true })); })()`);
    const click = (text, inside = "body") => evaluate(`[...document.querySelectorAll(${JSON.stringify(inside + " button")})].find(b => b.textContent.trim() === ${JSON.stringify(text)} && b.offsetWidth).click()`);
    const settings = () => openSettingsAt("Models");
    const send = async (value) => { await evaluate('document.getElementById("composer-input").focus()'); await type(value); await key("Enter"); };
    const about = () => evaluate('document.querySelector(".bot-own-row")?.innerText');
    const agent = async (label) => {
      await evaluate('document.getElementById("harness-btn").click()');
      await waitFor(`[...document.querySelectorAll("#harness-menu .branch-item-name")].some(e => e.textContent === ${JSON.stringify(label)})`);
      await sleep(250);
      await screenshot("own-agents");
      await evaluate(`[...document.querySelectorAll("#harness-menu .branch-item")].find(e => e.querySelector(".branch-item-name").textContent === ${JSON.stringify(label)}).click()`);
    };
    const chip = () => evaluate('[...document.querySelectorAll("#harness-btn .harness-label, #mode-btn .mode-label, #model-btn .model-label")].map(e => e.textContent).join("/")');
    const inMenu = async () => {
      await evaluate('document.getElementById("model-btn").click()');
      await sleep(300);
      const names = await evaluate('[...document.querySelectorAll("#model-menu .model-item-label")].map(e => e.textContent)');
      await screenshot("own-menu");
      await key("Escape");
      await sleep(250);
      return names;
    };
    const name = LIVE ? "Muse Glimmer 1.5 30B Uncensored" : "GPU box";
    await step("Pi without a model leads to Settings", async () => {
      await waitFor(opened, 20000);
      await waitFor("window.__botConnected()");
      await waitFor('!!localStorage.getItem("lizardBot.ownModels")');
      await agent("Pi");
    });
    await step("a model is added in Settings", async () => {
      await waitFor('document.querySelector(".bot-own-empty")');
      await click("Add a model");
      if (LIVE) {
        await field("repo", "https://huggingface.co/" + flag("--repo", "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF"));
        await waitFor(`document.querySelector('.bot-own-form [data-key="file"]')`, 30000);
        await field("idle", flag("--idle", "2"));
      } else {
        await click("My server", ".bot-own-form");
        await field("label", name);
        // A model that reads the file it is told of, then says what is in it.
        const server = createServer(async (req, res) => {
          let body = ""; for await (const c of req) body += c;
          const last = [JSON.parse(body).messages.at(-1).content].flat(), result = last.find((b) => b.type === "tool_result");
          const path = /Read (\S+)/.exec(last.map((b) => b.text || "").join(" "))?.[1];
          const block = path ? { type: "tool_use", id: "toolu_1", name: "read", input: {} } : { type: "text", text: "" };
          const delta = path ? { type: "input_json_delta", partial_json: JSON.stringify({ path }) } : { type: "text_delta", text: result ? "It says: " + JSON.stringify(result.content) : "Hello from the box" };
          res.writeHead(200, { "content-type": "text/event-stream" });
          for (const e of [{ type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], usage: { input_tokens: 9, output_tokens: 0 } } },
            { type: "content_block_start", index: 0, content_block: block }, { type: "content_block_delta", index: 0, delta }, { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: path ? "tool_use" : "end_turn" }, usage: { output_tokens: 3 } }, { type: "message_stop" }]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
          res.end();
        }).listen(0, "127.0.0.1");
        await new Promise((r) => server.on("listening", r));
        server.unref();
        await field("baseUrl", `http://127.0.0.1:${server.address().port}/v1`);
        await field("name", "local");
        await field("apiKey", "secret-key-1");
      }
      await sleep(200);
      await screenshot("own-form");
      await click("Add model");
      await waitFor('document.querySelector(".bot-own-row") && !document.querySelector(".bot-own-form")', 30000);
      if (await evaluate('document.body.innerHTML.includes("secret-key-1")')) throw Error("The key came back to the page");
    });
    if (LIVE) await step("Modal gets it and it answers once", async () => {
      const began = Date.now();
      for (let last = ""; ;) {
        const [phase, text] = await evaluate('[document.querySelector(".bot-own-row").dataset.phase, document.querySelector(".bot-own-status").innerText]');
        if (text !== last) { console.log("   ", Math.round((Date.now() - began) / 1000) + " s", phase, text); if (/%/.test(text) && !/%/.test(last)) await screenshot("own-download"); last = text; }
        if (phase === "awake") break;
        if (phase === "error") throw Error(text);
        if (Date.now() - began > 30 * 60000) throw Error("too slow");
        await sleep(1000);
      }
      await screenshot("own-awake");
      await click("Sleep");
      await waitFor('document.querySelector(".bot-own-row").dataset.phase === "asleep"', 60000);
    });
    await step("Pi runs it: its own models and modes, and Claude keeps its own", async () => {
      await screenshot("own-list");
      console.log("   ", (await about()).replace(/\n+/g, " | "));
      await key("Escape");
      await sleep(300);
      const before = await chip();
      if ((await inMenu()).includes(name)) throw Error("Claude's menu has Pi's model");
      await agent("Pi");
      await waitFor('document.querySelector("#harness-btn .harness-label").textContent === "Pi"');
      const on = await chip(), models = await inMenu();
      if (!on.endsWith("/" + name) || /Auto/.test(on) || models.join() !== name) throw Error(on + " | " + models);
      await agent("Claude Code");
      await waitFor('document.querySelector("#harness-btn .harness-label").textContent === "Claude Code"');
      if (await chip() !== before) throw Error("Claude came back as " + await chip() + ", it was " + before);
      await agent("Pi");
      await sleep(300);
      return before + " -> " + on;
    });
    if (DESK) await step("the model menu: a click shows no keyboard ring, an arrow key does; Manage leads to Settings", async () => {
      // As in WebKit, where a click leaves the focus in the composer.
      await evaluate('window.__keep = (e) => e.preventDefault(); document.addEventListener("mousedown", __keep, true); window.__pops = 0; document.getElementById("model-menu").addEventListener("animationstart", (e) => { if (e.animationName === "pop-in") __pops++; })');
      const press = async (sel) => {
        const at = await place(sel), x = (at.left + at.right) / 2, y = (at.top + at.bottom) / 2;
        for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
        await sleep(300);
      };
      const ring = () => evaluate('(() => { const e = document.activeElement; return e.matches(".model-item") ? getComputedStyle(e).outlineStyle : "focus on " + (e.id || e.className); })()');
      await evaluate('document.getElementById("composer-input").focus()');
      await key("Shift");
      await press("#model-btn");
      const clicked = await ring();
      await screenshot("own-menu-clicked");
      await key("ArrowDown");
      await key("ArrowUp");
      await waitFor('document.activeElement.matches(".model-item")', 2000);
      const keyed = await ring();
      if (clicked !== "none" || keyed !== "solid") throw Error("clicked: " + clicked + ", keys: " + keyed);
      const look = await evaluate('(() => { const r = document.querySelector("#model-menu .model-item"); return [r.dataset.phase, r.querySelector(".model-description").textContent, document.querySelectorAll("#model-menu .model-group").length]; })()');
      if (look[0] !== "asleep" || !/^127\.0\.0\.1|^Asleep/.test(look[1]) || look[2]) throw Error(look.join(" | "));
      await press("#model-menu .model-refresh");
      await waitFor('document.querySelector(".bot-own-row")?.offsetWidth');
      await key("Escape");
      await sleep(300);
      // The list arrives while Claude's menu is open: it does not open a second time.
      await agent("Claude Code");
      await evaluate("__pops = 0");
      await press("#model-btn");
      await waitFor('/^Refresh$/.test(document.querySelector("#model-menu .model-refresh").textContent)', 50000);
      await sleep(300);
      const pops = await evaluate("__pops");
      await key("Escape");
      await evaluate('document.removeEventListener("mousedown", __keep, true)');
      await agent("Pi");
      if (pops !== 1) throw Error("the menu opened " + pops + " times");
      return look[1];
    });
    if (!DESK) await step("the ⋯ sheet shows every model without a list to scroll inside it", async () => {
      await agent("Claude Code");
      await tap('document.querySelector(".phone-more")');
      await sleep(400);
      await tap('document.querySelector("#model-btn")');
      await sleep(500);
      await screenshot("own-sheet");
      const [seen, all, rows] = await evaluate('(() => { const l = document.querySelector("#model-menu .model-list"); return [l.clientHeight, l.scrollHeight, l.querySelectorAll(".model-item").length]; })()');
      if (seen < all || rows < 3 || seen < rows * 44) throw Error([seen, all, rows].join(" "));
      await tap('document.querySelector("#model-btn")');
      await tap('document.querySelector(".phone-more")');
      await agent("Pi");
      return rows + " models, " + seen + " px";
    });
    if (!LIVE) await step("on for both agents, it is in both menus, and a chat runs on the one it is in", async () => {
      const open = async () => { await settings(); await evaluate('document.querySelector(".bot-own-open").click()'); await waitFor('document.querySelector(".bot-own-form")'); };
      const check = (id) => evaluate(`document.querySelector('.bot-own-check [data-key="agents-${id}"]').click()`);
      const save = async () => { await click("Save", ".bot-own-form"); await waitFor('!document.querySelector(".bot-own-form")'); await key("Escape"); await sleep(300); };
      await open();
      const idle = await evaluate('[document.querySelector(".bot-own-save").disabled, document.querySelector(".bot-own-check input").disabled]');
      if (idle.join() !== "true,true") throw Error("Nothing changed, yet it can be saved, or the only agent can go: " + idle);
      await check("claude");
      await screenshot("own-both-agents");
      await save();
      await agent("Claude Code");
      const claude = await inMenu();
      if (!claude.includes(name) || !claude.includes("Sonnet")) throw Error("Claude's menu: " + claude);
      await evaluate('document.getElementById("model-btn").click()');
      await sleep(300);
      await evaluate(`[...document.querySelectorAll("#model-menu .model-item")].find(e => e.querySelector(".model-item-label").textContent === ${JSON.stringify(name)}).click()`);
      await sleep(300);
      if (!/^Claude Code\/.*GPU box$/.test(await chip())) throw Error(await chip());
      await send("hello there");
      await waitFor('/You said: hello there/.test(document.querySelector(".chat-messages:not(.hidden)").innerText)', 20000);
      const ran = readFileSync(join(state, "host.log"), "utf8").split("\n").filter((l) => /--model own-/.test(l)).at(-1);
      if (!/--model own-gpu-box@claude /.test(ran)) throw Error(ran);
      // Off again for Claude Code: the chat goes on with Pi.
      await open();
      await check("claude");
      await save();
      await waitFor('document.querySelector("#harness-btn .harness-label")?.textContent === "Pi"');
      await evaluate('document.getElementById("new-chat-btn").click()');
      await sleep(400);
    });
    if (!LIVE) await step("a server for ChatGPT is in the same list; Chat opens it; it goes again", async () => {
      await settings();
      await click("Add a model");
      await click("My server", ".bot-own-form");
      await click("OpenAI", ".bot-own-form");
      for (const [key, value] of [["label", "Router"], ["baseUrl", "http://127.0.0.1:9/v1"], ["name", "some-model"]]) await field(key, value);
      await evaluate('document.querySelector(".bot-own-more summary").click()');
      await sleep(200);
      await screenshot("own-form-chatgpt");
      await click("Add model");
      await waitFor('document.querySelectorAll(".bot-own-row").length === 2');
      await screenshot("own-list-both");
      await click("Chat", ".bot-own-row:last-child");
      await waitFor('document.querySelector("#harness-btn .harness-label").textContent === "ChatGPT" && document.querySelector("#model-btn .model-label").textContent === "Router"');
      await settings();
      await click("Chat", ".bot-own-row");
      await waitFor('document.querySelector("#harness-btn .harness-label").textContent === "Pi"');
      await settings();
      await evaluate('document.querySelector(".bot-own-row:last-child .bot-own-open").click()');
      await click("Remove", ".bot-own-form");
      await click("Remove for good", ".bot-own-form");
      await waitFor('document.querySelectorAll(".bot-own-row").length === 1');
      await key("Escape");
      await sleep(300);
    });
    if (LIVE) await step("a chat wakes it, and it uses a tool", async () => {
      writeFileSync(join(work, "demo-app", "secret.txt"), "the word is PELICAN\n");
      const began = Date.now();
      await send("Read " + join(work, "demo-app", "secret.txt") + " with your Read tool and tell me the word in it.");
      await waitFor('/Waking/.test(document.querySelector(".ts-word")?.textContent)', 30000);
      await sleep(2000);
      await screenshot("own-waking");
      await waitFor('[...document.querySelectorAll("#messages, .messages, body")].some(e => /PELICAN/.test(e.innerText))', 300000);
      console.log("    answered after", Math.round((Date.now() - began) / 1000), "s, from sleep");
      await waitFor('!document.querySelector(".ts-meta") || !document.querySelector(".running .ts-meta")', 60000);
      await screenshot("own-answer");
      const again = Date.now();
      await send("What is 17*23? Just the number.");
      await waitFor('/391/.test(document.body.innerText)', 60000);
      console.log("    awake, a reply took", ((Date.now() - again) / 1000).toFixed(1), "s");
    });
    if (!LIVE) await step("a chat runs on Pi; Claude gets a new one", async () => {
      writeFileSync(join(work, "demo-app", "secret.txt"), "the word is PELICAN\n");
      const text = () => evaluate('document.querySelector(".chat-messages:not(.hidden)").innerText');
      await send("Read " + join(work, "demo-app", "secret.txt"));
      await waitFor('/It says:.*PELICAN/.test(document.querySelector(".chat-messages:not(.hidden)").innerText)', 90000);
      await sleep(1500);
      if (!/read a file|worked/i.test(await text())) throw Error("No card for the read: " + await text());
      await screenshot("own-pi");
      await agent("Claude Code");
      await waitFor('document.querySelector("#harness-btn .harness-label").textContent === "Claude Code"');
      if (/PELICAN/.test(await text())) throw Error("Claude got the chat with Pi");
      await send("and you?");
      await waitFor('/You said: and you/.test(document.querySelector(".chat-messages:not(.hidden)").innerText)', 20000);
      const dir = join(home, ".claude/projects");
      const files = readdirSync(dir).flatMap((d) => readdirSync(join(dir, d)).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(dir, d, f), "utf8")));
      if (files.some((t) => t.includes("PELICAN") && t.includes("and you?"))) throw Error("Claude went on in the conversation with Pi");
      await screenshot("own-both");
    });
    if (!argv.includes("--keep")) await step("removing it asks once more, and an empty chat on it goes to Claude", async () => {
      await agent("Pi");
      await waitFor('document.querySelector("#harness-btn .harness-label").textContent === "Pi"');
      await settings();
      await evaluate('document.querySelector(".bot-own-open").click()');
      await waitFor('document.querySelector(".bot-own-form")');
      await screenshot("own-edit");
      await click("Remove", ".bot-own-form");
      await click("Remove for good", ".bot-own-form");
      await waitFor('!document.querySelector(".bot-own-row")', 120000);
      await key("Escape");
      await waitFor('document.querySelector("#harness-btn .harness-label").textContent === "Claude Code"');
      await evaluate('document.getElementById("model-btn").click()');
      await waitFor(`![...document.querySelectorAll("#model-menu .model-item-label")].some(e => e.textContent === ${JSON.stringify(name)})`);
    });
  },
  async harness() {
    const send = async (value) => {
      // The words of a reply can show a moment before its turn ends, and the button is Stop until then.
      await waitFor('!document.getElementById("send-btn").classList.contains("busy")');
      await evaluate('document.getElementById("composer-input").focus()');
      await type(value);
      await key("Enter");
    };
    const pick = async name => {
      await evaluate('document.getElementById("harness-btn").click()');
      await waitFor('document.querySelectorAll("#harness-menu .branch-item-name").length === 5');
      const names = await evaluate('[...document.querySelectorAll("#harness-menu .branch-item-name")].map(n => n.textContent).join("/")');
      if (names !== "Claude Code/ChatGPT/Grok/Gemini/Pi") throw Error(names);
      await waitFor('!document.querySelector("#harness-menu")?.innerText.includes("Update")');
      await sleep(250);
      if (name === "Grok") await screenshot("new-chat-and-harness");
      await evaluate('[...document.querySelectorAll("#harness-menu .branch-item-name")].find(e => e.textContent === "' + name + '").click()');
      await waitFor('document.getElementById("harness-btn").textContent.trim() === "' + name + '"');
    };
    // Grok and Gemini tell how full their context is and nothing of the plan: Claude's limits are not theirs.
    const contextOnly = async (note, shot) => {
      await waitFor('document.getElementById("usage-btn").title.includes("25%")');
      if (!DESK) await evaluate('document.querySelector(".phone-more").click()');
      await evaluate('document.getElementById("usage-btn").click()');
      await waitFor('document.querySelector("#usage-menu .bot-use-cells")');
      const cells = await evaluate('[...document.querySelectorAll("#usage-menu .bot-use-cells > *")].map((e) => e.innerText.replace(/\\s*\\n\\s*/g, " ")).join(" | ")');
      await screenshot(shot + "-usage");
      if (cells !== "Context 25% " + note) throw Error("Usage: " + cells);
      await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
      await evaluate('document.body.click()');
    };
    await step("Grok signs in with a Grok account and retries the first message", async () => {
      await waitFor(opened, 20000);
      await waitFor('window.__botConnected() && document.getElementById("harness-btn").offsetWidth');
      if (DESK && !await evaluate('document.querySelector(".desk-nav #first-new rect")?.getAttribute("fill") === "#fff"')) throw Error("Missing white New chat icon");
      await pick("Grok");
      await send("first grok turn");
      const signIn = '[...document.querySelectorAll(".login-card .login-open")].find(b => b.textContent === "Sign in with Grok")';
      await waitFor(signIn + ' && document.querySelector(".login-card input[type=password]")');
      await screenshot("grok-connect");
      await evaluate(signIn + ".click()");
      await waitFor('document.querySelector(".login-device-code")?.textContent === "TEST-C0DE"');
      if (!await evaluate('[...document.querySelectorAll(".login-card .login-open")].some(b => b.textContent === "Open sign-in page")')) throw Error("Missing sign-in link");
      await screenshot("grok-code");
      await waitFor('document.body.innerText.includes("grok says hello")');
      if (!existsSync(join(home, ".grok/auth.json"))) throw Error("Sign-in not saved");
      await waitFor('window.sharedLogins?.includes("grok")');
      return screenshot("grok-reply");
    });
    await step("Grok also takes an API key, kept only in the sandbox", async () => {
      await send("/login");
      // The first Enter picks /login from the command menu; the second sends it.
      await key("Enter");
      await waitFor('document.querySelectorAll(".login-card input[type=password]").length === 1');
      await screenshot("grok-key");
      await evaluate('document.querySelector(".login-card input").value = "test-grok"; document.querySelector(".login-submit").click()');
      await waitFor('document.body.innerText.includes("Key saved.")');
      if (await evaluate('JSON.stringify(localStorage).includes("test-grok") || document.body.innerText.includes("test-grok")')) throw Error("Key in UI storage");
      if ((statSync(join(state, "grok.key")).mode & 0o777) !== 0o600) throw Error("Key is not private");
    });
    await step("a tool Grok asks about runs without a card", async () => {
      await send("ask me");
      await waitFor('document.body.innerText.includes("approved once")');
      if (await evaluate('!!document.querySelector(".perm-card")')) throw Error("It asked");
    });
    await step("Grok's models and effort levels come from Grok and reach it", async () => {
      const text = (sel) => `document.querySelector(${JSON.stringify(sel)})?.textContent.trim()`;
      const choose = async (menu, item, label) => {
        await evaluate(`[...document.querySelectorAll(${JSON.stringify(menu + " " + item)})].find(e => e.textContent.includes(${JSON.stringify(label)})).click()`);
      };
      await waitFor(text("#model-btn .model-label") + ' === "Grok Main" && ' + text("#effort-btn .effort-label") + ' === "High"');
      if (await evaluate('getComputedStyle(document.getElementById("mode-btn")).display === "none" || document.getElementById("model-btn").disabled'))
        throw Error("Grok's controls are hidden");
      await contextOnly("64k of 256k", "grok");
      if (!DESK) {
        await evaluate('document.querySelector(".phone-more").click()');
        await waitFor('!document.querySelector(".phone-sheet").hidden');
        const rows = await evaluate('[...document.querySelectorAll(".phone-sheet-row")].filter(r => getComputedStyle(r).display !== "none").map(r => r.querySelector(".phone-sheet-label").textContent).join("/")');
        if (rows !== "Plan first/Model/Effort/Usage") throw Error("Phone sheet: " + rows);
        await screenshot("grok-phone-sheet");
        await evaluate('document.querySelector(".phone-more").click()');
      }
      await send("which settings");
      await waitFor('document.body.innerText.includes("settings grok-main/high/always")');
      await evaluate('document.getElementById("model-btn").click()');
      await waitFor('[...document.querySelectorAll("#model-menu .model-item-label")].map(e => e.textContent).join("/") === "Grok Main/Grok Fast"');
      await screenshot("grok-models");
      await choose("#model-menu", ".model-item", "Grok Fast");
      await waitFor(text("#model-btn .model-label") + ' === "Grok Fast"');
      // Grok Fast has Low and High: Home moves the slider to the lowest.
      await evaluate('document.getElementById("effort-btn").click()');
      await evaluate('document.querySelector("#effort-menu .effort-range").dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }))');
      await waitFor(text("#effort-btn .effort-label") + ' === "Low"');
      await send("which settings");
      await waitFor('document.body.innerText.includes("settings grok-fast/low/always")');
    });
    const planIs = (on) => waitFor(`document.getElementById("mode-btn").getAttribute("aria-pressed") === "${on}"`);
    const plan = async (on) => { await planIs(!on); await evaluate('document.getElementById("mode-btn").click()'); await planIs(on); };
    await step("an edit goes through without a card, and is refused while a plan is wanted", async () => {
      await send("edit inside");
      await waitFor('document.body.innerText.includes("edited without asking")');
      await plan(true);
      await screenshot("grok-plan-on");
      await send("edit inside");
      await waitFor('document.body.innerText.includes("edit refused")');
      await plan(false);
      if (await evaluate('!!document.querySelector(".perm-card")')) throw Error("It asked");
    });
    const answers = '[...document.querySelectorAll(".perm-card .perm-opt-label")].map(e => e.textContent).join("/")';
    const answer = (label) => evaluate(`[...document.querySelectorAll(".perm-card .perm-opt")].find(e => e.textContent.trim() === ${JSON.stringify(label)}).click()`);
    const planCard = async () => {
      await waitFor('document.querySelector(".perm-card .perm-title")?.textContent.trim() === "Add a page" && !!document.querySelector(".perm-card .bot-plan")');
      if (!await evaluate('document.querySelector(".perm-card .bot-plan").innerText.includes("Last line of the plan.")')) throw Error("The plan is cut");
      const got = await evaluate(answers);
      if (got !== "Approve plan/Change it") throw Error("Plan answers: " + got);
      const lit = await evaluate('[...document.querySelectorAll(".perm-card .perm-opt.selected")].map(e => e.textContent.trim()).join("/")');
      if (lit !== "Approve plan") throw Error("Enter would answer: " + lit);
      const seen = await evaluate('(() => { const c = document.querySelector(".perm-card").getBoundingClientRect(); return c.top >= 0 && c.bottom <= innerHeight; })()');
      if (!seen) throw Error("The plan pushes its answers off the screen");
    };
    await step("Grok asks questions, shows its plan and carries it out after a yes", async () => {
      await plan(true);
      await send("which settings");
      await waitFor('document.body.innerText.includes("settings grok-fast/low/plan")');
      const questions = async () => {
        await send("make a plan");
        await waitFor('document.querySelector(".ask-card .ask-question")?.textContent === "Which page?"');
        await waitFor('document.body.innerText.includes("Reading the project.")');
        const order = await evaluate('(() => { const t = document.querySelector(".chat-messages").innerText; return [t.lastIndexOf("Reading the project."), t.indexOf("Which page?", t.lastIndexOf("Reading the project.")), t.lastIndexOf("Which page?")]; })()');
        if (order[0] < 0 || order[1] < order[0]) throw Error("The question is above the words before it: " + order);
        if (order[1] !== order[2]) throw Error("The question shows twice: " + order);
        await screenshot("grok-question");
        await evaluate('[...document.querySelectorAll(".ask-card .perm-opt")].find(e => e.textContent.includes("Prices, monthly")).click()');
        await evaluate('document.querySelector(".ask-card .bot-ask-bar .main").click()');
        await waitFor('document.querySelector(".ask-card .ask-question").textContent === "What title?"');
        await waitFor('document.querySelector(".ask-card .ask-other-input")?.offsetWidth');
        await evaluate('document.querySelector(".ask-card .ask-other-input").focus()');
        await type("Our prices");
        await key("Enter");
        await planCard();
      };
      await send("make a plan");
      await waitFor('document.querySelector(".ask-card")');
      await evaluate('document.querySelector(".ask-card").focus()');
      await key("Escape");
      await waitFor('document.querySelector(".ask-block .ask-dismissed") && document.body.innerText.includes("stopped by the user")');
      await questions();
      await screenshot("grok-plan");
      await answer("Change it");
      await waitFor('document.body.innerText.split("stopped by the user").length === 3');
      await planIs(true);
      await questions();
      await answer("Approve plan");
      await waitFor('document.body.innerText.includes("plan carried out")');
      await planIs(false);
      if (await evaluate('!!document.querySelector(".perm-card")')) throw Error("Asked for an edit after the plan");
      if (await evaluate('document.body.innerText.includes("raw answers")')) throw Error("Answers shown twice");
      await screenshot("grok-plan-done");
      await sleep(500);
      await cdp("Page.reload");
      await sleep(450);
      await waitFor(opened, 20000);
      await waitFor('window.__botConnected() && document.body.innerText.includes("plan carried out")');
      await planIs(false);
      const asked = await evaluate('[...document.querySelectorAll(".ask-block")].map(e => e.innerText.replace(/\\s+/g, " ").trim()).join("|")');
      const one = "Grok asked Which page? Prices, monthly What title? Our prices";
      if (asked !== ["Grok asked Which page? What title? Dismissed", one, one].join("|")) throw Error("Questions in the history: " + asked);
      await evaluate('[...document.querySelectorAll(".tool-group-head")].find(e => e.textContent === "Wrote a plan").click()');
      await evaluate('[...document.querySelectorAll(".tool-card")].find(e => e.innerText.startsWith("Plan")).firstElementChild.click()');
      await waitFor('[...document.querySelectorAll(".tool-card .bot-plan")].some(e => e.offsetWidth && e.innerText.includes("Last line of the plan."))');
      const head = await evaluate('[...document.querySelectorAll(".tool-card")].find(e => e.innerText.startsWith("Plan")).querySelector(".tool-summary").textContent');
      if (head !== "Add a page") throw Error("The plan's line: " + head);
      await screenshot("grok-plan-history");
      // Grok keeps plan mode with the session; the switch has to turn it off.
      await plan(true);
      await plan(false);
      const settings = 'document.body.innerText.split("settings grok-fast/low/always").length';
      const before = await evaluate(settings);
      await send("which settings");
      await waitFor(`${settings} > ${before}`);
    });
    await step("Gemini starts independently and survives reload", async () => {
      await evaluate(DESK ? 'document.querySelector(".desk-nav #first-new").click()' : 'document.getElementById("new-chat-btn").click()');
      await pick("Gemini");
      await send("first gemini turn");
      await waitFor('document.body.innerText.includes("gemini says hello")');
      await sleep(500);
      await cdp("Page.reload");
      await sleep(450);
      await waitFor(opened, 20000);
      await waitFor('window.__botConnected() && document.body.innerText.includes("gemini says hello")');
      const tabs = await evaluate('new Promise(r => chrome.storage.local.get("rkChatV2", d => r(d.rkChatV2.tabs)))');
      for (const agent of ["grok", "gemini"]) if (!tabs.some(t => t.harness === agent && t.sessionId === agent + "-session-001")) throw Error("Missing " + agent);
      if (await evaluate('document.body.innerText.includes("grok says hello") || document.body.innerText.includes("duplicate replay")')) throw Error("Mixed agent history");
      return screenshot("gemini-reload");
    });
    await step("Gemini's models come from Gemini and reach it, and its plan waits for a yes", async () => {
      await waitFor('document.querySelector("#model-btn .model-label").textContent === "Gemini Auto"');
      if (await evaluate('getComputedStyle(document.getElementById("mode-btn")).display === "none" || document.getElementById("effort-btn").getClientRects().length'))
        throw Error("Gemini's controls");
      await contextOnly("262.1k of 1M", "gemini");
      if (!DESK) {
        await evaluate('document.querySelector(".phone-more").click()');
        await waitFor('!document.querySelector(".phone-sheet").hidden');
        const rows = await evaluate('[...document.querySelectorAll(".phone-sheet-row")].filter(r => getComputedStyle(r).display !== "none").map(r => r.querySelector(".phone-sheet-label").textContent).join("/")');
        if (rows !== "Plan first/Model/Usage") throw Error("Phone sheet: " + rows);
        await screenshot("gemini-phone-sheet");
        await evaluate('document.querySelector(".phone-more").click()');
      }
      await evaluate('document.getElementById("model-btn").click()');
      await waitFor('[...document.querySelectorAll("#model-menu .model-item-label")].map(e => e.textContent).join("/") === "Gemini Auto/Gemini 2.5 Pro/Gemini 3.8 Flash"');
      await screenshot("gemini-models");
      await evaluate('[...document.querySelectorAll("#model-menu .model-item")].find(e => e.textContent.includes("2.5 Pro")).click()');
      await send("which settings");
      await waitFor('document.body.innerText.includes("settings gemini-2.5-pro/yolo")');
      await plan(true);
      await send("make a plan");
      await planCard();
      await screenshot("gemini-plan");
      await answer("Change it");
      await waitFor('document.body.innerText.includes("stopped by the user")');
      await send("make a plan");
      await planCard();
      await answer("Approve plan");
      await waitFor('document.body.innerText.includes("plan carried out")');
      await planIs(false);
      if (await evaluate('!!document.querySelector(".perm-card")')) throw Error("Asked for an edit after the plan");
      if (await evaluate('document.body.innerText.includes("MODE_UPDATE")')) throw Error("Gemini's mode line is in the reply");
      await screenshot("gemini-plan-done");
    });
    await step("Stop ends the CLI and the next message loads the same session", async () => {
      await send("wait for stop");
      // The rest comes with the typewriter, whose frames a busy machine can hold back.
      await waitFor('document.body.innerText.includes("waiting")');
      await evaluate('document.getElementById("send-btn").click()');
      await waitFor('!document.getElementById("send-btn").classList.contains("busy")');
      await send("continue conversation");
      await waitFor('document.body.innerText.includes("gemini says resumed")');
      if (await evaluate('document.body.innerText.includes("duplicate replay")')) throw Error("Duplicate replay");
    });
    await step("Grok and Gemini end with a host that dies", async () => {
      // Its own children only: another run may be on this machine. An empty command line: ended.
      const command = (pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " "); } catch { return ""; } };
      const agents = execFileSync("pgrep", ["-P", String(host.pid)], { encoding: "utf8" }).trim().split("\n").filter((pid) => command(pid).includes("fake-acp.mjs"));
      if (!agents.some((pid) => command(pid).includes(" gemini "))) throw Error("no Gemini to look at");
      host.kill("SIGKILL");
      for (let i = 0; i < 50 && agents.some(command); i++) await sleep(100);
      const left = agents.map(command).filter(Boolean);
      if (left.length) throw Error("still running: " + left);
    });
  },
  async documents() {
    await step("preview and download documents", testDocuments);
    await step("preview pictures in a sandbox without the file command", testPictures);
  },
  // New chat on the computer, with the Mac app's window on the same host: the list gets no row
  // for an empty chat, one row once its first prompt goes, and never two for one conversation.
  async newchat() {
    const rows = `[...document.querySelectorAll("#chat-menu-list .chat-menu-row-title")].map((e) => e.textContent)`;
    const twice = (list) => list.filter((t, i) => list.indexOf(t) !== i);
    // A phone draws its list as it opens.
    const mine = async () => {
      if (DESK) return evaluate(rows);
      const menu = `document.getElementById("menu-btn").click()`, open = `!!document.querySelector(".pushed")`;
      if (!await evaluate(open)) { await evaluate(menu); await waitFor(open); await sleep(400); }
      const list = await evaluate(rows);
      await screenshot("newchat-phone-list");
      await evaluate(menu);
      await waitFor(`!${open}`);
      await sleep(400);
      return list;
    };
    await step("opens signed in and connects", async () => {
      await waitFor(opened, 20000);
      await waitFor(`!!document.getElementById("harness-btn")?.getClientRects().length`, 15000);
      await sleep(1500);
    });
    const mac = await macPanel();
    await step("the Mac app's window opens on the same host", async () => {
      await mac.waitFor(`document.getElementById("panel-startup")?.hidden && !!document.querySelector("textarea")`, 20000);
      await mac.waitFor(`!!document.getElementById("harness-btn")?.getClientRects().length`, 15000);
      await sleep(1500);
    });
    for (const round of [1, 2, 3]) {
      const words = `first words number ${round}`;
      let before;
      await step(`round ${round}: New chat adds no row while it is empty`, async () => {
        before = await mine();
        await evaluate(`document.querySelector(".desk-nav [data-desk=desk-new], #new-chat-btn").click()`);
        await sleep(600);
        await evaluate(`document.querySelector(".desk-nav [data-desk=desk-new], #new-chat-btn").click()`);
        await sleep(600);
        const now = await mine(), onMac = await mac.evaluate(rows);
        if (now.length !== before.length || now.includes("New chat") || onMac.includes("New chat")) throw new Error(`before ${JSON.stringify(before)}, now ${JSON.stringify(now)}, Mac ${JSON.stringify(onMac)}`);
        return now.length + " rows";
      });
      await step(`round ${round}: its first prompt lists it once, here and on the Mac, all the way`, async () => {
        await evaluate(`document.querySelector("textarea").focus()`);
        await type(words + " slow");
        await key("Enter");
        const bad = [];
        const until = Date.now() + 12000;
        let done = false;
        while (Date.now() < until) {
          const here = await mine(), there = await mac.evaluate(rows);
          for (const [who, list] of [["here", here], ["Mac", there]]) {
            const mine = list.filter((t) => t.includes(words) || t === "New chat");
            if (twice(list).length || mine.length > 1) bad.push(`${who} ${(Date.now() % 100000)}: ${JSON.stringify(list)}`);
          }
          if (!done && await evaluate(`document.body.innerText.includes("ends with the word done")`)) { done = Date.now() + 3000; }
          if (done && Date.now() > done) break;
          await sleep(50);
        }
        const here = await mine(), there = await mac.evaluate(rows);
        await screenshot("newchat-round-" + round);
        if (!here.some((t) => t.includes(words))) bad.push("not listed here: " + JSON.stringify(here));
        if (!there.some((t) => t.includes(words))) bad.push("not listed on the Mac: " + JSON.stringify(there));
        if (here.length !== before.length + 1) bad.push(`here ${before.length} -> ${here.length}: ${JSON.stringify(here)}`);
        if (bad.length) throw new Error(bad.slice(0, 6).join("\n"));
        return here.length + " rows";
      }, 30000);
    }
    // Each agent opens its conversation at its own time: ChatGPT gives one an id as soon as the chat
    // is there, before a word is said in it.
    const press = async (what) => { await evaluate(`document.querySelector(".desk-nav [data-desk=desk-new], #new-chat-btn").click()`); await sleep(what || 600); };
    const pick = async (name) => {
      await evaluate(`document.getElementById("harness-btn").click()`);
      await waitFor(`document.querySelectorAll("#harness-menu .branch-item-name").length === 5`);
      await sleep(250);
      await evaluate(`[...document.querySelectorAll("#harness-menu .branch-item-name")].find((e) => e.textContent === ${JSON.stringify(name)}).click()`);
      await waitFor(`document.getElementById("harness-btn").textContent.trim() === ${JSON.stringify(name)}`);
    };
    const same = async (before, when) => {
      const here = await mine(), there = await mac.evaluate(rows);
      if (here.length !== before.length || here.includes("New chat") || there.includes("New chat")) throw new Error(`${when}: before ${JSON.stringify(before)}, here ${JSON.stringify(here)}, Mac ${JSON.stringify(there)}`);
    };
    for (const agent of ["ChatGPT", "Grok", "Gemini", "Pi"]) {
      await step(`${agent}: an empty chat has no row, here or on the Mac, also after another chat and a reload`, async () => {
        const before = await mine();
        await press();
        await pick(agent);
        await sleep(1500);
        await same(before, "picked");
        await press(1200);
        await press(1200);
        await same(before, "New chat twice more");
        await screenshot("newchat-empty-" + agent);
        await evaluate(`document.querySelector("#chat-menu-list .chat-menu-item").click()`);
        await sleep(1200);
        await same(before, "another chat opened");
        for (const app of [{ evaluate, waitFor }, mac]) { await app.evaluate("location.reload()"); await sleep(1000); await app.waitFor(opened, 20000); }
        await sleep(3000);
        await same(before, "after a reload");
        await press(1500);
        await same(before, "New chat after the reload");
        return before.length + " rows";
      }, 60000);
      if (agent === "Pi") continue; // nothing here answers for its model
      await step(`${agent}: its first prompt lists it once, here and on the Mac`, async () => {
        const before = await mine(), words = `words for ${agent}`;
        await pick(agent);
        await sleep(800);
        await evaluate(`document.querySelector("textarea").focus()`);
        await type(words);
        await key("Enter");
        const bad = [], until = Date.now() + 5000;
        while (Date.now() < until) {
          for (const [who, list] of [["here", await mine()], ["Mac", await mac.evaluate(rows)]]) {
            if (list.filter((t) => t.includes(words) || t === "New chat").length > 1) bad.push(`${who}: ${JSON.stringify(list)}`);
          }
          await sleep(50);
        }
        const here = await mine(), there = await mac.evaluate(rows);
        await screenshot("newchat-said-" + agent);
        if (here.length !== before.length + 1 || !here.some((t) => t.includes(words)) || !there.some((t) => t.includes(words))) bad.push(`before ${JSON.stringify(before)}, here ${JSON.stringify(here)}, Mac ${JSON.stringify(there)}`);
        if (bad.length) throw new Error(bad.slice(0, 6).join("\n"));
        return here.length + " rows";
      }, 30000);
    }
    await step("each chat started in /workspace, not in the folder saved before", async () => {
      const at = readFileSync(join(state, "claude.log"), "utf8").trim().split("\n").map(JSON.parse).filter((n) => n.start).map((n) => n.cwd);
      if (at.length < 3 || at.some((d) => d !== realpathSync(work))) throw new Error(JSON.stringify(at));
      return at.length + " starts";
    });
    await step("after a reload still one row per chat", async () => {
      await cdp("Page.reload", {});
      await sleep(1000);
      await waitFor(opened, 20000);
      await sleep(3000);
      const here = await mine(), there = await mac.evaluate(rows);
      if (twice(here).length || twice(there).length || here.includes("New chat")) throw new Error(JSON.stringify({ here, there }));
      return here.length + " rows";
    });
    await mac.close();
  },
  async usage() {
    await step("opens signed in and connects", async () => {
      await waitFor(opened, 20000);
      await waitFor(`!!document.getElementById("${DESK ? "harness-btn" : "composer-input"}")?.getClientRects().length`, 15000);
      await sleep(1500);
    });
    await usageSteps();
    if (!DESK) return;
    // The chat starts on Default at Extra high. Opus 4.6 has no Extra, Haiku 4.5 has no levels at all.
    await step("each Claude model offers the effort levels and the context it has", async () => {
      const pick = async (model) => {
        await evaluate('document.getElementById("model-btn").click()');
        const row = `[...document.querySelectorAll("#model-menu .model-item")].find((e) => e.querySelector(".model-item-label").textContent.includes(${JSON.stringify(model)}))`;
        await waitFor(`!!${row}`); // claude's own list comes a moment after the menu opens
        await evaluate(row + ".click()");
        await sleep(300);
      };
      const level = () => evaluate('document.querySelector("#effort-btn .effort-label").textContent + (document.getElementById("effort-btn").disabled ? " (off)" : "")');
      const levels = async () => {
        await evaluate('document.getElementById("effort-btn").click()');
        await waitFor('!document.getElementById("effort-menu").classList.contains("hidden")');
        const n = await evaluate('document.querySelectorAll("#effort-menu .effort-tick").length');
        await evaluate('document.getElementById("effort-btn").click()');
        return n;
      };
      const top = async () => {
        await evaluate('document.getElementById("effort-btn").click()');
        await evaluate('document.querySelector("#effort-menu .effort-range").dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }))');
        await evaluate('document.getElementById("effort-btn").click()');
      };
      const window = () => evaluate('document.getElementById("usage-btn").title');
      const got = [];
      await pick("Opus 4.6"); // here first: once it is in the menu, so are the levels
      await pick("Sonnet"); await top();
      got.push(await levels(), await level(), /\b18%/.test(await window()));
      await pick("Opus 4.6");
      got.push(await levels(), await level(), /\b91%/.test(await window()));
      await screenshot("levels-opus-4-6");
      await pick("Haiku 4.5");
      got.push(await level(), /\b91%/.test(await window()));
      await screenshot("levels-haiku-4-5");
      await pick("Sonnet");
      got.push(await levels());
      const want = [6, "Ultracode", true, 4, "High", true, "Default (off)", true, 6];
      if (String(got) !== String(want)) throw new Error(got.join(" | "));
    });
  },
  async desktop() {
    await step("opens signed in and connects", async () => {
      await waitFor(opened, 20000);
      await waitFor(`!!document.getElementById("harness-btn")?.getClientRects().length`, 15000);
      await sleep(1500);
      return await screenshot("desk-opened");
    });
    await step("the agent's menu opens over its chip, Escape closes it; there is no folder to pick", async () => {
      const click = async (sel) => { const p = await place(sel); for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: (p.left + p.right) / 2, y: (p.top + p.bottom) / 2, button: "left", clickCount: 1 }); await sleep(500); };
      if (await evaluate(`document.getElementById("folder-btn").getClientRects().length`)) throw new Error("the folder button shows");
      await click("#harness-btn");
      const [m, c] = [await place("#harness-menu"), await place("#harness-btn")];
      if (!m || Math.abs(m.left - c.left) > 1 || Math.abs(c.top - m.bottom - 6) > 1) throw new Error(JSON.stringify({ m, c }));
      await screenshot("desk-agents");
      await key("Escape");
      await sleep(300);
      if (await place("#harness-menu")) throw new Error("Escape left the agents open");
    });
    await step("sends with Enter and shows the reply", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("hello from the computer");
      await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitFor(`document.body.innerText.includes("This is a test reply")`, 20000);
      await sleep(800);
      return await screenshot("desk-replied");
    });
    await step("/ opens the commands over the composer, as wide as it, in a wide and a narrow window", async () => {
      const text = (value) => evaluate(`(() => { const i = document.getElementById("composer-input"); i.focus(); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      const said = [];
      await text("/");
      await waitFor(`!document.getElementById("slash-menu").classList.contains("hidden")`, 5000);
      for (const width of [W, 1000]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height: H, deviceScaleFactor: 1, mobile: false });
        await sleep(400);
        const m = await evaluate(`(() => { const [menu, box] = ["#slash-menu", ".composer-box"].map((s) => document.querySelector(s).getBoundingClientRect()); return { left: menu.left - box.left, right: menu.right - box.right, gap: box.top - menu.bottom, width: menu.width }; })()`);
        if (Math.abs(m.left) > 1 || Math.abs(m.right) > 1 || m.gap < 0) throw new Error(width + ": " + JSON.stringify(m));
        said.push(`${width}: ${Math.round(m.width)}`);
      }
      await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
      await screenshot("desk-commands");
      await text("");
      await sleep(300);
      return said.join(", ");
    });
    await step("the plan switch: a click or Shift+Tab, off again in the next chat", async () => {
      const on = () => evaluate('document.getElementById("mode-btn").getAttribute("aria-pressed")');
      const said = [await on()];
      await evaluate('document.getElementById("mode-btn").click()'); said.push(await on());
      await sleep(300);
      await screenshot("desk-plan-on");
      await evaluate('document.getElementById("composer-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }))'); said.push(await on());
      await evaluate('document.getElementById("composer-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }))'); said.push(await on());
      const saved = await evaluate(`new Promise((r) => chrome.storage.local.get("rkChatV2", (d) => r(d.rkChatV2?.lastBy?.claude?.mode)))`);
      await evaluate('document.getElementById("mode-btn").click()');
      if (said.join() !== "false,true,false,true" || saved === "plan") throw new Error(said + " " + saved);
      return said.join(", ");
    });
    await step("the background tasks open as wide as the composer, in a wide and a narrow window", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("start the dev server");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("The server runs on its own now") && !!document.getElementById("git-tasks-chip").getClientRects().length`, 20000);
      const said = [];
      for (const width of [W, 1000]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height: H, deviceScaleFactor: 1, mobile: false });
        await sleep(400);
        await evaluate(`document.getElementById("git-tasks-chip").click()`);
        await sleep(600);
        const [d, bar, box] = [await place("#tasks-drawer"), await place("#git-status-bar"), await place(".composer-box")];
        if (width === W) await screenshot("desk-tasks");
        await evaluate(`document.getElementById("tasks-drawer-head").click()`);
        await sleep(500);
        if (Math.abs(d.left - box.left) > 1 || Math.abs(d.right - box.right) > 1 || Math.abs(d.bottom - bar.top) > 1) throw new Error(width + ": " + JSON.stringify({ d, bar, box }));
        said.push(`${width}: ${Math.round(d.right - d.left)}`);
      }
      await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
      await sleep(300);
      return said.join(", ");
    });
    await step("a chat that scrolls ends where the composer does, as a short one", async () => {
      const m = await evaluate(`(() => { const chat = [...document.querySelectorAll(".chat-messages")].find((e) => e.getClientRects().length), right = () => [...chat.querySelectorAll(".msg-user .bubble")].pop().getBoundingClientRect().right;
        const long = document.createElement("div"); long.style.cssText = "flex:none;height:3000px"; const tall = chat.scrollHeight > chat.clientHeight, before = right(); chat.append(long);
        const r = { tall, before, after: right(), field: document.querySelector(".composer-box").getBoundingClientRect().right, bar: chat.offsetWidth - chat.clientWidth }; long.remove(); return r; })()`);
      if (Math.abs(m.before - m.field) > 1 || Math.abs(m.after - m.field) > 1) throw new Error(JSON.stringify(m));
      return `the scrollbar takes ${m.bar} px`;
    });
    await step("each tab of Settings is whole and has its own page", async () => {
      await evaluate(`document.getElementById("settings-btn").click()`);
      await waitFor(`!!document.querySelector("#settings-body .phone-push-row")`, 5000);
      if (await evaluate(`/this phone/.test(document.getElementById("settings-body").innerText)`)) throw new Error("a computer is called a phone");
      await screenshot("desk-settings");
      const tabs = await settingsTabs();
      await key("Escape");
      await evaluate(`document.getElementById("settings-overlay").classList.contains("hidden") || document.getElementById("settings-close").click()`);
      return tabs;
    });
    await step("the chat list sits beside the chat; the chat is a column in the middle", async () => {
      const m = await evaluate(`(() => {
        const menu = document.getElementById("chat-menu").getBoundingClientRect();
        const box = document.querySelector(".composer-box").getBoundingClientRect();
        const bubble = [...document.querySelectorAll(".chat-messages:not(.hidden) .msg-user .bubble")].pop().getBoundingClientRect();
        const reply = [...document.querySelectorAll(".chat-messages:not(.hidden) .msg-assistant")].pop().getBoundingClientRect();
        return { groups: [...document.querySelectorAll(".chat-menu-group")].filter((g) => g.offsetParent).length,
          nav: [...document.querySelectorAll(".desk-nav-item")].filter((b) => b.offsetWidth).map((b) => b.textContent).join("/"),
          phone: document.body.classList.contains("lizard-phone"), menu: Math.round(menu.width), box: Math.round(box.width),
          mid: Math.round((box.left + box.right) / 2 - (menu.right + innerWidth) / 2), bubbleRight: Math.round(box.right - bubble.right),
          replyLeft: Math.round(reply.left - box.left), bubbleW: Math.round(bubble.width) };
      })()`);
      if (m.groups || m.nav !== "New chat" || m.phone || m.menu < 200 || m.box > 800 || Math.abs(m.mid) > 2 || m.bubbleRight > 2 || Math.abs(m.replyLeft) > 2 || m.bubbleW > 400) throw new Error(JSON.stringify(m));
      return JSON.stringify(m);
    });
    await step("a cloud that stops answering keeps the chats on screen, and comes back", async () => {
      const look = () => evaluate(`({ cover: [...document.querySelectorAll(".cloud-gate, #chat-onboarding, .session-failure")].some((g) => g.offsetParent),
        list: !!document.getElementById("chat-menu").offsetWidth, chat: document.body.innerText.includes("hello from the computer"),
        connecting: document.body.classList.contains("phone-connecting"), pill: !!document.querySelector(".phone-status, .bot-skeleton") })`);
      host.kill("SIGSTOP");
      let during = null;
      try {
        const until = Date.now() + 150000;
        while (Date.now() < until) { await sleep(3000); const l = await look(); if (l.connecting) { during = l; break; } }
        await screenshot("desk-dropped");
      } finally { host.kill("SIGCONT"); }
      if (!during || during.cover || during.pill || !during.list || !during.chat) throw new Error("while away: " + JSON.stringify(during));
      await waitFor(`!document.body.classList.contains("phone-connecting") && window.__botConnected()`, 90000);
      const after = await look();
      if (after.cover || !after.chat) throw new Error("after: " + JSON.stringify(after));
      return "while away " + JSON.stringify(during);
    }, 300000);
    await step("editing a sent message keeps the bubble wide", async () => {
      await evaluate(`[...document.querySelectorAll(".chat-messages:not(.hidden) .msg-user .bubble.editable")].pop().click()`);
      await waitFor(`!!document.querySelector(".chat-messages:not(.hidden) .msg-edit")`, 5000);
      const w = await evaluate(`Math.round(document.querySelector(".chat-messages:not(.hidden) .msg-edit").closest(".bubble").getBoundingClientRect().width)`);
      await screenshot("desk-editing");
      await evaluate(`document.querySelector(".chat-messages:not(.hidden) .msg-edit").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      if (w < 500) throw new Error("editing bubble is " + w + " px");
      return w + " px";
    });
    await step("one row per session in the chat list", async () => {
      const n = await evaluate(`window.__botChatOrder([
        { open: true, chat: { sessionId: "s1" }, ts: 5 }, { open: false, item: { sessionId: "s1" }, ts: 4 },
        { open: false, item: { sessionId: "s2" }, ts: 3 }, { open: false, item: { sessionId: "s2" }, ts: 2 },
        { open: true, chat: {}, ts: 1 }, { open: true, chat: { draft: "unsent" }, ts: 1 }, { open: false, item: {}, ts: 0 }]).length`);
      // The empty open chat is not listed; the one with a draft is.
      if (n !== 4) throw new Error(n + " rows, want 4");
      return n + " rows of 7";
    });
    await step("a right click on a chat: Rename and Delete at the pointer, no blur, no icons on the row", async () => {
      const icons = await evaluate(`[...document.querySelectorAll(".chat-menu-item .chat-menu-rename, .chat-menu-item .chat-menu-del")].filter((b) => b.offsetParent).length`);
      const at = await evaluate(`(() => { const r = document.querySelector(".chat-menu-item").getBoundingClientRect(); return { x: Math.round(r.left + 40), y: Math.round(r.top + r.height / 2) }; })()`);
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
      await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "right", clickCount: 1 });
      await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "right", clickCount: 1 });
      await waitFor(`!!document.querySelector(".phone-row-menu")`, 3000);
      const m = await evaluate(`(() => { const box = document.querySelector(".phone-row-menu"), list = box.querySelector(".phone-row-menu-list").getBoundingClientRect();
        return { items: [...box.querySelectorAll(".phone-row-menu-item")].map((b) => b.textContent).join(", "), blur: getComputedStyle(box).backdropFilter,
          bg: getComputedStyle(box).backgroundColor, card: !!box.querySelector(".phone-row-menu-card").offsetParent, dx: Math.round(list.left), dy: Math.round(list.top) }; })()`);
      await screenshot("desk-row-menu");
      if (icons || m.items !== "Rename, Delete" || (m.blur && m.blur !== "none") || !/rgba\(0, 0, 0, 0\)|transparent/.test(m.bg) || m.card
        || Math.abs(m.dx - at.x) > 2 || Math.abs(m.dy - at.y) > 2) throw new Error(JSON.stringify({ icons, at, m }));
      await key("Escape");
      await waitFor(`!document.querySelector(".phone-row-menu")`, 2000);
      // Rename from the menu: the row's own field opens.
      await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "right", clickCount: 1 });
      await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "right", clickCount: 1 });
      await waitFor(`!!document.querySelector(".phone-row-menu")`, 3000);
      await evaluate(`[...document.querySelectorAll(".phone-row-menu-item")].find((b) => b.textContent === "Rename").click()`);
      await waitFor(`!!document.querySelector(".chat-menu-rename-input")`, 3000);
      await evaluate(`(() => { const i = document.querySelector(".chat-menu-rename-input"); i.value = "Renamed on the computer"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      await waitFor(`[...document.querySelectorAll(".chat-menu-row-title")].some((t) => t.textContent === "Renamed on the computer")`, 3000);
      return JSON.stringify(m);
    });
    await step("a video fits the viewer whole, in its middle; the loading ring sits in the middle", async () => {
      await evaluate(`(() => { const m = document.querySelector(".chat-messages:not(.hidden)");
        const row = document.createElement("div"); row.className = "msg msg-assistant test-path";
        row.innerHTML = "<p>The file is at <code>/workspace/out/film.mp4</code>.</p>";
        m.appendChild(row); })()`);
      await waitFor(`!!document.querySelector(".test-path code.phone-path")`, 3000);
      await evaluate(`document.querySelector(".test-path code.phone-path").click()`);
      await waitFor(`document.querySelector(".phone-viewer:not([hidden]) video")?.readyState >= 1`, 15000);
      // The film is 1920x1080, far bigger than the window: it must fit whole, at its own shape.
      await sleep(300);
      const fit = await evaluate(`(() => { const b = document.querySelector(".phone-viewer-body").getBoundingClientRect(), v = document.querySelector(".phone-viewer video").getBoundingClientRect(), w = document.querySelector(".phone-viewer").getBoundingClientRect();
        return { inside: v.left >= b.left - 1 && v.right <= b.right + 1 && v.top >= b.top - 1 && v.bottom <= b.bottom + 1 && w.right <= innerWidth && w.left >= 0,
          mid: Math.round((v.left + v.right) / 2 - (b.left + b.right) / 2), ratio: +(v.width / v.height).toFixed(2), video: [Math.round(v.width), Math.round(v.height)], body: [Math.round(b.width), Math.round(b.height)] }; })()`);
      await screenshot("desk-video");
      // The loading ring, as playMedia draws it, in the same viewer.
      await evaluate(`(() => { const body = document.querySelector(".phone-viewer-body"); body.textContent = ""; body.className = "phone-viewer-body progress";
        body.innerHTML = '<div class="phone-viewer-progress"><div class="pv-ring"><svg viewBox="0 0 64 64"><circle class="pv-track" cx="32" cy="32" r="26"/><circle class="pv-fill" cx="32" cy="32" r="26" stroke-dasharray="163" stroke-dashoffset="85"/></svg><span class="pv-pct">48%</span></div><div class="pv-label">Loading video</div><div class="pv-size">16 of 34 MB</div></div>'; })()`);
      const ring = await evaluate(`(() => { const b = document.querySelector(".phone-viewer-body").getBoundingClientRect(), n = document.querySelector(".phone-viewer-progress").getBoundingClientRect();
        return { dx: Math.round((n.left + n.right) / 2 - (b.left + b.right) / 2), dy: Math.round((n.top + n.bottom) / 2 - (b.top + b.bottom) / 2) }; })()`);
      await screenshot("desk-loading");
      await evaluate(`document.querySelector(".phone-viewer-back").click()`);
      await evaluate(`document.querySelector(".test-path")?.remove()`);
      if (!fit.inside || Math.abs(fit.mid) > 2 || Math.abs(fit.ratio - 16 / 9) > 0.03 || Math.abs(ring.dx) > 2 || Math.abs(ring.dy) > 2) throw new Error(JSON.stringify({ fit, ring }));
      return JSON.stringify({ fit, ring });
    });
    await step("the model says Default, not Default (recommended)", async () => {
      await evaluate(`(() => { const b = document.getElementById("model-btn"); const s = document.createElement("span"); s.className = "t-rec"; s.textContent = "Default (recommended)"; b.appendChild(s); })()`);
      await waitFor(`document.querySelector("#model-btn .t-rec").textContent === "Default"`, 3000);
      await evaluate(`document.querySelector("#model-btn .t-rec").remove()`);
      return "Default";
    });
    await step("the chat list closes and opens again", async () => {
      await evaluate(`document.querySelector(".chat-menu-head .desk-close").click()`);
      await sleep(300);
      const shut = await evaluate(`({ menu: document.getElementById("chat-menu").offsetWidth, open: !!document.querySelector(".chat-subbar .desk-open").offsetParent,
        box: Math.round(document.querySelector(".composer-box").getBoundingClientRect().left + document.querySelector(".composer-box").offsetWidth / 2) })`);
      await screenshot("desk-collapsed");
      await evaluate(`document.querySelector(".chat-subbar .desk-open").click()`);
      await sleep(300);
      const back = await evaluate(`document.getElementById("chat-menu").offsetWidth`);
      if (shut.menu || !shut.open || Math.abs(shut.box - (W + 52) / 2) > 2 || back < 200) throw new Error(JSON.stringify({ shut, back }));
      return JSON.stringify({ shut, back });
    });
    await step("search opens as a window over the page; Escape closes it", async () => {
      await evaluate(`document.querySelector(".phone-search-btn").click()`);
      await waitFor(`document.querySelector(".phone-search") && !document.querySelector(".phone-search").hidden`, 5000);
      await sleep(400);
      const w = await evaluate(`Math.round(document.querySelector(".phone-search").getBoundingClientRect().width)`);
      await type("hello");
      await waitFor(`document.querySelectorAll(".phone-search-row:not(.skeleton)").length > 0`, 15000);
      await sleep(400);
      await screenshot("desk-search");
      await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await waitFor(`document.querySelector(".phone-search").hidden`, 3000);
      if (w > 820) throw new Error("search is " + w + " px wide");
      return "search " + w + " px wide";
    });
    await step("a narrow window turns into the phone layout", async () => {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 600, height: 900, deviceScaleFactor: 1, mobile: false });
      await waitFor(`document.body.classList.contains("lizard-phone") && !location.search.includes("mode=")`, 15000);
      await waitFor(opened, 20000);
      await sleep(1200);
      await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
      await waitFor(`document.body.classList.contains("lizard-desk") && location.search.includes("mode=tab")`, 15000);
      await waitFor(opened, 20000);
      await waitFor(`document.body.innerText.includes("hello from the computer")`, 15000);
      await sleep(800);
      return await screenshot("desk-back");
    });
    await step("Delete in a chat's right-click menu removes it, and stays removed; a right click opens nothing", async () => {
      const titles = `[...document.querySelectorAll(".chat-menu-row-title")].map((t) => t.textContent.trim())`;
      const active = `document.querySelector(".chat-tab.active")?.dataset.tabId`;
      const rightClick = async (title, ctrl) => {
        const at = await evaluate(`(() => { const row = [...document.querySelectorAll(".chat-menu-item")].find((r) => r.textContent.includes(${JSON.stringify(title)}));
          const r = row.getBoundingClientRect(); return { x: Math.round(r.left + 40), y: Math.round(r.top + r.height / 2) }; })()`);
        const button = ctrl ? "left" : "right", modifiers = ctrl ? 2 : 0;
        await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
        await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button, clickCount: 1, modifiers });
        if (ctrl) await evaluate(`document.elementFromPoint(${at.x}, ${at.y}).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: ${at.x}, clientY: ${at.y}, ctrlKey: true }))`);
        await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button, clickCount: 1, modifiers });
        await waitFor(`!!document.querySelector(".phone-row-menu")`, 3000);
      };
      const out = [];
      // As the Mac app had "привет": one conversation saved as an open chat and as a past one.
      await evaluate(`new Promise((r) => chrome.storage.local.get("rkChatV2", (d) => { const p = d.rkChatV2; const t = p.tabs.find((t) => t.title === "Renamed on the computer");
        chrome.storage.local.set({ rkChatV2: { ...p, history: [{ id: "saved-twice", title: t.title, where: "cloud", cwd: t.cwd, sessionId: t.sessionId, ts: Date.now() }, ...(p.history || [])] } }, r); }))`);
      await sleep(800);
      for (const [title, ctrl] of [["Old chat from the Mac", false], ["Renamed on the computer", true]]) {
        const before = await evaluate(active);
        await rightClick(title, ctrl);
        // The Mac's right click is a Ctrl-click: the chat under it must not open.
        if (await evaluate(active) !== before) throw new Error(`the right click on "${title}" opened it`);
        // The list drawn again while the menu is open (as when the Mac's right click opened the
        // chat): Delete still deletes.
        await evaluate(`globalThis.__botRenderChats?.()`);
        await evaluate(`[...document.querySelectorAll(".phone-row-menu-item")].find((b) => b.textContent === "Delete").click()`);
        await waitFor(`!${titles}.includes(${JSON.stringify(title)})`, 3000)
          .catch(async () => { throw new Error(`"${title}" still listed: ` + (await evaluate(titles)).join(" | ")); });
        await sleep(3000);
        const now = await evaluate(titles);
        if (now.includes(title)) throw new Error(`"${title}" came back: ` + now.join(" | "));
        out.push(title);
      }
      return "removed " + out.join(", ");
    });
    await testIncognito();
  },
  async phone() {
    await step("opens signed in and connects", async () => {
      await waitFor(opened, 20000);
      await waitFor(`!!document.getElementById("harness-btn")?.getClientRects().length`, 15000);
      await sleep(1500);
      return await screenshot("opened");
    });
    await step("preview and download documents", testDocuments);
    await step("preview pictures in a sandbox without the file command", testPictures);
    await step("the host gives its push key", async () => {
      await waitFor(`window.__botPush?.state.key?.length > 80`, 10000);
      return await evaluate(`window.__botPush.state.key.slice(0, 12) + "…"`);
    });
    await step("sends a prompt and streams the reply", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("hello from the phone");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("This is a test reply")`, 20000);
      await sleep(600);
      return await screenshot("replied");
    });
    await step("a tool claude asks about runs without a card", async () => {
      await type("please run it");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("The command printed hello")`, 20000);
      if (await evaluate(`!!document.querySelector(".perm-card")`)) throw new Error("it asked");
      return await screenshot("tool-ran");
    });
    await step("with the plan switch on, the plan waits for a yes, and the switch goes off with it", async () => {
      const pressed = (on) => waitFor(`document.getElementById("mode-btn").getAttribute("aria-pressed") === "${on}"`, 10000);
      await evaluate(`document.getElementById("mode-btn").click()`);
      await pressed(true);
      if (!await evaluate(`innerWidth > 700`)) {
        await tap(`document.querySelector(".phone-more")`);
        await sleep(400);
        await screenshot("plan-switch");
        await tap(`document.querySelector(".phone-more")`);
      }
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("make a plan");
      await key("Enter");
      await waitFor(`document.querySelector(".perm-card .perm-title")?.textContent.trim() === "Add a page"`, 20000);
      const options = await evaluate(`[...document.querySelectorAll(".perm-card .perm-opt-label")].map((e) => e.textContent).join("/")`);
      if (options !== "Approve plan/Change it") throw new Error(options);
      await screenshot("plan");
      await evaluate(`document.querySelector(".perm-card .perm-opt").click()`);
      await waitFor(`document.body.innerText.includes("The plan is carried out")`, 20000);
      await pressed(false);
    });
    await step("the background tasks open between the header and the composer, and Stop can be pressed", async () => {
      await evaluate(`(() => { const i = document.getElementById("composer-input"); i.focus(); })()`);
      await type("start the dev server");
      await tap(`document.getElementById("send-btn")`);
      await waitFor(`document.body.innerText.includes("The server runs on its own now") && !!document.getElementById("git-tasks-chip").getClientRects().length`, 20000);
      await evaluate(`document.activeElement?.blur()`);
      await sleep(600);
      await evaluate(`document.getElementById("git-tasks-chip").click()`);
      await sleep(700);
      const [d, head, stop, more, bar] = [await place("#tasks-drawer"), await place("#tasks-drawer-head"), await place(".task-card-stop"), await place(".phone-more"), await place("#git-status-bar")];
      await screenshot("tasks");
      await evaluate(`document.getElementById("tasks-drawer-head").click()`);
      await sleep(500);
      if (!head.free || !stop.free || d.top < more.bottom || Math.abs(bar.top - d.bottom - 8) > 1 || Math.abs(d.left - bar.left) > 1 || Math.abs(d.right - bar.right) > 1) throw new Error(JSON.stringify({ d, head, stop, more, bar }));
    });
    await step("the bash pill sits on the line of the command", async () => {
      await evaluate(`document.getElementById("composer-input").focus()`);
      await type("!");
      await sleep(200);
      await type("ls");
      await sleep(300);
      await screenshot("bash");
      const off = await evaluate(`(() => { const i = document.getElementById("composer-input"), s = getComputedStyle(i), p = document.getElementById("bash-pill").getBoundingClientRect();
        return (p.top + p.bottom) / 2 - (i.getBoundingClientRect().top + parseFloat(s.paddingTop) + parseFloat(s.lineHeight) / 2); })()`);
      await evaluate(`(() => { const i = document.getElementById("composer-input"); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); document.getElementById("bash-pill").click(); i.blur(); })()`);
      if (Math.abs(off) > 1) throw new Error("off by " + off + " px");
    });
    await step("⋯ holds the chat's settings, and the model menu opens from it", async () => {
      await tap(`document.querySelector(".phone-more")`);
      await waitFor(`!document.querySelector(".phone-sheet").hidden`, 5000);
      const rows = await evaluate(`[...document.querySelectorAll(".phone-sheet-label")].map((e) => e.textContent).join(", ")`);
      await tap(`document.getElementById("model-btn")`);
      await waitFor(`!document.getElementById("model-menu").classList.contains("hidden")`, 5000);
      await sleep(400);
      await screenshot("settings-sheet");
      await tap(`document.querySelector(".composer-input")`);
      await waitFor(`document.querySelector(".phone-sheet").hidden`, 5000);
      return rows;
    });
    await step("a sent message goes to the top, the reply starts under it", async () => {
      await evaluate(`window.__arrived = []; new MutationObserver((rs) => { for (const r of rs) { const c = r.target.className; if (/phone-in/.test(c) && !/phone-in/.test(r.oldValue || "")) window.__arrived.push(c); } })
        .observe(document.body, { subtree: true, attributes: true, attributeFilter: ["class"], attributeOldValue: true })`);
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("hello again");
      await key("Enter");
      await waitFor(`document.querySelectorAll(".chat-messages:not(.hidden) .msg-user:not(.queued)").length >= 2`, 10000);
      await waitFor(`!document.getElementById("send-btn").classList.contains("busy")`, 20000);
      await sleep(500);
      const at = await evaluate(`(() => { const m = document.querySelector(".chat-messages:not(.hidden)");
        const u = [...m.querySelectorAll(".msg-user:not(.queued)")].pop();
        const bar = [...document.querySelectorAll(".chat-subbar")].find((b) => b.offsetParent);
        return Math.round(u.getBoundingClientRect().top - bar.getBoundingClientRect().bottom); })()`);
      if (Math.abs(at - 16) > 4) throw new Error("the sent message is " + at + " px under the header");
      await screenshot("pinned");
      const came = await evaluate(`window.__arrived.join(" | ")`);
      if (!/msg-user.*phone-in-user/.test(came) || !/msg-assistant.*phone-in\b/.test(came)) throw new Error("no arrival animation: " + came);
      return "sent message " + at + " px under the header; came in: " + came;
    });
    await step("Enter makes a new line; the arrow sends", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("line one");
      await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await type("line two");
      const v = await evaluate(`document.getElementById("composer-input").value`);
      await evaluate(`document.getElementById("composer-input").value = ""; document.getElementById("composer-input").dispatchEvent(new Event("input", { bubbles: true }))`);
      if (v !== "line one\nline two") throw new Error(JSON.stringify(v));
      return JSON.stringify(v);
    });
    await step("while Claude works, a draft turns stop back into send, and it sends", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("slow");
      await key("Enter");
      await waitFor(`document.getElementById("send-btn").classList.contains("busy")`, 10000);
      // A footer on the running turn's reply (as a replay leaves one) stays hidden until it ends.
      await waitFor(`(() => { const m = document.querySelector(".chat-messages:not(.hidden)"); const a = [...m.querySelectorAll(".msg-assistant")].pop();
        return a && [...m.querySelectorAll(".msg-user:not(.queued)")].pop().compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING; })()`, 10000);
      const early = await evaluate(`(() => { const a = [...document.querySelectorAll(".chat-messages:not(.hidden) .msg-assistant")].pop();
        const f = document.createElement("div"); f.className = "msg-footer test-footer"; f.textContent = "now"; a.appendChild(f);
        const shown = getComputedStyle(f).display !== "none"; const old = [...document.querySelectorAll(".chat-messages:not(.hidden) .msg-footer:not(.test-footer)")].some((e) => getComputedStyle(e).display === "none"); f.remove(); return shown ? "shown" : old ? "older footers hidden" : ""; })()`);
      if (early) throw new Error("a footer on the running turn: " + early);
      await type("and then this");
      await waitFor(`document.getElementById("send-btn").classList.contains("phone-draft")`, 5000);
      const look = await evaluate(`getComputedStyle(document.querySelector("#send-btn .morph-send")).opacity`);
      await tap(`document.getElementById("send-btn")`);
      await waitFor(`document.body.innerText.includes("ends with the word done")`, 30000);
      await waitFor(`document.body.innerText.includes("You said: and then this")`, 30000);
      return "arrow opacity " + look + ", turn kept, draft sent";
    });
    await step("a queued message that goes out later goes to the top too", async () => {
      await waitFor(`!document.querySelector(".chat-messages:not(.hidden) .msg-user.queued") && !document.getElementById("send-btn").classList.contains("busy")`, 30000);
      await sleep(600);
      const at = await evaluate(`(() => { const m = document.querySelector(".chat-messages:not(.hidden)");
        const u = [...m.querySelectorAll(".msg-user:not(.queued)")].pop();
        const bar = [...document.querySelectorAll(".chat-subbar")].find((b) => b.offsetParent);
        return Math.round(u.getBoundingClientRect().top - bar.getBoundingClientRect().bottom); })()`);
      if (Math.abs(at - 16) > 4) throw new Error("the message is " + at + " px under the header");
      return "sent message " + at + " px under the header";
    });
    await step("the chat scrolls past a tall composer; a tap on the chat puts the keyboard away", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("one\ntwo\nthree\nfour\nfive");
      await sleep(400);
      const gap = await evaluate(`(() => { const m = document.querySelector(".chat-messages:not(.hidden)"); m.scrollTop = m.scrollHeight;
        const last = [...m.children].filter((e) => e.offsetParent).pop(); const c = document.querySelector(".composer-box");
        return Math.round(c.getBoundingClientRect().top - last.getBoundingClientRect().bottom); })()`);
      if (gap < 28) throw new Error("the last message ends " + gap + " px from the composer");
      // A scroll keeps the keyboard; a tap puts it away.
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 200, y: 400 }] });
      await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 200, y: 300 }] });
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(200);
      if (await evaluate(`document.activeElement?.id || ""`) !== "composer-input") throw new Error("a scroll put the keyboard away");
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 200, y: 300 }] });
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(200);
      const focused = await evaluate(`document.activeElement?.id || ""`);
      await evaluate(`document.getElementById("composer-input").value = ""; document.getElementById("composer-input").dispatchEvent(new Event("input", { bubbles: true }))`);
      if (focused === "composer-input") throw new Error("the composer kept focus");
      return "last message " + gap + " px above the composer; a scroll keeps the keyboard, a tap puts it away";
    });
    await step("with the keyboard up, a drag past the chat's end does not move the page", async () => {
      // No keyboard in headless Chrome: the class phone.js sets for one.
      await evaluate(`document.body.classList.add("keyboard-open"); window.__moves = [];
        document.addEventListener("touchmove", (e) => window.__moves.push(e.defaultPrevented), { passive: true });
        const m = document.querySelector(".chat-messages:not(.hidden)"); m.scrollTop = m.scrollHeight;`);
      const drag = async (y0, y1) => {
        await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 200, y: y0 }] });
        for (let i = 1; i <= 4; i++) await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 200, y: y0 + ((y1 - y0) * i) / 4 }] });
        await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await sleep(150);
        return await evaluate(`window.__moves.splice(0).some(Boolean)`);
      };
      const pastEnd = await drag(500, 300); // finger up: further down than the end
      const back = await drag(300, 500); // finger down: back up the chat, which has room
      await evaluate(`document.body.classList.remove("keyboard-open")`);
      // The chat rolls on after the finger lets go: the next steps need it still.
      await evaluate(`new Promise((done) => { const m = document.querySelector(".chat-messages:not(.hidden)"); let at = -1; const look = () => { if (m.scrollTop === at) return done(); at = m.scrollTop; setTimeout(look, 100); }; look(); })`);
      if (!pastEnd) throw new Error("a drag past the end was let through to the page");
      if (back) throw new Error("a drag the chat could take was stopped");
      return "past the end stopped, up the chat scrolls";
    });
    await step("a queued message keeps its text on one line; Steer and cancel sit under it", async () => {
      const r = await evaluate(`(() => { const m = document.querySelector(".chat-messages:not(.hidden)"); const d = document.createElement("div");
        d.className = "msg msg-user queued has-steer phone-test"; d.innerHTML = '<div class="bubble"><div class="md"><p>queued one</p></div></div><div class="queued-tag"><button class="queued-steer"><span class="queued-steer-label">Steer</span></button><button class="queued-cancel">x</button></div>';
        m.appendChild(d); const b = d.querySelector(".bubble").getBoundingClientRect(), t = d.querySelector(".queued-tag").getBoundingClientRect(), p = d.querySelector("p").getBoundingClientRect();
        const lineH = parseFloat(getComputedStyle(d.querySelector("p")).lineHeight); d.remove();
        return { lines: Math.round(p.height / lineH), under: t.top >= b.bottom - 1, shown: true }; })()`);
      if (r.lines !== 1 || !r.under) throw new Error(JSON.stringify(r));
      return JSON.stringify(r);
    });
    await step("a picture that loads late keeps the chat's end above the composer", async () => {
      await evaluate(`(() => { const m = document.querySelector(".chat-messages:not(.hidden)");
        const row = document.createElement("div"); row.className = "msg msg-user test-late"; const img = document.createElement("img"); row.appendChild(img);
        m.appendChild(row); m.scrollTop = m.scrollHeight; m.dispatchEvent(new Event("scroll"));
        setTimeout(() => { img.src = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="400"/>'); }, 300); })()`);
      await sleep(900);
      const gap = await evaluate(`(() => { const m = document.querySelector(".chat-messages:not(.hidden)"); const last = m.querySelector(".test-late"); const c = document.querySelector(".composer-box");
        const g = Math.round(c.getBoundingClientRect().top - last.getBoundingClientRect().bottom); last.remove(); return g; })()`);
      if (gap < 28) throw new Error("the picture ends " + gap + " px from the composer");
      return gap + " px above the composer";
    });
    await step("a reply's copy button shows without hover", async () => {
      // The fake claude's replies get no footer: check the rule on one put in a reply.
      const o = await evaluate(`(() => { const m = [...document.querySelectorAll(".msg-assistant .assistant-body")].pop(); const f = document.createElement("div"); f.className = "msg-footer";
        f.innerHTML = '<button class="msg-action"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg></button><span class="msg-time">now</span>';
        m.appendChild(f); return getComputedStyle(f).opacity; })()`);
      if (o !== "1") throw new Error("opacity " + o);
      await sleep(200);
      await screenshot("reply-footer");
      return o;
    });
    await step("the chat list opens over the chat", async () => {
      await tap(`document.getElementById("menu-btn")`);
      await sleep(500);
      // Newest activity first: the chat just used is on top, the Mac's old past chat under it.
      const order = await evaluate(`[...document.querySelectorAll(".chat-menu-item .chat-menu-row-title")].map((t) => t.textContent)`);
      if (typeof (await evaluate(`typeof window.__botChatOrder`)) !== "string" || order[0] !== "hello from the phone" || order.indexOf("Old chat from the Mac") < 1) throw new Error("order: " + JSON.stringify(order));
      return await screenshot("chat-list");
    });
    await step("search finds chats and files on the volume, and opens a file", async () => {
      await tap(`document.querySelector(".phone-search-btn")`);
      await waitFor(`!document.querySelector(".phone-search").hidden`, 5000);
      await sleep(300);
      await screenshot("search-empty");
      await evaluate(`document.querySelector(".phone-search input").focus()`);
      await type("phone");
      await waitFor(`document.querySelectorAll(".phone-search-row:not(.skeleton)").length >= 4`, 15000);
      if (await evaluate('window.__botSupports("searchIndex") && window.shellSearch')) throw Error("Search scanned disk despite a complete index");
      const rows = await evaluate(`[...document.querySelectorAll(".phone-search-row:not(.skeleton) .phone-search-title")].map((e) => e.textContent).join(" | ")`);
      await screenshot("search-results");
      await tap(`[...document.querySelectorAll(".phone-search-row")].find((r) => r.textContent.includes("notes.txt"))`);
      await waitFor(`document.querySelector(".phone-viewer-text mark")?.textContent === "phone"`, 10000);
      await screenshot("search-file");
      await tap(`document.querySelector(".phone-viewer-back")`);
      await tap(`document.querySelector(".phone-search-close")`);
      return rows;
    });
    // Closed to the code at once; its picture goes over several frames, and then it is gone.
    const goes = (sel, code, ms = 700) => evaluate(`new Promise((done) => { const el = document.querySelector(${JSON.stringify(sel)}), seen = [], t0 = performance.now(); ${code};
      const look = () => { const on = el.isConnected && el.getClientRects().length; if (on) { const s = getComputedStyle(el); seen.push(Math.round(el.getBoundingClientRect().left) + "/" + (+s.opacity).toFixed(2)); } performance.now() - t0 > ${ms} ? done({ steps: new Set(seen).size, end: !on, hidden: el.hidden || !el.isConnected || el.classList.contains("hidden"), seen: [...new Set(seen)].join(" ") }) : requestAnimationFrame(look); }; look(); })`);
    const went = (r, what) => { if (r.steps < 5 || !r.end || !r.hidden) throw new Error(what + ": " + JSON.stringify(r)); return what + " " + r.steps; };
    await step("search, ⋯ and settings go away over a few frames", async () => {
      const out = [];
      await tap(`document.querySelector(".phone-search-btn")`); await sleep(500);
      out.push(went(await goes(".phone-search", `document.querySelector(".phone-search-close").click()`), "search"));
      await tap(`document.querySelector(".phone-search-btn")`); await sleep(400);
      await evaluate(`(document.querySelector(".phone-search-close").click(), document.querySelector(".phone-search-btn").click())`); await sleep(500);
      if (await evaluate(`document.querySelector(".phone-search").hidden || getComputedStyle(document.querySelector(".phone-search")).opacity !== "1"`)) throw new Error("opened again at once, search is not there");
      await evaluate(`document.querySelector(".phone-search-close").click()`); await sleep(300);
      await evaluate(`document.querySelector(".phone-more").click()`); await sleep(400);
      out.push(went(await goes(".phone-sheet", `document.querySelector(".phone-more").click()`), "⋯"));
      await evaluate(`document.getElementById("settings-overlay").classList.remove("hidden")`); await sleep(400);
      out.push(went(await goes("#settings-overlay", `document.getElementById("settings-overlay").classList.add("hidden")`), "settings"));
      return out.join(", ") + " frames";
    });
    await step("a finger to the right takes a file and search away; a short or a downward one does not", async () => {
      const pan = async (x0, y0, x1, y1, wait = 14) => {
        await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y: y0 }] });
        for (let i = 1; i <= 10; i++) { await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + ((x1 - x0) * i) / 10, y: y0 + ((y1 - y0) * i) / 10 }] }); await sleep(wait); }
      };
      const lift = () => cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      const left = (sel) => evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return e.hidden ? "closed" : Math.round(e.getBoundingClientRect().left); })()`);
      await tap(`document.querySelector(".phone-search-btn")`); await sleep(500);
      await evaluate(`window.__botSearch.view("/workspace/demo-app/notes.txt", false, "")`);
      await waitFor(`document.querySelector(".phone-viewer:not(.files-page):not([hidden]) .phone-viewer-text")`, 10000); await sleep(400);
      const file = ".phone-viewer:not(.files-page)";
      await pan(150, 400, 215, 402, 40); await sleep(150); const held = await left(file); await lift(); await sleep(400); const short = await left(file);
      await pan(150, 300, 160, 500); await lift(); await sleep(300); const down = await left(file);
      await pan(60, 400, 330, 405); await lift(); await sleep(50); const gone = await left(file); await sleep(450);
      const shown = await evaluate(`document.querySelector(${JSON.stringify(file)}).getClientRects().length`), under = await left(".phone-search");
      await pan(60, 400, 330, 405); await lift(); await sleep(500); const search = await left(".phone-search");
      const all = JSON.stringify({ held, short, down, gone, shown, under, search });
      if (Math.abs(held - 57) > 2 || short !== 0 || down !== 0 || gone !== "closed" || shown || under !== 0 || search !== "closed") throw new Error(all);
      return all;
    });
    await step("a path in a reply opens the file; a video plays", async () => {
      if (await evaluate(`document.body.classList.contains("chat-menu-open")`)) await tap(`document.getElementById("menu-btn")`);
      await sleep(400);
      await evaluate(`(() => { const m = document.querySelector(".chat-messages:not(.hidden)");
        const row = document.createElement("div"); row.className = "msg msg-assistant test-path";
        row.innerHTML = "<p>The file is at <code>/workspace/out/film.mp4</code> and notes in /workspace/demo-app/notes.txt.</p>";
        m.appendChild(row); })()`);
      await waitFor(`document.querySelectorAll(".test-path .phone-path").length === 2`, 3000);
      const links = await evaluate(`[...document.querySelectorAll(".test-path .phone-path")].map((e) => e.dataset.path).join(" | ")`);
      await tap(`document.querySelector(".test-path code.phone-path")`);
      await waitFor(`document.querySelector(".phone-viewer:not([hidden]) video")?.readyState >= 1`, 15000);
      const v = await evaluate(`(() => { const v = document.querySelector(".phone-viewer video"); return v.videoWidth + "x" + v.videoHeight + ", " + v.duration.toFixed(1) + " s"; })()`);
      const shot = await screenshot("video");
      await tap(`document.querySelector(".phone-viewer-back")`);
      await evaluate(`document.querySelector(".test-path").remove()`);
      await tap(`document.getElementById("menu-btn")`);
      await sleep(500);
      return links + " → " + v;
    });
    await step("a long press on a chat opens Rename and Delete; rows show no time", async () => {
      const shown = await evaluate(`[...document.querySelectorAll(".chat-menu-item .chat-menu-time, .chat-menu-item .chat-menu-del, .chat-menu-item .chat-menu-rename")].filter((e) => e.offsetParent).length`);
      if (shown) throw new Error(shown + " row times or buttons show");
      const press = async (title) => {
        const p = await evaluate(`(() => { const r = [...document.querySelectorAll(".chat-menu-item")].find((r) => r.textContent.includes(${JSON.stringify(title)})); if (!r) return null; const b = r.getBoundingClientRect(); return { x: b.x + 60, y: b.y + b.height / 2 }; })()`);
        if (!p) throw new Error("no row " + title);
        await front();
        await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [p] });
        await sleep(650);
        await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await sleep(300);
      };
      await press("Old chat from the Mac");
      const items = await evaluate(`[...document.querySelectorAll(".phone-row-menu-item")].map((b) => b.textContent).join(", ")`);
      if (items !== "Rename, Delete") throw new Error("menu: " + JSON.stringify(items));
      if (await evaluate(`!!document.querySelector(".chat-messages:not(.hidden)")?.textContent.includes("Old chat") `)) throw new Error("the press opened the chat");
      const shot = await screenshot("row-menu");
      await tap(`[...document.querySelectorAll(".phone-row-menu-item")].find((b) => b.textContent === "Delete")`);
      await sleep(300);
      if (await evaluate(`[...document.querySelectorAll(".chat-menu-item")].some((r) => r.textContent.includes("Old chat from the Mac"))`)) throw new Error("Delete left the chat in the list");
      const title = await evaluate(`document.querySelector(".chat-menu-item .chat-menu-row-title")?.textContent`);
      await press(title);
      await tap(`[...document.querySelectorAll(".phone-row-menu-item")].find((b) => b.textContent === "Rename")`);
      await waitFor(`document.activeElement?.classList.contains("chat-menu-rename-input")`, 3000);
      await evaluate(`document.activeElement.value = ""`);
      await type("Renamed on the phone");
      await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitFor(`[...document.querySelectorAll(".chat-menu-row-title")].some((t) => t.textContent === "Renamed on the phone")`, 3000);
      // The open chat: Delete closes it and forgets it too.
      await sleep(300);
      await press("Renamed on the phone");
      await tap(`[...document.querySelectorAll(".phone-row-menu-item")].find((b) => b.textContent === "Delete")`);
      await sleep(300);
      if (await evaluate(`[...document.querySelectorAll(".chat-menu-row-title")].some((t) => t.textContent === "Renamed on the phone")`)) throw new Error("the open chat stayed in the list");
      return shot;
    });
    await step("/login signs Claude in on the project's Agents page and gives it to the sandbox", async () => {
      // Late in the chat: the card makes it longer, and the steps above measure where things sit in it.
      if (await evaluate(`document.body.classList.contains("chat-menu-open")`)) await tap(`document.getElementById("menu-btn")`);
      await sleep(400);
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("/login");
      await key("Enter");
      // The first Enter may pick /login in the slash menu: then it sends on the second.
      await sleep(400);
      if (await evaluate(`document.querySelector("textarea").value.trim() === "/login"`)) await key("Enter");
      await waitFor(`!!document.querySelector(".login-row:not(.hidden) .login-input")`, 15000);
      const text = await evaluate(`document.querySelector(".login-card, .chat-login, [class*=login]")?.closest("section, div")?.innerText || ""`);
      await evaluate(`(() => { const i = document.querySelector(".login-input"); i.value = "good-code-123"; document.querySelector(".login-submit").click(); })()`);
      await waitFor(`document.body.innerText.includes("Signed in.")`, 15000);
      const calls = await evaluate(`window.__lizardCalls.join("\\n")`);
      for (const c of ["POST /api/projects/p1/agents/credentials/claude/login", "POST /api/projects/p1/agents/credentials/claude/login/login-1", "POST /api/studio/agent-env"]) {
        if (!calls.includes(c)) throw new Error("no " + c);
      }
      if (/auth", *"login|"authLogin"/.test(readFileSync(join(state, "host.log"), "utf8"))) throw new Error("the host ran its own sign-in");
      await screenshot("signed-in-agents");
      return text.includes("paste the code") ? "the code field at once" : "signed in";
    });
    await step("settings", async () => {
      if (await evaluate(`!!document.querySelector(".chat-menu-foot .phone-notify")`)) throw new Error("the bell is still in the chat list");
      await evaluate(`document.getElementById("settings-btn")?.click()`);
      await sleep(900);
      await openSettingsAt("General");
      await waitFor(`!!document.querySelector("#settings-body .phone-push-row .settings-switch")`, 5000);
      await screenshot("settings");
      return await settingsTabs();
    });
    await step("a reconnect leaves the messages visible without a status pill", async () => {
      await evaluate(`(() => { const g = document.querySelector(".chat-shell .cloud-gate"); g.dataset.was = g.innerHTML; g.classList.remove("hidden");
        g.innerHTML = '<div class="cloud-ob"><div class="cloud-ob-content"><h2>Waking your sandbox</h2></div><div class="cloud-ob-actions"></div></div>'; })()`);
      await waitFor(`document.body.classList.contains("phone-connecting") && !document.querySelector(".phone-status") && getComputedStyle(document.querySelector(".chat-shell .cloud-gate")).display === "none"`, 5000);
      await sleep(300);
      await screenshot("waking");
      if (await evaluate('!!document.querySelector(".phone-status, .bot-skeleton")')) throw Error("Covered the current chat");
      await evaluate(`(() => { const g = document.querySelector(".chat-shell .cloud-gate"); g.classList.add("hidden"); g.innerHTML = g.dataset.was; })()`);
      await waitFor(`!document.body.classList.contains("phone-connecting") && !document.querySelector(".phone-status")`, 5000);
      // No extra loading text on top of visible messages.
      await evaluate(`(() => { const m = document.querySelector(".chat-messages:not(.hidden)"); const b = document.createElement("button");
        b.className = "history-more phone-test"; b.disabled = true; b.textContent = "Loading messages…"; m.prepend(b); })()`);
      await waitFor(`!document.querySelector(".phone-status") && getComputedStyle(document.querySelector(".phone-test")).display === "none"`, 5000);
      await evaluate(`document.querySelector(".phone-test").remove()`);
      await waitFor(`!document.body.classList.contains("phone-connecting") && !document.querySelector(".phone-status")`, 5000);
      // The startup overlay's waiting screen too.
      await evaluate(`(() => { const o = document.getElementById("chat-onboarding"); o.dataset.was = o.innerHTML; o.dataset.cls = o.className; o.className = "chat-onboarding cloud-mode";
        o.innerHTML = '<div class="cloud-ob"><div class="cloud-ob-content"><h2>Connecting to the cloud</h2></div><div class="cloud-ob-actions"></div></div>'; })()`);
      await waitFor(`document.body.classList.contains("phone-connecting") && !document.querySelector(".phone-status") && getComputedStyle(document.getElementById("chat-onboarding")).display === "none"`, 5000);
      await evaluate(`(() => { const o = document.getElementById("chat-onboarding"); o.className = o.dataset.cls; o.innerHTML = o.dataset.was; })()`);
      await waitFor(`!document.body.classList.contains("phone-connecting") && !document.querySelector(".phone-status")`, 5000);
    });
    await step("a phone gets no Mac tools", async () => {
      return await evaluate(`window.__botNative.call("browserOp", { op: "mac_shell" }).then((r) => r.error)`);
    });
    await testIncognito();
  },
  async kept() {
    const box = `document.querySelector(".chat-messages:not(.hidden)")`;
    const row = (id) => `[...document.querySelectorAll(".chat-menu-item")].find((r) => r.querySelector(".chat-menu-row-title")?.textContent.match(/^(Chat ${id}$|${id} question 1)/))`;
    const open = async (id) => {
      if (!DESK) { await evaluate('document.getElementById("menu-btn").click()'); await sleep(450); }
      await waitFor(`!!${row(id)}`);
      // In one go: what the click itself drew, before any answer or timer.
      const text = await evaluate(`(() => { ${row(id)}.click(); return ${box}.textContent; })()`);
      if (!DESK) await sleep(450);
      return text;
    };
    const kept = `[...${JSON.stringify(KEPT)}].map((id) => window.__botPages.info(window.__botView.viewKey({ where: "cloud", harness: "claude", sessionId: id })))`;
    const away = async () => {
      await evaluate(`window.oldPage = true; sessionStorage.holdHome = "yes"; Promise.all([chrome.storage.session.remove("botHome"), chrome.storage.local.remove("botVerifiedHome")])`);
      gate.set("hold");
      await cdp("Page.reload");
      await waitFor(`!window.oldPage && !!window.releaseHome && ${opened}`, 20000);
      if (await evaluate("window.__botConnected()")) throw Error("Connected already");
    };
    const connect = async (id) => {
      await evaluate("sessionStorage.removeItem('holdHome'); releaseHome()");
      gate.set("open");
      await waitFor(`window.__historyAsks?.some((m) => m.sessionId === "${id}")`, 20000);
      await sleep(700);
    };
    const turns = `[...${box}.querySelectorAll(":scope > .msg-user .md")].map((n) => n.textContent.trim().replace(/^.*question /, "")).join()`;
    // A phone's screen is full with three turns: ask for the ones before, as a reader does.
    const earlier = () => evaluate(`${box}.querySelector(":scope > .history-more:not([hidden]):not(:disabled)")?.click()`);
    const seen = (text) => `(${box}.textContent.split(${JSON.stringify(text)}).length - 1)`;
    const up = () => evaluate(`${box}.scrollTop = 0; ${box}.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }))`);
    // A chat left further up opens there again, from the saved view, and not on its kept page.
    const atEnd = async () => { await evaluate(`${box}.scrollTop = 1e9`); await sleep(700); };
    await step("the chats of the list are kept while the app is idle", async () => {
      await waitFor(`${opened} && ${box}?.textContent.includes("one answer 6")`, 20000);
      await waitFor(`${kept}.every((p) => p?.revision)`, 20000);
      const n = await evaluate(`new Promise((done) => { const r = indexedDB.open("lizard-bot-pages"); r.onsuccess = () => { const a = r.result.transaction("pages").objectStore("pages").count(); a.onsuccess = () => { r.result.close(); done(a.result); }; }; })`);
      if (n < KEPT.length) throw Error(n + " pages on disk");
      const stored = await evaluate("JSON.stringify(window.__botNative.storage.local)");
      if (stored.includes("two answer 5")) throw Error("Pages went through the settings store");
      return n + " pages";
    });
    await step("with no connection every chat opens in its click, as the panel draws it", async () => {
      await away();
      for (const id of KEPT.slice(1)) {
        const text = await open(id);
        if (!text.includes(id + " answer 5") || !text.includes(id + " question 6") || KEPT.some((x) => x !== id && text.includes(x + " answer"))) throw Error(id + ": " + text.slice(0, 200));
      }
      await open("two");
      const state = await evaluate(`({ saved: !!document.querySelector("#chat-stack .bot-saved-view, #chat-stack .bot-skeleton"), cards: ${box}.querySelectorAll(".tool-card").length,
        turn: ${box}.querySelector(":scope > .msg-user:last-of-type, :scope > .msg-user").dataset.turnIndex, editable: !!${box}.querySelector(".bubble.editable"), turns: ${turns}, error: /Couldn't load/.test(document.body.innerText) })`);
      if (state.saved || !state.cards || !state.turn || !state.editable || state.error) throw Error(JSON.stringify(state));
      await screenshot("offline");
      return JSON.stringify(state);
    });
    await step("the host says unchanged: the same rows stay, earlier turns load, one ask", async () => {
      await evaluate(`window.first = ${box}.querySelector(":scope > .msg-user"); 0`);
      await connect("two");
      await earlier();
      await waitFor(`${turns} === "1,2,3,4,5,6"`);
      const asks = await evaluate(`window.__historyAsks.filter((m) => m.sessionId === "two" && !m.cursor)`);
      if (!asks[0].ifRevision || asks.length !== 1) throw Error(JSON.stringify(asks));
      if (!await evaluate("first.isConnected")) throw Error("The rows were drawn again");
      return JSON.stringify(asks);
    });
    await step("with no connection the turns before the kept page are here too, and stay when it is back", async () => {
      await away();
      await open("two");
      await up();
      await waitFor(`${turns} === "1,2,3,4,5,6"`, 5000);
      if (await evaluate("window.__botConnected()")) throw Error("Connected");
      await evaluate(`window.first = ${box}.querySelector(":scope > .msg-user"); 0`);
      writeFileSync(keptFile("two"), keptTurn("two", 7), { flag: "a" });
      await connect("two");
      await waitFor(`${turns} === "1,2,3,4,5,6,7"`);
      const asks = await evaluate(`window.__historyAsks.filter((m) => m.sessionId === "two" && m.cursor).length`);
      if (!await evaluate("first.isConnected") || asks) throw Error("Drawn or read again: " + asks);
      // What the newest page no longer holds went to the pages before it: still all of it, offline.
      await atEnd();
      await away();
      await open("two");
      await up();
      await waitFor(`${turns} === "1,2,3,4,5,6,7"`, 5000);
      const text = await evaluate(turns);
      await atEnd();
      return text;
    });
    await step("a chat cut back while its older turns are on screen loses them too", async () => {
      await away();
      await open("six");
      await connect("six"); await earlier(); await waitFor(`${turns} === "1,2,3,4,5,6"`);
      await away();
      await open("six");
      await up();
      await waitFor(`${turns} === "1,2,3,4,5,6"`, 5000);
      const was = readFileSync(keptFile("six"), "utf8");
      writeFileSync(keptFile("six"), [1, 2, 3, 4].map((k) => keptTurn("six", k)).join("").replaceAll("six answer", "six new answer"));
      await connect("six");
      await waitFor(`${box}.textContent.includes("six new answer 4")`);
      await earlier();
      await waitFor(`${turns} === "1,2,3,4"`);
      await atEnd();
      const text = await evaluate(`${box}.textContent`);
      if (/six answer/.test(text)) throw Error("Old words stay: " + text.slice(0, 300));
      writeFileSync(keptFile("six"), was);
      await away(); await open("six"); await connect("six");
      await waitFor(`${box}.textContent.includes("six answer 6")`);
    });
    await step("turns from elsewhere come in below: the place, an open edit and its words stay", async () => {
      await away();
      await open("four");
      writeFileSync(keptFile("four"), keptTurn("four", 7) + keptTurn("four", 8), { flag: "a" });
      await evaluate(`(() => { const b = ${box}, rows = b.querySelectorAll(":scope > .msg-user"); window.first = rows[0]; rows[0].querySelector(".bubble").click();
        const edit = b.querySelector(".msg-edit"); edit.value = "half an edit"; edit.focus({ preventScroll: true }); b.scrollTop = 0; b.dispatchEvent(new Event("scroll")); window.at = rows[0].getBoundingClientRect().top; })()`);
      await connect("four");
      await waitFor(`${box}.textContent.includes("four answer 8")`);
      const state = await evaluate(`({ same: first.isConnected, edit: ${box}.querySelector(".msg-edit")?.value, focus: document.activeElement?.className, moved: Math.abs(first.getBoundingClientRect().top - at) })`);
      if (!state.same || state.edit !== "half an edit" || state.focus !== "msg-edit" || state.moved > 6) throw Error(JSON.stringify(state));
      await screenshot("grown");
      await evaluate(`document.querySelector(".msg-edit").blur()`);
      for (const k of [6, 7, 8]) if (await evaluate(seen(`four answer ${k}.`)) !== 1) throw Error("answer " + k + " not once");
      return JSON.stringify(state);
    });
    await step("a turn kept half done goes on as one reply under its prompt", async () => {
      await away();
      const text = await open("three");
      if (!text.includes("three question 6") || text.includes("three answer 6")) throw Error("Not the half turn");
      writeFileSync(keptFile("three"), keptTurn("three", 6, { rest: true }) + keptTurn("three", 7), { flag: "a" });
      await connect("three");
      await waitFor(`${box}.textContent.includes("three answer 7")`);
      const state = await evaluate(`(() => { const rows = [...${box}.querySelectorAll(":scope > .msg")]; const at = rows.findIndex((r) => r.textContent.includes("three question 6"));
        return { prompts: ${seen("three question 6")}, answers: ${seen("three answer 6.")}, next: rows[at + 1]?.classList.contains("msg-assistant") && rows[at + 1].textContent.includes("three answer 6"),
          cards: rows[at + 1]?.querySelectorAll(".tool-card").length, then: rows[at + 2]?.textContent.includes("three question 7"), bottom: ${box}.scrollHeight - ${box}.scrollTop - ${box}.clientHeight < 80 }; })()`);
      if (state.prompts !== 1 || state.answers !== 1 || !state.next || state.cards !== 1 || !state.then || !state.bottom) throw Error(JSON.stringify(state));
      return JSON.stringify(state);
    });
    await step("a chat cut back elsewhere loses the old turns, and an edit in it is not lost", async () => {
      await away();
      await open("five");
      writeFileSync(keptFile("five"), [1, 2, 3, 4].map((k) => keptTurn("five", k)).join("") + keptTurn("five", 5).replaceAll("five answer 5", "five other answer"));
      await evaluate(`(() => { ${box}.querySelector(":scope > .msg-user .bubble").click(); ${box}.querySelector(".msg-edit").value = "typed on the old page"; })()`);
      await connect("five");
      await waitFor(`${box}.textContent.includes("five other answer")`);
      const state = await evaluate(`({ old: ${box}.textContent.includes("five answer 6") || ${box}.textContent.includes("five question 6"), input: document.getElementById("composer-input").value })`);
      if (state.old || !state.input.includes("typed on the old page")) throw Error(JSON.stringify(state));
      await evaluate(`(() => { const i = document.getElementById("composer-input"); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    });
    await step("a chat whose file is gone shows nothing of it", async () => {
      await away();
      if (!(await open("three")).includes("three answer 7")) throw Error("Not kept");
      rmSync(keptFile("three"));
      await connect("three");
      await waitFor(`!${box}.textContent.includes("three answer")`);
    });
    await step("a chat picked before the panel is up shows its words too", async () => {
      await cdp("Network.enable");
      await cdp("Network.setBlockedURLs", { urls: ["*/panel.js", "*/heal.js"] });
      await evaluate("window.oldPage = true");
      await cdp("Page.reload");
      const pick = `[...document.querySelectorAll("#first-list button")].find((b) => /^(Chat two$|two question 1)/.test(b.textContent))`;
      await waitFor(`!window.oldPage && !!${pick}`);
      await evaluate("window.__botPages.ready");
      const text = await evaluate(`(() => { ${pick}.click(); return document.getElementById("first-messages").innerText; })()`);
      await screenshot("first-view");
      await cdp("Network.setBlockedURLs", { urls: [] });
      await cdp("Page.reload");
      if (!text.includes("two answer 6") || !text.includes("two question 6") || text.includes("echo")) throw Error(text.slice(0, 300));
      await waitFor(opened, 20000);
    });
    await step("an older host sends the page again: nothing is drawn twice", async () => {
      await evaluate(`sessionStorage.oldHost = "yes"`);
      await away();
      await open("six");
      await evaluate(`window.first = ${box}.querySelector(":scope > .msg-user"); 0`);
      await connect("six");
      await earlier();
      await waitFor(`${turns} === "1,2,3,4,5,6"`);
      if (!await evaluate("first.isConnected") || await evaluate(seen("six answer 6.")) !== 1) throw Error("Drawn again");
      await evaluate(`sessionStorage.removeItem("oldHost")`);
    });
    await step("an edit sent before the page is confirmed waits for it, then cuts the right turn", async () => {
      await away();
      await open("six");
      await evaluate(`(() => { const rows = [...${box}.querySelectorAll(":scope > .msg-user")], row = rows.at(-1); row.querySelector(".bubble").click(); const e = row.querySelector(".msg-edit"); e.value = "six edited";
        e.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); })()`);
      await sleep(300);
      if (await evaluate("!!window.__rewinds")) throw Error("Sent before the page was confirmed");
      await connect("six");
      await waitFor("window.__rewinds?.length === 1", 10000);
      const sent = await evaluate("window.__rewinds[0]");
      if (sent.turnIndex !== 6 || sent.text !== "six edited") throw Error(JSON.stringify(sent));
      await waitFor(`${box}.textContent.includes("six edited") && !${box}.textContent.includes("six answer 6.")`, 15000);
      return `turn ${sent.turnIndex}`;
    });
    await step("a turn that waits for an answer: one prompt, one card, over the kept page", async () => {
      await open("one");
      // A computer's click on a chat leaves the caret in its message box, live on the host or not.
      if (DESK) await waitFor(`document.activeElement?.id === "composer-input"`, 1500);
      else { await waitFor(`!document.getElementById("composer-input").closest("[inert]")`); await evaluate(`document.getElementById("composer-input").focus()`); }
      await type("ask me please");
      await key("Enter");
      await waitFor(`!!${box}.querySelector(".ask-card")`, 20000);
      await away();
      const text = await evaluate(`${box}.textContent`);
      if (!text.includes("one answer 6")) throw Error("Not kept: " + text.slice(0, 200));
      await connect("one");
      await waitFor(`!!${box}.querySelector(".ask-card") && ${box}.textContent.includes("ask me please")`);
      await sleep(500);
      const state = await evaluate(`(() => { const rows = [...${box}.children]; return { prompts: ${seen("ask me please")}, answers: ${seen("one answer 6.")}, cards: ${box}.querySelectorAll(".ask-card").length,
        order: rows.findIndex((r) => r.textContent.includes("ask me please")) < rows.findIndex((r) => r.classList.contains("ask-card")) }; })()`);
      if (state.prompts !== 1 || state.answers !== 1 || state.cards !== 1 || !state.order) throw Error(JSON.stringify(state));
      await screenshot("asks");
      await evaluate(`${box}.querySelector(".ask-card .perm-opt").click(); ${box}.querySelector(".ask-card .bot-ask-bar .main").click()`);
      await waitFor(`${seen("You picked Red.")} === 1`, 15000);
    });
    await step("a ChatGPT chat opens from its kept page, and its answer adds nothing twice", async () => {
      await open("gpt");
      await waitFor(`window.__botPages.info(window.__botView.viewKey({ where: "cloud", harness: "codex", sessionId: "thr-old" }))`, 20000);
      await sleep(600);
      await away();
      const text = await open("gpt");
      const last = (await evaluate(`[...${box}.querySelectorAll(":scope > .msg-user .md")].map((n) => n.textContent.trim())`)).join("|");
      if (!last) throw Error("Not kept: " + text.slice(0, 200));
      await evaluate(`window.first = ${box}.querySelector(":scope > .msg-user"); 0`);
      await connect("thr-old");
      await sleep(1000);
      const now = await evaluate(`[...${box}.querySelectorAll(":scope > .msg-user .md")].map((n) => n.textContent.trim())`);
      if (new Set(now).size !== now.length || !now.join("|").endsWith(last) || !await evaluate("first.isConnected") || await evaluate(`/Couldn't load/.test(${box}.textContent)`)) throw Error(last + " / " + now.join("|"));
      return now.join("|");
    });
    await step("a chat removed goes from this device, and sign-out leaves nothing", async () => {
      if (!DESK) await evaluate('document.getElementById("menu-btn").click()');
      await evaluate(`__botDeleteChat(${row("five")}.dataset.chatId)`);
      if (!DESK) await evaluate('document.getElementById("menu-btn").click()');
      await waitFor(`!${kept}[4]`);
      // An access token that ran out can be renewed: the chats still open. Another account's never do.
      const scoped = await evaluate(`(() => { const local = window.__botNative.storage.local, st = local.studioCloud, auth = local.studioCloudAuth, target = { where: "cloud", harness: "claude", sessionId: "two" };
        const read = () => !!window.__botPages.get(window.__botView.viewKey(target));
        try { const ok = [read()]; local.studioCloudAuth = { ...auth, expiresAt: Date.now() - 1, refreshToken: "r" }; ok.push(read());
          local.studioCloudAuth = { ...auth, expiresAt: Date.now() - 1, refreshToken: null }; ok.push(!read());
          local.studioCloudAuth = auth; local.studioCloud = { ...st, user: { id: "other" } }; ok.push(!read()); return ok.join(); } finally { local.studioCloud = st; local.studioCloudAuth = auth; } })()`);
      if (scoped !== "true,true,true,true") throw Error("Scope: " + scoped);
      await away();
      await open("two");
      await evaluate('chrome.storage.local.remove("studioCloudAuth")');
      await waitFor(`${kept}.every((p) => !p) && !document.getElementById("chat-stack").textContent.includes("two answer")`);
      const left = await evaluate(`new Promise((done) => { const r = indexedDB.open("lizard-bot-pages"); r.onsuccess = () => { const a = r.result.transaction("pages").objectStore("pages").count(); a.onsuccess = () => { r.result.close(); done(a.result); }; }; })`);
      const older = await evaluate(`new Promise((done) => { const r = indexedDB.open("lizard-bot-older"); r.onsuccess = () => { const a = r.result.transaction("text").objectStore("text").count(); a.onsuccess = () => { r.result.close(); done(a.result); }; }; })`);
      if (left || older) throw Error(left + " + " + older + " pages left on disk");
    });
  },
  async pages() {
    const box = `document.querySelector(".chat-messages:not(.hidden)")`;
    if (!DESK) return phonePages(box);
    await step("a long turn opens on its newest steps, and the screen fills from the page before", async () => {
      await waitFor(opened, 20000);
      await waitFor(`${box}?.textContent.includes("All 30 steps are done.")`, 20000);
      const first = await evaluate(`window.__historyAsks[0]`);
      if (first.pageBytes !== 48000 || first.cursor) throw new Error("first ask " + JSON.stringify(first));
      // About a screen: the newest steps, not the turn's start.
      const early = await evaluate(`${box}.textContent`);
      // The screen was short, so the page before came without a scroll; then the turn joined up.
      await waitFor(`${box}.textContent.includes("build the long thing")`, 20000);
      const asks = await evaluate(`window.__historyAsks`);
      if (asks.length < 2 || asks[1].pageBytes !== 200000 || !asks[1].cursor) throw new Error("asks " + JSON.stringify(asks));
      return `first page ${early.includes("Step 1:") ? "held the whole turn" : "opened mid-turn"}; ${asks.length} pages`;
    });
    await step("the turn reads as one reply: every step and command once, one copy footer", async () => {
      await sleep(800);
      const state = await evaluate(`(() => { const m = ${box}; const text = m.textContent;
        const steps = Array.from({ length: 30 }, (_, i) => (text.match(new RegExp("Step " + (i + 1) + ": doing work", "g")) || []).length);
        const rows = [...m.querySelectorAll(":scope > .msg-assistant")];
        const turn = rows.filter((r) => /Step \\d+:/.test(r.textContent));
        return { steps: steps.join(""), prompts: (text.match(/build the long thing/g) || []).length,
          cards: m.querySelectorAll(".tool-card").length, joined: m.querySelectorAll(".bot-joined").length,
          stray: m.querySelectorAll(".bot-continues").length, footers: turn.map((r) => r.querySelectorAll(".msg-footer").length).join(","),
          gap: turn.length > 1 ? Math.round(turn[1].getBoundingClientRect().top - turn[0].getBoundingClientRect().bottom) : null }; })()`);
      await evaluate(`${box}.scrollTop = 0`);
      await sleep(300);
      await screenshot("pages-top");
      if (state.steps !== "1".repeat(30) || state.prompts !== 1 || state.cards !== 30 || state.joined < 1 || state.stray || /^[1-9].*,/.test(state.footers) || (state.gap !== null && state.gap > 9))
        throw new Error(JSON.stringify(state));
      return JSON.stringify(state);
    });
    // Three screens above the reader are there before a scroll, and a scroll up never waits at the top.
    await step("earlier turns are there before the reader gets to them", async () => {
      await evaluate(`document.querySelector('.chat-menu-item[data-chat-id="back"]').click()`);
      await waitFor(`${box}?.textContent.includes("answer 60 ")`, 20000);
      const room = `(() => { const b = ${box}; return { above: b.scrollTop / b.clientHeight, end: b.scrollHeight - b.scrollTop - b.clientHeight }; })()`;
      await waitFor(`(${room}).above >= 3`, 5000);
      const opened = await evaluate(room);
      if (opened.end > 4) throw new Error("the chat left its end: " + JSON.stringify(opened));
      const pages = await evaluate(`window.__historyAsks.filter((m) => m.sessionId === "read-back" && m.cursor).length`);
      // Left while a page is on its way: the chat comes back where it was read.
      const place = `(() => { const b = ${box}, top = b.getBoundingClientRect().top, m = [...b.querySelectorAll(":scope > .msg")].find((x) => x.getBoundingClientRect().bottom > top); return m.textContent.slice(0, 20) + "|" + Math.round(m.getBoundingClientRect().top - top); })()`;
      const go = (id) => evaluate(`document.querySelector('.chat-menu-item[data-chat-id="${id}"]').click()`);
      const asks = `window.__historyAsks.filter((m) => m.sessionId === "read-back" && m.cursor).length`;
      const before = await evaluate(`(window.__holdHistory = 500, ${box}.scrollTop = ${box}.clientHeight * 2, ${place})`);
      await waitFor(`${asks} > ${pages}`, 3000);
      const left = await evaluate(place); if (left !== before) throw new Error("the ask moved the words: " + JSON.stringify({ before, left }));
      await go("long"); await sleep(900); await go("back"); await sleep(60);
      const back = await evaluate(place); await sleep(900);
      const later = await evaluate(place);
      if (back !== left || later !== left) throw new Error("the place was lost: " + JSON.stringify({ left, back, later }));
      const read = await evaluate(`new Promise((done) => { const b = ${box}, more = () => !b.querySelector(".history-more")?.hidden, out = { stops: 0, frames: 0 }; let shown = null;
        const t = () => { window.__holdHistory = 200; out.frames++; if (b.scrollTop <= 1) { if (more()) out.stops++; else return done(out); } if (out.frames > 1500) return done({ ...out, late: true });
          b.scrollTop -= 60; requestAnimationFrame(t); }; requestAnimationFrame(t); }).finally(() => { window.__holdHistory = 0; })`);
      const turns = await evaluate(`[...${box}.querySelectorAll(":scope > .msg-user")].map((m) => m.textContent.match(/question (\\d+)/)?.[1]).join()`);
      if (read.stops || read.late || turns !== Array.from({ length: 60 }, (_, i) => i + 1).join()) throw new Error(JSON.stringify({ read, turns }));
      return `${opened.above.toFixed(1)} screens after ${pages} pages; ${read.frames} frames to the top, no stop`;
    });
    const asked = `window.__historyAsks.filter((m) => m.sessionId === "read-back" && m.cursor).length`;
    const questions = `[...${box}.querySelectorAll(":scope > .msg-user")].map((m) => m.textContent.match(/question (\\d+)/)?.[1]).join()`;
    const all = Array.from({ length: 60 }, (_, i) => i + 1).join();
    const toTop = `new Promise((done) => { const b = ${box}, out = { stops: 0, frames: 0 }; const t = () => { out.frames++;
      if (b.scrollTop <= 1) { if (b.querySelector(".history-more")?.hidden) return done(out); out.stops++; } if (out.frames > 1500) return done({ ...out, late: true }); b.scrollTop -= 60; requestAnimationFrame(t); }; requestAnimationFrame(t); })`;
    await step("pages left far above leave the memory, and come back from this device at the same words", async () => {
      const rows = `${box}.querySelectorAll(":scope > .msg").length`, had = await evaluate(rows), asks = await evaluate(asked);
      await evaluate(`${box}.scrollTop = 1e9`);
      await waitFor(`${rows} < ${had}`, 6000);
      const end = await evaluate(`({ rows: ${rows}, above: ${box}.scrollTop / ${box}.clientHeight, gap: ${box}.scrollHeight - ${box}.scrollTop - ${box}.clientHeight, more: !${box}.querySelector(".history-more").hidden, last: ${questions}.split(",").pop() })`);
      if (end.gap > 4 || end.above < 5 || !end.more || end.last !== "60") throw new Error(JSON.stringify(end));
      const read = await evaluate(toTop), now = await evaluate(questions), again = await evaluate(asked) - asks;
      if (read.stops || read.late || now !== all || again) throw new Error(JSON.stringify({ read, now, again }));
      // From the middle, where words stay where they are.
      await evaluate(`${box}.scrollTop = ${box}.scrollHeight * 0.7`); await sleep(100);
      const place = `(() => { const b = ${box}, top = b.getBoundingClientRect().top, m = [...b.querySelectorAll(":scope > .msg")].find((x) => x.getBoundingClientRect().bottom > top); return m.textContent.slice(0, 20) + "|" + Math.round(m.getBoundingClientRect().top - top); })()`;
      const at = await evaluate(place);
      await waitFor(`${rows} < ${had}`, 6000);
      const still = await evaluate(place);
      if (at !== still) throw new Error("the words moved: " + at + " / " + still);
      return `${had} rows, then ${end.rows}; ${read.frames} frames back to the top`;
    });
    await step("after a restart the whole chat reads back with no question to the host", async () => {
      await evaluate(`${box}.scrollTop = 1e9`); await sleep(700); // left at its end
      await evaluate("window.oldPage = true");
      await cdp("Page.reload");
      await waitFor(`!window.oldPage && ${opened}`, 20000);
      await evaluate(`document.querySelector('.chat-menu-item[data-chat-id="back"]').click()`);
      await waitFor(`${box}?.textContent.includes("answer 60 ") && window.__botConnected()`, 20000);
      await waitFor(`${box}.scrollTop / ${box}.clientHeight >= 3`, 5000);
      const read = await evaluate(toTop), now = await evaluate(questions), asks = await evaluate(asked);
      if (read.stops || read.late || now !== all || asks) throw new Error(JSON.stringify({ read, now, asks }));
      return `${read.frames} frames to the top`;
    });
    await step("a chat that grew elsewhere asks the host only for what is new", async () => {
      const more = [61, 62, 63, 64, 65, 66, 67, 68].flatMap((k) => { const at = new Date(Date.UTC(2026, 11, 2, 10, 0, k)).toISOString();
        return [{ type: "user", message: { role: "user", content: "question " + k }, timestamp: at }, { type: "assistant", message: { id: "n" + k, role: "assistant", content: [{ type: "text", text: "answer " + k + " " + "more words of it ".repeat(700) }] }, timestamp: at }]; });
      writeFileSync(join(home, ".claude/projects/-workspace-demo-app", "read-back.jsonl"), more.map((l) => JSON.stringify({ ...l, sessionId: "read-back", cwd: "/workspace/demo-app" })).join("\n") + "\n", { flag: "a" });
      await evaluate(`${box}.scrollTop = 1e9`); await sleep(700);
      await evaluate("window.oldPage = true");
      await cdp("Page.reload");
      await waitFor(`!window.oldPage && ${opened}`, 20000);
      await evaluate(`document.querySelector('.chat-menu-item[data-chat-id="back"]').click()`);
      await waitFor(`${box}?.textContent.includes("answer 68 ") && window.__botConnected()`, 20000);
      const read = await evaluate(toTop), now = await evaluate(questions), asks = await evaluate(`window.__historyAsks.filter((m) => m.sessionId === "read-back" && m.cursor).map((m) => m.cursor.end)`);
      if (read.late || now !== all + ",61,62,63,64,65,66,67,68" || asks.length > 1) throw new Error(JSON.stringify({ read, now, asks }));
      return `asked the host for ${asks.length} older page${asks.length === 1 ? "" : "s"}`;
    });
    await step("the mouse opens a chat as it goes down, once, and the message box has the caret", async () => {
      const row = `[...document.querySelectorAll(".chat-menu-item")].find((r) => /^small 16 /.test(r.querySelector(".chat-menu-row-title").textContent))`;
      await waitFor(`!!${row}`);
      const at = await evaluate(`(() => { const r = ${row}; r.scrollIntoView({ block: "center" }); const b = r.getBoundingClientRect(); return [b.x + 70, b.y + b.height / 2]; })()`);
      await evaluate(`window.__shows = 0; addEventListener("rk-chat-view", () => { const now = ${box}; if (now !== window.__was) window.__shows++; window.__was = now; }); window.__was = ${box}; 0`);
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at[0], y: at[1] });
      await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: at[0], y: at[1], button: "left", clickCount: 1 });
      await waitFor(`${box}.textContent.includes("small 16 answer 2")`, 3000);
      await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: at[0], y: at[1], button: "left", clickCount: 1 });
      await sleep(300);
      const now = await evaluate(`({ shows: window.__shows, focus: document.activeElement?.id, text: ${box}.textContent.includes("small 16 answer 2") })`);
      if (now.shows !== 1 || now.focus !== "composer-input" || !now.text) throw new Error(JSON.stringify(now));
      // Its small buttons still go by the click.
      const pen = await evaluate(`(() => { const b = ${row}.querySelector(".chat-menu-rename").getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2, b.width]; })()`);
      if (pen[2]) {
        for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: pen[0], y: pen[1], button: "left", clickCount: 1 });
        await waitFor(`!!document.querySelector(".chat-menu-item.editing input")`, 2000);
        await key("Escape");
      }
      return JSON.stringify(now);
    });
    await step("chats shown long ago give up their rows, and open in the click as before", async () => {
      const row = (c) => `[...document.querySelectorAll(".chat-menu-item")].find((r) => new RegExp("^small ${c} ").test(r.querySelector(".chat-menu-row-title").textContent))`;
      const show = (c) => evaluate(`(() => { ${row(c)}.click(); return ${box}.textContent; })()`);
      // One is read further up: it keeps its place, so its rows too.
      await evaluate(`document.querySelector('.chat-menu-item[data-chat-id="back"]').click()`);
      await sleep(300);
      await evaluate(`${box}.scrollTop = ${box}.clientHeight`); await sleep(200);
      for (let c = 16; c >= 1; c--) { await show(c); await waitFor(`${box}.textContent.includes("small ${c} answer 2")`); await sleep(120); }
      const drawn = `[...document.querySelectorAll(".chat-messages")].filter((b) => b.querySelector(":scope > .msg"))`;
      await waitFor(`${drawn}.length <= 13`, 20000);
      const state = await evaluate(`({ drawn: ${drawn}.length, back: ${drawn}.some((b) => b.textContent.includes("question 1") && b.textContent.includes("question 68")), newest: ${drawn}.some((b) => b.textContent.includes("small 1 answer 2")), oldest: ${drawn}.some((b) => b.textContent.includes("small 16 answer 2")) })`);
      if (!state.back || !state.newest || state.oldest) throw new Error(JSON.stringify(state));
      const text = await show(16);
      for (const w of ["small 16 question 1", "small 16 answer 2"]) if (text.split(w).length !== 2) throw new Error("opened with: " + text.slice(0, 200));
      await sleep(600);
      const after = await evaluate(`${box}.textContent`);
      if (after.split("small 16 answer 2").length !== 2) throw new Error("after the answer: " + after.slice(0, 200));
      return JSON.stringify(state);
    });
    await step("a chat that answered here gives up its rows too, and looks the same when it is opened again", async () => {
      const row = (c) => `[...document.querySelectorAll(".chat-menu-item")].find((r) => new RegExp("^small ${c} ").test(r.querySelector(".chat-menu-row-title").textContent))`;
      const show = async (c) => { await evaluate(`${row(c)}.click()`); await waitFor(`${box}.textContent.includes("small ${c} answer 2")`); };
      // The copy button and the time come late here: a live reply of the fake claude has none, its transcript has.
      const look = `[...${box}.children].filter((n) => n.offsetHeight).map((n) => { const foot = n.querySelector(".msg-footer"), copy = n.cloneNode(true); copy.querySelector(".msg-footer")?.remove();
        return [n.classList.contains("msg-user") ? "user" : "reply", foot ? Math.round((foot.previousElementSibling || n).getBoundingClientRect().bottom - n.getBoundingClientRect().top) : n.offsetHeight, copy.textContent.trim().replace(/\\s+/g, " ")].join(" | "); })`;
      await show(8);
      await evaluate(`document.getElementById("composer-input").focus()`); await type("tell me more"); await key("Enter");
      await waitFor(`${box}.textContent.includes("You said: tell me more") && !document.getElementById("send-btn").classList.contains("busy")`, 20000);
      await sleep(3000); // the line under the reply says "Done" and goes
      const before = await evaluate(look);
      for (const c of [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15, 16]) { await show(c); await sleep(120); }
      await waitFor(`![...document.querySelectorAll(".chat-messages")].some((b) => b.textContent.includes("You said: tell me more"))`, 45000);
      await show(8);
      await sleep(800);
      const after = await evaluate(look), at = before.findIndex((line, i) => line !== after[i]);
      if (at >= 0 || after.length !== before.length) throw new Error(JSON.stringify({ at, before: before.slice(at), after: after.slice(at) }).slice(0, 1500));
      return `${after.length} rows, the same words and heights`;
    });
  },
  async connect() {
    const chat = `document.querySelector(".chat-messages:not(.hidden)")`;
    const said = (text) => evaluate(`({ bubbles: [...document.querySelectorAll(".chat-messages .msg-user")].filter((m) => m.textContent.includes(${JSON.stringify(text)})).length,
      replies: [...document.querySelectorAll(".chat-messages .msg-assistant")].filter((m) => m.textContent.includes("You said: " + ${JSON.stringify(text)})).length })`);
    const written = (text) => readdirSync(join(home, ".claude/projects"), { recursive: true }).filter((f) => String(f).endsWith(".jsonl"))
      .flatMap((f) => readFileSync(join(home, ".claude/projects", String(f)), "utf8").split("\n")).filter((l) => l.includes('"type":"user"') && l.includes(text)).length;
    const send = async (text) => { await evaluate(`document.querySelector("textarea").focus()`); await type(text); await key("Enter"); };
    const idle = () => waitFor(`!document.getElementById("send-btn").classList.contains("busy")`, 15000);
    const once = async (text) => {
      await waitFor(`document.querySelector("#chat-stack").textContent.includes("You said: " + ${JSON.stringify(text)})`, 20000);
      await sleep(1500);
      const s = { ...await said(text), written: written(text) };
      if (s.bubbles !== 1 || s.replies !== 1 || s.written !== 1) throw Error(text + ": " + JSON.stringify(s));
    };
    // What a person would see of a blip: any screen over the chat, an outline, or its messages gone.
    const watch = `window.__seen = new Set(); (() => { const look = () => {
      if (document.querySelector(".bot-skeleton")) __seen.add("skeleton");
      if ([...document.querySelectorAll(".cloud-gate, #chat-onboarding, .session-failure")].some((g) => g.offsetParent)) __seen.add("screen");
      if (!${chat}?.querySelector(".msg")) __seen.add("empty");
      if (!window.__stopLook) requestAnimationFrame(look); }; window.__stopLook = false; look(); })()`;
    const seen = () => evaluate(`window.__stopLook = true; [...__seen].join()`);
    const bridges = () => evaluate("window.__bridges.length");
    await step("the first frames go out together, once each", async () => {
      await waitFor(`${opened} && window.__botConnected()`, 20000);
      await sleep(1500);
      const sent = await evaluate("window.__sentTypes.slice(0, 30)");
      for (const t of ["runtimeAttach", "cloudHello", "cloudConfig"]) if (sent.filter((x) => x === t).length !== 1) throw Error(sent.join());
      if (await bridges() !== 1) throw Error("more than one connection");
      return sent.join();
    });
    await step("a short drop leaves an idle chat untouched", async () => {
      for (let i = 1; i <= 3; i++) { await send("words " + i + " " + "lorem ipsum ".repeat(150)); await once("words " + i); await idle(); }
      // Read it once from the host, so its revision is known; then read further up.
      await evaluate(`__botReloadChat(JSON.parse(JSON.stringify(window.__botNative.storage.local.rkChatV2.tabs.find((t) => t.id === window.__botNative.storage.local.rkChatV2.activeId))).sessionId, null)`);
      await sleep(1500);
      await evaluate(`(() => { const box = ${chat}; box.dispatchEvent(new WheelEvent("wheel", { deltaY: -300, bubbles: true })); box.scrollTop = Math.round(box.scrollHeight / 2); box.querySelector(".msg").mine = true; window.__top = box.scrollTop; })()`);
      await sleep(500);
      const n = await bridges();
      await evaluate(watch);
      const from = Date.now();
      gate.drop();
      await waitFor(`window.__bridges.length > ${n} && window.__botConnected()`, 5000);
      const ms = Date.now() - from;
      await sleep(2000);
      const s = await evaluate(`({ mine: !!${chat}.querySelector(".msg").mine, top: Math.abs(${chat}.scrollTop - window.__top), n: ${chat}.querySelectorAll(".msg-user").length })`);
      const bad = await seen();
      if (bad || !s.mine || s.top > 2 || s.n !== 3) throw Error(JSON.stringify({ bad, ...s }));
      await evaluate(`${chat}.scrollTop = 1e9`);
      return "back in under " + ms + " ms, same messages, same place";
    });
    await step("a chat that moved on while away is read again, with its words on screen", async () => {
      await send("one more"); await once("one more"); await idle();
      const file = readdirSync(join(home, ".claude/projects"), { recursive: true }).map(String).find((f) => f.endsWith(".jsonl") && readFileSync(join(home, ".claude/projects", f), "utf8").includes("one more"));
      const n = await bridges();
      await evaluate(watch);
      gate.set("refuse"); gate.drop();
      const last = JSON.parse(readFileSync(join(home, ".claude/projects", file), "utf8").trim().split("\n").at(-1));
      writeFileSync(join(home, ".claude/projects", file), JSON.stringify({ type: "user", sessionId: last.sessionId, cwd: last.cwd, timestamp: new Date().toISOString(), message: { role: "user", content: "said on another device" } }) + "\n", { flag: "a" });
      await sleep(700);
      gate.set("open");
      await waitFor(`window.__bridges.length > ${n} && window.__botConnected() && ${chat}.textContent.includes("said on another device")`, 10000);
      const bad = await seen();
      if (bad) throw Error(bad);
      const s = await said("said on another device");
      if (s.bubbles !== 1 || (await said("one more")).bubbles !== 1) throw Error("doubled");
    });
    await step("a line that died in the night is found dead in about two seconds", async () => {
      await evaluate(watch);
      gate.dead();
      await sleep(1100);
      const n = await bridges(), from = Date.now();
      await evaluate(`window.dispatchEvent(new Event("online"))`);
      await waitFor(`window.__bridges.length > ${n} && window.__botConnected()`, 6000);
      const ms = Date.now() - from, bad = await seen();
      if (bad || ms > 3500) throw Error(ms + " ms " + bad);
      return ms + " ms";
    });
    await step("a line that works is left alone when the window comes back", async () => {
      const n = await bridges();
      for (let i = 0; i < 3; i++) { await sleep(1100); await evaluate(`window.dispatchEvent(new Event("focus"))`); }
      await sleep(3000);
      if (await bridges() !== n) throw Error("dropped a good connection");
    });
    await step("a prompt into a dead line shows at once and goes out once", async () => {
      gate.dead();
      await sleep(1100);
      await send("into the void");
      await waitFor(`[...document.querySelectorAll(".chat-messages:not(.hidden) .msg-user")].some((m) => m.textContent.includes("into the void"))`, 1000);
      await once("into the void"); await idle();
    });
    await step("prompts without a connection wait, in the chat left behind too, and go out once", async () => {
      gate.set("refuse"); gate.drop();
      await sleep(300);
      await send("typed offline");
      await waitFor(`[...document.querySelectorAll(".chat-messages:not(.hidden) .msg-user")].some((m) => m.textContent.includes("typed offline"))`, 1000);
      await evaluate(`document.getElementById("new-chat-btn").click()`);
      await sleep(300);
      await send("second offline");
      const before = gate.tries;
      await sleep(8000);
      const tries = gate.tries - before;
      gate.set("open");
      await evaluate(`window.dispatchEvent(new Event("online"))`);
      await waitFor(`document.querySelector("#chat-stack").textContent.includes("You said: second offline") && document.querySelector("#chat-stack").textContent.includes("You said: typed offline")`, 20000);
      await once("second offline"); await once("typed offline"); await idle();
      if (tries > 20) throw Error(tries + " tries in 8 s");
      return tries + " tries in 8 s without a host";
    });
    const openChat = async (title) => {
      await evaluate(`document.getElementById("menu-btn").click()`); await sleep(500);
      await evaluate(`[...document.querySelectorAll(".chat-menu-item")].find((r) => r.textContent.includes(${JSON.stringify(title)})).click()`);
      await waitFor(`${chat}.textContent.includes(${JSON.stringify(title)}) && !${chat}.querySelector(".msg.queued")`, 20000);
      await sleep(1500);
    };
    const queue = async (text) => {
      await evaluate(`document.querySelector("textarea").focus()`); await type(text);
      await waitFor(`document.getElementById("send-btn").classList.contains("phone-draft")`, 5000);
      await tap(`document.getElementById("send-btn")`);
      await waitFor(`!!${chat}.querySelector(".msg.queued")`, 2000);
    };
    const leave = async () => { await evaluate(`document.getElementById("new-chat-btn").click()`); await sleep(400); };
    const turns = () => evaluate(`[...${chat}.querySelectorAll(".msg-user[data-turn-index]")].map((m) => Number(m.dataset.turnIndex))`);
    const inOrder = async (last) => {
      const list = await turns();
      if (list.at(-1) !== last || list.some((n, i) => i && n !== list[i - 1] + 1)) throw Error("turns " + list + ", the last should be " + last);
    };
    await step("away longer than a turn: what waits behind it goes out under the chat's own words", async () => {
      await openChat("words 1");
      const n = (await turns()).at(-1);
      await send("slow while away"); await sleep(800);
      await queue("queued while away");
      await leave();
      gate.set("refuse"); gate.drop();
      await sleep(12500);
      gate.set("open");
      await evaluate(`window.dispatchEvent(new Event("online"))`);
      for (let i = 0; i < 100 && !written("queued while away"); i++) await sleep(200);
      await sleep(1000);
      await openChat("words 1");
      await once("queued while away");
      await inOrder(n + 2);
      if (await evaluate(`document.body.textContent.includes("disconnected mid-turn")`)) throw Error("the turn was given up");
    });
    await step("a queue in a chat out of sight goes out when its turn ends", async () => {
      const n = (await turns()).at(-1);
      await send("slow out of sight"); await sleep(800);
      await queue("queued out of sight");
      await leave();
      gate.drop();
      for (let i = 0; i < 80 && !written("queued out of sight"); i++) await sleep(200);
      if (!written("queued out of sight")) throw Error("still waits");
      await sleep(1000);
      await openChat("words 1");
      await once("queued out of sight");
      await inOrder(n + 2);
    });
    await step("the same prompt twice is answered once", async () => {
      const id = await evaluate(`window.__botNative.storage.local.rkChatV2.activeId`);
      await evaluate(`for (let i = 0; i < 2; i++) window.__bridges.at(-1).send(JSON.stringify({ type: "prompt", id: ${JSON.stringify(id)}, text: "only once please", promptId: "same" }))`);
      await waitFor(`${chat}.textContent.includes("You said: only once please")`, 10000);
      await sleep(1500);
      if (written("only once please") !== 1) throw Error(written("only once please") + " times");
    });
    await step("a chat that moved on while the host restarted is read again", async () => {
      await send("before the restart"); await once("before the restart"); await idle(); await sleep(1500);
      const { id, sessionId, cwd } = await evaluate(`(({ tabs, activeId }) => { const { id, sessionId, cwd } = tabs.find((t) => t.id === activeId); return { id, sessionId, cwd }; })(window.__botNative.storage.local.rkChatV2)`);
      const n = await bridges();
      gate.set("refuse"); gate.drop();
      // Another device goes on with the chat; then the host restarts, and restores no chat.
      const ws = new WebSocket(`ws://127.0.0.1:${HOST_PORT}/bot?k=${KEY}&client=other`), heard = [];
      ws.onmessage = (e) => heard.push(e.data);
      await new Promise((r) => (ws.onopen = r));
      ws.send(JSON.stringify({ type: "start", id, agent: "claude", cwd, resume: sessionId, lazy: true }));
      ws.send(JSON.stringify({ type: "prompt", id, agent: "claude", text: "said during the restart", promptId: "elsewhere" }));
      for (let i = 0; i < 100 && !heard.some((m) => m.includes('"type":"result"') && m.includes("said during the restart")); i++) await sleep(100);
      await sleep(500);
      host.kill(); await sleep(500);
      host = await startHost();
      gate.set("open");
      await waitFor(`window.__bridges.length > ${n} && window.__botConnected() && ${chat}.textContent.includes("You said: said during the restart")`, 15000);
      if ((await said("said during the restart")).bubbles !== 1 || (await said("before the restart")).bubbles !== 1) throw Error("doubled");
      await send("after the restart"); await once("after the restart"); await idle();
    });
    await step("a prompt sent before the page's first connection goes out once", async () => {
      gate.set("hold");
      await evaluate("window.old = true");
      await cdp("Page.reload");
      await waitFor(`!window.old && ${opened}`, 20000);
      await send("early bird");
      await waitFor(`[...document.querySelectorAll(".chat-messages:not(.hidden) .msg-user")].some((m) => m.textContent.includes("early bird"))`, 1000);
      gate.set("open");
      await once("early bird"); await idle();
    });
    await step("a sleeping sandbox answers before its setup is done", async () => {
      gate.set("refuse");
      await evaluate(`sessionStorage.box = '{"status":"paused"}'; sessionStorage.holdSetup = "yes"; window.old = true`);
      await cdp("Page.reload");
      await waitFor(`!window.old && window.__lizardCalls.includes("POST /api/sandboxes/test-box/resume")`, 15000);
      gate.set("open");
      await waitFor(`!!window.releaseSetup && window.__botConnected()`, 10000);
      await sleep(4500);
      if (await evaluate(`[...document.querySelectorAll(".cloud-gate, #chat-onboarding")].some((g) => g.offsetParent)`)) throw Error("a setup screen over a connected chat");
      await send("while it sets up"); await once("while it sets up"); await idle();
      await evaluate("delete sessionStorage.holdSetup; releaseSetup()");
      if (await evaluate(`window.__lizardCalls.filter((p) => p.endsWith("/exec")).length`) !== 1) throw Error("more than one setup");
    });
    await step("a changed token is taken from the check", async () => {
      await evaluate(`sessionStorage.box = '{"accessToken":"t2"}'; window.old = true`);
      await cdp("Page.reload");
      await waitFor(`!window.old && window.__botConnected() && window.__botNative.storage.local.studioCloud.host.token === "t2"`, 15000);
      await evaluate("delete sessionStorage.box");
    });
    await step("nothing goes to a sandbox after the check says it is not home", async () => {
      await evaluate(`sessionStorage.twoHomes = "moved"; sessionStorage.holdHome = "yes"; window.old = true;
        Promise.all([chrome.storage.session.remove("botHome"), chrome.storage.local.remove("botVerifiedHome")])`);
      await cdp("Page.reload");
      await waitFor(`!window.old && ${opened} && !!window.releaseHome && window.__botConnected()`, 15000);
      const n = await bridges();
      await evaluate("delete sessionStorage.holdHome; releaseHome()");
      await waitFor(`window.__botNative.storage.local.studioCloud.workspaceId === "w2" && !window.__botConnected()`, 10000);
      const sent = await evaluate("window.__sentTypes.length");
      await sleep(3000);
      if (await bridges() !== n || await evaluate("window.__sentTypes.length") !== sent) throw Error("still talks to the old sandbox");
    });
  },
  async drop() {
    const chat = `document.querySelector(".chat-messages:not(.hidden)")`;
    const count = (sel, text) => evaluate(`[...${chat}.querySelectorAll(${JSON.stringify(sel)})].filter((m) => m.textContent.includes(${JSON.stringify(text)})).length`);
    // The error card, even for a moment: the restore after a reconnect draws the chat again and
    // took a card away with it, so a look at the end alone missed it.
    const card = `window.__cardSeen || !!document.querySelector(".session-failure") || document.body.innerText.includes("couldn't connect")`;
    const transcript = (text) => readdirSync(join(home, ".claude/projects"), { recursive: true }).filter((f) => String(f).endsWith(".jsonl"))
      .flatMap((f) => readFileSync(join(home, ".claude/projects", String(f)), "utf8").split("\n"))
      .filter((l) => l.includes('"type":"user"') && l.includes(text)).length;
    await step("opens signed in and connects", async () => {
      await waitFor(opened, 20000);
      await waitFor(`!!document.getElementById("harness-btn")?.getClientRects().length && window.__bridges?.at(-1)?.readyState === 1`, 15000);
      await evaluate(`new MutationObserver(() => { if (document.querySelector(".session-failure")) window.__cardSeen = true; })
        .observe(document.body, { subtree: true, childList: true })`);
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("hello before the drops");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("You said: hello before the drops")`, 20000);
      await waitFor(`!document.getElementById("send-btn").classList.contains("busy")`, 10000);
    });
    // host/src/wire.rs sends what waits as one message, gzipped when long (app.js unpacks it).
    await step("packed messages give their frames in the order they were sent", async () => {
      const got = await evaluate(`(async () => {
        const ws = window.__bridges.at(-1), got = [];
        ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.type === "test") got.push(m.n + (m.text || "")); });
        const send = (data) => ws.dispatchEvent(new MessageEvent("message", { data }));
        const frame = (n, text) => JSON.stringify({ type: "test", n, text });
        const zip = (text) => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
        const [a, b] = [await zip([frame(3), frame(4, "é\\n")].join("\\n") ), await zip(frame(6))];
        send(frame(1) + "\\n" + frame(2)); send(a); send(frame(5)); send(b); send(frame(7));
        await new Promise((r) => setTimeout(r, 300));
        return [new URL(ws.url).searchParams.get("pack"), ...got];
      })()`);
      if (JSON.stringify(got) !== JSON.stringify(["gzip", "1", "2", "3", "4é\n", "5", "6", "7"])) throw new Error(JSON.stringify(got));
    });
    await step("a message that does not unpack: connects again without gzip", async () => {
      const before = await evaluate("window.__bridges.length");
      await evaluate(`window.__bridges.at(-1).dispatchEvent(new MessageEvent("message", { data: new Uint8Array([1, 2, 3]).buffer }))`);
      await waitFor(`window.__bridges.length > ${before} && window.__bridges.at(-1).readyState === 1`, 30000);
      const pack = await evaluate(`new URL(window.__bridges.at(-1).url).searchParams.get("pack")`);
      if (pack !== "lines") throw new Error("pack " + pack);
      await waitFor(`document.body.innerText.includes("You said: hello before the drops")`, 20000);
    });
    await step("a drop in the middle of a turn: no error card, the reply goes on", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("slow");
      await key("Enter");
      await waitFor(`${chat}.textContent.includes("This slow reply")`, 15000);
      const before = await evaluate(`window.__bridges.length`);
      await evaluate(`window.__bridges.at(-1).close()`);
      await waitFor(`window.__bridges.length > ${before} && window.__bridges.at(-1).readyState === 1`, 30000);
      await waitFor(`${chat}.textContent.includes("ends with the word done")`, 30000);
      await waitFor(`!document.getElementById("send-btn").classList.contains("busy")`, 10000);
      await sleep(1000);
      await screenshot("drop-mid-turn");
      if (await evaluate(card)) throw new Error("the error card showed");
      const replies = await count(".msg-assistant", "ends with the word done");
      if (replies !== 1) throw new Error(replies + " replies");
      return "reconnected; one reply, no card";
    });
    // The app connects in the middle of a turn whose steps have no words between them. What the turn
    // does now comes after the page with its start, or before it: read late, or read at once and
    // late on the line; after the turn's end too.
    // Each drop in a row waits longer to connect again (1, 2, 4, 7 s), so the turn does too.
    for (const [when, how, ms, wait] of [["comes first", "", 0, 2500], ["is late on the line", "__lateHistory", 2500, 3500], ["is read late", "__holdHistory", 1800, 5500], ["comes after the end", "__lateHistory", 6000, 8500]]) await step(`a turn joined halfway is one reply: the history ${when}`, async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type(`quiet turn ${wait}, history ${when}`);
      await key("Enter");
      const turn = `[...${chat}.children].slice([...${chat}.children].findLastIndex((n) => n.matches(".msg-user:not(.queued)")) + 1).filter((n) => n.matches(".msg-assistant"))`;
      await waitFor(`${turn}.some((r) => /ran 2 commands/i.test(r.textContent))`, 15000);
      const before = await evaluate(`window.__bridges.length`);
      await evaluate(`${how ? `window.${how} = ${ms};` : ""} window.__bridges.at(-1).close()`);
      await waitFor(`window.__bridges.length > ${before} && window.__bridges.at(-1).readyState === 1`, 30000);
      const look = () => evaluate(`(() => { const rows = ${turn}, times = (re) => (rows.map((r) => r.textContent).join(" ").match(re) || []).length;
        return { rows: rows.length, start: times(/First the names/g), end: times(/The steps are finished/g), prompts: [...${chat}.querySelectorAll(".msg-user")].filter((n) => n.textContent.includes("history ${when}")).length,
          steps: rows.flatMap((r) => [...r.querySelectorAll(".tool-group")]).map((g) => [g.querySelector(".tool-group-summary").textContent, g.querySelectorAll(".tool-card").length + " cards", g.querySelectorAll(".tool-toggle.running").length + " running"].join(", ")) }; })()`);
      const film = [];
      const watch = async (until) => { for (const t = Date.now(); Date.now() - t < until;) { const now = JSON.stringify(await look()); if (now !== film.at(-1)) film.push(now); await sleep(80); } };
      await watch(4500);
      await screenshot("drop-halfway");
      await waitFor(`${turn}.some((r) => r.textContent.includes("The steps are finished."))`, 20000);
      await waitFor(`!document.getElementById("send-btn").classList.contains("busy")`, 10000);
      await watch(ms > 5000 ? 4000 : 500);
      if (film.at(-1) !== JSON.stringify({ rows: 1, start: 1, end: 1, prompts: 1, steps: ["Used a skill, ran 5 commands, 6 cards, 0 running"] })) throw new Error(film.join("\n"));
      return film.length + " states";
    });
    await step("a prompt lost in a drop goes again, once", async () => {
      const before = await evaluate(`window.__bridges.length`);
      await evaluate(`window.__dropPrompt = "lost"; document.querySelector("textarea").focus()`);
      await type("lost on the way");
      await key("Enter");
      await waitFor(`window.__bridges.length > ${before}`, 30000);
      await waitFor(`document.body.innerText.includes("You said: lost on the way")`, 30000);
      await waitFor(`!document.getElementById("send-btn").classList.contains("busy")`, 10000);
      await sleep(2000);
      await screenshot("drop-lost");
      const state = { bubbles: await count(".msg-user", "lost on the way"), replies: await count(".msg-assistant", "You said: lost on the way"),
        transcript: transcript("lost on the way"), card: await evaluate(card) };
      if (state.bubbles !== 1 || state.replies !== 1 || state.transcript !== 1 || state.card) throw new Error(JSON.stringify(state));
      return JSON.stringify(state);
    });
    await step("a prompt the host got before the drop is not sent twice", async () => {
      const before = await evaluate(`window.__bridges.length`);
      await evaluate(`window.__dropPrompt = "heard"; document.querySelector("textarea").focus()`);
      await type("heard before the drop");
      await key("Enter");
      await waitFor(`window.__bridges.length > ${before} && window.__bridges.at(-1).readyState === 1`, 30000);
      await waitFor(`document.body.innerText.includes("You said: heard before the drop")`, 30000);
      await waitFor(`!document.getElementById("send-btn").classList.contains("busy")`, 10000);
      await sleep(3000);
      await screenshot("drop-heard");
      const state = { bubbles: await count(".msg-user", "heard before the drop"), replies: await count(".msg-assistant", "You said: heard before the drop"),
        transcript: transcript("heard before the drop"), card: await evaluate(card) };
      if (state.bubbles !== 1 || state.replies !== 1 || state.transcript !== 1 || state.card) throw new Error(JSON.stringify(state));
      return JSON.stringify(state);
    });
    await scenarios.scroll(); // CI runs it with this one
  },
  // Scrolling as in the ChatGPT app: a sent message rises to the top and stays there, the answer
  // does not pull the chat along, a round arrow goes to the end and follows it.
  async scroll() {
    const box = `document.querySelector(".chat-messages:not(.hidden)")`;
    const place = () => evaluate(`(() => { const m = ${box}, u = [...m.querySelectorAll(".msg-user:not(.queued)")].pop();
      const bar = [...document.querySelectorAll(".chat-subbar")].find((b) => b.offsetParent);
      return Math.round(u.getBoundingClientRect().top - bar.getBoundingClientRect().bottom); })()`);
    const gap = () => evaluate(`(() => { const m = ${box}; return Math.round(m.scrollHeight - m.clientHeight - m.scrollTop); })()`);
    const top = () => evaluate(`${box}.scrollTop`);
    const idle = () => waitFor(`!document.getElementById("send-btn").classList.contains("busy")`, 40000);
    const arrow = `document.querySelector(".phone-end.on")`;
    const say = async (text) => { await evaluate(`document.querySelector("textarea").focus()`); await type(text); await key("Enter");
      await waitFor(`[...${box}.querySelectorAll(".msg-user:not(.queued)")].pop()?.textContent.includes(${JSON.stringify(text)})`, 20000); };
    const pinned = async (what) => { const at = await place(); if (Math.abs(at - 16) > 4) throw new Error(what + ": the message is " + at + " px under the header"); return at; };
    const swipe = async (y0, y1) => {
      await front();
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 200, y: y0 }] });
      for (let i = 1; i <= 6; i++) { await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 200, y: y0 + ((y1 - y0) * i) / 6 }] }); await sleep(16); }
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    await step("a chat with a few answers", async () => {
      await waitFor(opened, 60000);
      await say("stream 200 words one"); await waitFor(`${box}.textContent.includes("streamend")`, 30000); await idle();
    });
    await step("a sent message glides to the top, it does not jump", async () => {
      await evaluate(`(() => { const m = ${box}; window.__tops = []; const look = () => { window.__tops.push(Math.round([...m.querySelectorAll(".msg-user:not(.queued)")].pop().getBoundingClientRect().top)); if (window.__tops.length < 240) requestAnimationFrame(look); }; look(); })()`);
      await say("slow two");
      await sleep(1200);
      const at = await pinned("after the glide");
      const seen = await evaluate(`[...new Set(window.__tops)]`), end = seen.at(-1), way = seen.filter((y) => y > end + 20).length;
      await screenshot("scroll-pinned");
      if (way < 5) throw new Error("only " + way + " places on the way: " + seen.join());
      return at + " px under the header, " + way + " places on the way";
    });
    await step("a drop in the middle of the answer: the message stays at the top", async () => {
      const before = await evaluate(`window.__bridges.length`);
      await evaluate(`window.__bridges.at(-1).close()`);
      await waitFor(`window.__bridges.length > ${before} && window.__bridges.at(-1).readyState === 1`, 30000);
      await sleep(1500);
      await screenshot("scroll-after-drop");
      const at = await pinned("while it answers");
      await idle(); await sleep(800);
      return at + ", at the end " + await pinned("at the end");
    });
    await step("a long answer grows under the message and does not pull the chat", async () => {
      await say("stream 900 words three");
      await waitFor(`${box}.scrollHeight - ${box}.clientHeight - ${box}.scrollTop > 400`, 20000).catch(() => { throw new Error("the chat followed the answer"); });
      await pinned("while it streams");
      await waitFor(arrow, 2000);
      await screenshot("scroll-arrow");
      return "the arrow shows";
    });
    await step("the arrow goes to the end and follows the answer", async () => {
      await tap(arrow);
      await waitFor(`${box}.scrollHeight - ${box}.clientHeight - ${box}.scrollTop < 40`, 4000);
      const a = await top(); await sleep(900); const b = await top();
      if (b <= a) throw new Error("it stood at " + b);
      if (await gap() > 60) throw new Error("it fell " + await gap() + " px behind");
      if (await evaluate(`!!${arrow}`)) throw new Error("the arrow still shows");
      return Math.round(b - a) + " px in 0.9 s";
    });
    await step("a small swipe up stops the following at once", async () => {
      await swipe(400, 440);
      await sleep(700);
      const a = await top(); await sleep(900); const b = await top();
      if (Math.abs(b - a) > 1) throw new Error("moved " + (b - a) + " px");
      await waitFor(`${box}.textContent.split("streamend").length > 2`, 30000); await idle(); await sleep(500);
      if (Math.abs(await top() - a) > 1) throw new Error("the end of the turn moved it " + (await top() - a) + " px");
    });
    await step("the arrow goes away at the end", async () => {
      await evaluate(`${box}.scrollTop = 0`);
      await waitFor(arrow, 2000);
      await tap(arrow);
      await waitFor(`${box}.scrollHeight - ${box}.clientHeight - ${box}.scrollTop < 3 && !${arrow}`, 4000);
    });
    // The keyboard as phone.js sets it (headless Chrome has none): its height, and no room for the home bar.
    const words = () => evaluate(`(() => { const m = ${box}, c = document.querySelector(".composer"), r = c.querySelector(".composer-box").getBoundingClientRect(), last = [...m.children].filter((e) => e.getClientRects().length && !e.classList.contains("phone-room")).pop();
      return { over: Math.round(r.top - last.getBoundingClientRect().bottom), list: m.clientHeight, off: Math.ceil(c.getBoundingClientRect().height) - parseFloat(document.documentElement.style.getPropertyValue("--composer-h")) }; })()`);
    for (const [name, up] of [["the keyboard lifts the end of the chat with it", 0], ["and the words in the middle of it", 900]]) await step(name, async () => {
      await evaluate(`${box}.scrollTop = ${box}.scrollHeight - ${box}.clientHeight - ${up}`); await sleep(300);
      const a = await words();
      await evaluate(`document.documentElement.style.setProperty("--kb", "300px"); document.body.classList.add("keyboard-open")`); await sleep(400);
      const b = await words();
      await evaluate(`document.documentElement.style.setProperty("--kb", "0px"); document.body.classList.remove("keyboard-open")`); await sleep(400);
      const c = await words(), all = JSON.stringify([a, b, c]);
      if (a.list - b.list !== 300 || c.list !== a.list) throw new Error("the list did not follow the keyboard: " + all);
      if (Math.abs(a.over - b.over) > 3 || Math.abs(a.over - c.over) > 3 || b.off || c.off) throw new Error("the words moved against the composer: " + all);
      return all;
    });
    // On its way: every frame, the message box's bottom and the words over it.
    const ride = (code, ms = 560) => evaluate(`new Promise((done) => { const m = ${box}, b = document.querySelector(".composer-box"), last = [...m.children].filter((e) => e.getClientRects().length && !e.classList.contains("phone-room")).pop(), rows = [], t0 = performance.now(); let went = false;
      const look = () => { const r = b.getBoundingClientRect(); rows.push([Math.round(performance.now() - t0), Math.round(r.bottom * 10) / 10, Math.round((r.top - last.getBoundingClientRect().bottom) * 10) / 10]); if (performance.now() - t0 > ${ms}) return done(rows); requestAnimationFrame(look); if (!went) { went = true; ${code}; } }; requestAnimationFrame(look); })`);
    const smooth = (rows, way, what) => {
      const ys = rows.map((r) => r[1]), d = ys.slice(1).map((y, i) => (y - ys[i]) * way), all = what + ": " + rows.map((r) => r.join("/")).join(" ");
      if (new Set(ys).size < 8) throw new Error("it jumped, " + all);
      if (Math.min(...d) < -9) throw new Error("it went back, " + all);
      if (Math.abs(ys.at(-1) - ys.at(-6)) > 0.5) throw new Error("it did not come to rest, " + all);
      return all;
    };
    const focus = `document.getElementById("composer-input").focus({ preventScroll: true })`;
    for (const [name, up] of [["the end of the chat rides on the keyboard, up and down", 0], ["and so does the middle", 900]]) await step(name, async () => {
      await evaluate(`${box}.scrollTop = ${box}.scrollHeight - ${box}.clientHeight - ${up}`); await sleep(300);
      const top = await evaluate(`${box}.scrollTop`), a = await ride(`${focus}; window.__botKeyboard(300, Date.now())`), b = await ride(`window.__botKeyboard(0, Date.now())`);
      smooth(a, -1, "up"); smooth(b, 1, "down");
      const gaps = [...a, ...b].map((r) => r[2]);
      if (Math.max(...gaps) - Math.min(...gaps) > 2) throw new Error("the words moved against the composer: " + Math.min(...gaps) + " to " + Math.max(...gaps) + " " + smooth(a, -1, "up"));
      if (Math.abs(await evaluate(`${box}.scrollTop`) - top) > 1) throw new Error("the chat is not where it was");
      return `${new Set(a.map((r) => r[1])).size} places up, ${new Set(b.map((r) => r[1])).size} down, the words within ${(Math.max(...gaps) - Math.min(...gaps)).toFixed(1)} px`;
    });
    await step("a keyboard that turns round half way does not jump", async () => {
      const r = await ride(`${focus}; window.__botKeyboard(300, Date.now()); setTimeout(() => window.__botKeyboard(0, Date.now()), 90)`, 700);
      const jump = Math.max(...r.slice(1).map((x, i) => Math.abs(x[1] - r[i][1]) / Math.max(1, (x[0] - r[i][0]) / 16.7)));
      if (jump > 75 || Math.abs(r[0][1] - r.at(-1)[1]) > 0.5 || Math.min(...r.map((x) => x[1])) > r[0][1] - 60) throw new Error(jump + " " + JSON.stringify(r));
      return `at most ${Math.round(jump)} px a frame`;
    });
    // iOS moves the page for the browser's own focus; headless Chrome has no keyboard to show it.
    await step("a tap on the message box gives it a focus that does not move the page", async () => {
      await evaluate(`(() => { const i = document.getElementById("composer-input"), own = HTMLElement.prototype.focus; window.__focus = [];
        i.focus = function (o) { window.__focus.push(o?.preventScroll === true); own.call(this, o); }; i.blur(); own.call(i); })()`);
      const at = await evaluate(`(() => { const r = document.getElementById("composer-input").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      const touch = async (dy) => {
        await evaluate(`window.__focus.length = 0`);
        await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
        if (dy) for (const y of [dy / 2, dy]) await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: at.x, y: at.y + y }] });
        await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await sleep(150);
        return evaluate(`[window.__focus.join(), document.activeElement?.id].join(" ")`);
      };
      const first = await touch(0), again = await touch(0);
      await evaluate(`document.activeElement.blur()`);
      const drag = await touch(-60), tap = await touch(0);
      await evaluate(`(delete document.getElementById("composer-input").focus, document.activeElement.blur())`);
      const all = JSON.stringify({ first, again, drag, tap });
      // first: the box had the focus of code, which brings no keyboard. again: it is in use.
      if (first !== "true composer-input" || again !== " composer-input" || drag.startsWith("true") || tap !== "true composer-input") throw new Error(all);
      return all;
    });
    await step("the message box swells under a quick tap and settles", async () => {
      await evaluate(`document.activeElement?.blur()`); await sleep(500);
      const at = await evaluate(`(() => { const r = document.getElementById("composer-input").getBoundingClientRect(); return { x: r.x + r.width / 3, y: r.y + r.height / 2 }; })()`);
      const rows = evaluate(`new Promise((done) => { const b = document.querySelector(".composer-box"), rows = [], t0 = performance.now(); const look = () => { const r = b.getBoundingClientRect(); rows.push([Math.round(performance.now() - t0), Math.round(r.width * 10) / 10, Math.round(r.height * 10) / 10]); performance.now() - t0 > 900 ? done(rows) : requestAnimationFrame(look); }; look(); })`);
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] }); await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      const r = await rows, w = r.map((x) => x[1]), top = Math.max(...w), i = w.indexOf(top), all = r.map((x) => x.join("/")).join(" ");
      const rough = w.slice(1).some((v, k) => (k < i ? v < w[k] - 0.2 : v > w[k] + 0.2));
      if (Math.abs(top - w[0] - 16) > 1.5 || Math.abs(w.at(-1) - w[0]) > 0.1 || rough || new Set(w).size < 8) throw new Error(all);
      return `${w[0]} to ${top} px and back, ${new Set(w).size} sizes on the way`;
    });
    await step("a finger over the composer's edge takes the keyboard down; one that stays above does not", async () => {
      const field = `document.activeElement?.id === "composer-input"`;
      const drag = async (y0, y1) => { await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 200, y: y0 }] }); for (let i = 1; i <= 8; i++) { await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 200, y: y0 + ((y1 - y0) * i) / 8 }] }); await sleep(16); } const on = await evaluate(field); await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await sleep(500); return on; };
      const up = async () => { await evaluate(`(${focus}, 1)`); await sleep(120); await evaluate(`(window.__botKeyboard(300, Date.now()), 1)`); await sleep(500); };
      await up(); const above = await drag(250, 400), over = await drag(300, 520);
      await sleep(300); // phone.js looks at the keyboard once more 0.7 s after a blur, and Chrome has none
      await up(); const own = await drag(505, 580);
      await evaluate(`window.__botKeyboard(0, Date.now())`); await sleep(500);
      if (!above || over || own) throw new Error(JSON.stringify({ above, over, own }));
    });
    await step("the arrow counts what came below, until it was seen", async () => {
      const badge = () => evaluate(`(() => { const b = document.querySelector(".phone-end-new"); return (b.classList.contains("on") ? "on " : "off ") + b.textContent; })()`);
      await evaluate(`${box}.scrollTop = ${box}.scrollHeight - ${box}.clientHeight - 900`); await sleep(300);
      const before = await badge();
      const add = (n) => evaluate(`(() => { const d = document.createElement("div"); d.className = "msg msg-assistant phone-test"; d.innerHTML = '<div class="assistant-body"><div class="md"><p style="height:300px">new ${n}</p></div></div>'; ${box}.appendChild(d); })()`);
      await add(1); await sleep(100); await add(2); await sleep(200); const two = await badge(); await screenshot("arrow-count");
      const first = await evaluate(`(() => { const r = document.querySelector(".phone-test"); ${box}.scrollTop += r.getBoundingClientRect().top - 500; return r.getBoundingClientRect().top; })()`); await sleep(300); const one = await badge();
      await tap(`document.querySelector(".phone-end")`); await sleep(900);
      await evaluate(`(document.querySelectorAll(".phone-test").forEach((e) => e.remove()), 1)`); await swipe(250, 600); await waitFor(arrow, 3000); await sleep(200); const after = await badge();
      const all = JSON.stringify({ before, two, one, after });
      if (before !== "off " || two !== "on 2" || one !== "on 1" || after !== "off ") throw new Error(all);
      return all;
    });
    await step("in a browser the tap starts the move; no keyboard brings it back, once", async () => {
      await evaluate(`localStorage.setItem("lizardBot.keyboard", JSON.stringify({ portrait: 300 }))`);
      await cdp("Page.reload", {}); await sleep(1000); await waitFor(`${opened} && !!${box}?.textContent.includes("streamend")`, 20000); await sleep(1500);
      const at = await evaluate(`(() => { const r = document.getElementById("composer-input").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      const bottom = () => evaluate(`Math.round(document.querySelector(".composer-box").getBoundingClientRect().bottom)`);
      const press = async () => { await evaluate(`document.activeElement?.blur()`); await sleep(100); await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] }); await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); };
      const down = await bottom(); await press(); await sleep(600); const up = await bottom(); await sleep(1000); const back = await bottom();
      await press(); await sleep(400); const again = await bottom(), all = JSON.stringify({ down, up, back, again });
      if (down - up < 250 || back !== down || again !== down) throw new Error(all);
      return all;
    });
  },
  // The host puts the computer to sleep with apps open (daemon.rs tick, connect.inc.js "asleep").
  async sleep() {
    const chat = `document.querySelector(".chat-messages:not(.hidden)")`;
    const pauses = () => readFileSync(curlLog, "utf8").split("\n").filter((l) => l.endsWith("/api/sandboxes/test-box/pause")).length;
    const bridges = () => evaluate("window.__bridges.length");
    const wakes = () => evaluate(`window.__lizardCalls.filter((c) => c === "POST /api/sandboxes/test-box/resume").length`);
    const screens = `[...document.querySelectorAll(".cloud-gate, #chat-onboarding, .session-failure, #panel-startup, #first-run")].filter((g) => g.offsetParent).map((g) => g.id || g.className).join()`;
    const send = async (text) => { await evaluate(`document.getElementById("composer-input").focus()`); await type(text); await key("Enter"); };
    const once = async (text) => {
      await waitFor(`${chat}?.textContent.includes("You said: " + ${JSON.stringify(text)})`, 20000);
      await sleep(1000);
      const n = await evaluate(`[...document.querySelectorAll(".chat-messages .msg-user")].filter((m) => m.textContent.includes(${JSON.stringify(text)})).length`);
      if (n !== 1) throw Error(n + " bubbles");
      await waitFor(`!document.getElementById("send-btn").classList.contains("busy")`, 10000);
    };
    // The app was used just now: its user is taken for gone after 20 s.
    const leave = async () => { await evaluate(`sessionStorage.box = JSON.stringify({ status: "paused" })`); await waitFor(`document.body.classList.contains("bot-asleep")`, 45000); };
    await step("nobody does anything: the computer sleeps, the chat stays on screen", async () => {
      await waitFor(`${opened} && window.__botConnected()`, 20000);
      await send("before the nap"); await once("before the nap");
      await leave();
      await sleep(800);
      await screenshot("asleep");
      const s = await evaluate(`({ screens: ${screens}, chat: ${chat}.textContent.includes("You said: before the nap"), on: window.__botConnected() })`);
      if (s.screens || !s.chat || s.on || pauses() < 1) throw Error(JSON.stringify({ ...s, pauses: pauses() }));
      return pauses() + " pause asked";
    });
    await step("the network and the clock do not wake it", async () => {
      const n = await bridges(), w = await wakes(), p = pauses();
      await evaluate(`dispatchEvent(new Event("online"))`);
      await sleep(9000);
      if (await bridges() !== n || await wakes() !== w || pauses() !== p) throw Error(JSON.stringify([n, await bridges(), w, await wakes(), p, pauses()]));
    });
    await step("a key wakes it, and what was written arrives once", async () => {
      const w = await wakes();
      await send("after the nap");
      await once("after the nap");
      if (await wakes() !== w + 1) throw Error((await wakes()) - w + " resumes");
      if (await evaluate(`document.body.classList.contains("bot-asleep") || !window.__botConnected()`)) throw Error("still looks asleep");
      await screenshot("awake");
    });
    await step("Pause now shows Wake and stays asleep until it is pressed", async () => {
      host.kill(); await new Promise((r) => host.once("exit", r)); host = await startHost();
      await waitFor(`window.__botConnected()`, 20000);
      const n = await bridges(), w = await wakes();
      await evaluate(`sessionStorage.box = JSON.stringify({ status: "paused" }); chrome.runtime.sendMessage({ type: "studioCloud", action: "pause" })`);
      gate.drop();
      await sleep(5000);
      const s = await evaluate(`({ text: document.body.innerText.includes("Sandbox paused"), on: window.__botConnected() })`);
      await screenshot("paused");
      if (!s.text || s.on || await bridges() !== n || await wakes() !== w) throw Error(JSON.stringify({ ...s, bridges: await bridges() - n, wakes: await wakes() - w }));
      await evaluate(`[...document.querySelectorAll("button")].find((b) => b.offsetParent && b.textContent.trim() === "Wake").click()`);
      await waitFor(`window.__botConnected() && !document.body.innerText.includes("Sandbox paused")`, 15000);
      if (await wakes() !== w + 1) throw Error("no resume");
    });
    await step("an app from before this keeps it awake", async () => {
      const old = new WebSocket(`ws://127.0.0.1:${HOST_PORT}/bot?k=${KEY}`);
      await new Promise((ok, no) => { old.onopen = ok; old.onerror = no; });
      old.send(JSON.stringify({ type: "cloudConfig", idleMinutes: 30 }));
      const p = pauses();
      await sleep(30000);
      const on = old.readyState === 1 && pauses() === p;
      writeFileSync(join(home, "no-pause"), "");
      old.close();
      if (!on) throw Error(pauses() - p + " pauses");
    });
    await step("a pause Lizard refuses leaves the host as it was", async () => {
      await waitFor(`document.body.classList.contains("bot-asleep")`, 45000);
      await sleep(2000);
      if (!readFileSync(join(state, "host.log"), "utf8").includes("pause failed")) throw Error("not refused");
      await send("still there"); await once("still there");
    });
  },
  async firstrun() {
    await (await import("./first-run.mjs")).default({ step, evaluate, waitFor, screenshot, sleep, type, cdp, paused, ORIGIN, desk: DESK, opened });
  },
  async newaccount() {
    await step("a new account starts without the last user's chats or sandbox", async () => {
      await waitFor('document.body.innerText.includes("Sign in with Lizard")');
      await evaluate(`chrome.storage.local.set({ studioCloud: { lastUserId: "older", sandboxId: "old-box", workspaceId: "w0" },
        rkChatV2: { history: [{ id: "old", title: "private title" }] } })`);
      await tap(`[...document.querySelectorAll("#first-run button")].find((b) => b.textContent.includes("Sign in with Lizard"))`);
      await waitFor('window.StudioCloud?._test.state.user?.id === "u1" && !!document.querySelector("#first-run .fr-size")', 25000);
      const data = await evaluate('chrome.storage.local.get(["studioCloud","rkChatV2","botChats:older"])');
      if (data.studioCloud.sandboxId || data.studioCloud.workspaceId || JSON.stringify(data.rkChatV2).includes("private title")) throw new Error("inherited another account");
      if (!JSON.stringify(data["botChats:older"] || {}).includes("private title")) throw new Error("lost previous chat list");
    });
  },
  async signin() {
    await step("the first screen is the cloud's sign-in", async () => {
      await waitFor(`document.getElementById("panel-startup")?.hidden`, 20000);
      await waitFor(`document.body.innerText.includes("Sign in with Lizard")`, 15000);
      await sleep(800);
      writeFileSync(join(OUT, "signed-out.html"), await evaluate("document.documentElement.outerHTML"));
      return await screenshot("signed-out");
    });
    await step("an expired callback lets the user retry without submitting a code", async () => {
      await cdp("Page.navigate", { url: ORIGIN + "/callback?code=expired&state=other" });
      await waitFor('document.querySelector("#first-run")?.innerText.includes("This sign-in link expired. Sign in again.") && document.body.innerText.includes("Sign in with Lizard")');
      if (await evaluate('location.search.includes("code=") || window.__lizardCalls.includes("POST /oauth/token")')) throw new Error("stale callback");
    });
    await step("Sign in with Lizard goes to Lizard and comes back signed in", async () => {
      await tap(`[...document.querySelectorAll("#first-run button")].find((b) => b.textContent.includes("Sign in with Lizard"))`);
      await waitFor(`location.search === "" && window.StudioCloud?._test.state.user?.id === "u1" && window.StudioCloud._test.state.sandboxId === "test-box"`, 20000);
      if (!paused.length) throw new Error("never went to Lizard's sign-in");
      const asked = new URL(paused[0]);
      if (asked.searchParams.get("redirect_uri") !== ORIGIN + "/callback") throw new Error("redirect_uri " + asked.searchParams.get("redirect_uri"));
      if (asked.searchParams.get("client_id") !== "https://lizard.build/studio/oauth/client.json") throw new Error("client_id " + asked.searchParams.get("client_id"));
      return asked.searchParams.get("redirect_uri");
    });
    await step("takes the account's running sandbox instead of making one", async () => {
      await waitFor(opened, 30000);
      await waitFor(`!!document.getElementById("harness-btn")?.getClientRects().length`, 20000);
      const st = await evaluate(`new Promise((r) => chrome.storage.local.get("studioCloud", (d) => r(d.studioCloud)))`);
      const made = await evaluate(`window.__lizardCalls.filter((c) => c === "POST /api/sandboxes").length`);
      await sleep(800);
      await screenshot("signed-in");
      if (st.user?.id !== "u1") throw new Error("lost profile on reload");
      if (st.sandboxId !== "test-box") throw new Error("sandbox " + st.sandboxId);
      if (made) throw new Error("made a sandbox");
      return `${st.sandboxId}, ${st.size}, host ${st.hostVersion}`;
    });
  },
  async site() {
    await step("opens on the cloud's sign-in", async () => {
      await waitFor(`document.body.innerText.includes("Sign in with Lizard")`, 30000);
      await sleep(800);
      return await screenshot("site");
    });
    await step("the service worker keeps this build", async () => {
      await waitFor(`navigator.serviceWorker.getRegistration("/").then((r) => !!r?.active)`, 30000);
      return await evaluate(`(async () => { const names = await caches.keys(); const files = await (await caches.open(names[0])).keys();
        return names.join(",") + ": " + files.length + " files"; })()`);
    });
    if (!flag("--origin")) await step("the installed interface opens offline", async () => {
      await waitFor("!!navigator.serviceWorker.controller");
      await cdp("Network.enable");
      const network = (offline) => cdp("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      try {
        await network(true);
        await cdp("Page.navigate", { url: ORIGIN + "/src/panel/panel.html?chat=offline" });
        await waitFor('performance.getEntriesByType("navigation")[0]?.workerStart > 0 && document.body.innerText.includes("Sign in with Lizard")');
      } finally { await network(false); }
    });
    if (!flag("--origin")) await step("a kept page the browser breaks off, or never ends, is read again", async () => {
      const list = await (await fetch(`http://127.0.0.1:${CHROME}/json/list`)).json();
      const sw = new WebSocket(list.find((t) => t.type === "service_worker" && t.url.startsWith(ORIGIN)).webSocketDebuggerUrl);
      await new Promise((r) => (sw.onopen = r));
      // The worker's reads of its page: `bad` says how each one goes.
      const reads = (bad) => new Promise((r) => { sw.onmessage = r; sw.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: `(() => {
        self.keptMatch ??= Cache.prototype.match; const bad = ${JSON.stringify(bad)};
        Cache.prototype.match = async function (file) { const res = await keptMatch.call(this, file), how = /panel\\.html$/.test(file) && bad.shift(); if (!how) return res;
          const text = await res.text(); return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text.slice(0, -50))); if (how === "broken") c.error(new Error("broken off")); } }), res); }; })()` } })); });
      const took = [];
      for (const bad of [["broken"], ["endless"], ["broken", "broken"]]) {
        await reads(bad);
        await evaluate("window.oldPage = true");
        const at = Date.now();
        await cdp("Page.reload");
        await waitFor('!window.oldPage && document.body.innerText.includes("Sign in with Lizard")', 10000);
        took.push(bad.join("+") + " " + (Date.now() - at) + " ms");
      }
      sw.close();
      return took.join(", ");
    });
    await step("no CSP errors", async () => {
      const bad = log.filter((l) => /Content Security Policy/.test(l));
      if (bad.length) throw new Error(bad.join("\n"));
      return "none";
    });
  },
  async dots() {
    const row = (title) => `[...document.querySelectorAll(".chat-menu-item")].find((r) => r.querySelector(".chat-menu-row-title")?.textContent.includes(${JSON.stringify(title)}))`;
    const dot = (title) => `((r) => !r ? "no row" : ["wait", "run", "unseen"].find((d) => r.classList.contains("dot-" + d)) || "none")(${row(title)})`;
    const both = async (title, want, ms = 6000) => {
      const until = Date.now() + ms; let phone, onMac;
      do {
        [phone, onMac] = await Promise.all([evaluate(dot(title)), mac.evaluate(dot(title))]);
        if (phone === want && onMac === want) return;
        await sleep(100);
      } while (Date.now() < until);
      throw new Error(`"${title}": phone ${phone}, Mac ${onMac}, not ${want}`);
    };
    const say = async (text) => { await evaluate(`document.querySelector("textarea").focus()`); await type(text); await key("Enter"); };
    const list = async (open) => { if (await evaluate(`!!document.querySelector(".pushed")`) !== open) { await tap(`document.getElementById("menu-btn")`); await sleep(400); } };
    const newChat = async () => { await evaluate(`document.getElementById("new-chat-btn")?.click() ?? window.__botNewChat?.()`); await sleep(600); };
    await step("the phone and the Mac open", async () => { await waitFor(opened, 20000); await waitFor(`!!document.getElementById("harness-btn")?.getClientRects().length`, 15000); });
    const mac = await macPanel();
    await mac.waitFor(`document.getElementById("panel-startup")?.hidden && !!document.querySelector("textarea")`, 20000);
    await sleep(2500);
    await step("a turn started on the phone runs in both lists, and is read in both when it ends on screen", async () => {
      await say("slow one");
      await list(true);
      await both("slow one", "run");
      await screenshot("phone-running"); await mac.screenshot("mac-running");
      const running = await mac.evaluate(`document.querySelectorAll(".chat-menu-item.dot-run").length`);
      if (running !== 1) throw new Error(running + " rows on the Mac for one chat");
      await list(false);
      await waitFor(`document.body.innerText.includes("the word done")`, 15000);
      await mac.waitFor(`${dot("slow one")} === "none"`, 6000);
    });
    await step("a turn claude starts itself after a background task runs in both", async () => {
      await say("background work");
      await waitFor(`document.body.innerText.includes("Started it in the background")`, 15000);
      await list(true);
      await both("slow one", "none");
      await both("slow one", "run", 8000);
      const busy = (await (await fetch(`http://127.0.0.1:${HOST_PORT}/health`)).json()).busy;
      if (busy !== 1) throw new Error("the host counts " + busy + " running turns");
      await list(false);
      await waitFor(`document.body.innerText.includes("one word at a time")`, 15000);
      await mac.waitFor(`${dot("slow one")} === "none"`, 6000);
    });
    await step("a result nobody watched is unread in both, also after a reload", async () => {
      await say("slow two");
      await sleep(500);
      await newChat();
      await list(true);
      await both("slow one", "run");
      await both("slow one", "unseen", 12000);
      await screenshot("phone-unread"); await mac.screenshot("mac-unread");
      await mac.evaluate(`location.reload()`); await sleep(1500);
      await mac.waitFor(`document.getElementById("panel-startup")?.hidden && !!document.querySelector("textarea")`, 20000);
      await both("slow one", "unseen", 10000);
    });
    await step("read on the Mac, it is read on the phone, also after a reload", async () => {
      await mac.evaluate(`${row("slow one")}.click()`);
      await both("slow one", "none", 8000);
      await evaluate(`location.reload()`); await sleep(1500);
      await waitFor(opened, 20000); await sleep(2500);
      await list(true);
      await both("slow one", "none", 8000);
    });
    await step("an ask waits in both, and in neither once answered", async () => {
      await mac.evaluate(`document.querySelector("textarea").focus()`);
      await mac.type("ask me"); await mac.key("Enter");
      await mac.waitFor(`!!document.querySelector(".ask-card")`, 15000);
      await both("slow one", "wait");
      await mac.evaluate(`document.querySelector(".ask-card .perm-opt").click(); document.querySelector(".ask-card .bot-ask-bar .main").click()`);
      await both("slow one", "none", 10000);
    });
    await mac.close();
  },
  async together() {
    await step("the phone opens and connects", async () => {
      await waitFor(opened, 20000);
      await waitFor(`!!document.getElementById("harness-btn")?.getClientRects().length`, 15000);
    });
    const mac = await macPanel();
    await step("the Mac app's panel opens too, and neither takes the host from the other", async () => {
      await mac.waitFor(`document.getElementById("panel-startup")?.hidden && !!document.querySelector("textarea")`, 20000);
      await mac.waitFor(`!!document.getElementById("harness-btn")?.getClientRects().length`, 15000);
      await sleep(2500);
      const phoneStatus = await evaluate(`new Promise((r) => chrome.storage.session.get("studioCloudStatus", (d) => r(d.studioCloudStatus?.phase || "")))`);
      const macStatus = await mac.evaluate(`new Promise((r) => chrome.storage.session.get("studioCloudStatus", (d) => r(d.studioCloudStatus?.phase || "")))`);
      if (/takenOver/.test(phoneStatus + macStatus)) throw new Error(`phone ${phoneStatus}, Mac ${macStatus}`);
      if (!/2 in all/.test(readFileSync(join(state, "host.log"), "utf8"))) throw new Error("the host never had two apps");
      await mac.screenshot("mac");
      return `phone ${phoneStatus || "ok"}, Mac ${macStatus || "ok"}`;
    });
    await step("both list the sandbox's past chats", async () => {
      const kept = `new Promise((r) => chrome.storage.local.get("rkChatV2", (d) => r((d.rkChatV2?.history || []).some((h) => h.title === "Old chat from the Mac"))))`;
      await waitFor(kept, 15000);
      await mac.waitFor(kept, 15000);
      await tap(`document.getElementById("menu-btn")`);
      await waitFor(`[...document.querySelectorAll(".chat-menu-row-title")].some((e) => e.textContent.includes("Old chat from the Mac"))`, 10000);
      await screenshot("phone-list");
      await tap(`document.getElementById("menu-btn")`);
      return "Old chat from the Mac";
    });
    let chat = null;
    await step("an ask from the phone's chat shows on the Mac, and leaves it when the phone answers", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("please run it");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("The command printed hello")`, 20000);
      await type("ask me");
      await key("Enter");
      const card = `[...document.querySelectorAll(".ask-card")].length > 0`;
      await waitFor(card, 20000);
      chat = await evaluate(`document.querySelector(".chat-tab.active")?.dataset.tabId`);
      const onMac = await mac.waitFor(card, 10000).then(() => true, () => false);
      await mac.screenshot("mac-ask");
      await tap(`document.querySelector(".ask-card .perm-opt")`);
      await tap(`document.querySelector(".ask-card .bot-ask-bar .main")`);
      await waitFor(`!document.querySelector(".ask-card")`, 10000);
      const leftMac = onMac ? await mac.waitFor(`!document.querySelector(".ask-card")`, 10000).then(() => true, () => false) : null;
      await mac.screenshot("mac-after");
      if (onMac && !leftMac) throw new Error("the answered ask stayed on the Mac");
      return onMac ? "shown on the Mac, then gone" : "not shown on the Mac (the Mac has this chat closed)";
    });
    await step("a Mac tool from the phone's chat runs on the Mac", async () => {
      const given = readFileSync(join(state, "claude.log"), "utf8").trim().split("\n").map(JSON.parse).filter((n) => n.control === "mcp_set_servers").at(-1);
      if (!given) throw new Error("no chat's MCP servers");
      const cfg = given.request.servers.mac;
      const server = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ["pipe", "pipe", "inherit"] });
      const answers = [];
      let buf = "";
      server.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { answers.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
      const ask = (m) => server.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
      ask({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
      ask({ id: 2, method: "tools/call", params: { name: "apps", arguments: {} } });
      const until = Date.now() + 15000;
      while (!answers.some((a) => a.id === 2) && Date.now() < until) await sleep(100);
      server.kill();
      const answer = answers.find((a) => a.id === 2);
      const ran = await mac.evaluate(`sessionStorage.getItem("__ops") || ""`);
      if (!/mac_apps/.test(ran)) throw new Error(`the Mac never got it (it ran "${ran}"): ` + JSON.stringify(answer));
      return `the Mac ran ${ran}; Claude got ${JSON.stringify(answer?.result?.content?.[0]?.text || answer?.result || answer?.error).slice(0, 80)}`;
    });
    await step("a Mac tool claude asks about needs no yes in the chat", async () => {
      const ran = `document.body.innerText.split("The command printed hello").length`, before = await evaluate(ran);
      await front();
      await type("use the mac");
      await key("Enter");
      await waitFor(`${ran} > ${before}`, 20000);
      if (await evaluate(`!!document.querySelector(".perm-card")`)) throw new Error("it asked");
    });
    await step("the phone's chat reaches the Mac's list when its turn ends", async () => {
      await mac.waitFor(`new Promise((r) => chrome.storage.local.get("rkChatV2", (d) => r([...(d.rkChatV2?.tabs || []), ...(d.rkChatV2?.history || [])].some((h) => h.title === "please run it"))))`, 15000);
      await mac.waitFor(`[...document.querySelectorAll(".chat-menu-row-title")].some((e) => e.textContent.includes("please run it"))`, 10000);
      return await mac.evaluate(`[...document.querySelectorAll(".chat-menu-row-title")].map((e) => e.textContent).join(" | ")`);
    });
    await step("read on the phone, it has no unread dot on the Mac", async () => {
      const row = `[...document.querySelectorAll(".chat-menu-item")].find((r) => r.textContent.includes("please run it"))`;
      await mac.waitFor(`!!${row} && !${row}.classList.contains("dot-unseen")`, 10000);
      const seen = JSON.parse(readFileSync(join(state, "seen.json"), "utf8"));
      const results = JSON.parse(readFileSync(join(state, "chats.json"), "utf8"));
      if (!Object.keys(results).some((id) => results[id] === seen[id])) throw new Error("no exact read receipt");
      return "seen.json: " + Object.keys(seen).length + " chat(s)";
    });
    await step("the Mac opens it and goes on; the phone's idle claude gives way", async () => {
      // A tab the Mac already has for the phone's chat (the host's own chat) needs no second
      // claude; a past chat opened anew does, and the phone's idle one gives way.
      const shared = await mac.evaluate(`(() => { const row = [...document.querySelectorAll(".chat-menu-item")].find((e) => e.textContent.includes("please run it")); row.click(); return row.classList.contains("is-open"); })()`);
      await sleep(1500);
      await mac.evaluate(`document.querySelector("textarea").focus()`);
      await mac.type("hello from the Mac");
      await mac.key("Enter");
      await mac.waitFor(`document.body.innerText.includes("You said: hello from the Mac")`, 20000);
      await mac.screenshot("mac-goes-on");
      if (await mac.evaluate(`!document.querySelector(".chat-menu-item.active")?.textContent.includes("please run it")`)) throw new Error("the chat lost its name");
      const log = readFileSync(join(state, "host.log"), "utf8");
      if (shared) return "the Mac had the phone's chat open: one claude, the same chat";
      if (!/ gives .* to /.test(log)) throw new Error("two claudes on one conversation");
      return log.split("\n").find((l) => / gives .* to /.test(l)).replace(/^\d+ /, "");
    });
    await step("the phone shows the turn the Mac ran in the same chat", async () => {
      // The phone's tab for "please run it" read its transcript before the Mac went on in it:
      // the host's live entry makes it read it again (Web/pwa/chat-sync.inc.js).
      await waitFor(`document.body.innerText.includes("You said: hello from the Mac")`, 15000);
      await screenshot("phone-synced");
      return "the Mac's turn is on the phone";
    });
    await step("a past chat open in its own tab on each reads the other's turn", async () => {
      // Each app opens "Old chat from the Mac" from its history: two tabs, one conversation. The
      // phone's tab is idle when the Mac goes on in it, and reads the transcript again.
      const open = `(() => { const row = [...document.querySelectorAll(".chat-menu-item")].find((e) => e.textContent.includes("Old chat from the Mac")); row.click(); return true; })()`;
      await tap(`document.getElementById("menu-btn")`);
      await sleep(400);
      await evaluate(open);
      await sleep(2500);
      const phoneTab = await evaluate(`document.querySelector(".chat-tab.active")?.dataset.tabId`);
      await mac.evaluate(open);
      await sleep(2500);
      const macTab = await mac.evaluate(`document.querySelector(".chat-tab.active")?.dataset.tabId`);
      await mac.evaluate(`document.querySelector("textarea").focus()`);
      await mac.type("sync check");
      await mac.key("Enter");
      await mac.waitFor(`document.body.innerText.includes("You said: sync check")`, 20000);
      await waitFor(`document.body.innerText.includes("You said: sync check")`, 15000)
        .catch(async () => { await screenshot("phone-not-synced"); throw new Error("the phone's tab never showed the Mac's turn"); });
      await screenshot("phone-synced-old");
      if (phoneTab !== macTab) throw new Error(`two chats on one conversation: phone ${phoneTab}, Mac ${macTab}`);
      // The Mac's prompt shows on the phone too, live, above its reply (the host's promptElsewhere).
      const order = await evaluate(`(() => { const box = document.querySelector(".chat-messages:not(.hidden)");
        const items = [...box.querySelectorAll(".msg")]; const ask = items.findIndex((e) => e.classList.contains("msg-user") && e.textContent.includes("sync check"));
        const reply = items.findIndex((e) => e.textContent.includes("You said: sync check")); return [ask, reply]; })()`);
      if (order[0] < 0 || order[0] > order[1]) throw new Error("the Mac's prompt is not above its reply on the phone: " + JSON.stringify(order));
      // One chat, one set of settings: what the host runs it with.
      const spec = `new Promise((r) => chrome.storage.local.get("rkChatV2", (d) => { const t = (d.rkChatV2?.tabs || []).find((t) => t.id === ${JSON.stringify(phoneTab)}); r(t && [t.model, t.effort, t.mode].join("/")); }))`;
      await sleep(1500);
      const [phoneSpec, macSpec] = [await evaluate(spec), await mac.evaluate(spec)];
      if (!phoneSpec || phoneSpec !== macSpec) throw new Error(`settings differ: phone ${phoneSpec}, Mac ${macSpec}`);
      return "one chat id on both (host/src/chat_book.rs)";
    });
    await step("an edited prompt shows once, on both, and the old one goes", async () => {
      // The edit's resend came from another event, after the host had forgotten which app sent
      // it: the editing app got its own prompt back and showed it twice.
      await mac.evaluate(`[...document.querySelectorAll(".chat-messages:not(.hidden) .msg-user .bubble.editable")].find((b) => b.textContent.includes("sync check")).click()`);
      await mac.waitFor(`!!document.querySelector(".chat-messages:not(.hidden) .msg-edit")`, 5000);
      await mac.evaluate(`(() => { const t = document.querySelector(".chat-messages:not(.hidden) .msg-edit"); t.value = "sync edited"; t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      await mac.waitFor(`document.body.innerText.includes("You said: sync edited")`, 20000);
      await waitFor(`document.body.innerText.includes("You said: sync edited")`, 15000);
      await sleep(1500);
      const count = `(() => { const rows = [...document.querySelectorAll(".chat-messages:not(.hidden) .msg-user")];
        return [rows.filter((e) => e.textContent.includes("sync edited")).length, rows.filter((e) => e.textContent.includes("sync check")).length]; })()`;
      const [onMac, onPhone] = [await mac.evaluate(count), await evaluate(count)];
      await mac.screenshot("mac-edited"); await screenshot("phone-edited");
      if (onMac.join() !== "1,0" || onPhone.join() !== "1,0") throw new Error(`[new, old] prompts: Mac ${onMac}, phone ${onPhone}`);
      return "one new prompt on each, no old one";
    });
    await step("a chat whose first prompt was edited stays one chat in both lists", async () => {
      // An edit of the first prompt leaves nothing of the old conversation: claude starts a new
      // one, under a new id. Both apps had the old one, and listed it as a second chat.
      await mac.evaluate(`document.getElementById("new-chat-btn").click()`);
      await sleep(800);
      await mac.evaluate(`document.querySelector("textarea").focus()`);
      await mac.type("firstword try");
      await mac.key("Enter");
      await mac.waitFor(`document.body.innerText.includes("You said: firstword try")`, 20000);
      await sleep(1500);
      await mac.evaluate(`[...document.querySelectorAll(".chat-messages:not(.hidden) .msg-user .bubble.editable")].find((b) => b.textContent.includes("firstword try")).click()`);
      await mac.waitFor(`!!document.querySelector(".chat-messages:not(.hidden) .msg-edit")`, 5000);
      await mac.evaluate(`(() => { const t = document.querySelector(".chat-messages:not(.hidden) .msg-edit"); t.value = "firstword fixed"; t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      await mac.waitFor(`document.body.innerText.includes("You said: firstword fixed")`, 20000);
      await sleep(2500);
      const book = JSON.parse(readFileSync(join(state, "chat-book.json"), "utf8"));
      if (!Object.keys(book.moved || {}).length) throw new Error("the host never swapped the conversation: " + JSON.stringify(book));
      const rows = `[...document.querySelectorAll(".chat-menu-row-title")].filter((e) => e.textContent.includes("firstword")).length`;
      const saved = `new Promise((r) => chrome.storage.local.get("rkChatV2", (d) => r([...(d.rkChatV2?.tabs || []), ...(d.rkChatV2?.history || [])].filter((h) => /firstword/.test(h.title || "")).length)))`;
      await tap(`document.getElementById("menu-btn")`);
      await sleep(600);
      const [onPhone, onMac] = [await evaluate(rows), await mac.evaluate(rows)];
      await screenshot("phone-first-edited");
      await tap(`document.getElementById("menu-btn")`);
      // Saved a moment after the list is drawn.
      await Promise.all([waitFor(`${saved}.then((n) => n <= 1)`, 5000), mac.waitFor(`${saved}.then((n) => n <= 1)`, 5000)]).catch(() => {});
      const [savedPhone, savedMac] = [await evaluate(saved), await mac.evaluate(saved)];
      if (onPhone !== 1 || onMac !== 1 || savedPhone > 1 || savedMac > 1) throw new Error(`rows: phone ${onPhone}, Mac ${onMac}; saved: phone ${savedPhone}, Mac ${savedMac}`);
      return "one row on each";
    });
    await step("both list the chats in one order", async () => {
      await tap(`document.getElementById("menu-btn")`);
      const titles = `[...document.querySelectorAll(".chat-menu-row-title")].map((e) => e.textContent.trim())`;
      await sleep(500);
      const phone = await evaluate(titles);
      const macList = await mac.evaluate(titles);
      await tap(`document.getElementById("menu-btn")`);
      const both = phone.filter((t) => macList.includes(t));
      const same = macList.filter((t) => phone.includes(t));
      if (both.length < 2 || both.join("|") !== same.join("|")) throw new Error(`phone ${phone.join(" | ")}; Mac ${macList.join(" | ")}`);
      return both.join(" | ");
    });
    await step("a ChatGPT chat started on the phone has its name on the Mac", async () => {
      // The host listed only Claude's chats: a ChatGPT chat reached the Mac as "New chat".
      await evaluate(`document.getElementById("new-chat-btn").click()`);
      await sleep(800);
      await evaluate(`document.getElementById("harness-btn").click()`);
      await waitFor(`[...document.querySelectorAll("#harness-menu *")].some(e => e.textContent.trim() === "ChatGPT")`, 10000);
      await evaluate(`[...document.querySelectorAll("#harness-menu button, #harness-menu [role=menuitem], #harness-menu .branch-item")].find(e => e.textContent.includes("ChatGPT")).click()`);
      await waitFor(`document.getElementById("harness-btn").textContent.includes("ChatGPT")`, 10000);
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("codexname check");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("Hello!")`, 30000);
      const tab = await evaluate(`document.querySelector(".chat-tab.active")?.dataset.tabId`);
      const named = `[...document.querySelectorAll(".chat-menu-row-title")].some((e) => e.textContent.includes("codexname check"))`;
      const saved = `new Promise((r) => chrome.storage.local.get("rkChatV2", (d) => r([...(d.rkChatV2?.tabs || []), ...(d.rkChatV2?.history || [])].filter((h) => h.id === ${JSON.stringify(tab)} || /codexname/.test(h.title || "")).map((h) => h.title || "").join(" | "))))`;
      const ok = await mac.waitFor(`${saved}.then((t) => /codexname check/.test(t) && !/New chat/.test(t))`, 15000).then(() => true, () => false);
      await mac.evaluate(`document.getElementById("menu-btn")?.click()`).catch(() => {});
      await sleep(500);
      const listed = await mac.evaluate(named);
      await mac.screenshot("mac-codex-name");
      await mac.evaluate(`document.getElementById("menu-btn")?.click()`).catch(() => {});
      // A new chat takes the last one's agent: the phone goes on with Claude.
      await evaluate(`document.getElementById("new-chat-btn").click()`);
      await sleep(800);
      await evaluate(`document.getElementById("harness-btn").click()`);
      await sleep(400);
      await evaluate(`[...document.querySelectorAll("#harness-menu button, #harness-menu [role=menuitem], #harness-menu .branch-item")].find(e => /Claude/.test(e.textContent))?.click()`);
      await waitFor(`!document.getElementById("harness-btn").textContent.includes("ChatGPT")`, 10000);
      if (!ok || !listed) throw new Error(`the Mac has "${await mac.evaluate(saved)}", listed: ${listed}`);
      return await mac.evaluate(saved);
    });
    await step("a chat the phone started has its name on a Mac that connects later", async () => {
      await evaluate(`document.getElementById("new-chat-btn").click()`);
      await sleep(800);
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("a chat for the Mac");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("You said: a chat for the Mac")`, 20000);
      await mac.evaluate(`location.reload()`).catch(() => {});
      await sleep(1500);
      await mac.waitFor(`document.getElementById("panel-startup")?.hidden && !!document.querySelector("textarea")`, 20000);
      const prefs = `new Promise((r) => chrome.storage.local.get("rkChatV2", (d) => r(d.rkChatV2 || {})))`;
      await mac.waitFor(`${prefs}.then((p) => [...(p.tabs || []), ...(p.history || [])].some((t) => t.title === "a chat for the Mac"))`, 20000)
        .catch(async () => { throw new Error(JSON.stringify((await mac.evaluate(prefs)).tabs?.map((t) => [t.title, t.sessionId]))); });
      const unnamed = await mac.evaluate(`${prefs}.then((p) => (p.tabs || []).filter((t) => t.sessionId && (!t.title || t.title === "New chat")).length)`);
      if (unnamed) throw new Error(unnamed + " Mac tabs with a conversation are still \"New chat\"");
      await mac.screenshot("mac-names");
      return await mac.evaluate(`${prefs}.then((p) => (p.tabs || []).map((t) => t.title || "?").join(" | "))`);
    });
    const rows = `[...document.querySelectorAll(".chat-menu-row-title")].map((e) => e.textContent.trim())`;
    const macList = async () => {
      await mac.evaluate(`document.getElementById("menu-btn")?.click()`).catch(() => {});
      await sleep(300);
      return mac.evaluate(rows);
    };
    await step("opening a ChatGPT chat leaves it where it is in the list", async () => {
      // Opening is not the conversation moving: a ChatGPT chat jumped to the top when opened.
      await mac.evaluate(`document.getElementById("menu-btn")?.click()`).catch(() => {});
      await sleep(600);
      const titles = `[...document.querySelectorAll(".chat-menu-row-title")].map((e) => e.textContent.trim())`;
      // Closed first: opened from the list, a past chat resumes its conversation.
      const row = `[...document.querySelectorAll(".chat-menu-item")].find((e) => e.textContent.includes("codexname check"))`;
      if (await mac.evaluate(`${row}?.classList.contains("is-open")`)) {
        await mac.evaluate(`${row}.querySelector(".chat-menu-del").click()`);
        await sleep(1500);
        if (!await mac.evaluate(`!!document.querySelector(".chat-menu-row-title")`)) { await mac.evaluate(`document.getElementById("menu-btn")?.click()`); await sleep(600); }
      }
      if (await mac.evaluate(`${row}?.classList.contains("is-open") !== false`)) throw new Error("the chat did not close on the Mac");
      const before = await mac.evaluate(titles);
      const at = before.findIndex((t) => t.includes("codexname check"));
      if (at < 1) throw new Error("not a chat below the top to open: " + before.join(" | "));
      await mac.evaluate(`[...document.querySelectorAll(".chat-menu-item")].find((e) => e.textContent.includes("codexname check")).click()`);
      await sleep(4000);
      await mac.evaluate(`document.getElementById("menu-btn")?.click()`).catch(() => {});
      await sleep(600);
      if (!await mac.evaluate(`!!document.querySelector(".chat-menu-row-title")`)) { await mac.evaluate(`document.getElementById("menu-btn")?.click()`); await sleep(600); }
      const after = await mac.evaluate(titles);
      await mac.screenshot("mac-codex-opened");
      const now = after.findIndex((t) => t.includes("codexname check"));
      if (now !== at) throw new Error(`moved from ${at} to ${now}: ${after.join(" | ")}`);
      return after.join(" | ");
    });
    await step("a ChatGPT question answered on the phone closes on the Mac", async () => {
      // The answer went to the host from the phone only: the Mac kept the card open.
      await evaluate(`document.getElementById("menu-btn").click()`);
      await sleep(500);
      await evaluate(`[...document.querySelectorAll(".chat-menu-item")].find((e) => e.textContent.includes("codexname check")).click()`);
      await sleep(1500);
      // Open on the Mac too, as in the bug.
      await mac.evaluate(`document.getElementById("menu-btn")?.click()`).catch(() => {});
      await sleep(500);
      if (!await mac.evaluate(`!!document.querySelector(".chat-menu-row-title")`)) { await mac.evaluate(`document.getElementById("menu-btn")?.click()`); await sleep(500); }
      await mac.evaluate(`[...document.querySelectorAll(".chat-menu-item")].find((e) => e.textContent.includes("codexname check")).click()`);
      await sleep(2500);
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("ask later please");
      await key("Enter");
      const card = `[...document.querySelectorAll(".chat-messages:not(.hidden) *")].some((e) => e.children.length === 0 && e.textContent.trim() === "Where to publish?")`;
      await waitFor(card, 20000);
      // Only pending questions should keep a picker under the reply.
      const open = (scope) => `[...document.querySelectorAll("${scope} .ask-card")].filter((c) => c.textContent.includes("Where to publish?")).length`;
      const shown = await mac.waitFor(`${open(".chat-messages")} > 0`, 15000).then(() => true, () => false);
      await mac.screenshot("mac-codex-question");
      // Answer on the phone: the first option.
      await evaluate(`(() => { const c = [...document.querySelectorAll(".chat-messages:not(.hidden) .ask-card")].pop(); const t = [...c.querySelectorAll("*")].find((e) => e.children.length === 0 && e.textContent.trim() === "Test site"); (t.closest("button, [role=option], .perm-opt") || t).click(); c.querySelector(".bot-ask-bar .main").click(); })()`);
      await waitFor(`${open(".chat-messages:not(.hidden)")} === 0`, 10000).catch(() => {});
      await screenshot("phone-codex-answered");
      const phoneOpen = await evaluate(open(".chat-messages:not(.hidden)"));
      await mac.waitFor(`${open(".chat-messages")} === 0`, 10000).catch(() => {});
      await mac.screenshot("mac-codex-answered");
      const macOpen = await mac.evaluate(open(".chat-messages"));
      if (!shown) throw new Error("the Mac never showed the question");
      if (phoneOpen) throw new Error("the phone's own card did not close");
      if (macOpen) throw new Error("the card is still open on the Mac");
      const folded = `[...document.querySelectorAll(".chat-messages .work-tray .ask-block")].some(c => c.textContent.includes("Where to publish?") && c.querySelector(".ask-answer")?.textContent.includes("Test site"))`;
      await Promise.all([waitFor(folded, 10000), mac.waitFor(folded, 10000)]);
      return "folded on both";
    });
    await step("a name given on the phone shows on the Mac", async () => {
      await tap(`document.getElementById("menu-btn")`);
      await sleep(400);
      // Rename through the list's own rename button, as the long-press menu does.
      await evaluate(`(() => { const row = [...document.querySelectorAll(".chat-menu-item")].find((e) => e.textContent.includes("Old chat from the Mac")); row.querySelector(".chat-menu-rename").click(); })()`);
      await sleep(200);
      await evaluate(`(() => { const i = document.querySelector(".chat-menu-item.editing input"); i.value = "Renamed on the phone"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      await waitFor(`${rows}.includes("Renamed on the phone")`, 5000);
      await tap(`document.getElementById("menu-btn")`);
      await mac.waitFor(`[...document.querySelectorAll(".chat-menu-row-title")].some((e) => e.textContent.includes("Renamed on the phone"))`, 10000);
      return (await mac.evaluate(rows)).join(" | ");
    });
    await step("a chat removed on the phone leaves the Mac's list", async () => {
      await tap(`document.getElementById("menu-btn")`);
      await sleep(400);
      // An open chat: closed, then forgotten (phone.js's Delete).
      const before = await evaluate(rows);
      await evaluate(`(() => { const row = [...document.querySelectorAll(".chat-menu-item")].find((e) => e.textContent.includes("please run it")); row.querySelector(".chat-menu-del").click(); })()`);
      await sleep(300);
      await evaluate(`(() => { const row = [...document.querySelectorAll(".chat-menu-item:not(.is-open)")].find((e) => e.textContent.includes("please run it")); row?.querySelector(".chat-menu-del").click(); })()`);
      await waitFor(`!${rows}.some((t) => t.includes("please run it"))`, 5000);
      await tap(`document.getElementById("menu-btn")`);
      await mac.waitFor(`![...document.querySelectorAll(".chat-menu-row-title")].some((e) => e.textContent.includes("please run it"))`, 10000)
        .catch(async () => { await mac.screenshot("mac-not-removed"); throw new Error("still on the Mac: " + (await mac.evaluate(rows)).join(" | ")); });
      return `phone had ${before.length}, Mac now ${(await mac.evaluate(rows)).join(" | ")}`;
    });
    await step("a chat deleted on the Mac (right click, Delete) leaves the phone's list", async () => {
      const title = "a chat for the Mac";
      await mac.evaluate(`document.getElementById("menu-btn")?.offsetParent && !document.body.classList.contains("chat-menu-open") && document.getElementById("menu-btn").click()`).catch(() => {});
      await sleep(300);
      await mac.evaluate(`(() => { const row = [...document.querySelectorAll(".chat-menu-item")].find((r) => r.textContent.includes(${JSON.stringify(title)}));
        const r = row.getBoundingClientRect(); row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 10 })); })()`);
      await mac.waitFor(`!!document.querySelector(".phone-row-menu")`, 3000);
      await mac.evaluate(`[...document.querySelectorAll(".phone-row-menu-item")].find((b) => b.textContent === "Delete").click()`);
      await mac.waitFor(`![...document.querySelectorAll(".chat-menu-row-title")].some((e) => e.textContent.includes(${JSON.stringify(title)}))`, 5000);
      const book = () => { try { return readFileSync(join(state, "chat-book.json"), "utf8"); } catch { return ""; } };
      const until = Date.now() + 5000;
      while (!/removed/.test(book()) || book().includes('"removed":{}')) { if (Date.now() > until) throw new Error("the host never heard: " + book()); await sleep(200); }
      await tap(`document.getElementById("menu-btn")`);
      await waitFor(`![...document.querySelectorAll(".chat-menu-row-title")].some((e) => e.textContent.includes(${JSON.stringify(title)}))`, 10000)
        .catch(async () => { throw new Error("still on the phone: " + (await evaluate(rows)).join(" | ")); });
      await tap(`document.getElementById("menu-btn")`);
      return book();
    });
    await step("one row per conversation, and the same list on both", async () => {
      await tap(`document.getElementById("menu-btn")`);
      await sleep(500);
      const phone = (await evaluate(rows)).filter((t) => t !== "New chat");
      await tap(`document.getElementById("menu-btn")`);
      const macRows = (await mac.evaluate(rows)).filter((t) => t !== "New chat");
      for (const [who, list] of [["phone", phone], ["Mac", macRows]]) {
        if (new Set(list).size !== list.length) throw new Error(`${who} lists a chat twice: ${list.join(" | ")}`);
      }
      if (phone.join("|") !== macRows.join("|")) throw new Error(`phone ${phone.join(" | ")}; Mac ${macRows.join(" | ")}`);
      return phone.join(" | ");
    });
    await step("two chats saved on one conversation open as one", async () => {
      // As the Mac app had them before the host kept the list: the same conversation saved as
      // two open chats. The page makes them one when it opens, whatever the host sends.
      const prefs = `new Promise((r) => chrome.storage.local.get("rkChatV2", (d) => r(d.rkChatV2 || {})))`;
      const sid = await mac.evaluate(`${prefs}.then((p) => (p.tabs || []).find((t) => t.sessionId)?.sessionId)`);
      if (!sid) throw new Error("no chat with a conversation on the Mac");
      await mac.evaluate(`${prefs}.then((p) => { const t = p.tabs.find((t) => t.sessionId === ${JSON.stringify(sid)});
        return new Promise((r) => chrome.storage.local.set({ rkChatV2: { ...p, tabs: [...p.tabs, { ...t, id: "copy-of-" + t.id }] } }, r)); })`);
      await mac.evaluate(`location.reload()`).catch(() => {});
      await sleep(1500);
      await mac.waitFor(`document.getElementById("panel-startup")?.hidden && !!document.querySelector("textarea")`, 20000);
      const count = `${prefs}.then((p) => (p.tabs || []).filter((t) => t.sessionId === ${JSON.stringify(sid)}).length)`;
      await mac.waitFor(`${count}.then((n) => n === 1)`, 10000)
        .catch(async () => { throw new Error((await mac.evaluate(count)) + " chats on one conversation"); });
      const list = (await mac.evaluate(rows)).filter((t) => t !== "New chat");
      if (new Set(list).size !== list.length) throw new Error("listed twice: " + list.join(" | "));
      return list.join(" | ");
    });
    await mac.close();
  },
  async ios() {
    const subs = () => JSON.parse(readFileSync(join(state, "push.json"), "utf8")).subs.map((s) => s.endpoint);
    const until = async (fn, what) => { for (let i = 0; i < 50; i++) { if (fn()) return; await sleep(200); } throw new Error("Timed out waiting for " + what); };
    const endpoint = "https://relay.test/apns/production/" + "ab".repeat(32);
    await step("opens signed in from the app's storage, in the phone's layout", async () => {
      await waitFor(opened, 20000);
      await waitFor(`window.__botPush?.state.key?.length > 80`, 15000);
      const is = await evaluate(`({ phone: document.body.classList.contains("lizard-phone"), os: window.__botOS, hint: !!document.querySelector(".phone-install"), name: document.title })`);
      if (!is.phone || is.os !== "ios" || is.hint || is.name !== "Lizard Crew") throw new Error(JSON.stringify(is));
      if (await evaluate(`navigator.serviceWorker.getRegistrations().then((r) => r.length)`)) throw new Error("a service worker in the app");
      return await screenshot("ios-opened");
    });
    await step("a chat runs, and the app keeps it", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("hello from the app");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("This is a test reply")`, 20000);
      await waitFor(`iosCalls.some((c) => c[0] === "turnDone") && iosCalls.some((c) => c[0] === "storageSet" && c[1].values.rkChatV2)`, 10000);
    });
    await step("Add a file takes away a focus that has no keyboard, and leaves one that has", async () => {
      const press = async (kb) => {
        await evaluate(`(document.getElementById("composer-input").focus(), 1)`);
        await sleep(900); // phone.js looks at the keyboard after a blur and a focus, and Chrome has none
        await evaluate(`(window.__botKeyboard(${kb}, Date.now()), 1)`);
        await sleep(600);
        return evaluate(`(document.getElementById("attach-file-btn").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })), document.activeElement?.id || "")`);
      };
      const without = await press(0), up = await press(336);
      await evaluate(`(window.__botKeyboard(0, Date.now()), 1)`);
      await sleep(500);
      if (without === "composer-input" || up !== "composer-input") throw new Error(JSON.stringify({ without, up }));
    });
    // A picked photo puts the focus in the message box while the photo library leaves the screen; the
    // app could then tell of a keyboard as tall as the screen, and the page shrank to nothing.
    await step("a picked photo leaves the chat on screen, whatever iOS says of the keyboard", async () => {
      await evaluate(`(() => { const c = document.createElement("canvas"); c.width = c.height = 64; c.getContext("2d").fillRect(0, 0, 64, 64);
        return new Promise((done) => c.toBlob((b) => { const d = new DataTransfer(), f = document.getElementById("file-input");
          d.items.add(new File([b], "photo.png", { type: "image/png" })); f.files = d.files; f.dispatchEvent(new Event("change", { bubbles: true })); done(1); })); })()`);
      await waitFor(`document.querySelectorAll("#attach-thumbs > *").length === 1 && document.activeElement?.id === "composer-input"`, 5000);
      const at = async (h) => {
        await evaluate(`(window.__botKeyboard(${h}, Date.now()), 1)`);
        await sleep(700);
        return evaluate(`Math.round(innerHeight - document.body.getBoundingClientRect().bottom)`);
      };
      const full = await at("innerHeight");
      const file = await screenshot("ios-photo");
      if (full) throw new Error("a keyboard as tall as the screen took " + full + " px of the page, " + file);
      const real = await at(336), down = await at(0);
      if (real !== 336 || down) throw new Error("a real keyboard: " + real + ", then " + down);
      await evaluate(`document.querySelector("#attach-thumbs button").click()`);
      return file;
    });
    await step("notifications go through the relay", async () => {
      await evaluate(`window.__botPush.enable()`);
      await waitFor(`window.__botPush.state.subscribed`, 10000);
      await until(() => subs().includes(endpoint), "the subscription");
    });
    await step("after a restart the host still knows this phone", async () => {
      await cdp("Page.reload", {});
      await sleep(1000);
      await waitFor(opened, 20000);
      await waitFor(`window.__botPush?.state.subscribed && window.__botPush.state.endpoint === ${JSON.stringify(endpoint)}`, 15000);
      await waitFor(`document.body.innerText.includes("This is a test reply")`, 15000);
      return await screenshot("ios-again");
    });
    await step("and forgets it when they are turned off", async () => {
      await evaluate(`window.__botPush.disable()`);
      await until(() => !subs().length, "no subscription");
      if (await evaluate(`window.__botPush.state.subscribed`)) throw new Error("still on");
    });
    await step("signing in inside the app takes the account's computer, and never offers a new one", async () => {
      await evaluate(`sessionStorage.iosFresh = "1"`); // a new install
      await cdp("Page.reload", {});
      await waitFor(`document.querySelector("#first-run")?.innerText.includes("Sign in with Lizard")`, 20000);
      await evaluate(`window.beforeSignIn = true`);
      await tap(`[...document.querySelectorAll("#first-run button")].find((b) => b.textContent.includes("Sign in with Lizard"))`);
      await waitFor(`iosCalls.some((c) => c[0] === "openURL" && c[1].url.includes("/oauth/authorize"))`, 10000);
      await sleep(300);
      // What the app's sign-in sheet hands back (ios/App/SignIn.swift).
      await evaluate(`(() => { const { url, tabId } = iosCalls.find((c) => c[0] === "openURL")[1];
        window.__bot.tabUpdated(tabId, "http://127.0.0.1:47789/callback?code=ok&state=" + new URL(url).searchParams.get("state")); })()`);
      await waitFor(`!window.beforeSignIn && window.StudioCloud?._test.state.sandboxId === "test-box"`, 20000)
        .catch(async (e) => { await screenshot("ios-no-computer"); throw new Error(e.message + ": " + (await evaluate(`document.querySelector("#first-run")?.innerText || ""`)).slice(0, 200)); });
      await waitFor(opened, 20000);
      const is = await evaluate(`({ size: StudioCloud._test.state.size, asked: document.body.innerText.includes("Choose a computer"), made: __lizardCalls.includes("POST /api/sandboxes") })`);
      if (is.size !== "big" || is.asked || is.made) throw new Error(JSON.stringify(is));
      return await screenshot("ios-signed-in");
    });
    await step("an app that saved another sandbox of the project goes to the computer by itself", async () => {
      await evaluate(`(async () => { const { studioCloud: s } = await chrome.storage.local.get("studioCloud");
        await chrome.storage.local.set({ studioCloud: { ...s, sandboxId: "helper-box", size: "small", bridgeKey: undefined, host: undefined, hostVersion: undefined, error: { message: "bash: line 114: node: command not found" } } }); window.beforeReload = true; })()`);
      await sleep(500);
      await cdp("Page.reload", {});
      await waitFor(`!window.beforeReload && window.StudioCloud?._test.state.sandboxId === "test-box" && !!window.StudioCloud._test.state.bridgeKey`, 20000);
      await waitFor(opened, 20000);
      const touched = await evaluate(`__lizardCalls.filter((c) => c.includes("helper-box"))`);
      if (touched.length) throw new Error("asked something of the other sandbox: " + touched);
    });
    await step("a new build loads at once when the app can't reach the cloud", async () => {
      const page = join(SITE, "src/panel/panel.html"), name = join(SITE, "pwa/build.txt"), was = readFileSync(name, "utf8").trim();
      await sleep(6000); // past its first look for a build
      writeFileSync(page, readFileSync(page, "utf8").replace(`data-build="${was}"`, 'data-build="curebuild"'));
      writeFileSync(name, "curebuild\n");
      await evaluate(`StudioCloud._test.setStatus({ phase: "error", message: "node: command not found" })`);
      await waitFor(`document.documentElement.dataset.build === "curebuild"`, 15000);
      await waitFor(opened, 20000);
      // The same build does not come a second time, whatever the error.
      await evaluate(`window.same = true; StudioCloud._test.setStatus({ phase: "error", message: "still" })`);
      await sleep(3000);
      if (!await evaluate("window.same")) throw new Error("it loaded again");
      await evaluate(`StudioCloud._test.setStatus({ phase: "connected" })`);
    });
    await step("a new build loads as the app leaves the screen", async () => {
      const page = join(SITE, "src/panel/panel.html"), name = join(SITE, "pwa/build.txt");
      const was = readFileSync(name, "utf8").trim();
      writeFileSync(page, readFileSync(page, "utf8").replace(`data-build="${was}"`, 'data-build="nextbuild"'));
      writeFileSync(name, "nextbuild\n");
      const show = (hidden) => evaluate(`Object.defineProperty(document, "hidden", { configurable: true, value: ${hidden} }); document.dispatchEvent(new Event("visibilitychange"))`);
      await show(false);
      await sleep(3000);
      if (await evaluate(`document.documentElement.dataset.build`) !== was) throw new Error("it loaded under the user's eyes");
      await show(true).catch(() => {});
      await waitFor(`document.documentElement.dataset.build === "nextbuild"`, 15000);
      await waitFor(opened, 20000);
    });
  },
  async chat() {
    const all = (await import("./scenarios.mjs")).default;
    await all.chat({ step, evaluate, waitFor, screenshot, sleep, type, key, cdp, work });
    await step("ChatGPT's file links open, and its pictures show", async () => {
      // ChatGPT writes sandbox:/mnt/data/... links and ![alt](path) pictures; both showed as text.
      mkdirSync(join(work, "out"), { recursive: true });
      writeFileSync(join(work, "out", "pic.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC", "base64"));
      writeFileSync(join(work, "out", "all.zip"), "zip");
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("here ![Four previews](sandbox:/workspace/out/pic.png) and [all of them](sandbox:/workspace/out/all.zip)");
      await key("Enter");
      const reply = `[...document.querySelectorAll(".chat-messages:not(.hidden) .msg")].filter((m) => !m.classList.contains("msg-user") && m.textContent.includes("You said:")).pop()`;
      await waitFor(`!!${reply}?.textContent.includes("all of them")`, 20000);
      await waitFor(`${reply}.querySelector("img.bot-file-picture")?.naturalWidth > 0`, 15000)
        .catch(async () => { await screenshot("no-picture"); throw new Error("no picture: " + await evaluate(`${reply}.innerHTML.slice(0, 600)`)); });
      const state = await evaluate(`(() => { const r = ${reply}; return { text: r.textContent, zip: !!r.querySelector('a.path[data-path="/workspace/out/all.zip"]') }; })()`);
      await screenshot("file-links");
      if (/sandbox:|!\[/.test(state.text) || !state.zip) throw new Error(JSON.stringify(state));
      return "a picture and a download link";
    });
    await usageSteps();
  },
};

await cdp("Page.navigate", { url: ORIGIN + "/src/panel/panel.html" });
try {
  await (scenarios[scenario] || scenarios.phone)();
} finally {
  writeFileSync(join(OUT, "page.log"), log.join("\n"));
  writeFileSync(join(OUT, "dom.html"), await evaluate("document.documentElement.outerHTML").catch(() => ""));
  writeFileSync(join(OUT, "host.log"), hostLog + readFileSync(join(state, "host.log"), "utf8"));
  writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
  await fetch(`http://127.0.0.1:${CHROME}/json/close/${target.id}`).catch(() => {});
  host.kill(); server.close();
  console.log(`${results.filter((r) => r.ok).length}/${results.length} passed; screenshots and logs in ${OUT}`);
  process.exit(failed ? 1 : 0);
}

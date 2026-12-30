#!/usr/bin/env node
// How fast the site feels to a person far from it: opening the app, opening chats, a host restart,
// a send and a long streamed reply. Everything is local and made up (perf-chats.mjs), but shaped as
// the real thing: the site behind the repo's own Caddyfile over HTTP/2 and TLS, Lizard's API and the
// sandbox's host as other servers, and every connection through a line with a round trip, a
// bandwidth cap and TCP's slow start (Sofia to us-east-1 by default). The page runs unpatched at its
// real address; only the names resolve here.
//
//   node Web/test/perf.mjs [open|switch|clicks|restart|stream|start|wire|draw|back|all] [--mode mac|web|phone] [--runs 3] [--json file]
//     --cpu 4          slow the page's CPU down (a phone is about 4x slower than this computer)
//     --profile <dir>  write CPU profiles of what is timed (open in Chrome's DevTools)
//     --host <bin>     lizard-bot-host (default host/target/release, else debug)
//     --site <dir>     a built site (default: build.sh makes one)
//     --rtt 180        ms, --mbit 30, --api-ms 60 (the API's own work per call)
//     --chrome <bin>, --caddy <bin>, --shots <dir>
//     --claude-ms 5400 how long claude takes to come up in `start` (not part of `all`)
//     --keep-chats     reuse /tmp/perf-home-src as it is
//   Needs: Linux, node 22, chromium, caddy, openssl.
//
// mac: the Mac app's window (window.__botMac: no service worker). web: a browser (service worker).
// Times are ms since the page's navigation or the click. "content": words of that chat on screen,
// saved or live; "live": its real history from the host (or a checked copy) in the panel.
// draw: what the page's own work costs: opening 60 chats, scrolling one back, typing, streaming.
// phone (only when named): a 390 x 844 touch screen. "busy", "script", "style", "layout": ms of
// the main thread; "shift": how far the text moved by itself (CLS x 1000).
import { spawn, execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COUNT, marker, name, sessionId, sizeOf, writeChats } from "./perf-chats.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const what = args[0] && !args[0].startsWith("--") ? args[0] : "all";
const MODES = flag("--mode") ? [flag("--mode")] : ["mac", "web"];
const RUNS = Number(flag("--runs", 3)), RTT = Number(flag("--rtt", 180)), MBIT = Number(flag("--mbit", 30)), API_MS = Number(flag("--api-ms", 60)), CPU = Number(flag("--cpu", 1));
const firstOf = (...paths) => paths.find((p) => p && existsSync(p));
const HOST_BIN = resolve(flag("--host") || firstOf(join(ROOT, "host/target/release/lizard-bot-host"), join(ROOT, "host/target/debug/lizard-bot-host")) || "");
const CHROME_BIN = flag("--chrome") || firstOf("/usr/lib/chromium/chromium", "/usr/bin/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium-browser");
const CADDY = flag("--caddy") || firstOf("/opt/caddy/caddy", "/usr/bin/caddy", "/usr/local/bin/caddy");
if (!existsSync(HOST_BIN) || !CHROME_BIN || !CADDY) throw new Error("perf.mjs needs a host binary, chromium and caddy");
const SITE_HOST = "lizard-bot-os711.onlizard.com", API_HOST = "lizard.build", BOX_HOST = "test-box-8790.sandbox.us-east-1.onlizard.com";
const KEY = "perf-key-123456";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = mkdtempSync(join(tmpdir(), "lizard-bot-perf-"));
const children = new Set();
const run = (bin, a, o = {}) => { const c = spawn(bin, a, { stdio: "ignore", ...o }); children.add(c); c.on("exit", () => children.delete(c)); return c; };
const clean = () => { for (const c of children) try { c.kill("SIGKILL"); } catch {} try { rmSync(T, { recursive: true, force: true }); } catch {} };
process.on("exit", clean);
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => process.exit(1));

// ---- the line: a round trip, slow start from 10 packets, a bandwidth cap ----------------------
function line(from, to) {
  const half = RTT / 2, cap = Math.max(14600, MBIT * 125 * RTT || Infinity);
  const pipe = (src, dst) => {
    let queue = [], queued = 0, inflight = 0, cwnd = 14600, ended = false;
    const pump = () => {
      while (queue.length && inflight < cwnd) {
        let b = queue[0];
        const room = cwnd - inflight;
        if (b.length > room) { queue[0] = b.subarray(room); b = b.subarray(0, room); } else queue.shift();
        queued -= b.length; inflight += b.length;
        setTimeout(() => { if (!dst.destroyed) dst.write(b); }, half);
        setTimeout(() => { inflight -= b.length; cwnd = Math.min(cap, cwnd + b.length); if (queued < 4e6) src.resume(); pump(); }, RTT);
      }
      if (ended && !queue.length) setTimeout(() => dst.end(), half);
    };
    src.on("data", (b) => { queue.push(b); queued += b.length; if (queued > 8e6) src.pause(); pump(); });
    src.on("end", () => { ended = true; pump(); });
    src.on("error", () => dst.destroy()); src.on("close", () => setTimeout(() => dst.destroy(), half + 5));
  };
  net.createServer((c) => {
    c.setNoDelay(true); c.pause();
    // The TCP handshake's round trip: the browser's kernel here connects at once.
    setTimeout(() => { const s = net.connect(to, "127.0.0.1", () => { s.setNoDelay(true); pipe(c, s); pipe(s, c); c.resume(); }); s.on("error", () => c.destroy()); }, RTT);
    c.on("error", () => {});
  }).listen(from, "127.0.0.1");
}
const port = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

// ---- three servers over TLS: the site, the API, the sandbox --------------------------------------
const pins = [];
function tls(host) {
  const k = join(T, host + ".key"), c = join(T, host + ".crt");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", k, "-out", c, "-days", "30",
    "-subj", "/CN=" + host, "-addext", "subjectAltName=DNS:" + host], { stdio: "ignore" });
  const spki = execSync(`openssl x509 -in '${c}' -pubkey -noout | openssl pkey -pubin -outform der`);
  pins.push(createHash("sha256").update(spki).digest("base64"));
  return { key: readFileSync(k), cert: readFileSync(c), allowHTTP1: true };
}
const [sitePort, siteTls, apiTls, boxTls, siteLine, apiLine, boxLine, hostPort, cdpPort] = await Promise.all(Array.from({ length: 9 }, port));
const HOP = new Set([":method", ":path", ":scheme", ":authority", "connection", "host", "transfer-encoding", "keep-alive"]);
const forward = (to) => (req, res) => {
  const up = http.request({ host: "127.0.0.1", port: to, method: req.method, path: req.url, headers: { ...Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k))), host: SITE_HOST } }, (r) => {
    res.writeHead(r.statusCode, Object.fromEntries(Object.entries(r.headers).filter(([k]) => !HOP.has(k)))); r.pipe(res);
  });
  up.on("error", () => { res.writeHead(502); res.end(); }); req.pipe(up);
};
let site = flag("--site");
if (!site) { site = join(T, "site"); execFileSync("bash", [join(ROOT, "Web/pwa/build.sh"), site], { stdio: "ignore" }); }
run(CADDY, ["run", "--config", join(ROOT, "Web/pwa/Caddyfile"), "--adapter", "caddyfile"], { env: { ...process.env, PORT: String(sitePort), SITE_ROOT: site, XDG_DATA_HOME: T, XDG_CONFIG_HOME: T },
  cwd: T });
const siteServer = http2.createSecureServer(tls(SITE_HOST), forward(sitePort));
siteServer.listen(siteTls);
const apiCalls = [];
http2.createSecureServer(tls(API_HOST), (req, res) => {
  const cors = { "access-control-allow-origin": req.headers.origin || "*", vary: "Origin" };
  if (req.method === "OPTIONS") { res.writeHead(204, { ...cors, "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "access-control-allow-headers": "Content-Type, Authorization" }); return res.end(); }
  const p = new URL(req.url, "https://" + API_HOST).pathname;
  apiCalls.push(req.method + " " + p);
  const body = p === "/api/workspaces" ? [{ id: "w1", name: "Lizard Crew", slug: "lizard-bot-w1", role: "owner" }, { id: "w2", name: "Other", role: "owner" }]
    : p === "/api/projects" ? [{ id: "p1", name: "Lizard Crew", slug: "lizard-bot-p1", workspaceId: "w1", workspaceSlug: "lizard-bot-w1" }]
    : /\/volumes$/.test(p) ? [{ name: "bot-data", lastUsedBytes: 4000, attachedTo: "test-box" }]
    : p === "/api/projects/p1/sandboxes" ? [{ id: "test-box", status: "running", size: "medium", createdAt: "2026-12-09" }]
    : p === "/api/sandboxes/test-box" ? { id: "test-box", projectId: "p1", status: "running", exposedPorts: [{ port: 8790 }], accessToken: "t", template: "desktop-camoufox", proxy: null }
    : /\/expose\//.test(p) ? { hostname: BOX_HOST, accessToken: "t" }
    : /\/exec$/.test(p) ? { exitCode: 0, stdout: `@@HOST@@9.9.9\n@@KEY@@${KEY}\n` }
    : p === "/api/sandboxes/limits" ? { tier: "enterprise", limits: null }
    : p === "/api/billing/subscription" ? { plan: "enterprise", status: "active" }
    : p === "/api/auth/me" ? { id: "u1", username: "someone" } : p === "/api/sandbox-templates" ? ["base", "claude", "desktop-camoufox"] : {};
  req.resume();
  setTimeout(() => { res.writeHead(200, { ...cors, "content-type": "application/json" }); res.end(JSON.stringify(body)); }, API_MS);
}).listen(apiTls);
const boxPipes = new Set();
const box = http2.createSecureServer(tls(BOX_HOST), forward(hostPort));
box.on("upgrade", (req, socket, head) => {
  const s = net.connect(hostPort, "127.0.0.1", () => {
    s.write(`${req.method} ${req.url} HTTP/1.1\r\n` + req.rawHeaders.map((v, i) => (i % 2 ? v + "\r\n" : v + ": ")).join("") + "\r\n"); s.write(head);
    socket.pipe(s); s.pipe(socket); boxPipes.add(s).add(socket); s.on("close", () => { boxPipes.delete(s); boxPipes.delete(socket); });
  });
  s.on("error", () => socket.destroy()); socket.on("error", () => s.destroy()); s.on("close", () => socket.destroy()); socket.on("close", () => s.destroy());
});
box.listen(boxTls);
line(siteLine, siteTls); line(apiLine, apiTls); line(boxLine, boxTls);

// ---- the host, on made-up chats --------------------------------------------------------------
const SRC = "/tmp/perf-home-src";
if (!existsSync(join(SRC, ".done"))) { rmSync(SRC, { recursive: true, force: true }); writeChats(SRC); writeFileSync(join(SRC, ".done"), ""); }
const home = join(T, "home"), state = join(T, "state"), work = join(T, "workspace");
for (const d of [join(home, ".claude"), state, work]) mkdirSync(d, { recursive: true });
execFileSync("cp", ["-a", "--reflink=auto", join(SRC, ".claude/projects"), join(home, ".claude/projects")]);
writeFileSync(join(state, "key"), KEY);
let host = null;
async function startHost() {
  host = run(HOST_BIN, ["serve", "--port", String(hostPort), "--state", state], { env: { ...process.env, HOME: home, LIZARD_BOT_ROOT: work, LIZARD_BOTS_DIR: join(T, "bots"), PATH: join(ROOT, "Web/test/bin") + ":" + process.env.PATH } });
  for (let i = 0; i < 400; i++) { try { if ((await fetch(`http://127.0.0.1:${hostPort}/health`)).ok) return; } catch {} await sleep(10); }
  throw new Error("the host did not start");
}
async function stopHost() { const h = host; const gone = new Promise((r) => h.once("exit", r)); h.kill("SIGKILL"); await gone; }
await startHost();
// After a prompt: the next scenario, or mode, reads the same chats again.
async function chatsAsTheyWere() {
  await stopHost();
  rmSync(join(home, ".claude/projects"), { recursive: true, force: true });
  execFileSync("cp", ["-a", "--reflink=auto", join(SRC, ".claude/projects"), join(home, ".claude/projects")]);
  await startHost();
}

// ---- the page ------------------------------------------------------------------------------------
const seed = () => ({
  studioCloudAuth: { accessToken: "test-token", refreshToken: "r", expiresAt: Date.now() + 30 * 864e5 },
  studioCloud: { mode: "cloud", size: "medium", user: { id: "u1", username: "someone" }, workspaceId: "w1", workspaceSlug: "lizard-bot-w1", projectId: "p1", projectSlug: "lizard-bot-p1",
    sandboxId: "test-box", bridgeKey: KEY, host: { hostname: BOX_HOST, token: "t" }, hostVersion: "dev", idleMinutes: 30,
    plan: { tier: "enterprise", account: "enterprise", label: "Enterprise", blocked: {}, at: Date.now() + 864e5 } },
  lizardBotSetupAt: Date.now(),
  rkChatV2: { activeId: "tab-3", tabs: [{ id: "tab-3", sessionId: sessionId(3), where: "cloud", harness: "claude", title: "Chat " + name(3), cwd: "/workspace", lastActivityAt: Date.now() - 3 * 2400000 }], history: [] },
});
// What the page tells the bench: when things first happened, in the page's own clock.
const probe = `(() => {
  const t = {}, now = () => Math.round(performance.now());
  const at = (k) => { t[k] ??= now(); };
  const Real = window.WebSocket;
  window.WebSocket = class extends Real { constructor(...a) { super(...a); at("socket"); const n = p.sockets = (p.sockets || 0) + 1; this.addEventListener("open", () => at("connected"));
    this.addEventListener("message", (e) => { // Frames app.js unpacks come as events of its own (not trusted): the wire carried them once.
      if (e.isTrusted) { t.bytes = (t.bytes || 0) + (e.data.length ?? e.data.byteLength ?? e.data.size ?? 0); t.frames = (t.frames || 0) + 1; }
      if (typeof e.data !== "string" || !e.data.includes('"type":"daemonRestoreDone"')) return;
      p.restored = n;
      if (t.restored == null) { at("restored"); t.restoredKb = Math.round(t.bytes / 1024); } }); } };
  const pane = () => document.querySelector(".chat-messages:not(.hidden)");
  // Words of the chat in front of the user, and whether they are the panel's own (live).
  const shows = (mark) => {
    const start = document.getElementById("panel-startup"), box = start && !start.hidden ? null : pane();
    const live = !!box && [...box.querySelectorAll(":scope > .msg")].slice(-3).some((m) => m.textContent.includes(mark));
    const saved = live || [...document.querySelectorAll(".bot-saved-view")].some((v) => v.offsetParent !== null && v.textContent.includes(mark));
    return { live, content: live || saved };
  };
  const p = window.__perf = { t, shows, long: [], shifts: [],
    // Clicks a chat's row and times its words. Resolves when the live history is there.
    watch(mark, from = performance.now(), ms = 60000) { return new Promise((done) => { const r = {}; const tick = () => {
      const s = shows(mark), n = performance.now() - from;
      if (s.content) r.content ??= Math.round(n);
      if (s.live) { r.live ??= Math.round(n); return done(r); }
      if (n > ms) return done(r); requestAnimationFrame(tick); }; requestAnimationFrame(tick); }); },
    row(title) { return [...document.querySelectorAll(".chat-menu-item")].find((r) => r.querySelector(".chat-menu-row-title")?.textContent.startsWith(title)); },
  };
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) p.long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: "longtask", buffered: true }); } catch (_) {}
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) p.shifts.push([Math.round(e.startTime), e.value, e.sources.map((s) => s.node?.nodeType === 1 ? s.node.className || s.node.id : s.node?.parentNode?.className).join(",")]); }).observe({ type: "layout-shift", buffered: true }); } catch (_) {}
  const tick = () => {
    if (document.querySelector("#first-list button, .chat-menu-item")) at("list");
    if (document.getElementById("panel-startup")?.hidden) at("panel");
    if (document.querySelectorAll(".chat-menu-item").length >= 20) at("fullList");
    const s = shows(${JSON.stringify(marker(3))});
    if (s.content) at("content");
    if (s.live) at("live");
    if (t.live && t.fullList || performance.now() > 30000) return;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})();`;
const macBridge = (store) => `(() => {
  const store = ${JSON.stringify(store)};
  window.__botMac = { version: "dev", oauthPort: 47789, storage: JSON.parse(JSON.stringify(store)), async call(op, payload) {
    if (op === "storageSet") { const d = store[payload.area] ||= {}; for (const k of payload.removed || []) delete d[k];
      for (const [k, v] of Object.entries(payload.values || {})) if (v === null) delete d[k]; else d[k] = v; return true; }
    return op === "chromeTabs" ? [] : {}; } };
  window.__perfStore = store;
})();`;

class Page {
  constructor(profile, mode) { Object.assign(this, { profile, mode, net: { requests: 0, bytes: 0, byHost: {} }, log: [] }); }
  async open(store) {
    this.chrome = run(CHROME_BIN, ["--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--disable-background-networking", "--disable-component-update",
      "--disable-features=Translate,OptimizationHints,MediaRouter,HttpsUpgrades", "--window-size=1440,900", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${this.profile}`,
      `--host-resolver-rules=MAP ${SITE_HOST}:443 127.0.0.1:${siteLine}, MAP ${API_HOST}:443 127.0.0.1:${apiLine}, MAP ${BOX_HOST}:443 127.0.0.1:${boxLine}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`,
      `--ignore-certificate-errors-spki-list=${pins.join(",")}`, "about:blank"], process.env.PERF_DEBUG ? { stdio: "inherit" } : {});
    let target;
    for (let i = 0; i < 200 && !target; i++) { try { target = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find((t) => t.type === "page"); } catch {} if (!target) await sleep(50); }
    this.ws = new WebSocket(target.webSocketDebuggerUrl);
    this.seq = 0; this.waiting = new Map();
    this.ws.onmessage = (e) => { const m = JSON.parse(e.data);
      if (m.id) { const w = this.waiting.get(m.id); this.waiting.delete(m.id); m.error ? w?.rej(new Error(m.error.message)) : w?.res(m.result); return; }
      if (m.method === "Network.requestWillBeSent" && !m.params.request.url.startsWith("data:")) { this.net.requests++; const h = new URL(m.params.request.url).host; this.net.byHost[h] = (this.net.byHost[h] || 0) + 1; }
      if (m.method === "Network.loadingFinished") this.net.bytes += m.params.encodedDataLength;
      if (m.method === "Runtime.exceptionThrown") this.log.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      if (m.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(m.params.type)) this.log.push(m.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
    };
    await new Promise((r) => (this.ws.onopen = r));
    for (const m of ["Page.enable", "Runtime.enable", "Network.enable"]) await this.cdp(m);
    const phone = this.mode === "phone";
    await this.cdp("Emulation.setDeviceMetricsOverride", phone ? { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 } : { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    if (phone) await this.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    if (CPU > 1) await this.cdp("Emulation.setCPUThrottlingRate", { rate: CPU });
    await this.cdp("Performance.enable");
    if (flag("--profile")) { await this.cdp("Profiler.enable"); await this.cdp("Profiler.setSamplingInterval", { interval: 200 }); await this.cdp("Profiler.start"); }
    const setup = this.mode === "mac" ? macBridge(store || { local: seed(), session: {} }) : store ? "" : `window.__botTestSeed = ${JSON.stringify(seed())};`;
    await this.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `if (location.host === ${JSON.stringify(SITE_HOST)}) { ${setup} ${probe} }` });
    await this.cdp("Page.navigate", { url: `https://${SITE_HOST}/src/panel/panel.html` });
    return this;
  }
  cdp(method, params = {}) { return new Promise((res, rej) => { const id = ++this.seq; this.waiting.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expression) { const r = await this.cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; }
  async until(expression, ms = 90000) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await this.eval(expression)) return true; } catch {} await sleep(50); }
    await this.shot("timeout"); const seen = await this.eval("JSON.stringify([window.__perf?.t, document.querySelectorAll(\".chat-menu-item\").length, performance.now()])").catch(String); throw new Error("Timed out: " + expression + " " + seen + "\n" + this.log.slice(-8).join("\n")); }
  async shot(n) { const dir = flag("--shots"); if (!dir) return; mkdirSync(dir, { recursive: true }); const r = await this.cdp("Page.captureScreenshot", { format: "png" }).catch(() => null); if (r) writeFileSync(join(dir, `${this.mode}-${n}.png`), Buffer.from(r.data, "base64")); }
  // The main thread's work so far, in ms.
  async work() { const m = Object.fromEntries((await this.cdp("Performance.getMetrics")).metrics.map((x) => [x.name, x.value])); const ms = (k) => Math.round(m[k] * 1000);
    return { busy: ms("TaskDuration"), script: ms("ScriptDuration"), style: ms("RecalcStyleDuration"), layout: ms("LayoutDuration"), heapMB: Math.round(m.JSHeapUsedSize / 1048576), nodes: m.Nodes }; }
  async since(from) { const now = await this.work(); return Object.fromEntries(["busy", "script", "style", "layout"].map((k) => [k, now[k] - from[k]])); }
  // Writes the CPU profile since the last one (or the start) under --profile.
  async profileTo(n) { const dir = flag("--profile"); if (!dir) return; mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${this.mode}-${n}.cpuprofile`), JSON.stringify((await this.cdp("Profiler.stop")).profile)); await this.cdp("Profiler.start"); }
  // Moves the mouse onto a row as a person does, waits `rest` ms, clicks, and times the chat's words.
  async openChat(i, rest = 160) {
    const at = await this.eval(`(() => { const r = window.__perf.row(${JSON.stringify("Chat " + name(i))}); if (!r) return null; r.scrollIntoView({ block: "center" }); const b = r.getBoundingClientRect(); return [b.x + 60, b.y + b.height / 2]; })()`);
    if (!at) throw new Error("no row for " + name(i));
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at[0], y: at[1] });
    await sleep(rest);
    await this.eval(`(() => { addEventListener("pointerdown", () => { window.__perf.pending = window.__perf.watch(${JSON.stringify(marker(i))}); }, { once: true, capture: true }); })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await this.cdp("Input.dispatchMouseEvent", { type, x: at[0], y: at[1], button: "left", clickCount: 1 });
    return this.eval("window.__perf.pending");
  }
  async close() { const store = this.mode === "mac" ? await this.eval("window.__perfStore").catch(() => null) : true;
    await sleep(1200); // storage writes settle
    const gone = new Promise((r) => this.chrome.once("exit", r)); this.cdp("Browser.close").catch(() => {}); await Promise.race([gone, sleep(4000)]); try { this.chrome.kill("SIGKILL"); } catch {} return store; }
}
const LIVE = "window.__perf?.t.live";
const KEYS = ["list", "content", "panel", "socket", "connected", "live", "fullList"];
const median = (a) => { const s = a.filter((x) => x != null).sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
const worst = (a) => Math.max(...a.filter((x) => x != null));
const out = { rtt: RTT, mbit: MBIT, runs: RUNS };
const say = (label, o) => console.log(label.padEnd(26), Object.entries(o).map(([k, v]) => `${k} ${v ?? "-"}`).join("  "));

const metrics = async (p) => { await p.until(p.mode === "phone" ? LIVE : LIVE + " && window.__perf.t.fullList"); await sleep(400); const t = await p.eval("({ ...window.__perf.t, long: window.__perf.long.reduce((s, [, d]) => s + d, 0) })"); const work = await p.work(), shift = await p.eval("Math.round(window.__perf.shifts.reduce((s, x) => s + x[1], 0) * 1000)"); await p.profileTo("open" + (p.runs = ++openRuns)); return { ...t, requests: p.net.requests, kb: Math.round(p.net.bytes / 1024), ...work, shift }; };
let openRuns = 0;
const fold = (list) => Object.fromEntries([...KEYS, "long", "requests", "kb", "busy", "script", "style", "layout", "shift"].map((k) => [k, median(list.map((r) => r[k]))]));

// Frames while fn's work goes on in the page: how many took over 50 ms, and the longest.
const FRAMES = `window.__frames = { list: [], on: true }; (() => { const f = window.__frames; let last = performance.now(); const t = (n) => { if (!f.on) return; f.list.push(n - last); last = n; requestAnimationFrame(t); }; requestAnimationFrame(t); })(); window.__perf.long.length = 0; window.__perf.shifts.length = 0;`;
const framesOf = (p) => p.eval(`(() => { const f = window.__frames; f.on = false; const l = f.list.slice(1); return { frames: l.length, over50: l.filter((x) => x > 50).length, worstFrame: Math.round(Math.max(0, ...l)), longTasks: window.__perf.long.reduce((s, [, d]) => s + d, 0) }; })()`);
// Types text a letter every 40 ms: from each key to the frame that shows it.
async function typing(p, text) {
  await p.eval(`(() => { const i = document.getElementById("composer-input"); i.focus(); window.__keys = []; i.addEventListener("keydown", window.__onKey = () => { const at = performance.now(); requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => window.__keys.push(performance.now() - at); c.port2.postMessage(0); }); }, true); })()`);
  for (const c of text) { await p.cdp("Input.dispatchKeyEvent", { type: "keyDown", text: c, key: c, unmodifiedText: c }); await p.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: c }); await sleep(40); }
  await sleep(600);
  return p.eval(`(() => { const i = document.getElementById("composer-input"); i.removeEventListener("keydown", window.__onKey, true); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); const k = window.__keys.sort((a, b) => a - b); return { typeMid: Math.round(k[k.length >> 1]), typeWorst: Math.round(k.at(-1)) }; })()`);
}
// A class on <body> changes (the keyboard, a menu): style and layout of all that is on the page.
const bodyClass = (p) => p.eval(`(() => { const t = []; for (let i = 0; i < 9; i++) { const at = performance.now(); document.body.classList.toggle("keyboard-open"); document.body.offsetHeight; getComputedStyle(document.querySelector(".composer")).color; t.push(performance.now() - at); } document.body.classList.remove("keyboard-open"); return Math.round(t.sort((a, b) => a - b)[4] * 10) / 10; })()`);
async function drawing(p, mode, res) {
  const listed = Array.from({ length: COUNT }, (_, i) => i).filter((i) => i !== 3 && sizeOf(i) < 6e6);
  const state = async () => { await p.cdp("HeapProfiler.collectGarbage"); const w = await p.work(); return { heapMB: w.heapMB, nodes: await p.eval("document.querySelectorAll('*').length"), bodyClassMs: await bodyClass(p), ...await typing(p, "typing a line of text") }; };
  say(`${mode} one chat`, (res.one = await state()));
  if (mode !== "phone") {
    // From the click on a row to the first frame that marks it.
    const marks = [];
    await p.eval(`addEventListener("click", (e) => { const row = e.target.closest?.(".chat-menu-item"); if (!row) return; const title = row.querySelector(".chat-menu-row-title").textContent, at = performance.now(); const t = () => { const r = window.__perf.row(title); if (r?.classList.contains("active")) (window.__marks ||= []).push(performance.now() - at); else requestAnimationFrame(t); }; requestAnimationFrame(t); }, true)`);
    for (const i of listed.slice(0, 60)) {
      for (let k = 0; k < 12 && !await p.eval(`!!window.__perf.row(${JSON.stringify("Chat " + name(i))})`); k++) { await p.eval(`(() => { const l = document.querySelector(".chat-menu-list"); l.scrollTop = l.scrollHeight; })()`); await sleep(150); }
      const from = await p.work(); await p.openChat(i, 0); await sleep(900); marks.push((await p.since(from)).busy);
    }
    const row = await p.eval("window.__marks");
    say(`${mode} 60 chats open`, (res.many = { rowMid: Math.round(median(row)), rowWorst: Math.round(worst(row)), busyPerChat: median(marks), ...await state() }));
    await p.profileTo("many");
    await sleep(15000); // what was shown long ago gives up its rows (older-pages.inc.js)
    say(`${mode} 60 chats, later`, (res.later = await state()));
  }
  // One long chat read back page by page.
  if (mode !== "phone") await p.openChat(listed.find((i) => sizeOf(i) > 3e6), 0);
  await sleep(600);
  let from = await p.work(); await p.eval(FRAMES);
  let pages = 0;
  for (let k = 0; k < 50; k++) {
    if (!await p.eval(`(async () => { const b = document.querySelector(".chat-messages:not(.hidden)"), had = b.scrollHeight; b.scrollTop = 400; await new Promise((r) => setTimeout(r, 30)); b.scrollTop = 0; for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 50)); if (b.scrollHeight !== had) return true; } return false; })()`)) break;
    pages++;
  }
  say(`${mode} read back`, (res.back = { pages, ...await framesOf(p), ...await p.since(from) }));
  await p.profileTo("back");
  say(`${mode} long chat`, (res.long = await state()));
  // Scrolls through all of it with the wheel.
  await p.eval(FRAMES); from = await p.work();
  const x = mode === "phone" ? 195 : 900;
  for (let k = 0; k < 60; k++) { await p.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x, y: 400, deltaX: 0, deltaY: k < 45 ? 900 : -900 }); await sleep(16); }
  await sleep(500);
  say(`${mode} scroll`, (res.scroll = { ...await framesOf(p), ...await p.since(from), shift: await p.eval("Math.round(window.__perf.shifts.reduce((s, x) => s + x[1], 0) * 1000)") }));
  await p.profileTo("scroll");
  await p.eval(`(() => { const b = document.querySelector(".chat-messages:not(.hidden)"); b.scrollTop = b.scrollHeight; })()`);
  await sleep(4000);
  say(`${mode} at its end again`, (res.end = await state()));
}

let n = 0;
for (const mode of MODES) {
  const res = out[mode] = {};
  // First visit (nothing kept), then the same app started again; the host just restarted each time
  // for the first, as after a release.
  if (["open", "all"].includes(what)) {
    const cold = [], warm = [];
    for (let k = 0; k < RUNS; k++) {
      const profile = join(T, "profile" + ++n);
      await stopHost(); await startHost();
      let p = await new Page(profile, mode).open(); cold.push(await metrics(p)); await p.shot("open-first"); await sleep(mode === "web" ? 6000 : 1500);
      const store = await p.close();
      p = await new Page(profile, mode).open(store); warm.push(await metrics(p)); await p.shot("open-again"); await p.close();
    }
    say(`${mode} first open`, res.first = fold(cold)); say(`${mode} open again`, res.again = fold(warm));
  }
  // Chats picked from the list: 12 ordinary ones, then the first six again, then the 200 MB one, and
  // a small one clicked right after a big one that is still loading.
  if (["switch", "all"].includes(what)) {
    await stopHost(); await startHost();
    const p = await new Page(join(T, "profile" + ++n), mode).open(); await p.until(LIVE); await p.until("window.__perf.t.fullList"); await sleep(1500);
    const listed = Array.from({ length: 36 }, (_, i) => i).filter((i) => i !== 3);
    const small = listed.filter((i) => sizeOf(i) < 12e6), first = [], again = [];
    for (const i of small.slice(0, 12)) { first.push(await p.openChat(i)); await sleep(900); }
    for (const i of small.slice(0, 6)) { again.push(await p.openChat(i)); await sleep(500); }
    const bigs = listed.filter((i) => sizeOf(i) >= 12e6).sort((a, b) => sizeOf(b) - sizeOf(a));
    const big = await p.openChat(bigs[0]); await sleep(800);
    p.openChat(bigs[1], 0).catch(() => {}); await sleep(250);
    const behind = await p.openChat(small[13], 0);
    const mem = await p.eval("Math.round((performance.memory?.usedJSHeapSize || 0) / 1048576)");
    res.switch = { content: median(first.map((r) => r.content)), live: median(first.map((r) => r.live)), worstLive: worst(first.map((r) => r.live)), again: median(again.map((r) => r.live)), againWorst: worst(again.map((r) => r.live)),
      bigMB: Math.round(sizeOf(bigs[0]) / 1e6), bigLive: big.live, behindBig: behind.live, heapMB: mem, nodes: await p.eval("document.querySelectorAll('*').length") };
    await p.shot("switch"); say(`${mode} switch chats`, res.switch); if (p.log.length) console.log("  page log:", [...new Set(p.log)].slice(0, 5).join(" | ").slice(0, 600));
    await p.close();
  }
  // Chats clicked at once, with no hover before: first while the app has no connection yet, right
  // after a new start (one chat each time, in "early"; "offline": how many were clicked before the
  // socket opened), then the first 30 rows one after another. The app ran for a while before.
  if (["switch", "clicks", "all"].includes(what)) {
    await stopHost(); await startHost();
    const profile = join(T, "profile" + ++n);
    let p = await new Page(profile, mode).open(); await p.until(LIVE); await p.until("window.__perf.t.fullList");
    // As long as the first quiet fill takes, whatever the version does with the time.
    await sleep(20000);
    const early = [], rows = [];
    let offline = 0;
    for (const i of [5, 9, 14, 20, 26]) {
      const store = await p.close();
      p = await new Page(profile, mode).open(store);
      await p.until("window.__perf?.t.panel && !!window.__perf.row(" + JSON.stringify("Chat " + name(i)) + ")");
      if (await p.eval("!window.__botConnected?.()")) offline++;
      early.push(await p.openChat(i, 0)); await sleep(1500);
    }
    await sleep(3000);
    for (let i = 0; i < 30; i++) { if (i === 26) continue; rows.push(await p.openChat(i, 0)); await sleep(300); }
    const c = (a) => a.map((r) => r.content);
    res.clicks = { early: median(c(early)), earlyWorst: worst(c(early)), offline, rows: median(c(rows)), rowsWorst: worst(c(rows)), heapMB: await p.eval("Math.round((performance.memory?.usedJSHeapSize || 0) / 1048576)") };
    await p.shot("clicks"); say(`${mode} clicks at once`, res.clicks); if (p.log.length) console.log("  page log:", [...new Set(p.log)].slice(0, 5).join(" | ").slice(0, 600));
    if (process.env.PERF_DEBUG) console.log(JSON.stringify({ early, rows }));
    await p.close();
  }
  // The host goes away and comes back (a release, a wake): until the page talks to it again.
  if (["restart", "all"].includes(what)) {
    const p = await new Page(join(T, "profile" + ++n), mode).open(); await p.until(LIVE); await sleep(1500);
    const back = [];
    for (let k = 0; k < RUNS; k++) {
      await p.eval(`(() => { const p = window.__perf; p.back = null; const was = performance.now(); const poll = () => { if (window.__botConnected?.()) { if (p.down) { p.back = Math.round(performance.now() - was); return; } } else p.down = true; setTimeout(poll, 20); }; p.down = false; poll(); })()`);
      await stopHost(); await sleep(1500); await startHost();
      await p.until("window.__perf.back"); back.push(await p.eval("window.__perf.back") - 1500); await sleep(2500);
    }
    // A release: the host is back at once. From its end until the panel has the chats again; and
    // from a wake on a line that died unseen (the way in goes quiet, nothing closes).
    const quick = [], wake = [];
    const since = (what) => p.eval(`(() => { const p = window.__perf, was = performance.now(), old = p.sockets; p.back = null;
      const poll = () => { if (p.sockets > old && p.restored > old) { p.back = Math.round(performance.now() - was); return; } setTimeout(poll, 10); }; poll(); ${what} })()`);
    for (let k = 0; k < RUNS; k++) {
      await sleep(11000); // a connection that worked
      await since(""); await stopHost(); await startHost();
      await p.until("window.__perf.back"); quick.push(await p.eval("window.__perf.back"));
      await sleep(3000); for (const s of boxPipes) s.pause(); // both ways: open and dead
      await since(`window.dispatchEvent(new Event("online"))`);
      await p.until("window.__perf.back", 120000); wake.push(await p.eval("window.__perf.back"));
    }
    say(`${mode} host restart`, res.restart = { reconnected: median(back), worst: worst(back), quick: median(quick), wake: median(wake) });
    await p.close();
  }
  // A prompt: the user's own bubble, the reply's first word, then a long reply at 120 words a second.
  if (["stream", "all"].includes(what)) {
    const p = await new Page(join(T, "profile" + ++n), mode).open(); await p.until(LIVE); await sleep(2500);
    const send = async (text) => {
      await p.eval(`document.getElementById("composer-input").focus()`); await p.cdp("Input.insertText", { text }); await sleep(300);
      await p.eval(`(() => { const p = window.__perf; const from = performance.now(); p.long.length = 0; p.shifts.length = 0; p.frames = []; p.sent = {}; let last = from;
        const tick = (n) => { p.frames.push(n - last); last = n; const box = document.querySelector(".chat-messages:not(.hidden)"); const m = [...box.querySelectorAll(":scope > .msg")];
          if (m.slice(-3).some((x) => x.classList.contains("msg-user") && x.textContent.includes(${JSON.stringify(text)}))) p.sent.bubble ??= Math.round(performance.now() - from);
          if (m.at(-1)?.textContent.includes("streamword")) p.sent.first ??= Math.round(performance.now() - from);
          if (m.at(-1)?.textContent.includes("streamend")) { p.sent.done = Math.round(performance.now() - from); return; } requestAnimationFrame(tick); };
        requestAnimationFrame(tick); document.getElementById("send-btn").click(); })()`);
      await p.until("window.__perf.sent.done", 120000);
      return p.eval(`(() => { const p = window.__perf, f = p.frames.slice(1); return { ...p.sent, frames: f.length, over50: f.filter((x) => x > 50).length, worstFrame: Math.round(Math.max(...f)), longTasks: p.long.reduce((s, [, d]) => s + d, 0) }; })()`);
    };
    const before = await p.work();
    const s = await send("stream 1500 words"); await p.shot("stream");
    Object.assign(s, await p.since(before), { shift: await p.eval("Math.round(window.__perf.shifts.reduce((s, x) => s + x[1], 0) * 1000)") }); await p.profileTo("stream");
    say(`${mode} send and stream`, res.stream = s);
    await p.close();
    await chatsAsTheyWere();
  }
  // From send to the first word when claude takes seconds to come up, by what came before the send.
  if (what === "start") {
    process.env.FAKE_CLAUDE_START_MS = flag("--claude-ms", "5400");
    const got = {}, typed = 4000;
    for (let k = 0; k < RUNS; k++) {
      // The chats as they were, and a host that remembers nothing of the last run.
      await stopHost(); rmSync(join(home, ".claude/projects"), { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); mkdirSync(state); writeFileSync(join(state, "key"), KEY);
      execFileSync("cp", ["-a", "--reflink=auto", join(SRC, ".claude/projects"), join(home, ".claude/projects")]); await startHost();
      const p = await new Page(join(T, "profile" + ++n), mode).open(); await p.until(LIVE); await p.until("window.__perf.t.fullList"); await sleep(1500);
      // Types for `ms`, sends, and times the reply's first word; `starting`: the chat said why it waits.
      const ask = async (key, ms) => { const text = `say word${++n}`;
        await p.eval(`document.getElementById("composer-input").focus()`); await p.cdp("Input.insertText", { text: "say " }); await sleep(ms); await p.cdp("Input.insertText", { text: text.slice(4) }); await sleep(50);
        const r = await p.eval(`new Promise((done) => { const from = performance.now(); let starting = 0; const tick = () => { const box = document.querySelector(".chat-messages:not(.hidden)");
          if (/Starting Claude/.test(box?.querySelector(".ts-word")?.textContent || "")) starting = 1;
          if (box && [...box.querySelectorAll(":scope > .msg-assistant")].some((m) => m.textContent.includes("said: ${text}"))) return done([Math.round(performance.now() - from), starting]);
          performance.now() - from > 30000 ? done([null, starting]) : requestAnimationFrame(tick); }; requestAnimationFrame(tick); document.getElementById("send-btn").click(); })`);
        (got[key] ??= []).push(r[0]); if (r[1]) got.said = 1; await p.until(`!document.getElementById("send-btn").classList.contains("busy")`); await sleep(400); };
      const claudes = () => Number(execSync(`grep -lz 'HOME=${home}$' $(grep -lz fake-claude /proc/[0-9]*/cmdline 2>/dev/null | sed s/cmdline/environ/) 2>/dev/null | wc -l`, { shell: "/bin/bash" }).toString());
      const small = Array.from({ length: 36 }, (_, i) => i).filter((i) => i !== 3 && sizeOf(i) < 5e6);
      await p.openChat(small[0]); await ask("atOnce", 0);
      await p.openChat(small[1]); await ask("typed", typed);
      await p.openChat(small[2]); await sleep(12000); await ask("stayed", 0);
      await p.eval(`document.getElementById("model-btn").click()`); await sleep(200);
      await p.eval(`[...document.querySelectorAll("#model-menu [role^=menuitem], #model-menu button")].find((b) => /Haiku/.test(b.textContent)).click()`); await sleep(1000); await ask("newModel", 0);
      await p.eval(`document.getElementById("composer-input").focus()`); await p.cdp("Input.insertText", { text: "slow" }); await sleep(100); await p.eval(`document.getElementById("send-btn").click()`);
      await p.until(`document.getElementById("send-btn").classList.contains("busy")`); await sleep(1500); await p.eval(`document.getElementById("send-btn").click()`); await sleep(1000); await ask("stopped", 0);
      await sleep(9000); await p.eval(`document.getElementById("new-chat-btn").click()`); await sleep(500); await ask("newChat", 0);
      await stopHost(); await sleep(1500); await startHost(); await p.until("window.__botConnected?.()"); await sleep(6000); await ask("restarted", 0);
      const before = claudes(); for (const i of small.slice(4, 16)) { await p.openChat(i); await sleep(500); } await sleep(7000);
      (got.clicked ??= []).push(claudes() - before); await p.close();
    }
    say(`${mode} send to first word`, res.start = Object.fromEntries(Object.entries(got).map(([k, v]) => [k, Array.isArray(v) ? median(v) : v])));
    delete process.env.FAKE_CLAUDE_START_MS;
    await stopHost(); await startHost();
  }
  // The connection itself: 12 chats live on the host, one of them long into a turn, then a reply
  // that streams to three apps (this page, another app as new as this site, one as old as can be).
  // ms from the socket's open; host and page CPU ms while the reply streams.
  if (["wire", "all"].includes(what)) {
    await stopHost(); await startHost();
    const app = (query) => new Promise((done) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hostPort}/bot?k=${KEY}${query}`), a = { ws, frames: 0, bytes: 0, send: (m) => ws.send(JSON.stringify(m)) };
      ws.binaryType = "arraybuffer";
      ws.onmessage = (e) => { a.frames++; a.bytes += e.data.length ?? e.data.byteLength; };
      ws.onopen = () => done(a);
    });
    const other = await app("&pack=gzip"), old = await app("");
    for (let i = 0; i < 12; i++) { other.send({ type: "start", id: "live-" + i, agent: "claude", cwd: work, permissionMode: "default" });
      other.send({ type: "prompt", id: "live-" + i, text: i ? "hello " + i : "long turn 150 steps" }); }
    await sleep(3000);
    const opened = [];
    let p;
    for (let k = 0; k < RUNS; k++) {
      p = await new Page(join(T, "profile" + ++n), mode).open(); await p.until(LIVE); await sleep(2500);
      opened.push(await p.eval("(({ connected, restored, live, restoredKb, bytes, frames }) => ({ restored: restored - connected, live: live - connected, restoredKb, kb: Math.round(bytes / 1024), frames }))(window.__perf.t)"));
      if (k < RUNS - 1) await p.close();
    }
    const cpu = () => { const f = readFileSync(`/proc/${host.pid}/stat`, "utf8").split(") ")[1].split(" "); return (Number(f[11]) + Number(f[12])) * 10; };
    await p.cdp("Performance.enable");
    const page = async () => (await p.cdp("Performance.getMetrics")).metrics.find((m) => m.name === "TaskDuration").value * 1000;
    const from = { host: cpu(), page: await page(), frames: await p.eval("window.__perf.t.frames"), bytes: await p.eval("window.__perf.t.bytes"), old: old.frames };
    await p.eval(`document.getElementById("composer-input").focus()`); await p.cdp("Input.insertText", { text: "stream 1500 words" }); await sleep(300);
    await p.eval(`document.getElementById("send-btn").click()`);
    await p.until(`[...document.querySelectorAll(".chat-messages:not(.hidden) > .msg")].at(-1)?.textContent.includes("streamend")`, 60000);
    const mid = (k) => median(opened.map((o) => o[k]));
    say(`${mode} connect, 12 live`, res.wire = { restored: mid("restored"), live: mid("live"), restoredKb: mid("restoredKb"), kb: mid("kb"), frames: mid("frames") });
    say(`${mode} stream to 3 apps`, res.stream3 = { hostCpu: cpu() - from.host, pageCpu: Math.round(await page() - from.page), frames: await p.eval("window.__perf.t.frames") - from.frames,
      kb: Math.round((await p.eval("window.__perf.t.bytes") - from.bytes) / 1024), oldFrames: old.frames - from.old });
    await p.close(); other.ws.close(); old.ws.close();
    await chatsAsTheyWere();
  }
  // Reads chats back as a hand does: how long the reader stands at the top and waits for the page
  // before. Then chats lower in the list than the ones kept from the start, looked at for a second
  // before the click, and clicked at once. Not part of `all`.
  if (what === "back") {
    await stopHost(); await startHost();
    const p = await new Page(join(T, "profile" + ++n), mode).open(); await p.until(LIVE); await p.until("window.__perf.t.fullList"); await sleep(9000);
    const BOX = `document.querySelector(".chat-messages:not(.hidden)")`, row = (i) => `window.__perf.row(${JSON.stringify("Chat " + name(i))})`;
    const show = async (i) => {
      for (let k = 0; k < 40 && !await p.eval(`!!${row(i)}`); k++) { await p.eval(`(() => { const l = document.querySelector(".chat-menu-list"); l.scrollTop = l.scrollHeight; })()`); await sleep(120); }
      await p.eval(`${row(i)}.scrollIntoView({ block: "center" })`);
    };
    const longs = Array.from({ length: 36 }, (_, i) => i).filter((i) => i !== 3 && sizeOf(i) > 1.5e6 && sizeOf(i) < 8e6);
    for (const [k, step] of [60, 150, 300].entries()) {
      await show(longs[k]); await p.openChat(longs[k], 0); await sleep(1500);
      await p.eval(`(() => { const b = ${BOX}, s = window.__back = { waited: 0, stops: 0, longest: 0, over50: 0, run: 0, on: true }; let last = performance.now();
        const more = () => { const m = b.querySelector(".history-more"); return !!m && !m.hidden; };
        const t = (n) => { if (!s.on) return; const d = n - last; last = n; if (d > 50) s.over50++;
          if (b.scrollTop > 1) s.run = 0; else if (more()) { if (!s.run) s.stops++; s.run += d; s.waited += d; s.longest = Math.max(s.longest, s.run); } else s.end = true;
          requestAnimationFrame(t); }; requestAnimationFrame(t); })()`);
      const at = Date.now();
      while (Date.now() - at < 9000 && !await p.eval("window.__back.end")) { await p.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: 900, y: 400, deltaX: 0, deltaY: -step }); await sleep(16); }
      say(`${mode} back, ${step} px a tick`, res["back" + step] = { ms: Date.now() - at, ...await p.eval(`(() => { const s = window.__back; s.on = false; return { waited: Math.round(s.waited), stops: s.stops, longest: Math.round(s.longest), over50: s.over50, height: ${BOX}.scrollHeight }; })()`) });
    }
    for (const [label, key, list, dwell] of [["low rows, after 1 s", "low", [45, 60, 75, 90, 105, 120], 1000], ["low rows, at once", "lowNow", [135, 150, 165, 180], 150]]) {
      const got = [];
      for (const i of list) {
        await p.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 300 }); // no row under the pointer
        await show(i); await sleep(dwell); got.push((await p.openChat(i, 0)).content); await sleep(400);
      }
      say(`${mode} ${label}`, res[key] = { content: median(got), worst: worst(got) });
    }
    await p.close();
  }
  // What the page's own work costs once chats are many and long.
  if (["draw", "all"].includes(what)) {
    await stopHost(); await startHost();
    const p = await new Page(join(T, "profile" + ++n), mode).open(); await p.until(LIVE); await p.until("window.__perf.t.fullList || document.body.classList.contains('lizard-phone')"); await sleep(1500);
    await drawing(p, mode, res);
    await p.close();
  }
}
if (flag("--json")) writeFileSync(flag("--json"), JSON.stringify(out, null, 2));
process.exit(0);

// Lizard Bot's web app (Web/pwa) as an iPhone sees it: the site as build.sh puts it together,
// served with the server's two redirects (Web/pwa/Caddyfile), in headless Chrome made to look
// like an iPhone (390 x 844, touch, the notch's safe areas), with a local lizard-bot-host that
// runs the fake claude. Lizard's API is answered in the page. Screenshots and logs go to OUT.
//
//   node Web/test/pwa.mjs [phone|signin|chat] [--out dir] [--host path] [--chrome 9333] [--origin url]
//
// --origin: the site from elsewhere (the Docker image, say) instead of this file's own server.
//
//   phone   signed in: chats, the chat list, a tool ask, settings, push's frames
//   signin  signed out: Lizard's sign-in and back, then the account's sandbox is taken over
//   chat    the Mac app's chat scenario (scenarios.mjs), on the phone
//   site    a deployed site (--origin https://…): the service worker keeps the build, no CSP errors
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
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
const WEB_PORT = 18801, HOST_PORT = 18791;
mkdirSync(OUT, { recursive: true });

// ---- the site, as the server serves it -------------------------------------------------------
const tmp = mkdtempSync(join(tmpdir(), "lizard-bot-pwa-"));
const SITE = join(tmp, "site");
execFileSync(join(ROOT, "Web/pwa/build.sh"), [SITE], { stdio: "inherit" });
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".json": "application/json", ".webmanifest": "application/manifest+json" };
const server = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/") { res.writeHead(302, { Location: "/src/panel/panel.html" }); res.end(); return; }
  if (u.pathname === "/callback") { res.writeHead(302, { Location: "/src/panel/panel.html?signin=1&" + u.searchParams }); res.end(); return; }
  const file = join(SITE, decodeURIComponent(u.pathname));
  if (!file.startsWith(SITE) || !existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "Content-Type": TYPES[extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
  res.end(readFileSync(file));
});
const ORIGIN = flag("--origin", `http://127.0.0.1:${WEB_PORT}`).replace(/\/$/, "");
if (!flag("--origin")) await new Promise((r) => server.listen(WEB_PORT, "127.0.0.1", r));

// ---- the host ---------------------------------------------------------------------------------
const home = join(tmp, "home"), state = join(tmp, "state"), work = join(tmp, "workspace");
for (const d of [home, state, join(work, "demo-app")]) mkdirSync(d, { recursive: true });
const KEY = "test-key-123";
writeFileSync(join(state, "key"), KEY);
const host = spawn(HOST_BIN, ["serve", "--port", String(HOST_PORT), "--state", state], {
  env: { ...process.env, HOME: home, LIZARD_BOT_ROOT: work, PATH: join(ROOT, "Web/test/bin") + ":" + process.env.PATH },
  stdio: ["ignore", "pipe", "pipe"],
});
let hostLog = "";
host.stdout.on("data", (d) => { hostLog += d; });
host.stderr.on("data", (d) => { hostLog += d; });
for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${HOST_PORT}/health`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }

// ---- Lizard's API, and the signed-in start ----------------------------------------------------
const { seed } = await import("./mock.mjs");
const signedIn = !["signin", "site"].includes(scenario);
const pageScript = `
(() => {
  ${signedIn ? `window.__botTestSeed = ${JSON.stringify(seed(KEY))};` : ""}
  // Opened from the Home Screen (phone, chat); signin is Safari, with the hint to install.
  ${signedIn ? `Object.defineProperty(navigator, "standalone", { get: () => true });` : ""}
  const realFetch = window.fetch.bind(window);
  const calls = window.__lizardCalls = [];
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
  window.fetch = async (url, opts) => {
    const u = new URL(String(url), location.href);
    if (u.host !== "lizard.build") return realFetch(url, opts);
    const p = u.pathname, m = (opts?.method || "GET").toUpperCase();
    calls.push(m + " " + p);
    if (p === "/oauth/token") return json({ access_token: "signed-in-token", refresh_token: "r1", expires_in: 3600 });
    if (p === "/api/auth/me") return json({ id: "u1", username: "yura-build" });
    if (p === "/api/workspaces") return json([{ id: "w1", name: "Lizard Bot", slug: "lizard-bot-w1" }, { id: "w2", name: "Other" }]);
    if (p === "/api/projects") return json([{ id: "p1", name: "Lizard Bot", slug: "lizard-bot-p1", workspaceId: "w1" }]);
    if (p === "/api/projects/p1/sandboxes") return json([{ id: "old-box", status: "paused", size: "small", createdAt: "2026-12-01" },
      { id: "test-box", status: "running", size: "big", createdAt: "2026-12-09" }]);
    if (p === "/api/sandboxes/test-box") return json({ id: "test-box", status: "running", exposedPorts: [{ port: 8790 }], accessToken: "t" });
    if (p === "/api/sandboxes/test-box/expose/8790") return json({ hostname: "test-box-8790.local", accessToken: "t" });
    if (p === "/api/sandboxes/test-box/exec") return json({ exitCode: 0, stdout: "@@HOST@@0.1.41\\n@@KEY@@${KEY}\\n" });
    if (p === "/api/sandboxes/limits") return json({ tier: "enterprise", limits: null });
    if (p === "/api/billing/subscription") return json({ plan: "enterprise", status: "active" });
    if (p === "/api/sandboxes" && m === "POST") return json({ error: "the test never makes a sandbox" }, 500);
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
  const RealWS = window.WebSocket;
  window.WebSocket = class extends RealWS {
    constructor(url, protocols) {
      const u = new URL(url);
      if (u.hostname === "test-box-8790.local") url = "ws://127.0.0.1:${HOST_PORT}" + u.pathname + u.search;
      super(url, protocols);
    }
  };
})();`;

// ---- Chrome, as an iPhone -------------------------------------------------------------------
const target = await (await fetch(`http://127.0.0.1:${CHROME}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
let seq = 0; const waiting = new Map(); const log = []; const paused = [];
const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.rej(new Error(m.error.message)) : w.res(m.result); return; }
  if (m.method === "Runtime.consoleAPICalled") log.push(`[${m.params.type}] ` + m.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
  if (m.method === "Log.entryAdded") log.push(`[${m.params.entry.source}:${m.params.entry.level}] ${m.params.entry.text}`);
  if (m.method === "Runtime.exceptionThrown") log.push("[exception] " + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  // Lizard's sign-in page: it signs the user in at once and sends them back with a code.
  if (m.method === "Fetch.requestPaused") {
    const u = new URL(m.params.request.url);
    paused.push(u.href);
    const to = new URL(u.searchParams.get("redirect_uri") || ORIGIN + "/callback");
    to.searchParams.set("code", "test-code");
    to.searchParams.set("state", u.searchParams.get("state") || "");
    cdp("Fetch.fulfillRequest", { requestId: m.params.requestId, responseCode: 302, responseHeaders: [{ name: "Location", value: to.href }] }).catch(() => {});
  }
};
await new Promise((r) => (ws.onopen = r));
await cdp("Runtime.enable"); await cdp("Page.enable"); await cdp("Log.enable");
const W = Number(flag("--width", 390)), H = Number(flag("--height", 844));
await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 3, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1", platform: "iPhone" });
await cdp("Emulation.setSafeAreaInsetsOverride", { insets: { top: 59, bottom: 34, left: 0, right: 0 } }).catch(() => log.push("[note] no safe-area override in this Chrome"));
await cdp("Fetch.enable", { patterns: [{ urlPattern: "https://lizard.build/oauth/authorize*", requestStage: "Request" }] });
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
const screenshot = async (name) => {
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
const key = async (k) => {
  const codes = { Enter: 13 };
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: codes[k] || 0, text: k === "Enter" ? "\r" : undefined });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: codes[k] || 0 });
};
const tap = async (selectorExpr) => {
  const box = await evaluate(`(() => { const e = ${selectorExpr}; if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!box) throw new Error("nothing to tap: " + selectorExpr);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x, y: box.y }] });
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(350);
};

const results = [];
let failed = false;
async function step(name, fn) {
  try { const v = await fn(); results.push({ name, ok: true, v }); console.log("PASS", name, v ?? ""); }
  catch (e) {
    failed = true; results.push({ name, ok: false, error: e.message }); console.log("FAIL", name, e.message);
    await screenshot("failed-" + name.replace(/\W+/g, "-").slice(0, 40)).catch(() => {});
  }
}
const opened = `document.getElementById("panel-startup")?.hidden && !!document.querySelector("textarea")`;

const scenarios = {
  async phone() {
    await step("opens signed in and connects", async () => {
      await waitFor(opened, 20000);
      await waitFor(`document.body.innerText.includes("workspace")`, 15000);
      await sleep(1500);
      return await screenshot("opened");
    });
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
    await step("asks before a tool and runs it when allowed", async () => {
      await type("please run it");
      await key("Enter");
      const yes = `[...document.querySelectorAll("*")].filter(e => /(^|[^0-9])1\\.\\s*Yes/.test(e.textContent.trim()) && e.children.length < 4).pop()`;
      await waitFor(yes, 20000);
      await sleep(400);
      await screenshot("asked");
      await tap(yes);
      await waitFor(`document.body.innerText.includes("hello")`, 15000);
      await sleep(800);
      return await screenshot("tool-ran");
    });
    await step("the chat list opens over the chat", async () => {
      await tap(`document.getElementById("menu-btn")`);
      await sleep(500);
      return await screenshot("chat-list");
    });
    await step("settings", async () => {
      await evaluate(`document.getElementById("settings-btn")?.click()`);
      await sleep(900);
      return await screenshot("settings");
    });
    await step("a phone gets no Mac tools", async () => {
      return await evaluate(`window.__botNative.call("browserOp", { op: "mac_shell" }).then((r) => r.error)`);
    });
  },
  async signin() {
    await step("the first screen is the cloud's sign-in", async () => {
      await waitFor(`document.getElementById("panel-startup")?.hidden`, 20000);
      await waitFor(`document.body.innerText.includes("Sign in with Lizard")`, 15000);
      await sleep(800);
      return await screenshot("signed-out");
    });
    await step("Sign in with Lizard goes to Lizard and comes back signed in", async () => {
      await tap(`[...document.querySelectorAll("button")].find((b) => b.textContent.includes("Sign in with Lizard"))`);
      await waitFor(`location.search === "" && !!window.__lizardCalls && window.__lizardCalls.includes("GET /api/projects/p1/sandboxes")`, 20000).catch(() => {});
      if (!paused.length) throw new Error("never went to Lizard's sign-in");
      const asked = new URL(paused[0]);
      if (asked.searchParams.get("redirect_uri") !== ORIGIN + "/callback") throw new Error("redirect_uri " + asked.searchParams.get("redirect_uri"));
      if (asked.searchParams.get("client_id") !== "https://lizard.build/studio/oauth/client.json") throw new Error("client_id " + asked.searchParams.get("client_id"));
      return asked.searchParams.get("redirect_uri");
    });
    await step("takes the account's running sandbox instead of making one", async () => {
      await waitFor(opened, 30000);
      await waitFor(`document.body.innerText.includes("workspace")`, 20000);
      const st = await evaluate(`new Promise((r) => chrome.storage.local.get("studioCloud", (d) => r(d.studioCloud)))`);
      const made = await evaluate(`window.__lizardCalls.filter((c) => c === "POST /api/sandboxes").length`);
      await sleep(800);
      await screenshot("signed-in");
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
    await step("no CSP errors", async () => {
      const bad = log.filter((l) => /Content Security Policy/.test(l));
      if (bad.length) throw new Error(bad.join("\n"));
      return "none";
    });
  },
  async chat() {
    const all = (await import("./scenarios.mjs")).default;
    await all.chat({ step, evaluate, waitFor, screenshot, sleep, type, key, cdp, work });
  },
};

await cdp("Page.navigate", { url: ORIGIN + "/" });
try {
  await (scenarios[scenario] || scenarios.phone)();
} finally {
  writeFileSync(join(OUT, "page.log"), log.join("\n"));
  writeFileSync(join(OUT, "dom.html"), await evaluate("document.documentElement.outerHTML").catch(() => ""));
  writeFileSync(join(OUT, "host.log"), hostLog);
  writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
  await fetch(`http://127.0.0.1:${CHROME}/json/close/${target.id}`).catch(() => {});
  host.kill(); server.close();
  console.log(`${results.filter((r) => r.ok).length}/${results.length} passed; screenshots and logs in ${OUT}`);
  process.exit(failed ? 1 : 0);
}

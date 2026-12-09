// Lizard Bot's panel on Linux, without a Mac: Lizard Studio's panel (Web/studio) with Lizard
// Bot's worker (Web/bot) in headless Chrome, talking to a local lizard-bot-host that runs the
// fake claude (Web/test/fake-claude.mjs). Lizard's API is answered here; the panel believes it
// is signed in and its sandbox runs. Screenshots and the page's log go to OUT.
//
//   node Web/test/run.mjs [scenario] [--out dir] [--host path/to/lizard-bot-host] [--chrome 9333]
//
// Scenario "studio" runs Lizard Studio's own host instead (--studio-host, default
// ../lizard-studio/src/host): the app on its owner's Studio cloud.
//
// Chrome: any Chrome with --remote-debugging-port (CI starts one; see Web/test/README.md).
import { spawn, spawnSync, execSync } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { join, extname, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const scenario = argv.find((a) => !a.startsWith("--") && !argv[argv.indexOf(a) - 1]?.startsWith("--")) || "chat";
const OUT = resolve(flag("--out", join(tmpdir(), "lizard-bot-web")));
const HOST_BIN = resolve(flag("--host", join(ROOT, "host/target/debug/lizard-bot-host")));
const CHROME = Number(flag("--chrome", 9333));
const WEB_PORT = 18800, HOST_PORT = 18790;
mkdirSync(OUT, { recursive: true });

// ---- the page's files ---------------------------------------------------------------------
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".json": "application/json" };
function fileFor(path) {
  if (path === "/src/panel/panel.html") return join(ROOT, "Web/bot/panel.html");
  if (path.startsWith("/bot/")) return join(ROOT, "Web", path);
  return join(ROOT, "Web/studio", path);
}
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const file = fileFor(path);
  if (!file.startsWith(join(ROOT, "Web")) || !existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "Content-Type": TYPES[extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(WEB_PORT, "127.0.0.1", r));

// ---- the host, with the fake claude and its own HOME and workspace -------------------------
const tmp = mkdtempSync(join(tmpdir(), "lizard-bot-test-"));
const home = join(tmp, "home"), state = join(tmp, "state"), work = join(tmp, "workspace");
for (const d of [home, state, join(work, "demo-app")]) mkdirSync(d, { recursive: true });
const KEY = "test-key-123";
writeFileSync(join(state, "key"), KEY);
const FAKES = join(ROOT, "Web/test/bin");
// Studio's host: --studio-host, a lizard-studio checkout next to this one, or the newest on npm.
function studioHost() {
  const given = flag("--studio-host", null);
  if (given) return resolve(given);
  if (existsSync(join(ROOT, "../lizard-studio/src/host/cloud-bridge.mjs"))) return join(ROOT, "../lizard-studio/src/host");
  const dir = mkdtempSync(join(tmpdir(), "studio-host-npm-"));
  execSync(`curl -fsSL "$(npm view @lizard-build/lizard-studio-host dist.tarball)" | tar xz -C ${JSON.stringify(dir)}`, { stdio: "inherit" });
  return join(dir, "package/src/host");
}
const STUDIO_HOST = scenario === "studio" ? studioHost() : null;
const studioDir = join(tmp, "studio"), studioHostDir = join(tmp, "studio-host");
let host;
if (STUDIO_HOST) {
  // Lizard Studio's bridge and host on their own folders, port and HOME (never the sandbox's
  // own Studio host), with the fake claude, and a chat made earlier in Lizard Studio on disk.
  cpSync(STUDIO_HOST, studioHostDir, { recursive: true, filter: (f) => !/(\.log|shell-env\.json|\.sock)$/.test(f) });
  writeFileSync(join(studioHostDir, "host-config.json"), JSON.stringify({ claudePath: join(FAKES, "claude") }));
  mkdirSync(join(studioDir, "state"), { recursive: true });
  writeFileSync(join(studioDir, "state", "bridge-key"), KEY);
  const project = join(home, ".claude", "projects", work.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(project, { recursive: true });
  const line = (o) => JSON.stringify({ ...o, sessionId: "s-from-studio", cwd: work, timestamp: new Date().toISOString() });
  writeFileSync(join(project, "s-from-studio.jsonl"), [
    line({ type: "user", uuid: "u1", message: { role: "user", content: "Fix the login page" } }),
    line({ type: "assistant", uuid: "a1", parentUuid: "u1", message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Fixed it in Lizard Studio." }] } }),
  ].join("\n") + "\n");
  host = spawn(process.execPath, [join(studioHostDir, "cloud-bridge.mjs")], {
    env: { ...process.env, HOME: home, LIZARD_STUDIO_BRIDGE_PORT: String(HOST_PORT), LIZARD_STUDIO_HOST_DIR: studioHostDir,
      LIZARD_STUDIO_CLOUD_DIR: studioDir, LIZARD_STUDIO_WORKSPACE: work, PATH: FAKES + ":" + process.env.PATH },
    stdio: ["ignore", "pipe", "pipe"],
  });
} else {
  host = spawn(HOST_BIN, ["serve", "--port", String(HOST_PORT), "--state", state], {
    env: { ...process.env, HOME: home, LIZARD_BOT_ROOT: work, PATH: FAKES + ":" + process.env.PATH },
    stdio: ["ignore", "pipe", "pipe"],
  });
}
let hostLog = "";
host.stdout.on("data", (d) => { hostLog += d; });
host.stderr.on("data", (d) => { hostLog += d; });
for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${HOST_PORT}/health`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }

// ---- what the app gives the page (window.__botNative), and Lizard's API --------------------
const { nativeMock, lizardMock, studioSeed, studioMock } = await import("./mock.mjs");
let pageScript = STUDIO_HOST ? nativeMock(KEY, { local: studioSeed() }) + "\n" + studioMock(HOST_PORT, KEY)
  : nativeMock(KEY, { signedOut: scenario === "signedout" }) + "\n" + lizardMock(HOST_PORT);
// --live <setup script> <key file>: the real Lizard. cloud.js signs in with the key in the file,
// sets up a sandbox in project "Lizard Bot" on a volume of its own (bot-test, so the user's
// bot-data stays free) and connects to the host the setup script installs. The script is
// CloudSetup.setupScript with __SANDBOX__ for the sandbox id (LiveCloudTests.testBestImage).
const live = flag("--live", null);
if (live) {
  const script = readFileSync(live, "utf8");
  // --key-file: an API key, or an OAuth answer ({access_token, refresh_token}) of Studio's client;
  // agent-env takes only a sign-in, so the OAuth one is the app's real case.
  const keyText = readFileSync(flag("--key-file"), "utf8").trim();
  const oauth = keyText.startsWith("{") ? JSON.parse(keyText) : null;
  const auth = oauth ? { accessToken: oauth.access_token, refreshToken: oauth.refresh_token, expiresAt: Date.now() + (oauth.expires_in || 3600) * 1000 }
    : { accessToken: keyText };
  const extra = flag("--state", null) ? JSON.parse(flag("--state")) : {};
  pageScript = `
(() => {
  const script = ${JSON.stringify(script)};
  const store = (() => { try { return JSON.parse(sessionStorage.getItem("__bot_live")); } catch (_) { return null; } })()
    || { studioCloudAuth: ${JSON.stringify(auth)}, studioCloud: { mode: "cloud", size: "small", ...${JSON.stringify(extra)} } };
  const calls = [];
  window.__botOAuthPort = 47789;
  window.__botVersion = "live";
  window.__botNative = {
    storage: { local: JSON.parse(JSON.stringify(store)), session: {} },
    calls,
    async call(op, payload) {
      calls.push([op, op === "storageSet" ? Object.keys(payload.values || {}) : payload]);
      if (op === "storageSet" && payload.area === "local") {
        for (const k of payload.removed || []) delete store[k];
        for (const [k, v] of Object.entries(payload.values || {})) if (v !== null) store[k] = v;
        sessionStorage.setItem("__bot_live", JSON.stringify(store));
      }
      if (op === "setupScript") return script.split("__SANDBOX__").join(payload.sandbox);
      if (op === "browserOp") return { ok: false, error: "No Mac in this test." };
      if (op === "chromeTabs") return [];
      return true;
    },
  };
  // config.js sets the cloud; the test keeps it off the user's volume.
  let cloud;
  Object.defineProperty(window, "__STUDIO_CLOUD__", { configurable: true,
    get: () => cloud, set: (v) => { cloud = { ...v, volume: "bot-test" }; } });
})();`;
}
// "inapp": the steps the real app runs (in-app.mjs), here in Chrome.
if (scenario === "inapp") {
  const file = join(tmp, "inapp.js");
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.execPath, [join(ROOT, "Web/test/in-app.mjs"), "--host-port", String(HOST_PORT), "--key", KEY, "--script", file, "--storage", join(tmp, "inapp-storage")]);
  pageScript = nativeMock(KEY) + "\n" + readFileSync(file, "utf8");
}

// ---- Chrome ---------------------------------------------------------------------------------
const target = await (await fetch(`http://127.0.0.1:${CHROME}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
let seq = 0; const waiting = new Map(); const log = [];
const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.rej(new Error(m.error.message)) : w.res(m.result); return; }
  if (m.method === "Runtime.consoleAPICalled") log.push(`[${m.params.type}] ` + m.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
  if (m.method === "Runtime.exceptionThrown") log.push("[exception] " + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
};
await new Promise((r) => (ws.onopen = r));
await cdp("Runtime.enable"); await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: Number(flag("--width", 1180)), height: Number(flag("--height", 780)), deviceScaleFactor: 2, mobile: false });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: pageScript });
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

const results = [];
let failed = false;
async function step(name, fn) {
  try { const v = await fn(); results.push({ name, ok: true, v }); console.log("PASS", name, v ?? ""); }
  catch (e) {
    failed = true; results.push({ name, ok: false, error: e.message }); console.log("FAIL", name, e.message);
    await screenshot("failed-" + name.replace(/\W+/g, "-").slice(0, 40)).catch(() => {});
  }
}

// The app opens the panel as Studio opens it in a tab: the chat list on the left (window-mode.js).
await cdp("Page.navigate", { url: `http://127.0.0.1:${WEB_PORT}/src/panel/panel.html?mode=tab&sourceWindowId=1` });
const scenarios = (await import("./scenarios.mjs")).default;
try {
  await (scenarios[scenario] || scenarios.chat)({ step, evaluate, waitFor, screenshot, sleep, type, key, cdp, work,
    processes: () => execSync("ps -eww -o args", { encoding: "utf8" }), readFile: (f) => readFileSync(f, "utf8"),
    studioState: () => readFileSync(join(studioDir, "state", "config.json"), "utf8") });
} finally {
  writeFileSync(join(OUT, "page.log"), log.join("\n"));
  writeFileSync(join(OUT, "host.log"), hostLog);
  writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
  await fetch(`http://127.0.0.1:${CHROME}/json/close/${target.id}`).catch(() => {});
  // Studio's bridge starts its host as a daemon of its own, and starts it again when it goes:
  // the bridge goes first.
  const gone = new Promise((r) => host.once("exit", r));
  host.kill(STUDIO_HOST ? "SIGKILL" : "SIGTERM"); server.close();
  if (STUDIO_HOST) { await gone; spawnSync("pkill", ["-f", studioHostDir + "/"]); }
  console.log(`${results.filter((r) => r.ok).length}/${results.length} passed; screenshots and logs in ${OUT}`);
  process.exit(failed ? 1 : 0);
}

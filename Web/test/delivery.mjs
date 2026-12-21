// How the site reaches the app (Web/pwa/build.sh, Caddyfile, boot.js, heal.js, sw.js), with the
// repo's own Caddyfile and two builds of the site: opening again with the server away, a new
// release taken in behind the running app, a page whose files are gone, a release half way
// through, two tabs, and errors that name the script and line. Signed out; no host needed.
//
//   node Web/test/delivery.mjs [--chrome <bin>] [--caddy <bin>]
//   Needs: node 22, chromium, caddy; esbuild for the error test.
import { spawn, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const firstOf = (...paths) => paths.find((p) => p && existsSync(p));
const CHROME = flag("--chrome") || firstOf("/usr/bin/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium-browser");
const CADDY = flag("--caddy") || firstOf("/opt/caddy/caddy", "/usr/bin/caddy", "/usr/local/bin/caddy");
if (!CHROME || !CADDY) throw new Error("delivery.mjs needs chromium and caddy");
const T = mkdtempSync(join(tmpdir(), "lizard-bot-delivery-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const children = new Set();
const run = (bin, a, o = {}) => { const c = spawn(bin, a, { stdio: "ignore", ...o }); children.add(c); return c; };
process.on("exit", () => { for (const c of children) c.kill("SIGKILL"); rmSync(T, { recursive: true, force: true }); });

// Two releases: the second changes chat.js, and with it the page.
cpSync(join(ROOT, "Web"), join(T, "src/Web"), { recursive: true });
const build = (name) => { execFileSync("bash", [join(T, "src/Web/pwa/build.sh"), join(T, name)], { stdio: ["ignore", "ignore", "inherit"] }); return readFileSync(join(T, name, "pwa/build.txt"), "utf8").trim(); };
const A = build("a");
const chat = join(T, "src/Web/studio/src/panel/chat.js");
writeFileSync(chat, Buffer.concat([readFileSync(chat), Buffer.from("\nwindow.__second = true;\n")]));
const B = build("b");
const bundle = (site, name) => join(T, site, "b", readdirSync(join(T, site, "b")).find((h) => existsSync(join(T, site, "b", h, name))), name);

const live = join(T, "live");
const serve = (name) => { rmSync(live, { force: true }); symlinkSync(join(T, name), live); };
serve("a");
const [caddyPort, sitePort, cdpPort] = await Promise.all([port(), port(), port()]);
run(CADDY, ["run", "--config", join(ROOT, "Web/pwa/Caddyfile"), "--adapter", "caddyfile"], { cwd: T, env: { ...process.env, PORT: String(caddyPort), SITE_ROOT: live, XDG_DATA_HOME: T, XDG_CONFIG_HOME: T } });
// In front of Caddy: what was asked for, and a server that is away.
let asked = [], away = false;
http.createServer((req, res) => {
  if (away) { req.socket.destroy(); return; }
  asked.push(req.url);
  const up = http.request({ host: "127.0.0.1", port: caddyPort, method: req.method, path: req.url, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on("error", () => { res.writeHead(502); res.end(); }); req.pipe(up);
}).listen(sitePort, "127.0.0.1");
const SITE = `http://127.0.0.1:${sitePort}`, PAGE = "/src/panel/panel.html";
for (let i = 0; i < 100; i++) { try { if ((await fetch(SITE + PAGE)).ok) break; } catch {} await sleep(50); }

const MAC = `window.__botMac = { version: "dev", oauthPort: 47789, storage: { local: {}, session: {} }, call: async (op) => (op === "chromeTabs" ? [] : {}) };`;
class Tab {
  static async open(target, mac, path = PAGE) {
    const t = new Tab();
    t.ws = new WebSocket(target.webSocketDebuggerUrl); t.seq = 0; t.waiting = new Map();
    t.ws.onmessage = (e) => { const m = JSON.parse(e.data), w = t.waiting.get(m.id); if (w) { t.waiting.delete(m.id); m.error ? w[1](new Error(m.error.message)) : w[0](m.result); } };
    await new Promise((r) => (t.ws.onopen = r));
    await t.cdp("Page.enable"); await t.cdp("Runtime.enable");
    if (mac) await t.cdp("Page.addScriptToEvaluateOnNewDocument", { source: MAC });
    await t.cdp("Page.navigate", { url: SITE + path });
    return t;
  }
  cdp(method, params = {}) { return new Promise((...w) => { const id = ++this.seq; this.waiting.set(id, w); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expression) { const r = await this.cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; }
  async until(expression, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await this.eval(expression)) return; } catch {} await sleep(50); } throw new Error("Timed out: " + expression + " at " + await this.eval("location.href + ' ' + document.body?.innerText.slice(0, 300)").catch(String)); }
  build() { return this.eval("document.documentElement.dataset.build"); }
}
const UP = 'document.getElementById("panel-startup")?.hidden && !!window.RKChat';
class Browser {
  constructor(name, mac) { this.profile = join(T, name); this.mac = mac; }
  async start(path) {
    this.proc = run(CHROME, ["--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--disable-background-networking", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${this.profile}`,
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "about:blank"]);
    let t; for (let i = 0; i < 200 && !t; i++) { try { t = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find((x) => x.type === "page"); } catch {} if (!t) await sleep(50); }
    return Tab.open(t, this.mac, path);
  }
  async tab() { return Tab.open(await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json(), this.mac); }
  async stop(tab) { await sleep(1000); const gone = new Promise((r) => this.proc.once("exit", r)); tab.cdp("Browser.close").catch(() => {}); await Promise.race([gone, sleep(5000)]); this.proc.kill("SIGKILL"); await sleep(200); }
}
let failed = 0;
async function step(name, fn) { try { const v = await fn(); console.log("PASS", name, v ?? ""); } catch (e) { failed++; console.log("FAIL", name, e.message); } finally { away = false; } }
const same = (got, want, what) => { if (got !== want) throw new Error(`${what}: ${got}, not ${want}`); };
const scripts = () => asked.filter((u) => u.startsWith("/b/"));

for (const mac of [true, false]) {
  const who = mac ? "Mac window: " : "browser: ", b = new Browser(mac ? "mac" : "web", mac);
  const installed = "navigator.serviceWorker.controller && caches.open('lizard-bot-files').then(c => c.keys()).then(k => k.length > 12)";
  serve("a");
  await step(who + "the first visit asks once for each file", async () => {
    asked = [];
    const t = await b.start(); await t.until(UP); await sleep(1500);
    if (!mac) await t.until(installed, 20000);
    const twice = scripts().filter((u, i, all) => all.indexOf(u) !== i);
    if (twice.length) throw new Error("asked again for " + twice);
    if (mac && asked.some((u) => /pdf|a2ui/.test(u))) throw new Error("not needed yet: " + asked);
    const n = asked.length; await b.stop(t); return n + " requests";
  });
  await step(who + "opens again with the server away", async () => {
    away = true;
    const t = await b.start(); await t.until(UP); same(await t.build(), A, "build"); await b.stop(t);
  });
  await step(who + "takes a new release in behind the running app, and only what changed", async () => {
    const t = await b.start(); await t.until(UP);
    serve("b"); asked = [];
    if (!mac) await t.eval("navigator.serviceWorker.getRegistration('/').then(r => r.update()).then(() => 1)");
    const end = Date.now() + 15000;
    while (!asked.some((u) => u.endsWith("/chat.js")) && Date.now() < end) await sleep(100);
    await sleep(1500);
    same(await t.build(), A, "the page in front of the user");
    const files = scripts().map((u) => u.replace(/^\/b\/\w+/, ""));
    if (files.some((f) => !["/chat.js", PAGE].includes(f)) || !files.includes("/chat.js")) throw new Error("fetched " + files);
    await b.stop(t); return files.join(" ");
  });
  await step(who + "the next start is the new release, with the server away", async () => {
    away = true;
    const t = await b.start(); await t.until(UP); same(await t.build(), B, "build");
    if (!await t.eval("window.__second")) throw new Error("the old chat.js ran");
    away = false; await b.stop(t);
  });
}

await step("a reload on a new release makes it the next start's too", async () => {
  serve("a");
  const b = new Browser("reload", true); let t = await b.start(); await t.until(UP);
  serve("b"); await t.eval("location.reload()"); await sleep(500); await t.until(UP); same(await t.build(), B, "after the reload");
  await sleep(6500); await b.stop(t);
  away = true; t = await b.start(); await t.until(UP); same(await t.build(), B, "the next start"); await b.stop(t);
});
await step("a page whose script is gone gets the new page by itself", async () => {
  // Release A's page with its chat.js off the server, then release B on the server: as a kept page
  // after a release, or two servers answering half way through one.
  serve("a"); const lost = bundle("a", "chat.js"); renameSync(lost, lost + ".gone");
  const b = new Browser("heal", true), t = await b.start();
  try { await sleep(1200); if (await t.eval(UP)) throw new Error("the panel opened without chat.js"); serve("b"); await t.until(UP); same(await t.build(), B, "build"); }
  finally { renameSync(lost + ".gone", lost); await b.stop(t); }
});
await step("a page that never heals says so and stops", async () => {
  serve("a"); const lost = bundle("a", "panel.css"); renameSync(lost, lost + ".gone");
  const b = new Browser("never", true), t = await b.start();
  try {
    await t.until('document.getElementById("panel-startup-message")?.textContent.includes("being updated") && !document.getElementById("panel-startup-retry").hidden', 30000);
    asked = []; await sleep(3000); if (asked.includes(PAGE)) throw new Error("still loading the page");
  } finally { renameSync(lost + ".gone", lost); await b.stop(t); }
});
await step("a tab of the old release keeps working after another took the new one", async () => {
  serve("a");
  const b = new Browser("tabs", false), one = await b.start(); await one.until(UP);
  await one.until("!!navigator.serviceWorker.controller", 20000);
  serve("b");
  await one.eval("navigator.serviceWorker.getRegistration('/').then(r => r.update()).then(() => 1)");
  await one.until("caches.open('lizard-bot-files').then(c => c.keys()).then(k => !k.some(r => r.url.includes(" + JSON.stringify(bundle("a", "chat.js").split("/").at(-2)) + ")))", 20000);
  same(await one.build(), A, "the tab in front of the user");
  // A file it loads late, under an address the server no longer has.
  if (!await one.eval("import('/b/000000000000/pwa/files.js').then(m => !!m.fileTools)")) throw new Error("no late file");
  // In the background now, it moves to the new release as well.
  const two = await b.tab(); await two.until(UP); same(await two.build(), B, "the new tab");
  await one.until(`document.documentElement.dataset.build === ${JSON.stringify(B)} && ${UP}`);
  await b.stop(one);
});
await step("the sign-in's address is not kept, and ?chat= is asked for each time", async () => {
  const kept = async (q) => (await fetch(SITE + PAGE + q)).headers.get("cache-control");
  same(await kept("?signin=1&code=x&state=y"), "no-store", "sign-in"); same(await kept("?chat=x"), "no-cache", "chat"); 
  if (!/max-age=604800/.test(await kept(""))) throw new Error("the page is not kept");
});
await step("an error names the script and its line", async () => {
  serve("a");
  const b = new Browser("errors", true), t = await b.start(); await t.until(UP);
  await t.eval("setTimeout(() => RKChat.mount(null), 0), 1");
  if (args.includes("--debug")) { await sleep(3000); console.log(await t.eval("localStorage.getItem('lizardBot.errors')")); }
  await t.until("/src\\/panel\\/chat\\.js:\\d+/.test(JSON.parse(localStorage.getItem('lizardBot.errors')).at(-1).where)", 5000);
  const last = await t.eval("JSON.parse(localStorage.getItem('lizardBot.errors')).at(-1)");
  const [, file, line] = last.where.match(/^(.+):(\d+)$/), text = readFileSync(join(T, "a", file), "latin1").split("\n")[line - 1];
  await b.stop(t); return `${last.message} at ${last.where}: ${text.trim().slice(0, 60)}`;
});
console.log(failed ? failed + " failed" : "all passed");
process.exit(failed ? 1 : 0);

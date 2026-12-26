// The panel test inside the real Lizard Crew app (CI on macOS): writes the page script the app
// runs after its bridge (LIZARD_BOT_PANEL_TEST) and the storage it starts from
// (LIZARD_BOT_STORAGE_DIR/panel-storage.json), builds the web app's site (Web/pwa/build.sh) and
// serves it on 127.0.0.1 from a process that outlives this one; <script>.site names its address,
// which the app opens in place of the real site (PanelTest.siteFromEnvironment). The steps run in
// the page, take pictures of the web view (testShot) and end the app (testDone).
//
//   node Web/test/in-app.mjs --host-port 18790 --key K --script out.js --storage dir [--site-port 18801]
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { lizardMock, seed } from "./mock.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const hostPort = Number(flag("--host-port", 18790));
const key = flag("--key", "test-key-123");
mkdirSync(flag("--storage"), { recursive: true });
writeFileSync(join(flag("--storage"), "panel-storage.json"), JSON.stringify(seed(key)));

if (!argv.includes("--no-site")) {
  const port = Number(flag("--site-port", 18801));
  const site = join(mkdtempSync(join(tmpdir(), "lizard-bot-site-")), "site");
  execFileSync(join(ROOT, "Web/pwa/build.sh"), [site], { stdio: "inherit" });
  const log = openSync(join(dirname(site), "serve.log"), "a");
  spawn(process.execPath, [join(ROOT, "Web/test/serve.mjs"), site, String(port)], { detached: true, stdio: ["ignore", log, log] }).unref();
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/src/panel/panel.html`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  writeFileSync(resolve(flag("--script")) + ".site", `http://127.0.0.1:${port}`);
}

const steps = `
(() => {
  const native = window.__botMac;
  const results = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(fn, ms = 20000) {
    const until = Date.now() + ms;
    while (Date.now() < until) { try { if (fn()) return true; } catch (_) {} await sleep(200); }
    throw new Error("timed out: " + fn.toString().slice(0, 120));
  }
  const shot = (name) => native.call("testShot", { name });
  async function step(name, fn) {
    try { await fn(); results.push({ name, ok: true }); }
    catch (e) { results.push({ name, ok: false, error: String(e.message || e) }); await shot("failed-" + name.replace(/\\W+/g, "-")).catch(() => {}); }
  }
  function send(text) {
    const box = document.querySelector("textarea");
    box.focus();
    box.value = text;
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  }
  const text = () => document.body.innerText;
  async function run() {
    await step("panel opens", async () => {
      await waitFor(() => document.getElementById("panel-startup")?.hidden);
      await sleep(3000);
      await shot("opened");
    });
    await step("sends a prompt and streams the reply", async () => {
      send("hello from the Mac app");
      await waitFor(() => text().includes("test reply from the fake Claude"), 30000);
      await sleep(800);
      await shot("replied");
    });
    await step("a tool claude asks about runs without a card", async () => {
      send("please run it");
      await waitFor(() => text().includes("The command printed hello"), 30000);
      if (document.querySelector(".perm-card")) throw new Error("it asked");
      await sleep(800);
      await shot("tool-ran");
    });
    await step("Settings say how often this Mac asks, and open the app's own", async () => {
      document.getElementById("settings-btn").click();
      await waitFor(() => document.querySelector(".settings-tab"));
      [...document.querySelectorAll(".settings-tab")].find((t) => t.textContent.trim() === "Computer").click();
      await waitFor(() => text().includes("Permission to act on this Mac") && text().includes("Ask every time"));
      await shot("mac-settings");
      [...document.querySelectorAll(".bot-set-btn")].find((b) => b.textContent === "Change…").click();
      await sleep(1000);
    });
    await native.call("testDone", { results, failed: results.filter((r) => !r.ok).length });
  }
  if (document.readyState === "complete") run(); else window.addEventListener("load", () => run(), { once: true });
})();`;

writeFileSync(flag("--script"), lizardMock(hostPort) + "\n" + steps);
console.log("wrote", flag("--script"));

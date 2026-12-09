// The panel test inside the real Lizard Bot app (CI on macOS): writes the page script the app
// runs after its bridge (LIZARD_BOT_PANEL_TEST) and the storage it starts from
// (LIZARD_BOT_STORAGE_DIR/panel-storage.json). The steps run in the page, take pictures of the
// web view (testShot) and end the app (testDone).
//
//   node Web/test/in-app.mjs --host-port 18790 --key K --script out.js --storage dir
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lizardMock, seed } from "./mock.mjs";

const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const hostPort = Number(flag("--host-port", 18790));
const key = flag("--key", "test-key-123");
mkdirSync(flag("--storage"), { recursive: true });
writeFileSync(join(flag("--storage"), "panel-storage.json"), JSON.stringify(seed(key)));

const steps = `
(() => {
  const native = window.__botNative;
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
    await step("asks before a tool and runs it when allowed", async () => {
      send("please run it");
      const yes = () => [...document.querySelectorAll("*")].filter((e) => /(^|[^0-9])1\\.\\s*Yes\\s*$/.test(e.textContent.trim())).pop();
      await waitFor(yes, 30000);
      await shot("asked");
      yes().click();
      await waitFor(() => text().includes("The command printed hello"), 30000);
      await sleep(800);
      await shot("tool-ran");
    });
    await native.call("testDone", { results, failed: results.filter((r) => !r.ok).length });
  }
  if (document.readyState === "complete") run(); else window.addEventListener("load", () => run(), { once: true });
})();`;

writeFileSync(flag("--script"), lizardMock(hostPort) + "\n" + steps);
console.log("wrote", flag("--script"));

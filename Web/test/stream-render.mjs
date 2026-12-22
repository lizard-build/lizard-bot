#!/usr/bin/env node
// A streamed reply is drawn block by block and never drawn whole again (Web/pwa/render.inc.js
// botFinishStream). This checks, in Chrome, that what is left at the end is what drawing the whole
// text at once gives, for made-up Markdown cut at random places.
//
//   node Web/test/stream-render.mjs [--runs 3000] [--site <built site>]   (Chrome on port 9333)
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const made = flag("--site") ? null : mkdtempSync(join(tmpdir(), "stream-render-"));
const site = flag("--site") || made;
if (made) execFileSync("bash", [join(WEB, "pwa/build.sh"), made], { stdio: "ignore" });
const chat = readFileSync(join(site, "src/panel/chat.js"), "utf8");
const render = readFileSync(join(site, "src/panel/render.js"), "utf8");
if (made) rmSync(made, { recursive: true, force: true });
// The functions as the site ships them.
const cut = (name) => { const m = chat.match(new RegExp(`^  function ${name}\\([\\s\\S]*?^  }$`, "m")); if (!m) throw new Error(name + " not found in chat.js"); return m[0]; };
const list = chat.match(/^  const STREAM_LIST_RE = .*$/m)[0];

const page = async (runs) => {
  const PIECES = ["some words here", "a **bold** and `code` word", "## A heading", "- one item", "- another **item**", "  nested text", "    - deeper", "1. first", "2. second", "3) third", "> a quote",
    "> - quoted item", "```js\nconst a = 1;\n\nconst b = 2;\n```", "  ```\n  inside a list\n\n  more\n  ```", "````\n```\n````", "| a | b |\n|---|---|\n| 1 | 2 |", "---", "* * *", "*italic* and ~~gone~~", "https://example.com/x",
    "[a link](https://example.com)", "<a2ui-json>{\"a\":1}</a2ui-json>", "<a2ui-json>\n{\"a\":\n\n1}\n</a2ui-json>", "```\nnever closed", "text   ", "\t- tabbed", "Setext\n===", "   ", "\\*not\\*", "-", "- ", "|x|"];
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return Math.floor(seed / 0x7fffffff * n); };
  const bad = [];
  for (let k = 0; k < runs; k++) {
    let text = "";
    for (let i = 0, n = 1 + rnd(12); i < n; i++) text += PIECES[rnd(PIECES.length)] + ["\n", "\n\n", "\n\n\n", "\n \n"][rnd(4)];
    if (rnd(2)) text = text.trimEnd();
    if (!text.trim()) continue;
    const blk = { buf: "", shown: 0, el: document.createElement("div"), body: document.createElement("div"), stable: 0, scan: 0, safe: 0, cand: -1, fenceOpen: 0, fenceInList: false, prevList: false, md: null, live: null, appended: false };
    while (blk.buf.length < text.length) {
      blk.buf = text.slice(0, blk.buf.length + 1 + rnd(9));
      blk.shown = blk.buf.length;
      renderStreamSlice({}, blk);
    }
    if (!botFinishStream(blk)) blk.el.replaceChildren(R.markdown(blk.buf));
    const want = document.createElement("div");
    want.append(R.markdown(text));
    if (blk.el.innerHTML !== want.innerHTML) bad.push({ text, got: blk.el.innerHTML, want: want.innerHTML });
  }
  return { count: bad.length, first: bad.sort((a, b) => a.text.length - b.text.length)[0] };
};
const source = `(async () => { window.RKIconHTML = () => ""; ${render}
  const R = window.RKRender, activeId = 0, STREAM_TAIL_BIG = 4000, STREAM_TAIL_MS = 90;
  const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };
  const attachAssistantRow = () => {}, atBottom = () => false, scrollToBottom = () => {};
  ${list}\n${cut("advanceStreamScan")}\n${cut("renderStreamSlice")}\n${cut("botFinishStream")}
  return (${page})(${Number(flag("--runs", 3000))}); })()`;
const target = await (await fetch("http://127.0.0.1:9333/json/new?about:blank", { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
const answer = await new Promise((r) => { ws.onmessage = (e) => r(JSON.parse(e.data)); ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: source, awaitPromise: true, returnByValue: true } })); });
await fetch("http://127.0.0.1:9333/json/close/" + target.id);
const r = answer.result?.result?.value;
if (!r) { console.error(JSON.stringify(answer).slice(0, 2000)); process.exit(1); }
if (r.count) { console.error(`${r.count} streamed replies differ from the whole text drawn at once, for example:`, r.first); process.exit(1); }
console.log("stream-render: every streamed reply ends as the whole text drawn at once");
process.exit(0);

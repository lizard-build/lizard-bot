// The worker of dictation (Web/pwa/dictation-worker.js) when its files do not come, or late. The library is
// a stand-in: a language's files are one letter, and that is the word it hears. dictation.mjs runs this.
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import vm from "node:vm";

const CODE = readFileSync(new URL("../pwa/dictation-worker.js", import.meta.url), "utf8");

// net: (name, times asked) => "ok" | "fails" | "halts" | "cut", or a promise of one. heard: the language spoken.
function worker(net, heard) {
  const memory = new WebAssembly.Memory({ initial: 64 }), asked = {}, out = [], waits = [];
  let top = 8;
  const bytes = () => new Uint8Array(memory.buffer);
  const alloc = (n) => { const p = top; top += (n + 7) & ~7; if (top > memory.buffer.byteLength) memory.grow(64); return p; };
  const text = (s) => { const b = new TextEncoder().encode(s + "\0"), p = alloc(b.length); bytes().set(b, p); return p; };
  const LANGS = ["de", "ru"], word = (m) => `{"text":"${String.fromCharCode(m)}"}`;
  const no = () => 0, read = {};
  const exports = {
    memory, tinyasr_alloc: alloc, tinyasr_dealloc: no, tinyasr_clock: no,
    tinyasr_load: (p) => bytes()[p], tinylid_load: () => 1, tinylid_set_vad: no, tinylid_num_languages: () => 2, tinylid_language: (l, i) => text(LANGS[i]),
    tinylid_predict: (l, p, n, rate, x, to) => { new Float32Array(memory.buffer, to, 2).set(LANGS.map((a) => (a === heard ? 0.95 : 0.05))); return 0; },
    tinyasr_session_new: (m) => m, tinyasr_session_free: no, tinyasr_session_set_context: no, tinyasr_session_finish: () => text("[]"),
    tinyasr_session_push: (m) => text(`[{"type":"replace","words":[${word(m)}]}]`),
    tinyasr_file_new: (m) => { read[m] = false; return m; }, tinyasr_file_set_context: no, tinyasr_file_push: no, tinyasr_file_finish: no, tinyasr_file_free: no,
    tinyasr_file_next: (m) => { if (read[m]) return 0; read[m] = true; return text(`[${word(m)}]`); },
  };
  const fetch = async (url, { signal } = {}) => {
    const name = url.split("/").pop(), how = await net(name, asked[name] = (asked[name] || 0) + 1);
    if (how === "fails") return new Response("", { status: 503 });
    const body = gzipSync(name.startsWith("en-ru") ? "R" : name.startsWith("fr-de") ? "D" : "x");
    const stream = new ReadableStream({ start(c) {
      c.enqueue(how === "ok" ? body : body.subarray(0, 5));
      if (how !== "halts") c.close();
      signal?.addEventListener("abort", () => { try { c.error(new Error("aborted")); } catch {} });
    } });
    return new Response(stream, { headers: { "content-length": String(body.length) } });
  };
  const g = { fetch, Response, Blob, AbortController, DecompressionStream, TextEncoder, TextDecoder, MessageChannel, performance, Uint8Array, Float32Array, clearTimeout, console,
    setTimeout: (f, ms) => setTimeout(f, ms / 50), // 15 s of waiting in 0.3
    WebAssembly: { CompileError: WebAssembly.CompileError, instantiate: async () => ({ instance: { exports } }) },
    onmessage: null, postMessage: (m) => { out.push(m); for (const w of [...waits]) w(); } };
  vm.runInNewContext(CODE, g);
  const until = (type) => new Promise((go, fail) => {
    const look = () => { const m = out.find((m) => m.type === type || m.type === "failed"); if (m) { clearTimeout(timer); go(m); } };
    const timer = setTimeout(() => fail(new Error(`no "${type}": ${JSON.stringify(out.slice(-4))}`)), 6000);
    waits.push(look);
    look();
  });
  return { out, asked, until, send: (m) => g.onmessage({ data: m }),
    speak(seconds) { for (let i = 0; i < seconds * 25; i++) g.onmessage({ data: { type: "sound", x: new Float32Array(640), loud: 0.1 } }); } };
}
const open = { type: "open", base: "http://x/1/", langs: ["de"], words: "" };
const same = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)}, not ${JSON.stringify(b)}`); };
const ended = ({ type, text, lang, without, net }) => ({ type, text, lang, without, net });
const wait = (ms) => new Promise((go) => setTimeout(go, ms));

export default async function speech(step) {
  await step("a language that does not load does not end the recording", async () => {
    const w = worker((name) => (name.startsWith("en-ru") ? "fails" : "ok"), "ru");
    w.send(open);
    w.speak(2);
    await w.until("kept");
    await wait(200);
    w.speak(2);
    await wait(100);
    if (w.out.some((m) => m.type === "failed" || m.type === "text")) throw new Error("the recording is over");
    w.send({ type: "end" });
    same(ended(await w.until("text")), { type: "text", text: "D", lang: "de", without: "ru", net: undefined });
  });

  await step("words go on while another language is on its way, then it takes over", async () => {
    let come;
    const w = worker((name) => (name.startsWith("en-ru") ? new Promise((go) => { come = () => go("ok"); }) : "ok"), "ru");
    w.send(open);
    await w.until("kept");
    w.speak(2);
    await wait(150);
    w.speak(1);
    await wait(150);
    const words = () => w.out.filter((m) => m.type === "words").at(-1)?.done.join();
    same([words(), !!come], ["D", true]);
    come();
    await wait(300);
    same(words(), "R");
    w.send({ type: "end" });
    same(ended(await w.until("text")), { type: "text", text: "R", lang: "ru", without: "", net: undefined });
  });

  await step("a download that halts is asked for again, then it says so", async () => {
    const w = worker((name) => (name.startsWith("fr-de") ? "halts" : "ok"), "de");
    w.send(open);
    w.speak(1);
    w.send({ type: "end" });
    const m = await w.until("text");
    same([m.type, m.net, w.asked["fr-de.tzf.gz"]], ["failed", true, 2]);
  });

  await step("a download cut short is not kept as a whole one", async () => {
    const w = worker((name, n) => (name.startsWith("fr-de") && n === 1 ? "cut" : "ok"), "de");
    w.send(open);
    w.speak(1);
    w.send({ type: "end" });
    same(ended(await w.until("text")), { type: "text", text: "D", lang: "de", without: "", net: undefined });
    same(w.asked["fr-de.tzf.gz"], 2);
  });
}

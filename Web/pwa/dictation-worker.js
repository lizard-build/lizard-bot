"use strict";
// Speech to text for dictation (dictation.inc.js), on this device: Telegram's TinyASR (Apache-2.0,
// github.com/dkaraush/tinyasr) as WebAssembly. The files come once from Lizard (crew-speech) and stay
// on the device; no sound leaves it.
//
//   in   { type: "warm", base, langs }          be ready for a recording
//        { type: "open", base, langs, words }   a recording starts; langs: likely ones, best first
//        { type: "sound", x }                   16 kHz mono, as it is heard
//        { type: "end" } | { type: "drop" }     the text, please | never mind
//   out  { type: "loading", part }              0…1 of a download the user has to wait for
//        { type: "ready", from, ms, why }       it hears; the files came from "memory", "db", "cache" or
//                                               "net" (why: they could not be kept)
//        { type: "kept", ok }                   whether the files are on the device for the next time
//        { type: "words", done, open }          the words so far; open ones may still change
//        { type: "text", text, lang, without }  the end; without: the language it seems to be, whose files did not come
//        { type: "failed", why, net }           net: the files did not come
//
// A recording is kept until its text is out: words said while the files load are not lost, and when
// the language turns out to be another one, it is heard again in that one, once its files are here.

const PACKS = {
  "en-ru-uk": ["en", "ru", "uk"], "en-es-it-pt": ["es", "it", "pt"], "fr-de": ["fr", "de"], "pl-cs-sk": ["pl", "cs", "sk"],
  "tr-az": ["tr", "az"], "nl-sv-no-da-is-af": ["nl", "sv", "no-Bokmål", "da", "is", "af"], "ja": ["ja"], "ko": ["ko"], "zh": ["zh-Hans"],
  "yue": ["yue"], "vi": ["vi"], "id-ms": ["id", "ms"], "th-lo": ["th", "lo"], "hi-mr-ur": ["hi", "mr", "ur"], "bn": ["bn"],
  "ta-te-kn-ml": ["ta", "te", "kn", "ml"], "gu-bn-pa-si-or-as": ["gu", "pa", "si", "or", "as"], "ar": ["ar"], "fa": ["fa"], "he": ["he"],
  "el": ["el"], "ro-sq": ["ro", "sq"], "hu-fi-et": ["hu", "fi", "et"], "lt-lv": ["lt", "lv"], "be": ["be"],
  "bg-sr-hr-bs-sl-mk": ["bg", "sr", "hr", "bs", "sl", "mk"], "ka-hy": ["ka", "hy"], "kk-ky": ["kk", "ky"], "uz": ["uz"], "tg": ["tg"],
  "tk": ["tk"], "tt-ba": ["tt", "ba"], "mn": ["mn"], "am": ["am"], "my": ["my"], "en-km": ["km"], "ku": ["ku-Kurmanji"],
};
const packOf = {}, codeOf = {};
for (const [pack, codes] of Object.entries(PACKS)) for (const code of codes) {
  const lang = code.split("-")[0];
  packOf[lang] = pack;
  codeOf[lang] = code;
}

// Small languages that sound like a big neighbour: said only when they are among the likely ones, or
// it is clear.
const RARE = new Set(["be", "mk", "bs", "sl", "tt", "ba", "tg", "tk", "ky", "is", "af", "lo", "or", "as", "si", "yue"]);
const RATE = 16000;
// Seconds of speech after which the language is looked at again.
const LOOKS = [1.2, 2.5, 5, 10];
// The last pass over the whole recording may take this long, in ms. Past it the live words are the text.
const SOON = 1500;
// A download that brings nothing for this long, in ms, has come to a halt.
const HALT = 15_000;

let base = "", x = null, vad = null, lid = 0, lidLangs = [];
const packs = {}; // name -> tinyasr_models pointer
let rec = null; // the recording: { langs, words, sounds, length, speech, looks, lang, session, fed, done, open, again, ends, ended }
let turn = Promise.resolve(); // one thing at a time, in the order asked
let spent = 0, took = 0; // how fast this device is: ms of work for so many seconds of live sound

// ---- the files -------------------------------------------------------------------------------
// The browser's database keeps them. Its cache would do, but Safari's loses the big one between two
// starts of the page: it is the second choice, and where a device had them before.
const KEPT = "lizard-speech-1", FROM = ["memory", "db", "cache", "net"];
let from = 0, why = "", lost = false; // where the last files came from, the farthest; one could not be kept
async function store(mode, use) {
  const db = await new Promise((go, no) => {
    const q = indexedDB.open(KEPT, 1);
    q.onupgradeneeded = () => q.result.createObjectStore("files");
    q.onsuccess = () => go(q.result);
    q.onerror = () => no(q.error);
  });
  try {
    return await new Promise((go, no) => {
      const t = db.transaction("files", mode), q = use(t.objectStore("files"));
      t.oncomplete = () => go(q.result);
      t.onabort = () => no(t.error);
    });
  } finally { db.close(); }
}
async function find(url) {
  try {
    const bytes = await store("readonly", (files) => files.get(url));
    if (bytes) { from = Math.max(from, 1); return new Response(bytes); }
  } catch {}
  try {
    const res = await (await caches.open(KEPT)).match(url);
    if (res) { from = Math.max(from, 2); return res; }
  } catch {}
  return null;
}
async function keep(url, blob) {
  try {
    const bytes = await blob.arrayBuffer();
    await store("readwrite", (files) => files.put(bytes, url));
    return;
  } catch (e) { why = "db: " + (e?.name || e); }
  try {
    const cache = await caches.open(KEPT);
    await cache.put(url, new Response(blob));
    if (!await cache.match(url)) throw "gone";
  } catch (e) { why += ", cache: " + (e?.name || e); lost = true; }
}
// The whole file from the network. One that comes to a halt is asked for once more.
async function load(url) {
  for (let n = 1; ; n++) {
    const stop = new AbortController();
    let timer = 0;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(), HALT); };
    try {
      alive();
      const res = await fetch(url, { signal: stop.signal });
      if (!res.ok) throw new Error("The speech files did not load (" + res.status + ").");
      const total = Number(res.headers.get("content-length")) || 0, parts = [];
      let got = 0;
      for (const reader = res.body.getReader(); ;) {
        const { done, value } = await reader.read();
        if (done) break;
        alive();
        parts.push(value);
        got += value.length;
        if (total > 1e7 && rec) postMessage({ type: "loading", part: got / total });
      }
      if (total && got < total) throw new Error("The speech files came in part.");
      return new Blob(parts);
    } catch (e) {
      if (n === 2) throw Object.assign(new Error(stop.signal.aborted ? "The speech files came to a halt." : String(e?.message || e)), { net: true });
    } finally { clearTimeout(timer); }
  }
}
async function file(name) {
  const url = base + name;
  let res = await find(url);
  if (!res) {
    from = 3;
    const blob = await load(url);
    res = new Response(blob);
    await keep(url, blob);
  }
  if (!name.endsWith(".gz")) return new Uint8Array(await res.arrayBuffer());
  return new Uint8Array(await new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}

// ---- the library -----------------------------------------------------------------------------
const mem = () => new Uint8Array(x.memory.buffer);
function text(p) {
  if (!p) return "";
  const m = mem();
  let end = p;
  while (m[end]) end++;
  return new TextDecoder().decode(m.subarray(p, end));
}
function put(bytes, use) {
  const p = x.tinyasr_alloc(bytes.length);
  mem().set(bytes, p);
  try { return use(p, bytes.length); } finally { x.tinyasr_dealloc(p, bytes.length); }
}
const word = (s, use) => put(new TextEncoder().encode(s + "\0"), use);
function sound(pcm, use) {
  return put(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), (p) => use(p, pcm.length));
}
// The library says why it could not in a buffer of ours.
function made(make) {
  const err = x.tinyasr_alloc(512);
  mem()[err] = 0;
  try {
    const p = make(err, 512);
    if (!p) throw new Error(text(err) || "Speech recognition did not start.");
    return p;
  } finally { x.tinyasr_dealloc(err, 512); }
}

async function start() {
  if (x) return;
  const env = { env: { now: () => performance.now() / 1000 } };
  const voice = file("silero_vad.onnx.gz");
  // Relaxed SIMD where the browser has it: the same words, sooner.
  let made = null;
  try { made = await WebAssembly.instantiate(await file("tinyasr-relaxed.wasm"), env); } catch (e) {
    if (!(e instanceof WebAssembly.CompileError)) throw e;
    made = await WebAssembly.instantiate(await file("tinyasr.wasm"), env);
  }
  vad = await voice;
  x = made.instance.exports;
}
const coming = {}; // name -> the promise of a pack on its way
async function pack(lang) {
  const name = packOf[lang];
  if (packs[name]) return packs[name];
  return coming[name] ||= (async () => {
    try {
      const bytes = await file(name + ".tzf.gz");
      return packs[name] = put(bytes, (p, n) => put(vad, (v, vn) => made((err, en) => x.tinyasr_load(p, n, v, vn, err, en))));
    } finally { delete coming[name]; }
  })();
}
async function languages() {
  if (lid) return;
  const bytes = await file("tinylid.bin.gz");
  lid = put(bytes, (p, n) => x.tinylid_load(p, n));
  if (!lid) throw new Error("no language model");
  put(vad, (p, n) => x.tinylid_set_vad(lid, p, n));
  for (let i = 0; i < x.tinylid_num_languages(lid); i++) lidLangs.push(text(x.tinylid_language(lid, i)));
}

// ---- a recording -----------------------------------------------------------------------------
function whole(r) {
  const all = new Float32Array(r.length);
  let at = 0;
  for (const s of r.sounds) { all.set(s, at); at += s.length; }
  return all;
}
function context(set, p, words) {
  if (words) word(words, (w) => set(p, w, 0, 0, 0));
}
function session(r) {
  if (r.session) x.tinyasr_session_free(r.session);
  r.done = [];
  r.open = [];
  const m = packs[packOf[r.lang]];
  // The lighter way (half the work, for phones): the pass over the whole recording makes up for it.
  r.session = word(codeOf[r.lang], (l) => made((err, n) => x.tinyasr_session_new(m, l, x.tinyasr_clock(), 1, 1, err, n)));
  context(x.tinyasr_session_set_context, r.session, r.words);
}
function heard(r, events) {
  for (const e of JSON.parse(events || "[]")) {
    if (e.type === "commit") { r.done.push(...e.words); r.open = []; }
    if (e.type === "replace") { r.done = e.words; r.open = []; }
    if (e.type === "partial") r.open = [...e.open, ...e.tail];
  }
}
function say(r) {
  if (r !== rec || r.ended) return;
  const words = (list) => list.map((w) => w.text);
  postMessage({ type: "words", done: words(r.done), open: words(r.open) });
}
function push(r, s) {
  const from = performance.now();
  heard(r, text(sound(s, (p, n) => x.tinyasr_session_push(r.session, p, n))));
  spent += performance.now() - from;
  took += s.length / RATE;
}

// Which language it is, by what was said: the likely ones count for more, the rare ones for less. null: can't tell, or the same.
function look(r) {
  if (!lid || !r.length) return null;
  const all = whole(r), n = lidLangs.length, out = x.tinyasr_alloc(n * 4);
  let probs = null;
  try {
    // The first seconds say enough.
    if (sound(all.subarray(0, 8 * RATE), (p, len) => x.tinylid_predict(lid, p, len, RATE, 0, out)) !== 0) return null;
    probs = new Float32Array(x.memory.buffer, out, n).slice();
  } finally { x.tinyasr_dealloc(out, n * 4); }
  let sum = 0, best = null, top = 0;
  lidLangs.forEach((lang, i) => {
    if (!packOf[lang]) return;
    const p = probs[i] * (r.langs.includes(lang) ? 4 : RARE.has(lang) ? 0.3 : 1);
    sum += p;
    if (p > top) { top = p; best = lang; }
  });
  return best !== r.lang && top / sum > 0.6 ? best : null;
}
async function change(r, lang) {
  if (r !== rec || r.ends) return;
  r.want = null;
  r.lang = lang;
  session(r);
  // Heard again from the start, by the loop in feed. The old words stay in sight until it is through.
  r.fed = 0;
  r.again = true;
  await feed(r);
}

// Lets the messages that came meanwhile in: more sound, or the end.
const pipe = new MessageChannel();
const breathe = () => new Promise((go) => { pipe.port1.onmessage = go; pipe.port2.postMessage(0); });
async function feed(r) {
  if (r !== rec || !r.session) return;
  for (let since = performance.now(); r.fed < r.sounds.length;) {
    // On a slow device this may be seconds behind: at the end the last pass hears it all anyway.
    if (r.ends) return;
    push(r, r.sounds[r.fed++]);
    if (performance.now() - since < 80) continue;
    if (!r.again) say(r);
    await breathe();
    if (r !== rec) return;
    since = performance.now();
  }
  r.again = false;
  if (r.looks < LOOKS.length && r.speech >= LOOKS[r.looks]) {
    while (r.looks < LOOKS.length && r.speech >= LOOKS[r.looks]) r.looks++;
    const lang = look(r);
    if (lang && packs[packOf[lang]]) await change(r, lang);
    // Its files are not here yet: meanwhile it goes on in the old one, and for good when they do not come.
    else if (lang) {
      r.want = lang;
      pack(lang).then(() => next(r, async () => { if (r.want === lang) await change(r, lang); }), () => { if (r.want === lang) r.want = null; });
    }
  }
  say(r);
}
async function finish(r) {
  if (r !== rec) return;
  const was = r.lang, lang = r.looks < 3 || r.want ? look(r) : null;
  let without = "";
  if (lang) try { await pack(lang); r.lang = lang; } catch { without = lang; } // the words of the old one are better than none
  if (r !== rec) return;
  let out;
  // The whole recording once more, with what came after each word in mind: fewer mistakes. It takes a
  // third of what the live words take. Where that is long to wait, the live words do, once the rest is heard.
  const live = took ? spent / took * r.length / RATE : 0, again = live / 3, rest = live * (1 - r.fed / r.sounds.length);
  if (r.lang !== was || again < SOON || again < rest) {
    const f = word(codeOf[r.lang], (l) => made((err, n) => x.tinyasr_file_new(packs[packOf[r.lang]], l, 1, err, n)));
    context(x.tinyasr_file_set_context, f, r.words);
    sound(whole(r), (p, n) => x.tinyasr_file_push(f, p, n));
    x.tinyasr_file_finish(f);
    out = [];
    for (let p; (p = x.tinyasr_file_next(f));) out.push(...JSON.parse(text(p)));
    x.tinyasr_file_free(f);
  } else {
    while (r.fed < r.sounds.length) push(r, r.sounds[r.fed++]);
    heard(r, text(x.tinyasr_session_finish(r.session)));
    out = [...r.done, ...r.open];
  }
  over(r);
  postMessage({ type: "text", text: out.map((w) => w.text).join(" "), lang: r.lang, without });
}
function over(r) {
  r.ended = true;
  if (r.session) x.tinyasr_session_free(r.session);
  r.session = 0;
  if (rec === r) rec = null;
}

// Nothing here may end the queue: what fails is told, and the next recording starts anew.
function next(r, work) {
  turn = turn.then(work).catch((e) => {
    if (rec !== r) return;
    try { over(r); } catch { rec = null; }
    postMessage({ type: "failed", why: String(e?.message || e), net: !!e?.net });
  });
}
const likely = (langs) => [...new Set(langs.map((l) => l.toLowerCase().split("-")[0]))].filter((l) => packOf[l]);
onmessage = ({ data: m }) => {
  if (m.type === "warm") {
    base = m.base;
    next(rec, async () => {
      await start();
      await pack(likely(m.langs)[0] || "en");
      await languages().catch(() => {});
      postMessage({ type: "kept", ok: !lost });
    });
  } else if (m.type === "open") {
    base = m.base;
    const langs = likely(m.langs), asked = performance.now();
    const r = rec = { langs, words: m.words, sounds: [], length: 0, speech: 0, looks: 0, lang: langs[0] || "en", session: 0, fed: 0, done: [], open: [] };
    next(r, async () => {
      from = 0;
      why = "";
      await start();
      await pack(r.lang);
      postMessage({ type: "ready", from: FROM[from], ms: Math.round(performance.now() - asked), why });
      if (r !== rec) return;
      session(r);
      await feed(r);
      // Without it the language is the last one used: no reason to stop.
      await languages().catch(() => {});
      postMessage({ type: "kept", ok: !lost });
    });
  } else if (m.type === "sound" && rec) {
    const r = rec;
    r.sounds.push(m.x);
    r.length += m.x.length;
    if (m.loud > 0.008) r.speech += m.x.length / RATE;
    // One feed takes all that waits.
    if (!r.waits) { r.waits = true; next(r, async () => { await breathe(); r.waits = false; await feed(r); }); }
  } else if (m.type === "end" && rec) {
    const r = rec;
    r.ends = true;
    next(r, () => finish(r));
  } else if (m.type === "drop" && rec) {
    const r = rec;
    rec = null;
    next(null, () => over(r));
  }
};

// Dictation as the user meets it: the microphone beside the send button, words in the box while they
// are said, an agent that puts them in order after stop, and ↶. pwa.mjs runs this alone as "dictation"
// (a phone with --width 390). The sound and the speech recognition are stand-ins; the host is the
// real one with the fake claude, which answers a tidy prompt with TIDY below (fake-claude.mjs).
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

import speech from "./dictation-worker.mjs";

export default async function dictation({ step, evaluate, waitFor, screenshot, sleep, type, cdp, front, desk, state, home }) {
  await speech(step);
  const SAID = "So um deploy it. No, wait, tell Mike first.", TIDY = "First tell Mike, then deploy it.";
  const input = `document.getElementById("composer-input")`, mic = `document.getElementById("mic-btn")`;
  const value = () => evaluate(`${input}.value`);
  const messages = `document.querySelector(".chat-messages:not(.hidden)")`;
  const press = async (expr) => {
    const at = await evaluate(`(() => { const e = ${expr}; if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    if (!at) throw new Error("nothing to press: " + expr);
    await front();
    if (desk) for (const t of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type: t, x: at.x, y: at.y, button: "left", clickCount: 1 });
    else { await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] }); await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
  };
  const hears = (done, open) => evaluate(`__speech.onmessage({ data: { type: "words", done: ${JSON.stringify(done)}, open: ${JSON.stringify(open)} } })`);
  const starts = async () => { await evaluate(`__speech && (__speech.got = [])`); await press(mic); await waitFor(`${mic}.classList.contains("on") && __speech?.got.includes("sound")`, 5000); };
  const is = async (want) => { const v = await value(); if (v !== want) throw new Error(`the box has ${JSON.stringify(v)}, not ${JSON.stringify(want)}`); };
  const log = () => readFileSync(join(state, "claude.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

  await evaluate(`(() => {
    window.__speech = null;
    const Real = window.Worker;
    window.Worker = class { constructor(url, o) {
      if (!String(url).includes("dictation-worker")) return new Real(url, o);
      this.got = []; window.__speech = this;
    }
    postMessage(m) { this.got.push(m.type); if (m.type === "end" && !window.__hangs) setTimeout(() => this.onmessage({ data: { type: "text", text: window.__said ?? ${JSON.stringify(SAID)}, lang: "en" } }), window.__late || 150); }
    terminate() { window.__ended = this; } };
    window.__locks = [];
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { request: async () => { const l = { on: true, async release() { this.on = false; } }; __locks.push(l); return l; } } });
    window.__mic = "yes";
    // As iOS does after a while off screen: the audio of so many starts does not run, and resume() never answers.
    const Audio = window.AudioContext;
    window.__held = 0;
    window.AudioContext = class extends Audio {
      constructor(o) { super(o); window.__audio = this; this.held = window.__held > 0 && window.__held-- > 0; if (this.held) super.suspend(); }
      resume() { return this.held ? new Promise(() => {}) : super.resume(); }
    };
    navigator.mediaDevices.getUserMedia = async () => {
      if (window.__mic === "no") throw new DOMException("no", "NotAllowedError");
      if (window.__takes) await new Promise((go) => setTimeout(go, window.__takes));
      const a = new Audio(), o = a.createOscillator(), to = a.createMediaStreamDestination();
      o.connect(to); o.start();
      return window.__stream = to.stream;
    };
  })()`);

  await step("who has dictated once finds it ready", async () => {
    await evaluate(`localStorage.setItem("lizardBot.speechHere", "1"); document.dispatchEvent(new Event("visibilitychange"))`);
    await waitFor(`__speech?.got.join() === "warm"`, 4000);
  });

  await step("the microphone is left of the send button", async () => {
    const r = await evaluate(`(() => { const m = ${mic}.getBoundingClientRect(), s = document.getElementById("send-btn").getBoundingClientRect(), at = document.elementFromPoint(m.x + m.width / 2, m.y + m.height / 2);
      return { gap: s.left - m.right, level: Math.abs(m.y + m.height / 2 - s.y - s.height / 2), wide: m.width, hit: !!at?.closest("#mic-btn"), name: ${mic}.getAttribute("aria-label") }; })()`);
    if (r.gap < 0 || r.gap > 14 || r.level > 2 || r.wide < (desk ? 24 : 36) || !r.hit || r.name !== "Dictate") throw new Error(JSON.stringify(r));
    return JSON.stringify(r);
  });

  await step("words stand in the box as they are said", async () => {
    await evaluate(`${input}.focus()`);
    await type("Hi.");
    await starts();
    await evaluate(`__speech.onmessage({ data: { type: "loading", part: 0.4 } })`);
    const hint = await evaluate(`${input}.placeholder`);
    if (hint !== "Listening…") throw new Error("the box says " + hint);
    await hears(["So", "um"], ["deploy"]);
    await is("Hi. So um deploy");
    const seen = await evaluate(`(() => { const p = document.querySelector(".dict-page"); return { text: p.textContent, open: [...p.querySelectorAll(".dict-word.open")].map((e) => e.textContent), light: document.querySelectorAll(".dict-haze, .dict-glow").length, stop: ${mic}.getAttribute("aria-label") }; })()`);
    if (seen.text !== "Hi. So um deploy" || seen.open.join() !== "deploy" || seen.light !== 2 || seen.stop !== "Stop") throw new Error(JSON.stringify(seen));
    // A word that stays is not drawn anew.
    await evaluate(`window.__so = document.querySelector(".dict-word")`);
    await hears(["So", "um", "deploy", "it."], ["No,"]);
    if (!await evaluate(`window.__so === document.querySelector(".dict-word")`)) throw new Error("the first word was drawn again");
    // The words lie exactly over the box's own.
    const off = await evaluate(`(() => { const w = [...document.querySelectorAll(".dict-word")].pop().getBoundingClientRect(), b = ${input}.getBoundingClientRect(); return w.top < b.top - 1 || w.bottom > b.bottom + 1; })()`);
    if (off) throw new Error("the words are not over the box");
    await sleep(500);
    await screenshot("dictation-on");
  });

  await step("an agent puts them in order after stop", async () => {
    await press(mic);
    await waitFor(`${input}.value === ${JSON.stringify("Hi. " + SAID)}`, 3000);
    await waitFor(`${input}.value === ${JSON.stringify("Hi. " + TIDY)}`, 8000);
    await waitFor(`!!document.querySelector(".dict-back")`, 2000);
    await sleep(600);
    const over = await evaluate(`(() => { const r = document.querySelector(".dict-back").getBoundingClientRect(); return [...document.querySelectorAll("button")].filter((e) => !e.matches(".dict-back") && e.checkVisibility({ visibilityProperty: true, opacityProperty: true })).filter((e) => { const b = e.getBoundingClientRect(); return b.width && b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top; }).map((e) => e.id || e.className); })()`);
    if (over.length) throw new Error("↶ lies on " + over.join());
    await sleep(300);
    await screenshot("dictation-tidy");
    await waitFor(`!document.querySelector(".dict-layer, .dict-haze, .dict-glow")`, 4000);
    if (await evaluate(`__stream.getTracks().some((t) => t.readyState === "live")`)) throw new Error("the microphone is still on");
    if (log().filter((l) => l.tidy).length !== 1) throw new Error("claude was asked more than once");
    const all = log(), asked = all.findIndex((l) => l.tidy), up = all.find((l) => l.start && l.pid === all[asked]?.pid);
    if (!up || up.model !== "claude-sonnet-5-6" && up.model !== "sonnet" || up.effort !== "low") throw new Error("not the light claude: " + JSON.stringify(up));
    if (all[asked].at - up.at < 300) throw new Error("claude was not up before the words");
    if (!all[asked].tidy.includes("<dictated>\n" + SAID)) throw new Error("claude was asked " + all[asked].tidy);
    const kept = join(home, ".claude/projects");
    if (existsSync(kept) && readdirSync(kept, { recursive: true }).some((f) => /tidy.*jsonl$/.test(f))) throw new Error("the words are kept as a session");
    return `${up.model}, up ${all[asked].at - up.at} ms before the words`;
  });

  await step("↶ brings back what was said", async () => {
    await press(`document.querySelector(".dict-back")`);
    await waitFor(`${input}.value === ${JSON.stringify("Hi. " + SAID)} && !document.querySelector(".dict-back:not(.going)")`, 2000);
    await waitFor(`!document.querySelector(".dict-layer")`, 3000);
  });

  await step("Escape leaves the draft as it was", async () => {
    await evaluate(`${input}.value = "Draft"; ${input}.dispatchEvent(new Event("input", { bubbles: true })); ${input}.focus(); ${input}.setSelectionRange(5, 5)`);
    await starts();
    await hears(["never", "mind"], []);
    await is("Draft never mind");
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await is("Draft");
    if (await evaluate(`${mic}.classList.contains("on") || !!document.querySelector(".dict-layer")`)) throw new Error("it still listens");
  });

  await step("what the user types meanwhile stays, and ends it", async () => {
    await starts();
    await hears(["one", "two"], []);
    await type("!");
    await waitFor(`!${mic}.classList.contains("on") && !document.querySelector(".dict-layer")`, 2000);
    await is("Draft one two!");
  });

  await step("stopped before the microphone is up, it says nothing", async () => {
    await press(mic);
    await press(mic);
    await waitFor(`${mic}.getAttribute("aria-label") === "Dictate" && !document.querySelector(".dict-layer")`, 8000);
    if (await evaluate(`document.body.innerText.includes("did not start")`)) throw new Error("it says the microphone did not start");
    await evaluate(`${input}.value = "Draft one two!"; ${input}.dispatchEvent(new Event("input", { bubbles: true }))`);
  });

  await step("audio that does not start is started again", async () => {
    await evaluate(`window.__held = 1`);
    await starts();
    await hears(["three"], []);
    await is("Draft one two! three");
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await is("Draft one two!");
  });

  await step("audio that never starts: there is a word about it, and the next time works", async () => {
    await evaluate(`window.__held = 3`);
    await press(mic);
    await waitFor(`${mic}.classList.contains("on")`, 2000);
    await hears([], []);
    if (await evaluate(`${input}.placeholder.includes("Listening")`)) throw new Error("it says it listens, and hears nothing");
    await waitFor(`document.body.innerText.includes("No sound from the microphone")`, 9000);
    await waitFor(`!${mic}.classList.contains("on") && !document.querySelector(".dict-layer")`, 2000);
    await is("Draft one two!");
    await starts();
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  });

  await step("audio that came to a stop does not keep the last words", async () => {
    await starts();
    await evaluate(`(__audio.held = true, Object.getPrototypeOf(AudioContext.prototype).suspend.call(__audio))`);
    await press(mic);
    await waitFor(`${input}.value.includes(${JSON.stringify(TIDY)})`, 9000);
    await waitFor(`!document.querySelector(".dict-layer")`, 4000);
    await evaluate(`${input}.value = "Draft one two!"; ${input}.dispatchEvent(new Event("input", { bubbles: true }))`);
  });

  const lit = `document.querySelector(".composer-box").classList.contains("dict-lit")`, escape = () => cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  const empty = async (text = "") => { await waitFor(`!document.querySelector(".dict-layer")`, 4000); await evaluate(`${input}.value = ${JSON.stringify(text)}; ${input}.dispatchEvent(new Event("input", { bubbles: true }))`); };

  await step("the light comes with the sound, not before", async () => {
    await evaluate(`window.__takes = 900`);
    await press(mic);
    await waitFor(`${mic}.classList.contains("on")`, 1000);
    await sleep(300);
    if (await evaluate(lit)) throw new Error("the light is on, and nothing is heard yet");
    await waitFor(lit, 4000);
    await evaluate(`window.__takes = 0`);
    await escape();
  });

  await step("the screen stays on while it listens, and no longer", async () => {
    await evaluate(`window.__locks = []`);
    await starts();
    if (await evaluate(`__locks.length !== 1 || !__locks[0].on`)) throw new Error("the screen may lock");
    await press(mic);
    await waitFor(`!__locks[0].on`, 1000);
    await waitFor(`${input}.value.includes(${JSON.stringify(TIDY)})`, 9000);
    await empty("Draft one two!");
  });

  await step("sound that is lost comes back, and the words stay", async () => {
    await starts();
    await hears(["before"], []);
    await evaluate(`window.__first = __audio; __speech.got = []; (__audio.held = true, Object.getPrototypeOf(AudioContext.prototype).suspend.call(__audio))`);
    await waitFor(`__audio !== __first && __speech.got.includes("sound") && ${lit}`, 9000);
    await is("Draft one two! before");
    if (!await evaluate(`${mic}.classList.contains("on")`)) throw new Error("it stopped");
    await escape();
  });

  await step("sound that does not come back: the words stay, and there is a word about it", async () => {
    await starts();
    await hears(["before"], []);
    await evaluate(`window.__held = 9; (__audio.held = true, Object.getPrototypeOf(AudioContext.prototype).suspend.call(__audio))`);
    // The box has words in it, so what it would say when empty stands over it.
    await waitFor(`document.querySelector(".dict-note:not([hidden])")?.textContent === "One moment…"`, 5000);
    await screenshot("dictation-note");
    await waitFor(`document.body.innerText.includes("The microphone stopped.")`, 12000);
    await waitFor(`${input}.value.includes(${JSON.stringify(TIDY)}) && !document.querySelector(".dict-note")`, 9000);
    await evaluate(`window.__held = 0`);
    await empty("Draft one two!");
  });

  await step("last words that never come do not hold the microphone", async () => {
    await evaluate(`window.__hangs = true`);
    await starts();
    await hears(["three"], []);
    await press(mic);
    await waitFor(`${mic}.getAttribute("aria-label") === "Dictate"`, 1000);
    await waitFor(`${mic}.getAttribute("aria-label") === "Stop waiting" && ${mic}.classList.contains("on")`, 4000);
    await press(mic);
    await waitFor(`!document.querySelector(".dict-layer, .dict-note") && ${mic}.getAttribute("aria-label") === "Dictate" && window.__ended === __speech`, 1000);
    await is("Draft one two! three");
    await evaluate(`window.__hangs = false`);
    await starts();
    await escape();
    await empty("Draft one two!");
  });

  await step("a model still on its way says so over a draft", async () => {
    await evaluate(`window.__hangs = true`);
    await starts();
    await press(mic);
    await evaluate(`__speech.onmessage({ data: { type: "loading", part: 0.42 } })`);
    await waitFor(`document.querySelector(".dict-note:not([hidden])")?.textContent === "Almost ready, 42%"`, 1000);
    await evaluate(`window.__hangs = false; __speech.onmessage({ data: { type: "failed", why: "halt", net: true } })`);
    await waitFor(`document.body.innerText.includes("The speech model did not load.") && !document.querySelector(".dict-note")`, 2000);
    await is("Draft one two!");
  });

  await step("when no words were heard it says so", async () => {
    await evaluate(`window.__said = ""`);
    await starts();
    await sleep(2600);
    await press(mic);
    await waitFor(`document.body.innerText.includes("No words heard.")`, 3000);
    await evaluate(`window.__said = undefined`);
    await empty("Draft one two!");
  });

  if (!desk) await step("off screen the recording ends, and its words are in the box", async () => {
    await starts();
    await hears(["three"], []);
    await evaluate(`Object.defineProperty(document, "hidden", { get: () => true, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); delete document.hidden`);
    await waitFor(`!${mic}.classList.contains("on") && __speech.got.includes("end")`, 2000);
    await waitFor(`${input}.value.includes(${JSON.stringify(TIDY)})`, 9000);
    await empty("Draft one two!");
  });

  await step("a long text gets the time it needs", async () => {
    await evaluate(`window.__said = ${JSON.stringify("This one is said very slowly. " + "It goes on and on. ".repeat(40))}`);
    await starts();
    await press(mic);
    await waitFor(`${input}.value.includes("It goes on")`, 3000);
    await sleep(6500);
    await waitFor(`${input}.value === "Draft one two! ${TIDY}"`, 4000);
    await evaluate(`window.__said = undefined`);
    await empty("Draft one two!");
  });

  await step("without the user's yes there is a word about it", async () => {
    await evaluate(`window.__mic = "no"`);
    await press(mic);
    await waitFor(`document.body.innerText.includes("may not use the microphone")`, 3000);
    await is("Draft one two!");
    await evaluate(`window.__mic = "yes"`);
  });

  const send = `document.getElementById("send-btn")`, waits = `${send}.classList.contains("dict-waits")`;
  const clean = async () => {
    await is("");
    if (await evaluate(`${waits} || !!document.querySelector(".dict-layer, .dict-back")`)) throw new Error("the box still has words over it");
  };
  const says = async (text) => {
    await evaluate(`window.__said = ${JSON.stringify(text)}; ${input}.value = ""; ${input}.dispatchEvent(new Event("input", { bubbles: true }))`);
    await starts();
    await hears(["So", "um"], []);
  };
  await step("sent while it listens, the message waits for the agent", async () => {
    await says("So um deploy it slowly.");
    await press(send);
    await waitFor(waits, 2000);
    await waitFor(`${messages}?.innerText.includes(${JSON.stringify(TIDY)})`, 8000);
    if (await evaluate(`${messages}.innerText.includes("So um")`)) throw new Error("it went as it was said");
    await clean();
  });

  await step("sent once more, it goes as it was said", async () => {
    await waitFor(`!${send}.classList.contains("busy")`, 8000);
    await says("One slowly said.");
    await press(send);
    await waitFor(`${waits} && ${input}.value === "One slowly said."`, 2000);
    await sleep(200);
    await press(send);
    await waitFor(`${messages}?.innerText.includes("One slowly said.")`, 2000);
    await clean();
    // The last words are not even out yet.
    await waitFor(`!${send}.classList.contains("busy")`, 8000);
    await evaluate(`window.__late = 3000`);
    await says("Late.");
    await hears(["Not", "all"], ["of"]);
    await press(send);
    await waitFor(waits, 1000);
    await sleep(200);
    await press(send);
    await waitFor(`${messages}?.innerText.includes("Not all of")`, 2000);
    await clean();
    await evaluate(`window.__late = 0`);
  });

  await step("it goes too when the user goes elsewhere", async () => {
    await waitFor(`!${send}.classList.contains("busy")`, 8000);
    await says("Two slowly said.");
    await press(send);
    await waitFor(`${waits} && ${input}.value === "Two slowly said."`, 2000);
    await evaluate(`window.__was = ${messages}`);
    if (desk) await evaluate(`document.querySelector(".desk-nav [data-desk=desk-new], #new-chat-btn").click()`);
    else await evaluate(`Object.defineProperty(document, "hidden", { get: () => true, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); delete document.hidden`);
    await waitFor(`__was.textContent.includes("Two slowly said.")`, 2000);
    await clean();
  });
}

// Incognito chats as the user meets them (Web/pwa/incognito.inc.js), on a phone and a computer:
// pwa.mjs runs this at the end of "phone" and "desktop", and alone as "incognito".
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The files under a folder that hold these words.
const holding = (dir, words) => !existsSync(dir) ? [] : readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = join(dir, e.name);
  return e.isDirectory() ? holding(p, words) : e.isFile() && readFileSync(p, "latin1").includes(words) ? [p] : [];
});

export default async function incognito({ step, evaluate, waitFor, screenshot, sleep, type, cdp, front, state, home, desk, mac, reload }) {
  const WORDS = "zebramark";
  const cls = (name) => `document.body.classList.contains("${name}")`;
  const input = `document.getElementById("composer-input")`;
  const row = `document.querySelector(".chat-menu-item.bot-inc")`;
  const titles = `[...document.querySelectorAll("#chat-menu-list .chat-menu-row-title")].map((e) => e.textContent.trim())`;
  const shown = (sel) => `[...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => e.getClientRects().length && getComputedStyle(e).visibility !== "hidden")`;
  const click = async (expr) => {
    const at = await evaluate(`(() => { const e = ${expr}; if (!e) return null; const r = e.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const top = document.elementFromPoint(x, y); return { x, y, hit: !!top && (e.contains(top) || top.contains(e)), top: top?.className || top?.tagName }; })()`);
    if (!at) throw new Error("nothing to press: " + expr);
    if (!at.hit) throw new Error(`${expr} is covered by ${at.top}`);
    await front();
    if (desk) for (const t of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type: t, x: at.x, y: at.y, button: "left", clickCount: 1 });
    else { await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] }); await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
    await sleep(350);
  };
  const send = async (text, reply = "You said: " + text) => {
    await evaluate(`${input}.focus()`);
    await type(text);
    await evaluate(`document.getElementById("send-btn").click()`);
    if (reply) await waitFor(`document.querySelector(".chat-messages:not(.hidden)")?.innerText.includes(${JSON.stringify(reply)}) && !document.getElementById("send-btn").classList.contains("busy")`, 20000);
  };
  const newChat = async () => { await evaluate(`document.getElementById("new-chat-btn").click()`); await sleep(500); };
  // The phone's list slides: its class goes when it has arrived, also after a tap on a row.
  const list = async (open) => {
    if (desk) return;
    const is = `document.body.classList.contains("chat-menu-open") === ${open}`;
    for (let i = 0; i < 3 && !await evaluate(is); i++) {
      await sleep(500);
      if (!await evaluate(is)) await evaluate(`document.getElementById("menu-btn").click()`);
      await sleep(600);
    }
    await waitFor(is, 3000);
  };
  const draft = (text) => evaluate(`(() => { const i = ${input}; i.focus(); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  const line = `document.querySelector(".bot-inc-words")?.innerText.trim()`;
  const saved = async (words) => (await evaluate(`JSON.stringify(Object.entries(localStorage)) + JSON.stringify(Object.entries(sessionStorage).filter(([k]) => k !== "box")) +
    await_(chrome.storage.local)`.replace("await_(chrome.storage.local)", `await new Promise((r) => chrome.storage.local.get(null, (d) => r(JSON.stringify(d))))`).replace(/^/, "(async () => ").concat(")()"))).includes(words);
  const menu = async (label) => {
    await click(shown(".bot-inc-rule"));
    await waitFor(`!document.querySelector(".bot-inc-menu").hidden`, 3000);
    if (label) { await click(`[...document.querySelectorAll(".bot-inc-item")].find((b) => b.textContent === ${JSON.stringify(label)})`); await waitFor(`document.querySelector(".bot-inc-menu").hidden`, 3000); }
  };
  const toast = `document.querySelector(".phone-toast:not([inert])")?.innerText || ""`;

  await step("incognito: the hat turns an empty chat into one and back, and the draft stays", async () => {
    await newChat();
    await draft("half a thought");
    await waitFor(`!!${shown(".bot-hat")}`, 5000);
    await click(shown(".bot-hat"));
    await waitFor(`${cls("bot-incognito-empty")} && ${shown(".bot-hat")}.getAttribute("aria-pressed") === "true"`, 5000);
    if (await evaluate(`${input}.value`) !== "half a thought") throw new Error("the draft went: " + await evaluate(`${input}.value`));
    if (await saved("half a thought")) throw new Error("the draft was saved");
    await screenshot("incognito-empty-draft");
    await draft("");
    await sleep(400);
    await screenshot("incognito-empty");
    await click(shown(".bot-inc-end"));
    await waitFor(`!${cls("bot-incognito")} && ${shown(".bot-hat")}.getAttribute("aria-pressed") === "false"`, 5000);
    await click(shown(".bot-hat"));
    await waitFor(cls("bot-incognito-empty"), 5000);
    return await evaluate(`document.querySelector(".bot-inc-empty").innerText.replace(/\\n+/g, " / ")`);
  });
  await step("incognito: a prompt; the line says when it ends, the row is first and tells nothing", async () => {
    await send(WORDS + " party plan");
    await waitFor(`!${cls("bot-incognito-empty")} && ${cls("bot-incognito")}`, 5000);
    const words = await evaluate(line);
    if (!/Ends when you open another chat$/.test(words)) throw new Error(words);
    if (await evaluate(`!!${shown(".bot-hat")}`)) throw new Error("the hat still shows");
    await sleep(500);
    await screenshot("incognito-chat");
    await list(true);
    const first = await evaluate(`${titles}[0]`), all = await evaluate(titles);
    await screenshot("incognito-list");
    if (first !== "Incognito chat" || all.some((t) => t.includes(WORDS))) throw new Error(JSON.stringify(all));
    await list(false);
    return words;
  });
  await step("incognito: the line's buttons keep inside the dashed edge, over the + and the send button", async () => {
    const at = await evaluate(`(() => { const r = (sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, mid: b.left + b.width / 2 }; };
      const w = document.querySelector(".bot-inc-words");
      return { field: r("#bot-pocket"), edge: r(".bot-inc-edge rect"), box: r(".composer-box"), rule: r(".bot-inc-rule"), hat: r(".bot-inc-rule .bot-hat-icon"), plus: r("#attach-file-btn"), end: r(".bot-inc-end"), send: r("#send-btn"), cut: w.scrollWidth > w.clientWidth }; })()`);
    const bad = [], near = (a, b, by) => Math.abs(a - b) <= by;
    for (const k of ["rule", "end"]) if (at[k].l < at.edge.l + 5 || at[k].r > at.edge.r - 5 || at[k].t < at.edge.t + 5 || at[k].b > at.box.t - 5) bad.push(k + " leaves the line");
    if (at.rule.r > at.end.l) bad.push("the buttons overlap");
    if (at.cut) bad.push("the words are cut");
    if (!near(at.hat.mid, at.plus.mid, 1)) bad.push("the hat is not over the +");
    if (!near(at.end.r, at.send.r, 0.5)) bad.push("End is not over the send button");
    if (!near(at.box.l, at.field.l, 0.5) || !near(at.box.r, at.field.r, 0.5) || !near(at.box.b, at.field.b, 0.5)) bad.push("the composer is not the field's bottom");
    if (bad.length) throw new Error(bad.join(", ") + " " + JSON.stringify(at));
  });
  await step("incognito: its words are nowhere on this device, nor on the sandbox outside its folder", async () => {
    await sleep(1500);
    if (await saved(WORDS)) throw new Error("saved in the browser");
    const there = [...holding(state, WORDS), ...holding(home, WORDS)].filter((f) => !f.startsWith(join(state, "incognito")) && !f.endsWith("claude.log"));
    if (there.length) throw new Error("in " + there);
  });
  if (mac) await step("incognito: the Mac's list does not have it", async () => {
    const theirs = await mac.evaluate(titles);
    if (theirs.some((t) => t.includes(WORDS) || t === "Incognito chat")) throw new Error(JSON.stringify(theirs));
    return theirs.length + " rows";
  });
  await step("incognito: a reload brings it back with its messages", async () => {
    await reload();
    await waitFor(`${cls("bot-incognito")} && document.querySelector(".chat-messages:not(.hidden)")?.innerText.includes("You said: ${WORDS}")`, 20000);
    await screenshot("incognito-reloaded");
    await send(WORDS + " again");
  });
  await step("incognito: the menu says what ends it, and the choice stays for the next one", async () => {
    await menu();
    await sleep(250);
    await screenshot("incognito-menu");
    const items = await evaluate(`[...document.querySelectorAll(".bot-inc-item")].map((b) => (b.getAttribute("aria-checked") === "true" ? "✓ " : "") + b.textContent)`);
    if (!items[0].startsWith("✓") || items.length !== 4) throw new Error(JSON.stringify(items));
    await click(`document.querySelectorAll(".bot-inc-item")[1]`);
    await waitFor(`/Ends in (1 hour|5\\d min)/.test(${line})`, 5000);
    await screenshot("incognito-hour");
    await list(true);
    await waitFor(`/^(1 hour|5\\d min)$/.test(${row}.querySelector(".bot-inc-left")?.textContent)`, 5000);
    await screenshot("incognito-list-hour");
    await list(false);
    if (await evaluate(`localStorage.getItem("lizardBot.incognitoRule")`) !== "hour") throw new Error("not remembered");
    return items.join(" | ");
  });
  await step("incognito: with the hour it stays when another chat opens", async () => {
    await newChat();
    await sleep(800);
    await list(true); // a phone draws the list only while it is open
    if (!await evaluate(`!!${row}`) || await evaluate(`/ended/.test(${toast})`)) throw new Error("it ended");
    await click(row);
    await waitFor(cls("bot-incognito"), 5000);
    await list(false);
    await menu("When I open another chat");
    await waitFor(`/another chat$/.test(${line})`, 5000);
  });
  await step("incognito: opening another chat ends it, Undo brings it back", async () => {
    await newChat();
    await waitFor(`/Incognito chat ended\\s+Undo/.test(${toast})`, 5000);
    await screenshot("incognito-ended");
    await list(true);
    if (await evaluate(`!!${row}`)) throw new Error("its row still shows");
    await list(false);
    await click(`document.querySelector(".phone-toast-action")`);
    await waitFor(`${cls("bot-incognito")} && document.querySelector(".chat-messages:not(.hidden)")?.innerText.includes("You said: ${WORDS} again")`, 5000);
    await sleep(10000);
    await send(WORDS + " third"); // the host kept it
  });
  await step("incognito: left while Claude works, it ends after the reply's hour, and coming back is fine", async () => {
    await send(WORDS + " slow", "");
    await waitFor(`document.getElementById("send-btn").classList.contains("busy")`, 5000);
    await newChat();
    await list(true);
    if (!await evaluate(`!!${row}`)) throw new Error("ended in the middle of a turn");
    await screenshot("incognito-left-running");
    await waitFor(`/hour|min/.test(${row}.querySelector(".bot-inc-left")?.textContent)`, 25000);
    await screenshot("incognito-left");
    await click(row);
    await list(false);
    await waitFor(`${cls("bot-incognito")} && /another chat$/.test(${line})`, 5000);
  });
  await step("incognito: End deletes it for good", async () => {
    await click(shown(".bot-inc-end"));
    await waitFor(`!${cls("bot-incognito")} && /ended/.test(${toast})`, 5000);
    for (let i = 0; i < 60 && holding(join(state, "incognito"), WORDS).length; i++) await sleep(300);
    const left = holding(state, WORDS).filter((f) => !f.endsWith("claude.log"));
    if (left.length || holding(home, WORDS).length) throw new Error("left: " + left);
    await waitFor(`(localStorage.getItem("lizardBot.incognitoOver") || "[]") === "[]"`, 8000);
    await list(true);
    if (await evaluate(`!!${row}`)) throw new Error("its row is back");
  });
  await step("incognito: Save to chats makes it a chat like the others", async () => {
    await list(true);
    await click(desk ? `document.getElementById("first-hat")` : `document.querySelector(".phone-new-hat")`);
    await waitFor(cls("bot-incognito-empty"), 5000);
    await send("a plan worth keeping");
    await menu("Save to chats");
    await waitFor(`!${cls("bot-incognito")} && /Saved to chats/.test(${toast})`, 8000);
    await list(true);
    await waitFor(`${titles}.includes("a plan worth keeping")`, 5000);
    await screenshot("incognito-saved");
    await list(false);
    await send("one more");
    if (mac) await mac.waitFor(`${titles}.includes("a plan worth keeping")`, 8000);
    if (holding(join(home, ".claude/projects"), "a plan worth keeping").length !== 1) throw new Error("no file of it in the user's folder");
  });
  await step("incognito: a press before the panel is up counts, with what was typed", async () => {
    const early = await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `const early = new MutationObserver(() => {
      const hat = document.getElementById("first-hat"), draft = document.getElementById("first-draft");
      if (!hat?.onclick || !draft) return;
      early.disconnect();
      hat.click();
      window.earlyTitle = document.getElementById("first-title").textContent;
      draft.value = "early words";
      draft.dispatchEvent(new Event("input"));
    });
    early.observe(document, { subtree: true, attributes: true, attributeFilter: ["disabled"] });` });
    await reload();
    await cdp("Page.removeScriptToEvaluateOnNewDocument", early);
    await waitFor(`${cls("bot-incognito-empty")} && ${input}.value === "early words"`, 8000);
    if (await evaluate(`window.earlyTitle.trim()`) !== "Incognito chat") throw new Error("title " + await evaluate(`window.earlyTitle`));
    await sleep(1000);
    if (await saved("early words")) throw new Error("the draft was saved");
    // Left with words in it: Undo has them back.
    await newChat();
    await waitFor(`/Incognito chat ended\\s+Undo/.test(${toast})`, 5000);
    await click(`document.querySelector(".phone-toast-action")`);
    await waitFor(`${cls("bot-incognito-empty")} && ${input}.value === "early words"`, 5000);
    await draft("");
    await newChat();
    await sleep(500);
    if (await evaluate(`/ended/.test(${toast})`)) throw new Error("a toast for an empty one");
  });
  await step("incognito: a row's menu saves it or ends it", async () => {
    await list(true);
    await click(desk ? `document.getElementById("first-hat")` : `document.querySelector(".phone-new-hat")`);
    await waitFor(cls("bot-incognito-empty"), 5000);
    await send("menu words");
    await list(true);
    await evaluate(`${row}.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 180 }))`);
    await waitFor(`!!document.querySelector(".phone-row-menu-item")`, 3000);
    await sleep(300);
    await screenshot("incognito-row-menu");
    const items = await evaluate(`[...document.querySelectorAll(".phone-row-menu-item")].map((b) => b.textContent).join("|")`);
    if (items !== "Save to chats|End chat") throw new Error(items);
    await evaluate(`[...document.querySelectorAll(".phone-row-menu-item")][1].click()`);
    await waitFor(`!${row} && /ended/.test(${toast})`, 5000);
    await list(false);
  });
}

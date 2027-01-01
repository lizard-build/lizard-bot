// The Bots section (docs/bots.md) on a real host with stand-in agents (bots-bin): a bot is made in
// its window, works, runs routines, keeps a memory and skills, talks in a group, starts fresh and
// goes. pwa.mjs runs this alone as "bots" (a phone with --width 390).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export default async function bots({ step, evaluate, waitFor, screenshot, sleep, type, cdp, front, desk, reload, dir, state }) {
  const must = (ok, why) => { if (!ok) throw new Error(typeof why === "string" ? why : JSON.stringify(why)); };
  const text = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)})?.innerText.trim() ?? null`);
  const by = (sel, label) => `[...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.getClientRects().length).find((e) => (e.getAttribute("aria-label") || e.innerText).trim().startsWith(${JSON.stringify(label)}))`;
  const press = async (expr) => {
    await evaluate(`(${expr})?.scrollIntoView({ block: "nearest" })`);
    await sleep(60);
    const p = await evaluate(`(() => { const e = ${expr}; if (!e) return null; const r = e.getBoundingClientRect(), x = r.x + Math.min(r.width / 2, 120), y = r.y + r.height / 2, on = document.elementFromPoint(x, y); return { x, y, free: on === e || e.contains(on), on: on?.outerHTML.slice(0, 120) }; })()`);
    if (!p) throw new Error("nothing to press: " + expr);
    if (!p.free) throw new Error(`${expr} is under ${p.on}`);
    await front();
    if (desk) for (const t of ["mouseMoved", "mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type: t, x: p.x, y: p.y, button: t === "mouseMoved" ? "none" : "left", clickCount: 1 });
    else { await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] }); await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
    await sleep(desk ? 200 : 450);
  };
  const fill = async (expr, words) => { await evaluate(`(() => { const e = ${expr}; e.focus(); e.select?.(); })()`); await type(words); await sleep(60); };
  const drawer = async (open = true) => {
    if (desk || await evaluate(`document.body.classList.contains("chat-menu-open")`) === open) return;
    const menu = `[...document.querySelectorAll("#menu-btn, .bot-page-menu")].find((b) => b.getClientRects().length && getComputedStyle(b).visibility !== "hidden")`;
    if (open) await press(menu); else await evaluate(`document.getElementById("menu-btn").click()`);
    await waitFor(`document.body.classList.contains("chat-menu-open") === ${open}`, 4000);
    await sleep(450);
  };
  const section = async (name) => { await drawer(); if (!desk && !await evaluate(`document.body.classList.contains("sections-open")`)) await press(`document.querySelector(".chat-menu-title .sections-btn")`); await press(`document.querySelector('#rail [data-go="${name}"]')`); await waitFor(`document.body.dataset.section === "${name}"`, 3000); };
  const chat = `document.querySelector(".chat-messages:not(.hidden)")`;
  const says = (words, ms = 15000) => waitFor(`${chat}?.innerText.includes(${JSON.stringify(words)})`, ms);
  const send = async (words, reply) => {
    await drawer(false);
    await fill(`document.getElementById("composer-input")`, words);
    await evaluate(`document.getElementById("send-btn").click()`);
    if (reply) await says(reply);
  };
  const bot = (name) => evaluate(`window.__botHub.bots().find((b) => b.name === ${JSON.stringify(name)})`);
  const details = async (tab) => {
    await drawer(false);
    if (await evaluate(`document.querySelector(".bot-side").hidden`)) await press(`document.querySelector(".bot-name")`);
    if (tab) await press(by(".bot-side-tabs button", tab));
    await sleep(250);
  };
  const close = async () => { if (!await evaluate(`document.querySelector(".bot-side").hidden`)) await press(by(".bot-side-btn", "Close")); };
  const row = (name) => `[...document.querySelectorAll(".bot-roster .bot-row")].find((r) => r.querySelector(".bot-row-name").textContent === ${JSON.stringify(name)})`;
  const field = (label) => `[...document.querySelectorAll(".bot-side-field")].find((f) => f.firstChild.textContent === ${JSON.stringify(label)}).querySelector("input, textarea, select")`;
  const choose = (expr, value) => evaluate(`(() => { const s = ${expr}; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event("input", { bubbles: true })); s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  // Opens a pill's menu and says what is in it.
  const options = async (label) => { await press(`document.querySelector('.bot-choice[aria-label^="${label}:"]')`); return evaluate(`[...document.querySelectorAll(".bot-choice-menu .bot-choice-item")].map((o) => o.textContent)`); };
  const wide = `(() => { const s = document.querySelector("dialog[open] .bot-dialog-body, .bot-side:not([hidden]) .bot-side-body, .bot-page:not([hidden])"); return !s || s.scrollWidth <= s.clientWidth; })()`;

  await step("a bot from the window: a template, a face, an agent; its first message is its work", async () => {
    await waitFor("window.__botConnected() && window.__botHub.live()", 20000);
    await section("bots");
    await drawer(false);
    await screenshot("none");
    await press(`document.querySelector(".bot-none-new")`);
    await waitFor(`!!document.querySelector("dialog.bot-edit[open]")`, 2000);
    await screenshot("new-bot");
    must(await evaluate(wide), "the window is wider than its box");
    await press(by(".bot-sample", "Watcher"));
    const r = await evaluate(`(async () => ({ name: document.querySelector(".bot-edit-name").value, job: document.querySelector(".bot-edit-job").value, face: getComputedStyle(document.querySelector(".bot-edit-face .bot-tile.face")).color, moves: await (async () => { const at = () => document.querySelector(".bot-edit-face svg").innerHTML, was = at(); await new Promise((r) => setTimeout(r, 300)); return at() !== was; })(), picks: [...document.querySelectorAll(".bot-picks .bot-choice:not([hidden])")].map((b) => b.textContent), natives: document.querySelectorAll("dialog select").length }))()`);
    must(r.picks.length === 3 && !r.picks.some((p) => /default/i.test(p)) && !r.natives, r);
    r.agents = await options("Agent");
    await screenshot("agents-menu");
    await press(`document.querySelector('.bot-choice-item[aria-selected="true"]')`);
    must(!(await options("Model")).some((m) => /default/i.test(m)), "a model called Default");
    await press(`document.querySelector('.bot-choice-item[aria-selected="true"]')`);
    must(r.name === "Watcher" && r.job.startsWith("Watch web pages") && r.face === "rgb(167, 139, 250)" && r.moves, r);
    must(["Claude Code", "ChatGPT", "Grok", "Gemini", "Pi"].every((a) => r.agents.includes(a)), r.agents);
    await fill(`document.querySelector(".bot-edit-name")`, "Scout");
    await fill(`document.querySelector(".bot-edit-job")`, "SAY I look after your news.");
    await press(by(".bot-look-color", "Orange"));
    await screenshot("new-bot-filled");
    await evaluate(`{ window.__did = new Set(); new MutationObserver(() => { for (const t of document.querySelectorAll(".bot-row .bot-tile.face")) { if (t.dataset.face) __did.add(t.dataset.face); } }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-face"] }); }`);
    await press(by(".bot-dialog-acts button", "Create"));
    await says("I look after your news.");
    await waitFor(`(__did.has("working") || __did.has("typing")) && __did.has("done") && document.querySelector(".bot-row .bot-tile").head.state === "idle"`, 12000);
    const b = await bot("Scout");
    must(b.look.color === "#fb923c" && b.look.shape === "horned" && b.model && b.model !== "default" && b.effort && b.primary, b);
    must((await text(".bot-name")) === "Scout", await text(".bot-name"));
    must(await evaluate(`${chat}.querySelectorAll(".msg-user").length`) === 1, "the first message is not there once");
    await sleep(500);
    await screenshot("chat");
  });
  await step("details: the job, written by hand", async () => {
    await details();
    await sleep(500);
    await screenshot("details");
    must(await evaluate(wide), "the column is wider than its box");
    await press(`document.querySelector(".bot-text")`);
    await fill(`document.querySelector(".bot-side textarea")`, "You read the news.\n\n- Five lines at most");
    await press(by(".bot-side-acts button", "Save"));
    await waitFor(`!!document.querySelector(".bot-text li")`, 5000);
    const b = await bot("Scout");
    must(readFileSync(join(b.folder, "JOB.md"), "utf8").includes("Five lines at most"), "JOB.md is not written");
  });
  await step("a routine: made from a sample, run now, its line in the chat, its history", async () => {
    await press(by(".bot-side-btn", "New routine"));
    await screenshot("new-routine");
    await press(by(".bot-side .bot-sample", "Morning brief"));
    must(await evaluate(`${field("Name")}.value`) === "Morning brief", "the sample did not fill the page");
    await fill(field("What to do"), "SAY Three things matter today.");
    await screenshot("new-routine-filled");
    // Its lists open the app's menu, not the browser's.
    const list = async (label, name) => { await press(`document.querySelector('.bot-side .bot-select[aria-label^="${label}:"]')`); if (label === "When") await screenshot("routine-when"); await press(by(".bot-choice-menu .bot-choice-item", name)); };
    await list("When", "Every so often");
    await list("Unit", "minutes");
    must((await text('.bot-side .bot-select[aria-label^="Unit:"]')) === "minutes" && await evaluate(`![...document.querySelectorAll(".bot-side select")].some((s) => s.getBoundingClientRect().height)`), "a list of the browser's own");
    await list("When", "At a time");
    must(await evaluate(wide), "the page is wider than its box");
    await press(by(".bot-side-acts button", "Create"));
    await waitFor(`document.querySelector(".bot-routine")?.innerText.includes("Weekdays at 09:00")`, 5000);
    await screenshot("routine");
    await press(`document.querySelector(".bot-routine .bot-set-main")`);
    await press(by(".bot-side .bot-set-open", "Run now"));
    await waitFor(`!!document.querySelector('.bot-run[data-status="ok"]')`, 15000);
    await screenshot("routine-page");
    await close();
    await says("Three things matter today.");
    const r = await evaluate(`(() => { const t = ${chat}.querySelector(".bot-turn"); return { line: t?.innerText.trim(), raw: ${chat}.innerText.includes("<routine>") }; })()`);
    must(r.line?.startsWith("Morning brief") && !r.raw, r);
    await press(`${chat}.querySelector(".bot-turn-line")`);
    await screenshot("routine-in-chat");
    must((await evaluate(`${chat}.querySelector(".bot-turn-body").innerText`)).includes("SAY Three things"), "the line does not open");
    await press(`${chat}.querySelector(".bot-turn-line")`);
  });
  await step("a routine with nothing to tell is one gray line and no news", async () => {
    const b = await bot("Scout");
    const made = await evaluate(`window.__botHub.send({ type: "routineSave", botId: ${JSON.stringify(b.id)}, routine: { name: "Watch the page", prompt: "SAY NO_REPLY", trigger: { kind: "webhook" } } })`);
    must(made.ok, made);
    await evaluate(`window.__botHub.send({ type: "routineRun", botId: ${JSON.stringify(b.id)}, routineId: ${JSON.stringify(made.id)} })`);
    await waitFor(`!!${chat}.querySelector(".bot-quiet")`, 15000);
    must(!(await evaluate(`${chat}.innerText`)).includes("NO_REPLY"), "the word shows");
    await waitFor(`window.__botHub.bots()[0].routines.find((r) => r.id === ${JSON.stringify(made.id)}).runs[0]?.status === "quiet"`, 5000);
    await screenshot("quiet");
  });
  await step("a webhook's page says why there is no address, and offers to make it", async () => {
    await details("Job");
    await press(`[...document.querySelectorAll(".bot-routine .bot-set-main")].find((e) => e.innerText.includes("Watch the page"))`);
    await sleep(600);
    await screenshot("webhook");
    const t = await text(".bot-side-body");
    must(/There is no address yet: this computer has no Lizard key/.test(t), t);
    // This computer has never slept, for want of a key: the one it gets here must not change that.
    await press(by(".bot-side-body button", "Make the address"));
    await waitFor(`window.__lizardCalls.includes("POST /api/sandboxes/test-box/session-key")`, 5000);
    const kept = () => JSON.parse(readFileSync(join(state, "config.json"), "utf8"));
    await sleep(300);
    must(kept().stayUp === true && kept().idleMinutes === 0, kept());
    await press(by(".bot-side-btn", "Back"));
  });
  await step("memory: what the bot keeps and what it knows of the user", async () => {
    await details("Memory");
    await press(`document.querySelectorAll(".bot-text")[1]`);
    await fill(`document.querySelector(".bot-side textarea")`, "Ann, designs bikes.");
    await press(by(".bot-side-acts button", "Save"));
    await waitFor(`document.querySelectorAll(".bot-text")[1]?.innerText.includes("designs bikes")`, 5000);
    await screenshot("memory");
    must(readFileSync(join(dir, ".shared/USER.md"), "utf8").includes("designs bikes"), "USER.md is not written");
  });
  await step("skills and servers: a new one goes to this bot", async () => {
    await details("Skills");
    await screenshot("skills-none");
    await press(by(".bot-side-btn", "New skill"));
    await fill(field("Name"), "release notes");
    await fill(field("When to use it"), "When a version ships");
    await fill(field("What to do"), "Read the commits. Write five lines.");
    await screenshot("new-skill");
    await press(by(".bot-side-acts button", "Create"));
    await waitFor(`!!document.querySelector(".bot-routine .settings-switch.on")`, 6000);
    const b = await bot("Scout");
    must(b.skills.join() === "release-notes" && existsSync(join(b.folder, "skills/release-notes/SKILL.md")), b.skills);
    await press(by(".bot-side-btn", "New server"));
    await fill(field("Name"), "linear");
    await fill(field("Address or command"), "https://mcp.example.com/sse");
    await fill(field("Key"), "secret-key");
    await screenshot("new-server");
    await press(by(".bot-side-acts button", "Add"));
    await waitFor(`document.querySelector(".bot-side-body")?.innerText.includes("mcp.example.com")`, 5000);
    await screenshot("skills");
    must(!JSON.stringify(await evaluate(`window.__botHub.info()`)).includes("secret-key"), "the key came back to the app");
  });
  await step("the model under the chat is the bot's", async () => {
    await close();
    const b = await bot("Scout");
    if (!desk) await press(`document.querySelector(".phone-more")`);
    await evaluate(`document.getElementById("model-btn")?.click()`);
    await sleep(500);
    const picked = await evaluate(`(() => { const rows = [...document.querySelectorAll(".model-menu [data-model-id]")].filter((r) => r.getClientRects().length), r = rows.find((r) => r.getAttribute("aria-pressed") !== "true" && !r.classList.contains("current")); r?.click(); return r?.dataset.modelId; })()`);
    must(picked, "no other model in the menu");
    await waitFor(`window.__botHub.bots()[0].model === ${JSON.stringify(picked)}`, 5000);
    await send("SAY on the new model", "on the new model");
    must(b.sid === (await bot("Scout")).sid, "the conversation changed with the model");
  });
  await step("a second bot on ChatGPT, and a message from one to the other", async () => {
    await drawer();
    await press(by(".bot-new, .phone-new-bot", "New bot"));
    await waitFor(`!!document.querySelector("dialog.bot-edit[open]")`, 3000);
    await fill(`document.querySelector(".bot-edit-name")`, "Writer");
    await options("Agent"); await press(`document.querySelector('.bot-choice-item[data-value="codex"]')`);
    await sleep(150);
    await press(by(".bot-dialog-acts button", "Create"));
    await waitFor(`document.querySelector(".bot-name")?.innerText.trim() === "Writer"`, 8000);
    await send("RUN ./bot tell Scout 'SAY The draft is ready.'");
    await sleep(1500);
    await drawer();
    await press(row("Scout"));
    await says("The draft is ready.");
    if (!desk) await sleep(500);
    const line = await evaluate(`[...${chat}.querySelectorAll(".bot-turn")].at(-1).innerText.replace(/\\s+/g, " ").trim()`);
    must(/^Writer/.test(line), line);
    await screenshot("from-a-bot");
  });
  await step("a group: both answer, a name in the text calls one", async () => {
    await drawer();
    await press(`[...document.querySelectorAll(".bot-new-group")].find((e) => e.getClientRects().length)`);
    await fill(`document.querySelector(".bot-room-edit .bot-field")`, "Launch");
    for (const n of ["Scout", "Writer"]) await press(by(".bot-pick-row", n));
    await screenshot("new-group");
    await press(by(".bot-dialog-acts button", "Create"));
    await waitFor(`document.body.dataset.page === "room"`, 8000);
    if (!desk) await sleep(500);
    const field = await evaluate(`(() => { const f = document.querySelector(".bot-room-field"); return { hint: f.placeholder, h: f.clientHeight, on: document.activeElement === f }; })()`);
    must(/Scout/.test(field.hint) && field.h >= 20 && field.on === desk, field);
    await fill(`document.querySelector(".bot-room-field")`, "@Wri");
    await screenshot("group-names");
    await press(by(".bot-room-names button", "Writer"));
    await type("SAY Hello from the group.");
    if (desk) await press(`document.querySelector(".bot-room-send")`);
    else {
      // A finger on Send: the keyboard stays, or the button would move from under it before its click.
      const at = await evaluate(`(() => { const r = document.querySelector(".bot-room-send").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(200);
      must(await evaluate(`document.activeElement === document.querySelector(".bot-room-field")`), "Send took the keyboard away");
    }
    await waitFor(`[...document.querySelectorAll(".bot-said:not(.mine)")].some((r) => r.innerText.includes("Hello from the group."))`, 20000);
    await sleep(400);
    await screenshot("group");
    must(await evaluate(wide), "the group is wider than the screen");
    const who = await evaluate(`[...document.querySelectorAll(".bot-said")].map((r) => r.dataset.from)`);
    must(who.length === 2 && who[0] === "you" && who[1] === (await bot("Writer")).id, who);
  });
  await step("the list: a menu on a row, pinned first, hidden ones apart", async () => {
    await drawer();
    await screenshot("list");
    const p = await evaluate(`(() => { const r = ${row("Writer")}.getBoundingClientRect(); return { x: r.x + 60, y: r.y + 20 }; })()`);
    if (desk) for (const t of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type: t, ...p, button: "right", clickCount: 1 });
    else { await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [p] }); await sleep(600); await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
    await waitFor(`!!document.querySelector(".phone-row-menu")`, 2000);
    await sleep(250);
    await screenshot("menu");
    must(await evaluate(`document.body.dataset.page`) === "room", "the row opened under the menu");
    await press(by(".phone-row-menu-item", "Pin"));
    await waitFor(`document.querySelector(".bot-roster .bot-row .bot-row-name").textContent === "Writer"`, 4000);
    const b = await bot("Writer");
    await evaluate(`window.__botHub.send({ type: "botSave", bot: { id: ${JSON.stringify(b.id)}, hidden: true } })`);
    await waitFor(`document.querySelector(".bot-row-more")?.innerText === "1 hidden" && !${row("Writer")}`, 4000);
    await screenshot("hidden");
    await press(`document.querySelector(".bot-row-more")`);
    must(await evaluate(`!!${row("Writer")}`), "the hidden bot does not show");
    await evaluate(`window.__botHub.send({ type: "botSave", bot: { id: ${JSON.stringify(b.id)}, hidden: false, pinned: false } })`);
  });
  await step("after a reload: the group, then the chat with its gray lines", async () => {
    await reload();
    await waitFor("window.__botConnected() && window.__botHub.live()", 20000);
    await waitFor(`document.body.dataset.page === "room" && document.querySelectorAll(".bot-said").length === 2`, 10000);
    await drawer();
    await press(row("Scout"));
    await says("I look after your news.");
    await sleep(600);
    const r = await evaluate(`({ lines: [...${chat}.querySelectorAll(".bot-turn")].map((t) => t.innerText.split("\\n")[0].trim()), quiet: ${chat}.querySelectorAll(".bot-quiet").length, raw: /<routine>|<from-bot>|NO_REPLY/.test(${chat}.innerText), users: ${chat}.querySelectorAll(".msg-user:not(.bot-turn)").length })`);
    await screenshot("reloaded");
    must(r.lines.length === 3 && r.quiet === 1 && !r.raw && r.users === 2, r);
  });
  await step("start fresh: an empty chat, the memory stays, the old one opens from History", async () => {
    await details("Job");
    await press(by(".bot-side .bot-set-open", "Start fresh"));
    await waitFor(`!${chat}?.innerText.includes("I look after your news.")`, 8000);
    await details("History");
    await sleep(500);
    await screenshot("history");
    const t = await text(".bot-side-body");
    must(/Today/.test(t) && /[1-9]\d* turns/.test(t), t);
    await press(`[...document.querySelectorAll(".bot-side .bot-set-open")].at(-1)`);
    await close();
    await says("I look after your news.");
    await screenshot("earlier");
    must((await text(".bot-name")).includes("Earlier conversation"), await text(".bot-name"));
    await details("Memory");
    must((await text(".bot-side-body")).includes("designs bikes"), "the memory went");
    await close();
  });
  await step("a template: copied from one bot, pasted into the window of a new one", async () => {
    const b = await bot("Scout"), t = { kind: "lizard-crew-bot", name: "Scout Two", look: b.look, agent: "claude", job: "You read the news.", routines: [{ name: "Brief", prompt: "SAY hi", trigger: { kind: "daily", at: "08:00", days: [1] }, on: true }], skills: [{ name: "release-notes", description: "x", text: "y" }] };
    await evaluate(`window.__botBots.create()`);
    await evaluate(`(() => { const d = new DataTransfer(); d.setData("text/plain", ${JSON.stringify(JSON.stringify(t))}); document.querySelector(".bot-edit-job").dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true })); })()`);
    await press(by(".bot-dialog-acts button", "Create"));
    await waitFor(`document.querySelector(".bot-name")?.innerText.trim() === "Scout Two" && window.__botHub.bots().find((b) => b.name === "Scout Two")?.routines.length === 1`, 10000);
    const two = await bot("Scout Two");
    must(two.skills.join() === "release-notes" && readFileSync(join(two.folder, "JOB.md"), "utf8").includes("read the news"), two);
    must(await evaluate(`${chat}?.querySelectorAll(".msg-user").length || 0`) === 0, "the job went as a message");
  });
  await step("another agent keeps the bot and its memory", async () => {
    await details("Job");
    await press(by(".bot-side-btn", "Edit"));
    await options("Agent"); await press(`document.querySelector('.bot-choice-item[data-value="codex"]')`);
    must((await text(".bot-dialog-body")).includes("starts a new conversation"), "the window does not say what happens");
    await screenshot("edit");
    await press(by(".bot-dialog-acts button", "Save"));
    await waitFor(`window.__botHub.bots().find((b) => b.name === "Scout Two").agent === "codex"`, 5000);
    await close();
    await send("SAY now on ChatGPT", "now on ChatGPT");
  });
  await step("a bot is deleted after a question; its files stay", async () => {
    await details("Job");
    await press(by(".bot-side .bot-set-open", "Delete"));
    await screenshot("delete");
    await press(by(".bot-sure button", "Delete"));
    await waitFor(`!window.__botHub.bots().some((b) => b.name === "Scout Two")`, 6000);
    await sleep(400);
    must(await evaluate(`document.body.dataset.section === "bots" && document.querySelector(".bot-side").hidden && !!document.querySelector(".bot-name").innerText.trim()`), "no other bot opened");
    must(readdirSync(join(dir, ".shared/removed")).length === 1, "the folder is not kept");
    await screenshot("deleted");
  });
}

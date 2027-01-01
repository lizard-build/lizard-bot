// The sections (docs/bots.md): the rail with Bots, Chats, Kanban, Files and Settings, the board,
// Files as a page, and the seam of Bots: whose chats are listed where, and which one each section
// comes back to. pwa.mjs runs this alone as "sections" (a phone with --width 390), on a real host
// that keeps bots, with the stand-in claude.
export default async function sections({ step, evaluate, waitFor, screenshot, sleep, type, cdp, front, desk, reload, opened }) {
  const at = "document.body.dataset", go = (name) => `document.querySelector('#rail [data-go="${name}"]')`;
  const col = (key) => `document.querySelector('.bot-col[data-col="${key}"]')`;
  const cards = (key) => evaluate(`[...${col(key)}.querySelectorAll(".bot-card:not(.bot-task)")].map((c) => c.querySelector(".bot-card-title > span:not(.bot-tile)").textContent)`);
  const card = (text) => `[...document.querySelectorAll(".bot-card")].find((c) => c.querySelector(".bot-card-title")?.textContent.includes(${JSON.stringify(text)}))`;
  const listed = () => evaluate(`[...document.querySelectorAll(".chat-menu-list .chat-menu-row-title")].map((e) => e.textContent)`);
  const shown = (expr) => `!!(${expr})?.getClientRects().length`;
  const dot = (name) => evaluate(`${go(name)}.querySelector("i").dataset.dot || ""`);
  const messages = `document.querySelector(".chat-messages:not(.hidden)")`;
  const press = async (expr) => {
    const p = await evaluate(`(() => { const e = ${expr}; if (!e) return null; const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2, on = document.elementFromPoint(x, y); return { x, y, free: on === e || e.contains(on), on: on?.outerHTML.slice(0, 120) }; })()`);
    if (!p) throw new Error("nothing to press: " + expr);
    if (!p.free) throw new Error(`${expr} is under ${p.on}`);
    await front();
    if (desk) for (const t of ["mouseMoved", "mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type: t, x: p.x, y: p.y, button: t === "mouseMoved" ? "none" : "left", clickCount: 1 });
    else { await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] }); await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
    await sleep(desk ? 250 : 500);
  };
  const drawer = async (open = true) => {
    if (desk || await evaluate(`document.body.classList.contains("chat-menu-open")`) === open) return;
    const menu = `[...document.querySelectorAll("#menu-btn, .bot-page-menu")].find((b) => b.getClientRects().length && getComputedStyle(b).visibility !== "hidden")`;
    if (open) await press(menu); else await evaluate(`document.getElementById("menu-btn").click()`);
    await waitFor(`document.body.classList.contains("chat-menu-open") === ${open}`, 4000);
    await sleep(450);
  };
  const menu = async (open = true) => {
    if (desk || await evaluate(`document.body.classList.contains("sections-open")`) === open) return;
    await press(`document.querySelector(".chat-menu-title .sections-btn")`);
  };
  const section = async (name) => { await drawer(); await menu(); await press(go(name)); await waitFor(`${at}.section === "${name}"`, 3000); if (!desk) await sleep(450); };
  const send = async (text, reply) => {
    await drawer(false);
    await evaluate(`document.getElementById("composer-input").focus()`);
    await type(text);
    await evaluate(`document.getElementById("send-btn").click()`);
    if (reply) await waitFor(`${messages}?.innerText.includes(${JSON.stringify(reply)}) && !document.getElementById("send-btn").classList.contains("busy")`, 20000);
  };
  const keys = async (k, modifiers = 2) => { for (const t of ["rawKeyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { type: t, key: k, code: /\d/.test(k) ? "Digit" + k : k, windowsVirtualKeyCode: k === "Escape" ? 27 : k === "Enter" ? 13 : k.charCodeAt(0), modifiers }); await sleep(250); };
  const must = (ok, why) => { if (!ok) throw new Error(typeof why === "string" ? why : JSON.stringify(why)); };

  await step("the sections are there: on the left of a computer's window, in a menu under the name of a phone's list", async () => {
    await waitFor("window.__botConnected()", 20000);
    await waitFor("window.__botHub.live()", 10000).catch(() => { throw new Error("this host keeps no bots"); });
    await drawer();
    if (!desk) {
      must(await evaluate(`getComputedStyle(document.getElementById("rail")).visibility`) === "hidden", "the menu is open by itself");
      await screenshot("list");
      await menu();
    }
    const r = await evaluate(`(() => { const rail = document.getElementById("rail"), b = [...rail.querySelectorAll("button")], box = (e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); };
      return { names: b.map((x) => x.getAttribute("aria-label")), current: b.filter((x) => x.getAttribute("aria-current")).map((x) => x.dataset.go), rail: box(rail), boxes: b.map(box), head: document.querySelector(".chat-menu-title").innerText,
        shown: b.every((x) => x.getClientRects().length), foot: ${shown(`document.getElementById("settings-btn")`)}, tops: new Set(b.map((x) => Math.round(x.getBoundingClientRect().top))).size }; })()`);
    await screenshot("chats");
    must(r.names.join() === "Bots,Chats,Kanban,Files,Settings" && r.current.join() === "chats" && r.head === "Chats" && r.shown && !r.foot, r);
    if (desk) {
      must(r.rail[0] === 0 && r.rail[2] === 52 && r.boxes[0][1] === 56 && r.boxes[4][1] > 800, r);
      // The list and the chat are one sheet in the window's frame; its names are level with the mark.
      const sheet = await evaluate(`(() => { const box = (q) => { const b = document.querySelector(q).getBoundingClientRect(); return [b.left, b.top, innerWidth - b.right, innerHeight - b.bottom].map(Math.round).join(); }, mid = (q) => { const b = document.querySelector(q).getBoundingClientRect(); return Math.round(b.top + b.height / 2); };
        return { views: box(".views"), names: [mid(".chat-menu-title"), mid(".chat-tab.active")], back: getComputedStyle(document.body).backgroundColor }; })()`);
      must(sheet.views === "52,8,8,8" && sheet.names.every((y) => Math.abs(y - 32) <= 1) && sheet.back === "rgb(17, 17, 17)", sheet);
    }
    else {
      must(r.tops === 5 && r.boxes.every((b) => b[3] >= 44 && b[2] >= 200) && r.rail[1] < 150, r);
      // A tap beside the menu closes it and opens nothing.
      const before = await evaluate(`document.body.classList.contains("chat-menu-open")`);
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 150, y: 600 }] });
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(400);
      must(before && await evaluate(`!document.body.classList.contains("sections-open") && document.body.classList.contains("chat-menu-open")`), "a tap beside the menu");
      // It goes with the list.
      await menu();
      await drawer(false);
      must(await evaluate(`!document.body.classList.contains("sections-open")`), "the menu stayed open without its list");
      await drawer();
    }
  });
  if (desk) await step("a section's name shows under the mouse, and Tab goes through the sections first", async () => {
    const p = await evaluate(`(() => { const r = ${go("files")}.getBoundingClientRect(); return { x: r.x + 18, y: r.y + 18 }; })()`);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...p });
    await sleep(250);
    const tip = await evaluate(`(() => { const s = ${go("files")}.querySelector("span"), r = s.getBoundingClientRect(); return { text: s.textContent, on: getComputedStyle(s).opacity, left: r.left, over: document.elementFromPoint(20, r.top + 4)?.closest("#rail") !== null }; })()`);
    await screenshot("tooltip");
    must(tip.text === "Files" && tip.on === "1" && tip.left > 44, tip);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 700, y: 300 });
    must(await evaluate(`document.body.firstElementChild.id`) === "rail", "the rail is not first in the page");
  });

  await step("a chat, and an empty board beside it", async () => {
    await send("hello one", "You said: hello one");
    await section("kanban");
    await screenshot("kanban");
    const r = await evaluate(`({ page: ${at}.page, heads: [...document.querySelectorAll(".bot-col-head")].map((h) => h.innerText.replace(/\\s+/g, " ").trim()), list: ${shown(`document.querySelector(".chat-menu-list")`)}, chat: getComputedStyle(document.querySelector(".composer")).visibility })`);
    must(r.page === "kanban" && r.heads[0] === "To do" && r.heads[1] === "Working" && r.heads[2] === "Needs you" && /^Done \d+$/.test(r.heads[3]) && r.chat === "hidden", r);
    if (desk) must(!r.list, "the list is still beside the board");
    must((await cards("done")).includes("hello one"), await cards("done"));
    // Done is a list by day, and an agent is its mark with its name.
    const list = await evaluate(`({ first: ${col("done")}.querySelector(".bot-col-list").firstElementChild.textContent, agent: ${card("hello one")}.querySelector(".bot-card-agent").getAttribute("aria-label"), mark: !!${card("hello one")}.querySelector(".bot-card-agent svg") })`);
    must(list.first === "Today" && list.agent === "Claude Code" && list.mark, list);
    if (desk) must(await evaluate(`${col("todo")}.querySelector(".bot-col-list").firstElementChild.className === "bot-board-new"`), "no New task in To do");
  });
  await step("a new task: its text, its agent and its model", async () => {
    await press(`document.querySelector(".bot-board-new")`);
    await waitFor(`document.activeElement?.className === "bot-task-text"`, 2000);
    await type("slow tidy the docs");
    await screenshot("new-task");
    const r = await evaluate(`({ face: [...document.querySelectorAll(".bot-task .bot-choice-name")].map((n) => n.textContent), wide: document.querySelector(".bot-task").scrollWidth <= document.querySelector(".bot-task").clientWidth })`);
    const menu = async (label) => { await press(`document.querySelector('.bot-task .bot-choice[aria-label^="${label}:"]')`); const all = await evaluate(`[...document.querySelectorAll(".bot-choice-menu .bot-choice-item")].map((o) => o.textContent)`); await screenshot("task-" + label.toLowerCase()); await press(`document.querySelector('.bot-choice-item[aria-selected="true"]')`); return all; };
    Object.assign(r, { agents: await menu("Agent"), models: await menu("Model") });
    must(!r.models.some((m) => /default/i.test(m)), r);
    r.models = r.models.length;
    must(r.agents.includes("Claude Code") && r.agents.includes("ChatGPT") && r.models > 1 && r.face.every(Boolean) && r.wide, r);
    await press(`document.querySelector(".bot-task-save")`);
    await waitFor(`!document.querySelector(".bot-task") && window.__botHub.board().length === 1`, 5000);
    must((await cards("todo")).join() === "slow tidy the docs", await cards("todo"));
    // Two apps see one board: this one after a reload too.
    await reload();
    await waitFor(`window.__botHub.board().length === 1 && ${at}.section === "kanban"`, 15000);
    await waitFor(shown(card("slow tidy the docs")), 3000);
  });
  await step("a card opens for its text and is saved or deleted", async () => {
    await press(`${card("slow tidy the docs")}.querySelector(".bot-card-title")`);
    await waitFor(`document.querySelector(".bot-task-text")?.value === "slow tidy the docs"`, 2000);
    await evaluate(`document.querySelector(".bot-task-text").select()`);
    await type("slow sort the docs");
    await press(`document.querySelector(".bot-task-save")`);
    await waitFor(`!document.querySelector(".bot-task") && window.__botHub.board()[0].text === "slow sort the docs"`, 5000);
    await press(`document.querySelector(".bot-board-new")`);
    await type("not this one");
    await press(`document.querySelector(".bot-task-save")`);
    await waitFor(`window.__botHub.board().length === 2 && !document.querySelector(".bot-task")`, 5000);
    must((await cards("todo")).join() === "not this one,slow sort the docs", await cards("todo"));
    await press(`${card("not this one")}.querySelector(".bot-card-title")`);
    await press(`document.querySelector(".bot-task-remove")`);
    await waitFor(`window.__botHub.board().length === 1 && !document.querySelector(".bot-task")`, 5000);
  });
  await step(desk ? "a task dropped on Working starts, works and is done" : "Start: the task works and is done", async () => {
    const from = await evaluate(`(() => { const r = ${card("slow sort the docs")}.getBoundingClientRect(); return { x: r.x + 60, y: r.y + 20 }; })()`);
    if (desk) {
      const to = await evaluate(`(() => { const r = ${col("run")}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + 200 }; })()`);
      await cdp("Input.setInterceptDrags", { enabled: true });
      const data = new Promise((r) => { drags.push(r); });
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...from });
      await cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...from, button: "left", clickCount: 1 });
      for (let i = 1; i < 5; i++) await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x + i * 8, y: from.y + i * 3, button: "left", buttons: 1 });
      const d = await Promise.race([data, sleep(3000)]);
      must(d, "the card does not drag");
      for (const t of ["dragEnter", "dragOver"]) await cdp("Input.dispatchDragEvent", { type: t, ...to, data: d });
      await sleep(150);
      await screenshot("drag");
      must(await evaluate(`${col("run")}.classList.contains("over")`), "Working does not take the card");
      await cdp("Input.dispatchDragEvent", { type: "drop", ...to, data: d });
      await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", ...to, button: "left", clickCount: 1 });
      await cdp("Input.setInterceptDrags", { enabled: false });
    } else await press(`${card("slow sort the docs")}.querySelector(".bot-card-start")`);
    await waitFor(`!!${col("run")}.querySelector(".bot-card")`, 8000);
    await sleep(700);
    await screenshot("working");
    // The sign of the work turns, in the board's yellow.
    const sign = () => evaluate(`(() => { const c = ${col("run")}.querySelector(".bot-card-step canvas"); if (!c) return null; const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let sum = 0, yellow = 0, lit = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 120) { lit++; sum = (sum * 31 + d[i] + i) % 1e9; if (d[i] > d[i + 2] + 40) yellow++; } return { sum, lit, yellow }; })()`);
    const one = await sign();
    await sleep(400);
    const two = await sign();
    must(one && two && one.lit > 8 && one.yellow > one.lit * 0.9 && one.sum !== two.sum, [one, two]);
    must(await evaluate(`${at}.section`) === "kanban", "the board closed");
    must((await cards("todo")).length === 0 && (await cards("run")).join() === "slow sort the docs", [await cards("todo"), await cards("run")]);
    await waitFor(`!${col("run")}.querySelector(".bot-card") && ${col("done")}.innerText.includes("slow sort the docs")`, 30000);
    // Nobody has read it yet.
    await waitFor(`!!${card("slow sort the docs")}.querySelector(".bot-card-new")`, 3000);
    await screenshot("done");
    must(await dot("chats") === "unseen", "Chats has no dot: " + await dot("chats"));
  });
  await step("a card opens its chat; a question puts it under Needs you", async () => {
    if (!desk) await evaluate(`${col("done")}.scrollIntoView({ inline: "start" })`), await sleep(500);
    await press(`${card("slow sort the docs")}.querySelector(".bot-card-title")`);
    await waitFor(`${at}.section === "chats" && !${at}.page && ${messages}?.innerText.includes("slow sort the docs")`, 8000);
    await waitFor(`!${go("chats")}.querySelector("i").dataset.dot`, 5000);
    await send("ask me now");
    await waitFor(`!!${messages}.querySelector(".ask-question")`, 10000);
    await section("kanban");
    await waitFor(`!!${col("wait")}.querySelector(".bot-card")`, 5000);
    await screenshot("needs-you");
    must(await dot("chats") === "wait", "Chats has no blue dot: " + await dot("chats"));
    must(await evaluate(`${col("wait")}.querySelector(".bot-card-note")?.textContent`) === "Which color?", "no question on the card");
    if (!desk) {
      const snap = await evaluate(`(() => { const b = document.querySelector(".bot-board"), c = ${col("run")}.getBoundingClientRect(); return { wide: b.scrollWidth > b.clientWidth * 2, one: c.width / innerWidth, page: document.documentElement.scrollWidth <= innerWidth }; })()`);
      must(snap.wide && snap.one > 0.75 && snap.one < 0.92 && snap.page, snap);
      // A swipe goes one column on.
      await evaluate(`document.querySelector(".bot-board").scrollTo(0, 0)`);
      await sleep(300);
      await front();
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 300, y: 500 }] });
      for (let i = 1; i <= 8; i++) { await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 300 - i * 28, y: 500 }] }); await sleep(16); }
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await waitFor(`Math.abs(${col("run")}.getBoundingClientRect().left - 14) < 2`, 3000).catch(async () => { throw new Error("after a swipe the columns are at " + await evaluate(`[...document.querySelectorAll(".bot-col")].map((c) => Math.round(c.getBoundingClientRect().left))`)); });
      await evaluate(`${col("wait")}.scrollIntoView({ inline: "start" })`), await sleep(500);
      await screenshot("needs-you-column");
    }
  });
  await step("a question is answered on the board, and two one after the other", async () => {
    const pick = (text) => `[...${col("wait")}.querySelectorAll(".bot-card-pick")].find((b) => b.firstChild.textContent === ${JSON.stringify(text)})`;
    await press(pick("Blue"));
    await waitFor(`!${col("wait")}.querySelector(".bot-card") && !!${card("slow sort the docs")}`, 8000);
    must(await evaluate(`${at}.section === "kanban" && ${at}.page === "kanban"`), "the board closed");
    await waitFor(`${col("done")}.innerText.includes("slow sort the docs")`, 20000);
    must(await evaluate(`${messages}.textContent.includes("Blue")`), "the chat does not have the answer");
    await section("chats");
    await send("ask me twice");
    await waitFor(`!!${messages}.querySelector(".ask-question")`, 10000);
    await section("kanban");
    if (!desk) await evaluate(`${col("wait")}.scrollIntoView({ inline: "start" })`), await sleep(500);
    await waitFor(`${col("wait")}.querySelector(".bot-card-note")?.textContent === "Which day?"`, 5000);
    must(await evaluate(`${pick("Tuesday")}.querySelector(".bot-best").textContent === "Recommended"`), "not said which answer is the better one");
    await screenshot("two-questions");
    await press(pick("Tuesday"));
    await waitFor(`${col("wait")}.querySelector(".bot-card-note")?.textContent === "Which hour?"`, 3000);
    await press(pick("Noon"));
    await waitFor(`!${col("wait")}.querySelector(".bot-card")`, 8000);
    await waitFor(`${messages}.textContent.includes("Tuesday") && ${messages}.textContent.includes("Noon")`, 8000);
  });

  await step("Files is a page: a table, a filter and the way back", async () => {
    await section("files");
    await waitFor(`!!document.querySelector(".files-page .files-entry")`, 8000);
    await screenshot("files");
    const r = await evaluate(`(() => { const p = document.querySelector(".files-page"), b = p.getBoundingClientRect(); return { box: [b.left, b.top, Math.round(b.right), Math.round(b.bottom)], w: innerWidth, h: innerHeight, crumbs: p.querySelector(".files-crumbs").innerText, names: [...p.querySelectorAll(".files-rows .files-name")].map((n) => n.textContent), back: ${shown(`document.querySelector(".files-page .phone-viewer-back")`)}, list: ${shown(`document.querySelector(".chat-menu-list")`)}, columns: [...p.querySelectorAll(".files-columns button")].filter((x) => x.getClientRects().length).map((x) => x.textContent) }; })()`);
    // On a computer it fills the sheet in the window's frame, 8 px from the other three edges.
    must(r.box.join() === (desk ? [52, 8, r.w - 8, r.h - 8] : [0, 0, r.w, r.h]).join() && r.crumbs === "Files" && !r.back, r);
    if (desk) must(!r.list && r.columns.join() === "Name,Date modified,Size,Kind", r);
    must(r.names[0] === "demo-app", r.names);
    await evaluate(`document.querySelector(".files-page .files-filter input").focus()`);
    await type("zzz");
    await waitFor(`document.querySelector(".files-page .files-rows").innerText.includes("No matches")`, 2000);
    await evaluate(`(() => { const f = document.querySelector(".files-page .files-filter input"); f.value = ""; f.dispatchEvent(new Event("input")); f.blur(); })()`);
    await press(`document.querySelector(".files-page .files-open")`);
    await waitFor(`document.querySelector(".files-crumbs").innerText.replace(/\\s+/g, " ").includes("demo-app") && document.querySelector(".files-page .files-rows")?.innerText.includes("plan.md")`, 5000);
    await screenshot("files-folder");
    await press(`[...document.querySelectorAll(".files-page .files-open")].find((b) => b.title === "plan.md")`);
    await waitFor(`!!document.querySelector(".files-page .phone-viewer-toggle") && document.querySelector(".files-crumbs").innerText.includes("plan.md")`, 5000);
    await screenshot("files-file");
    // Away and back: the file is still open; then the way up.
    await section("kanban");
    must(!await evaluate(shown(`document.querySelector(".files-page")`)), "Files is still on screen");
    await section("files");
    must(await evaluate(`document.querySelector(".files-crumbs").innerText.includes("plan.md")`), "the file is closed");
    if (desk) await press(`[...document.querySelectorAll(".files-crumbs button")][1]`); else await press(`document.querySelector(".files-page .phone-viewer-back")`);
    await waitFor(`[...document.querySelectorAll(".files-page .files-open")].some((b) => b.title === "plan.md")`, 5000);
    if (desk) await keys("Escape", 0); else await press(`document.querySelector(".files-page .phone-viewer-back")`);
    await waitFor(`document.querySelector(".files-crumbs").innerText === "Files" && [...document.querySelectorAll(".files-page .files-open")].some((b) => b.title === "demo-app")`, 5000);
    if (desk) { await keys("Escape", 0); await press(`document.querySelector(".files-page .files-rows")`); must(await evaluate(shown(`document.querySelector(".files-page .files-entry")`)), "Escape or a click closed Files"); }
  });

  let scout, writer;
  await step("Bots: an empty section, then a bot from the button", async () => {
    await section("bots");
    await drawer(false);
    await screenshot("bots-none");
    must(await evaluate(`${at}.page === "bots" && ${shown(`document.querySelector(".bot-none-new")`)}`), "no page for no bots");
    await press(`document.querySelector(".bot-none-new")`);
    await waitFor(`!!document.querySelector("dialog.bot-edit[open]")`, 3000);
    await evaluate(`document.querySelector(".bot-edit-name").focus()`); // a phone waits for the tap
    await type("Scout");
    await sleep(150);
    await press(`[...document.querySelectorAll(".bot-dialog-acts button")].find((b) => b.innerText.trim() === "Create")`);
    await waitFor(`window.__botHub.bots().length === 1 && !${at}.page`, 8000);
    scout = await evaluate(`window.__botHub.bots()[0].id`);
    must(await evaluate(`document.body.classList.contains("bot-own-chat")`), "its chat is not open");
    const r = await evaluate(`window.__botHub.send({ type: "botSave", bot: { name: "Writer", agent: "claude", look: { color: "#3b82f6" } } })`);
    must(r.ok, r);
    writer = r.id;
    await waitFor(`document.querySelectorAll(".bot-roster .bot-row").length === 2`, 5000);
    await drawer();
    await screenshot("bots");
    must(await evaluate(`document.querySelector(".chat-menu-title").innerText === "Bots" && !${shown(`document.querySelector(".chat-menu-list")`)} && document.querySelector(".bot-roster [aria-current]").dataset.bot === ${JSON.stringify(scout)}`), "the column is not the bots'");
  });
  await step("a bot's chat is in Bots only, and each section comes back to its own chat", async () => {
    await send("hello scout", "You said: hello scout");
    await waitFor(`document.querySelector('.bot-row[data-bot="${scout}"] .bot-row-last').textContent.includes("hello scout")`, 8000);
    await drawer();
    await screenshot("bots-chat");
    await press(`document.querySelector('.bot-row[data-bot="${writer}"]')`);
    await waitFor(`!${messages}?.innerText.includes("hello scout")`, 4000);
    await section("chats");
    await waitFor(`${messages}?.innerText.includes("slow sort the docs")`, 5000);
    const rows = await listed();
    must(rows.length && !rows.some((t) => /scout|writer/i.test(t)), rows);
    await section("bots");
    must(await evaluate(`document.querySelector(".bot-roster [aria-current]")?.dataset.bot === ${JSON.stringify(writer)}`), "not the bot it was left on");
    await press(`document.querySelector('.bot-row[data-bot="${scout}"]')`);
    await waitFor(`${messages}?.innerText.includes("hello scout")`, 5000);
    // Search finds chats, not a bot's.
    await evaluate(`window.__botSearch.open()`);
    await sleep(300);
    await type("hello");
    await sleep(1500);
    const found = await evaluate(`[...document.querySelectorAll(".phone-search-title")].map((t) => t.textContent)`);
    await evaluate(`window.__botSearch.close()`);
    must(found.some((t) => t.includes("hello one")) && !found.some((t) => /scout/i.test(t)), found);
  });
  await step("after a reload the first frame is Bots, with the bots and the same chat", async () => {
    await cdp("Page.reload", {});
    await waitFor(`document.querySelectorAll("#first-bots .bot-row, .bot-roster .bot-row").length === 2 && ${at}.section === "bots"`, 8000);
    await waitFor(opened, 20000);
    await waitFor(`${messages}?.innerText.includes("hello scout")`, 15000);
    must(await evaluate(`document.querySelectorAll(".bot-roster .bot-row").length === 2 && document.querySelector(".bot-roster [aria-current]")?.dataset.bot === ${JSON.stringify(scout)}`), "the column lost the bots");
    await waitFor("window.__botConnected() && window.__botHub.live()", 15000);
  });
  await step("a task for a bot is a prompt in its chat", async () => {
    await section("kanban");
    await press(`document.querySelector(".bot-board-new")`);
    await type("slow draft a post");
    await press(`document.querySelector('.bot-task .bot-choice[aria-label^="Agent:"]')`);
    await press(`document.querySelector('.bot-choice-item[data-value="bot:${writer}"]')`);
    must(await evaluate(`document.querySelectorAll(".bot-task .bot-choice:not([hidden])").length === 1`), "a bot has a model to pick");
    await screenshot("task-for-a-bot");
    await press(`document.querySelector(".bot-task-save")`);
    await waitFor(`!document.querySelector(".bot-task") && window.__botHub.board()[0]?.bot === ${JSON.stringify(writer)}`, 5000);
    if (desk) { const p = await evaluate(`(() => { const r = ${card("slow draft a post")}.getBoundingClientRect(); return { x: r.x + 60, y: r.y + 20 }; })()`); await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...p }); await sleep(250); await screenshot("start-button"); }
    await press(`${card("slow draft a post")}.querySelector(".bot-card-start")`);
    await waitFor(`${col("run")}.innerText.includes("Writer")`, 8000);
    must(await evaluate(`${at}.section`) === "kanban", "the board closed");
    await screenshot("bot-works");
    await waitFor(`!${col("run")}.innerText.includes("Writer")`, 30000);
    await waitFor(`${go("bots")}.querySelector("i").dataset.dot === "unseen"`, 5000).catch(async () => { throw new Error("Bots has no green dot: " + await dot("bots")); });
    if (!desk) await drawer();
    await screenshot("rail-dots");
    await evaluate(`window.__botPhone.openChat("bot-${writer}")`);
    await waitFor(`${at}.section === "bots" && !${at}.page && ${messages}?.innerText.includes("ends with the word done")`, 8000);
    must(await evaluate(`${messages}.innerText.split("ends with the word done").length`) === 2, "the reply is there twice");
    await waitFor(`!${go("bots")}.querySelector("i").dataset.dot`, 5000);
  });
  await step("New chat, a notification and a bot that goes keep to their sections", async () => {
    await evaluate(`document.getElementById("new-chat-btn").click()`);
    await waitFor(`${at}.section === "chats" && !document.body.classList.contains("bot-own-chat")`, 3000);
    // The list of a phone closes with the new chat.
    if (!desk) await sleep(600);
    await section("bots");
    const gone = await evaluate(`window.__botHub.send({ type: "botRemove", botId: ${JSON.stringify(writer)} })`);
    must(gone.ok, gone);
    await waitFor(`document.querySelectorAll(".bot-roster .bot-row").length === 1 && document.querySelector(".bot-roster [aria-current]")?.dataset.bot === ${JSON.stringify(scout)}`, 5000);
    must(await evaluate(`${at}.section === "bots" && !${at}.page`), "the section changed");
    await section("chats");
    must(!(await listed()).some((t) => /writer|scout/i.test(t)), await listed());
  });
  if (desk) await step("Ctrl 1 to 4, a closed list, and Settings from the rail", async () => {
    for (const [k, name] of [["3", "kanban"], ["4", "files"], ["1", "bots"], ["2", "chats"]]) { await keys(k); must(await evaluate(`${at}.section`) === name, k + " is not " + name); }
    await press(`document.querySelector(".desk-close")`);
    must(await evaluate(`document.body.classList.contains("desk-collapsed") && ${shown(go("bots"))} && !${shown(`document.querySelector(".chat-menu-list")`)}`), "the rail went with the list");
    await screenshot("collapsed");
    await press(`document.querySelector(".desk-open")`);
    await press(go("settings"));
    await waitFor(`!document.getElementById("settings-overlay").classList.contains("hidden")`, 3000);
    await keys("3");
    must(await evaluate(`${at}.section`) === "chats", "the section changed under Settings");
    await screenshot("settings");
    await keys("Escape", 0);
  });
}
// pwa.mjs hands over what the browser says when a drag starts.
export const drags = [];

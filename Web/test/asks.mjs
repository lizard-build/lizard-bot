// What an agent asks and what goes wrong, as the user meets them (Web/pwa/asks.inc.js, asks.css):
// pwa.mjs runs this alone as "asks" (a phone with --width 390), with the asks of fake-asks.mjs. The host
// answers those about a tool; a question and a plan the user wants to see are theirs.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export default async function asks({ step, evaluate, waitFor, screenshot, sleep, type, cdp, front, work, desk, reload }) {
  const input = `document.getElementById("composer-input")`;
  const chat = `document.querySelector(".chat-messages:not(.hidden)")`;
  const card = `${chat}.querySelector(".perm-card")`;
  const idle = `!document.getElementById("send-btn").classList.contains("busy")`;
  const button = (text, sel = ".bot-btn") => `[...${chat}.querySelectorAll(${JSON.stringify(sel)})].find((e) => e.getClientRects().length && e.textContent.trim().startsWith(${JSON.stringify(text)}))`;
  const buttons = `[...${card}.querySelectorAll(".bot-btn")].map((e) => e.textContent.trim()).join(" / ")`;
  const is = (got, want, what) => { if (got !== want) throw new Error(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`); };
  // The words come with the typewriter, some after the turn has ended.
  const says = (words) => waitFor(`${chat}.innerText.includes(${JSON.stringify(words)})`, 5000).catch(async () => { throw new Error(`no "${words}" in the chat: ` + (await evaluate(`${chat}.innerText`)).slice(-300)); });
  // A press that reaches what it is meant for.
  const press = async (expr) => {
    const at = await evaluate(`(() => { const e = ${expr}; if (!e) return null; e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2, top = document.elementFromPoint(x, y);
      return { x, y, hit: !!top && (e.contains(top) || top.contains(e)), top: top?.className || top?.tagName }; })()`);
    if (!at) throw new Error("nothing to press: " + expr);
    if (!at.hit) throw new Error(`${expr} is covered by ${at.top}`);
    await front();
    if (desk) for (const t of ["mouseMoved", "mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type: t, x: at.x, y: at.y, button: t === "mouseMoved" ? "none" : "left", clickCount: 1 });
    else { await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] }); await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
    await sleep(250);
  };
  const CODES = { Enter: 13, Escape: 27, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, " ": 32, 1: 49, 2: 50, 3: 51 };
  const key = async (k) => {
    const o = { key: k, code: k === " " ? "Space" : /\d/.test(k) ? "Digit" + k : k, windowsVirtualKeyCode: CODES[k] };
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...o, text: k === "Enter" ? "\r" : k.length === 1 ? k : undefined });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...o });
    await sleep(120);
  };
  const send = async (text) => {
    await evaluate(`${input}.focus()`);
    await type(text);
    await evaluate(`document.getElementById("send-btn").click()`);
  };
  const fresh = async () => { await evaluate(`document.getElementById("new-chat-btn").click()`); await sleep(600); };
  const ask = async (what) => { await send("ask " + what); await waitFor(`!!${card}`, 15000); await sleep(300); };
  const gone = async () => { await waitFor(`!${card}`, 5000); await waitFor(idle, 15000); };
  // Dots on the line's canvas.
  const drawn = `(() => { const c = ${chat}.querySelector(".turn-status canvas"); return !!c?.width && c.getContext("2d").getImageData(0, 0, c.width, c.height).data.some((v) => v > 0); })()`;
  const plans = `document.getElementById("mode-btn").getAttribute("aria-pressed") === "true"`;
  // The user wants a plan first: without it the host says yes to a plan as well.
  const wantPlan = async () => { if (!await evaluate(plans)) await evaluate(`document.getElementById("mode-btn").click()`); await waitFor(plans, 3000); };
  // Text in a card is as big as the chat's: the three sizes of phone.css, by what the text is.
  const SIZE = desk ? { body: "14px", sub: "13px", small: "12px" } : { body: "17px", sub: "15px", small: "13px" };
  const sized = async (what, want) => {
    const got = await evaluate(`Object.fromEntries(${JSON.stringify(Object.keys(want))}.map((s) => { const e = [...${chat}.querySelectorAll(s)].find((e) => e.getClientRects().length); return [s, e ? getComputedStyle(e).fontSize : "not there"]; }))`);
    is(JSON.stringify(got), JSON.stringify(Object.fromEntries(Object.entries(want).map(([s, role]) => [s, SIZE[role]]))), "The sizes of " + what);
  };
  const lines = `[...${chat}.querySelectorAll(".tool-group-summary")].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim()).join(" | ")`;

  await step("asks: the line under a reply says what the agent does now", async () => {
    await fresh();
    // Every word the line had, in order, and the sign beside it.
    await evaluate(`(() => { window.steps = []; window.signs = {}; clearInterval(window.stepsTimer); window.stepsTimer = setInterval(() => { const line = ${chat}?.querySelector(".turn-status.running"), w = line?.querySelector(".ts-word")?.textContent; if (w && w !== steps.at(-1)) { steps.push(w); signs[w] = line.querySelector("canvas").dataset.sign; }
      const meta = line?.querySelector(".ts-meta")?.textContent; if (meta && meta !== metas.at(-1)) metas.push(meta); if (line?.querySelector("[data-old]")) rolls++;
      const reply = line?.previousElementSibling?.querySelector(".assistant-body"), c = line?.querySelector("canvas")?.getBoundingClientRect(); if (reply && c) window.lineAt = [Math.round(c.left), Math.round(c.top + c.height / 2 - reply.getBoundingClientRect().top)].join(); }, 40); window.metas = []; window.rolls = 0; })()`);
    await send("do it one by one");
    await waitFor(`window.steps.at(-1)?.startsWith("Checking the format")`, 20000);
    const box = await evaluate(`(() => { const line = ${chat}.querySelector(".turn-status.running"), [word, meta] = [line.querySelector(".ts-word"), line.querySelector(".ts-meta")].map((e) => e.getBoundingClientRect());
      return { fits: line.scrollWidth <= line.clientWidth && meta.right <= innerWidth, oneLine: word.height < 30 && Math.abs(word.top - meta.top) < 4, link: !!line.querySelector("a"), tokens: /tokens/.test(line.textContent), drawn: ${drawn}, size: [getComputedStyle(line.querySelector(".ts-word")).fontSize, line.querySelector("canvas").offsetWidth, line.querySelector("canvas").width / devicePixelRatio].join() }; })()`);
    is(JSON.stringify(box), JSON.stringify({ fits: true, oneLine: true, link: false, tokens: !!desk, drawn: true, size: desk ? "13px,20,20" : "15px,26,26" }), "The line");
    await screenshot("step");
    await waitFor(`window.steps.includes("Writing") && ${idle}`, 30000);
    // A check for a moment where the line was, then the reply's buttons in the same place.
    await waitFor(`${chat}.querySelector(".msg-footer .bot-done canvas")?.dataset.sign === "done"`, 1000);
    const foot = `[...${chat}.querySelectorAll(".msg-footer")].at(-1)`, copy = `(() => { const f = ${foot}, c = f.querySelector(".msg-action"), s = getComputedStyle(c); return [getComputedStyle(f).opacity, s.opacity, s.pointerEvents, f.offsetHeight, c.getBoundingClientRect().left >= 0].join(); })()`;
    is(await evaluate(`${foot}.querySelector(".ts-word").textContent + (${chat}.querySelector(".turn-status") ? ", and a line" : "") + (/^\\d+s$/.test(${foot}.querySelector(".ts-meta").textContent) ? ", with its time" : "")`), "Done, with its time", "The end");
    is(await evaluate(copy), `1,0,none,${desk ? 24 : 36},true`, "The buttons under the check");
    const at = `(() => { const c = ${chat}.querySelector(".bot-done canvas").getBoundingClientRect(), b = ${foot}.closest(".assistant-body").getBoundingClientRect(); return [Math.round(c.left), Math.round(c.top + c.height / 2 - b.top)].join(); })()`;
    const lineAt = await evaluate("window.lineAt"), doneAt = await evaluate(at);
    is(doneAt, lineAt, "The check is where the line's sign was");
    await sleep(700);
    await screenshot("step-done");
    await waitFor(`!${chat}.querySelector(".bot-done")`, 4000);
    await sleep(400);
    is(await evaluate(copy), `1,1,auto,${desk ? 24 : 36},true`, "The buttons after the check");
    await screenshot("step-buttons");
    await evaluate("clearInterval(window.stepsTimer)");
    // The time goes up a second at a time and its digits roll; the tokens only go up.
    const metas = await evaluate("window.metas"), odd = metas.filter((m) => !/^\d+s( · [\d,]+ tokens)?$/.test(m)), up = (list) => list.every((n, i) => !i || n >= list[i - 1]);
    const secs = [...new Set(metas.map((m) => parseInt(m)))], tokens = metas.map((m) => +(/([\d,]+) tokens/.exec(m)?.[1].replace(/,/g, "") || 0));
    is(JSON.stringify([odd, secs.every((n, i) => !i || n === secs[i - 1] + 1), up(tokens), await evaluate("rolls > 0")]), "[[],true,true,true]", "The time and the tokens: " + metas.join(" | "));
    const all = await evaluate("window.steps"), tools = all.filter((s) => s !== "Thinking" && !s.startsWith("Starting"));
    is(tools.join(" | "), ["Reading session.ts", "Running npm test", "Checking the format of the changed files", "Calling api.example.com", "Using browser: open page", "Writing a file", "Writing notes.md", "Writing"].join(" | "), "The steps");
    is(all[all.indexOf("Reading session.ts") - 1] + " | " + all[all.indexOf("Running npm test") - 1], "Thinking | Thinking", "Between the steps");
    is(JSON.stringify(await evaluate("[...new Set(steps)].filter((s) => !s.startsWith('Starting')).map((s) => signs[s])")), JSON.stringify(["think", "read", "run", "run", "run", "web", "write", "write", "write"]), "The signs");
  });

  await step("asks: a turn that is stopped leaves no check", async () => {
    await fresh();
    await send("do it one by one");
    await waitFor(`${chat}.querySelector(".turn-status.running .ts-word")?.textContent.startsWith("Running")`, 20000);
    // Past a minute the seconds keep two digits.
    const time = `${chat}.querySelector(".turn-status.running .bot-time")`;
    await evaluate(`Date.now = ((now) => () => now() + 65000 - parseInt(${time}.textContent) * 1000)(window.realNow = Date.now)`);
    await waitFor(`/^1m 0[5-9]s$/.test(${time}?.textContent) && !${time}.querySelector("[data-old]")`, 3000);
    await evaluate("Date.now = realNow");
    await evaluate(`window.checks = 0; window.checksTimer = setInterval(() => { if (${chat}?.querySelector(".bot-done")) checks++; }, 20)`);
    await evaluate(`document.getElementById("send-btn").click()`);
    await waitFor(`${idle} && !${chat}.querySelector(".turn-status")`, 10000);
    await sleep(400);
    is(await evaluate("clearInterval(checksTimer), checks"), 0, "Checks after a stop");
  });

  await step("asks: a tool claude asks about needs no yes; its row says what it did", async () => {
    await fresh();
    for (const what of ["bash", "edit", "mcp"]) {
      const yes = `${chat}.innerText.split("Heard yes.").length`, before = await evaluate(yes);
      await send("ask " + what);
      await waitFor(`${yes} > ${before} && ${idle}`, 15000);
      if (await evaluate(`!!${card} || !!${chat}.querySelector(".bot-waits")`)) throw new Error("it asked about " + what);
    }
    is((await evaluate(lines)).split(" | ").slice(0, 2).join(" | "), "Ran a command | Made an edit", "The lines");
    const row = `[...${chat}.querySelectorAll(".tool-card")].at(-1)`;
    is(await evaluate(`${row}.querySelector(".tool-name").textContent`), "browser · open page", "The row's name");
    is(await evaluate(`${row}.querySelector(".tool-summary").textContent`), "https://lizard.build/docs", "The row's words");
    await screenshot("no-ask");
  });
  await step("asks: an edit while a plan is wanted is refused, and the chat says that it did not happen", async () => {
    await fresh();
    await wantPlan();
    await send("ask edit");
    await says("Heard no.");
    await waitFor(idle, 15000);
    if (await evaluate(`!!${card}`)) throw new Error("it asked");
    is(await evaluate(`getComputedStyle([...${chat}.querySelectorAll(".tool-head")].at(-1), "::after").content`), '"Not allowed"', "The row of a refused tool");
    is(await evaluate(lines), "Not allowed to make an edit", "Its line");
    await screenshot("refused");
  });
  await step("asks: a plan is in the chat, under its own name, with its answers in reach", async () => {
    await fresh();
    await wantPlan();
    await ask("plan");
    is(await evaluate(`${card}.querySelector(".perm-title").textContent.trim()`), "Sessions that last a week", "The title");
    is(await evaluate(buttons), "Approve plan / Change it", "The answers");
    await says("The staging domain has no HTTPS.");
    is(await evaluate(`${chat}.innerText.split("Sessions that last a week").length - 1`), 1, "Times the plan's name shows");
    const at = await evaluate(`(() => { const r = ${button("Change it")}.getBoundingClientRect(); return r.bottom <= document.querySelector(".composer").getBoundingClientRect().top + 1; })()`);
    if (!at) throw new Error("the answers are under the composer");
    await screenshot("plan");
    await sized("a plan", { ".md p": "body", ".perm-title": "body", ".bot-plan .md": "body", ".bot-btn": "body" });
    await press(button("Approve plan"));
    await gone();
    await says("Heard yes with mode bypassPermissions.");
    await waitFor(`!(${plans})`, 3000);
  });
  await step("asks: Change it goes back to the composer, and the chat still plans", async () => {
    await wantPlan();
    await ask("plan");
    await press(button("Change it"));
    await gone();
    if (await evaluate(`!!${chat}.querySelector(".bot-waits")`)) throw new Error("a line still waits for the answer");
    if (!await evaluate(plans)) throw new Error("the switch went off with a no");
    if (desk) is(await evaluate("document.activeElement.id"), "composer-input", "The focus after Change it");
  });
  const chosen = `[...${card}.querySelectorAll(".ask-opt.selected, .ask-opt.checked")].filter((e) => e.getClientRects().length).map((e) => e.querySelector(".ask-opt-title").textContent).join(" + ")`;
  await step("asks: a question is asked once; an answer is chosen, then sent", async () => {
    await fresh();
    await ask("question");
    is(await evaluate(`${chat}.innerText.split("Which database should the app use?").length - 1`), 1, "Times the question shows");
    is(await evaluate(buttons), "Next / Dismiss", "The answers");
    await screenshot("question");
    await sized("a question", { ".md p": "body", ".bot-ask-q .perm-title": "small", ".ask-step": "small", ".ask-question": "body", ".ask-opt-title": "body", ".ask-opt-desc": "sub", ".bot-best": "small", ".ask-other-input": "body", ".bot-btn": "body" });
    await press(button("Redis", ".ask-opt"));
    is(await evaluate(chosen), "Redis", "Chosen after a press");
    if (!await evaluate(`${card}.innerText.includes("Which database")`)) throw new Error("a press on an answer sent it");
    await press(button("Next"));
    await waitFor(`${card}.innerText.includes("Which regions do you want?")`, 3000);
    is(await evaluate(`${button("Send")}.disabled`), true, "Send with nothing chosen");
    await press(button("us-east-1", ".ask-opt"));
    await press(button("eu-west-1", ".ask-opt"));
    is(await evaluate(`[...${card}.querySelectorAll(".ask-opt.checked")].length`), 2, "Regions chosen");
    await screenshot("question-many");
    await press(button("Send"));
    await gone();
    await says("Heard yes: Redis / us-east-1, eu-west-1.");
    is(await evaluate(`${chat}.innerText.split("Which database should the app use?").length - 1`), 1, "Times the question shows after the answer");
    await screenshot("question-answered");
    await sized("its record", { ".ask-block-head": "sub", ".ask-block-q": "body", ".ask-answer": "sub" });
  });
  await step("asks: an answer of your own goes in the field under the others", async () => {
    await ask("question");
    await press(`${card}.querySelector(".ask-other-input")`);
    is(await evaluate(`${button("Next")}.disabled`), true, "Next with the field empty");
    await type("MySQL, we have it already");
    is(await evaluate(`${button("Next")}.disabled`), false, "Next is off with words in the field");
    await screenshot("question-own");
    await press(button("Next"));
    await waitFor(`${card}.innerText.includes("Which regions do you want?")`, 3000);
    await press(button("us-east-1", ".ask-opt"));
    await press(`${card}.querySelector(".ask-other-input")`);
    await type("ap-south-1");
    await press(button("Send"));
    await gone();
    await says("Heard yes: MySQL, we have it already / us-east-1, ap-south-1.");
  });
  await step("asks: Dismiss answers nothing and leaves the record", async () => {
    await ask("question");
    await press(button("Dismiss"));
    await gone();
    await waitFor(`!!${chat}.querySelector(".ask-block .ask-dismissed")`, 3000);
    if (await evaluate(`!!${chat}.querySelector(".bot-waits")`)) throw new Error("the record still waits");
  });
  if (desk) await step("asks: the keyboard answers, and the pointer passing over does not", async () => {
    await wantPlan();
    await ask("plan");
    const lit = `${card}.querySelector(".perm-opt.selected").textContent.trim()`;
    is(await evaluate(lit), "Approve plan", "Lit at first");
    const at = await evaluate(`(() => { const r = ${button("Change it")}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at[0], y: at[1], button: "none" });
    await sleep(200);
    is(await evaluate(lit), "Approve plan", "Lit under the pointer");
    await key("ArrowRight");
    is(await evaluate(lit), "Change it", "Lit after an arrow");
    await key("ArrowLeft");
    await key("Enter");
    await gone();
    await waitFor(`!(${plans})`, 3000);
    await wantPlan();
    await ask("plan");
    await key("2");
    await gone();
    await ask("question");
    await key("ArrowDown");
    await screenshot("question-keys");
    is(await evaluate(chosen), "SQLite on a volume", "Chosen after an arrow");
    await key("Enter");
    await waitFor(`${card}.innerText.includes("Which regions do you want?")`, 3000);
    await key("Escape");
    await gone();
  });
  await step("asks: an ask outlives a reload, still without a line that says it is done", async () => {
    await fresh();
    await wantPlan();
    await ask("plan");
    is(await evaluate(lines), "", "The plan's line before the answer");
    await reload();
    await waitFor(`!!${chat} && !!${card}`, 20000);
    await sleep(1500);
    is(await evaluate(buttons), "Approve plan / Change it", "The answers after a reload");
    is(await evaluate(lines), "", "The plan's line after a reload");
    await press(button("Approve plan"));
    await gone();
    is(await evaluate(lines), "Wrote a plan", "The plan's line after the answer");
  });
  await step("asks: Stop takes the ask away and the chat tells the rest", async () => {
    await ask("question");
    await evaluate(`document.getElementById("send-btn").click()`);
    await gone();
    await sleep(300);
    if (await evaluate(`!!${chat}.querySelector(".bot-waits")`)) throw new Error("a line still waits for an ask that is gone");
  });
  await step("asks: Diffs lies over the chat, so it closes for an ask", async () => {
    // A repository beside the chat's folder: how chats in /workspace are (as in bar.mjs).
    const site = join(work, "site"), git = (...a) => execFileSync("git", ["-C", site, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { stdio: "ignore" });
    mkdirSync(site, { recursive: true });
    writeFileSync(join(site, "a.txt"), "one\ntwo\n"); writeFileSync(join(site, "b.txt"), "x\n");
    git("init", "-q", "-b", "main"); git("add", "."); git("commit", "-qm", "one"); git("checkout", "-qb", "fix/header");
    await fresh();
    await send("work in site");
    await waitFor(`!!document.querySelector(".git-stat-add")?.getClientRects().length && ${idle}`, 15000);
    await press(`document.querySelector(".git-stat-add")`);
    const open = `!document.getElementById("git-diff-drawer").classList.contains("hidden")`;
    await waitFor(open, 5000);
    await send("ask question");
    await waitFor(`!!${card}`, 15000);
    await waitFor(`!(${open})`, 3000);
    await sleep(400);
    await press(button("Dismiss"));
    await gone();
  });
  await step("asks: the agent's plan is a list with marks, not JSON", async () => {
    await fresh();
    await send("todo list");
    await waitFor(`!!${chat}.querySelector(".bot-todos")`, 15000);
    await waitFor(idle, 15000);
    const head = `${chat}.querySelector(".tool-group-head")`;
    if (!await evaluate(`!!${chat}.querySelector(".bot-todos").getClientRects().length`)) await press(head);
    is(await evaluate(`[...${chat}.querySelectorAll(".bot-todo")].map((e) => e.className.replace("bot-todo", "").trim() + ":" + e.textContent).join(" / ")`), "done:Find why sessions end / now:Renewing the cookie / :Run the tests", "The plan");
    is(await evaluate(`${chat}.querySelector(".tool-card .tool-summary").textContent`), "1 of 3 done", "Its line");
    await screenshot("todo");
    await sized("the list", { ".tool-group-summary": "sub", ".tool-name": "sub", ".tool-summary": "sub", ".bot-todos": "sub" });
  });
  await step("asks: a limit says which one and when it ends", async () => {
    await fresh();
    await send("limit warn");
    await waitFor(`${chat}.innerText.includes("You've used 87% of the 5-hour limit. It resets at ")`, 15000);
    await waitFor(idle, 15000);
    await send("limit hit");
    await waitFor(`${chat}.innerText.includes("You reached the 5-hour limit")`, 15000);
    await waitFor(idle, 15000);
    await screenshot("limit");
  });
  await step("asks: a picture the API could not open is a line, not an error", async () => {
    await fresh();
    await send("read the broken picture");
    await waitFor(`${chat}.innerText.includes("Skipped a picture that did not open")`, 15000);
    await waitFor(idle, 15000);
    await sleep(500);
    await screenshot("left-out");
    if (await evaluate(`!!${chat}.querySelector(".bot-trouble")`) || /API Error|Re-read/.test(await evaluate(`${chat}.innerText`))) throw new Error(await evaluate(`${chat}.innerText`));
    return await evaluate(`${chat}.querySelector(".bot-left-out").textContent`);
  });
  await step("asks: an error of the API is in words, and Try again sends once", async () => {
    await send("api error");
    await waitFor(`!!${button("Try again")}`, 15000);
    await says("is overloaded right now");
    if (/overloaded_error|API Error/.test(await evaluate(`${chat}.innerText`))) throw new Error("the raw error shows");
    await sleep(700);
    await screenshot("api-error");
    await sized("an error", { ".bot-trouble-title": "body", ".bot-trouble-text": "sub", ".bot-trouble-act": "body" });
    await press(button("Try again"));
    await waitFor(`${chat}.innerText.includes("You said: Try again")`, 15000);
    is(await evaluate(`${chat}.querySelectorAll(".bot-trouble-act").length`), 0, "Buttons left after the next prompt");
  });
}

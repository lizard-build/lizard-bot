// What an agent asks and what goes wrong, as the user meets them (Web/pwa/asks.inc.js, asks.css):
// pwa.mjs runs this alone as "asks" (a phone with --width 390), with the asks of fake-asks.mjs.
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
  const mode = `document.getElementById("mode-btn").textContent.trim()`;
  const lines = `[...${chat}.querySelectorAll(".tool-group-summary")].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim()).join(" | ")`;

  await step("asks: a command is shown whole, with its answers as buttons", async () => {
    await fresh();
    await ask("bash");
    is(await evaluate(`${card}.querySelector(".perm-title").textContent.trim()`), "Run this command?", "The title");
    is(await evaluate(buttons), "Allow / Always allow in this chat / Don't allow", "The answers");
    const seen = await evaluate(`(() => { const c = ${card}, code = c.querySelector(".code-block"), r = c.getBoundingClientRect(), over = document.querySelector(".composer").getBoundingClientRect();
      return { cut: code.scrollWidth > code.clientWidth + 1, whole: code.innerText.includes("--base main"), under: r.bottom > over.top + 1, wide: r.right > innerWidth }; })()`);
    if (seen.cut || !seen.whole || seen.under || seen.wide) throw new Error(JSON.stringify(seen));
    // The command has not run: the chat must not say that it did.
    is(await evaluate(lines), "", "The tool's line before the answer");
    if (/[{}]|\\n|esc\b/i.test(await evaluate(`${card}.innerText`))) throw new Error("not in plain words: " + await evaluate(`${card}.innerText`));
    await screenshot("bash");
  });
  await step("asks: Allow runs it, and only then the chat says so", async () => {
    await press(button("Allow"));
    await gone();
    await says("Heard yes.");
    is(await evaluate(lines), "Ran a command", "The tool's line");
  });
  await step("asks: Always allow sends the rule along", async () => {
    await ask("bash");
    await press(button("Always allow"));
    await gone();
    await says("Heard yes with addRules Bash");
  });
  await step("asks: Don't allow stops the turn, and the chat says that it did not run", async () => {
    await ask("fetch");
    is(await evaluate(`${card}.querySelector(".perm-title").textContent.trim()`), "Open this page?", "The title");
    await screenshot("fetch");
    await press(button("Don't allow"));
    await gone();
    if (await evaluate(`!!${chat}.querySelector(".bot-waits")`)) throw new Error("a line still waits for the answer");
    const at = await evaluate(`(() => { const g = [...${chat}.querySelectorAll(".tool-group")].at(-1), h = g.querySelector(".tool-head"); return { failed: getComputedStyle(h, "::after").content }; })()`);
    is(at.failed, '"Not allowed"', "The row of a refused tool");
    is((await evaluate(lines)).split(" | ").at(-1), "Not allowed to open a page", "Its line");
  });
  await step("asks: a tool of a server reads as words, its input only when opened", async () => {
    await ask("mcp");
    is(await evaluate(`${card}.querySelector(".perm-title").textContent.trim()`), "Use browser?", "The title");
    is(await evaluate(`[...${card}.querySelectorAll(".bot-input-row")].map((e) => e.children[0].textContent + "=" + e.children[1].textContent).join(" ")`), "url=https://lizard.build/docs wait=true", "Its input");
    await screenshot("mcp");
    await press(button("Allow"));
    await gone();
    const row = `[...${chat}.querySelectorAll(".tool-card")].at(-1)`;
    is(await evaluate(`${row}.querySelector(".tool-name").textContent`), "browser · open page", "The row's name");
    is(await evaluate(`${row}.querySelector(".tool-summary").textContent`), "https://lizard.build/docs", "The row's words");
  });
  await step("asks: an edit shows its lines whole; all edits are allowed with one press", async () => {
    await ask("edit");
    is(await evaluate(buttons), "Allow / Allow all edits / Don't allow", "The answers");
    const wide = await evaluate(`(() => { const d = ${card}.querySelector(".diff"); return d.scrollWidth - d.clientWidth; })()`);
    if (wide > 1) throw new Error("lines run off the card by " + wide);
    await screenshot("edit");
    await press(button("Allow all edits"));
    await gone();
    await says("Heard yes with mode acceptEdits.");
    await waitFor(`/accept/i.test(${mode})`, 3000);
    return evaluate(mode);
  });
  await step("asks: a plan is in the chat, under its own name, with its answers in reach", async () => {
    await fresh();
    await ask("plan");
    is(await evaluate(`${card}.querySelector(".perm-title").textContent.trim()`), "Sessions that last a week", "The title");
    is(await evaluate(buttons), "Approve plan / Approve and allow edits / Change it", "The answers");
    await says("The staging domain has no HTTPS.");
    is(await evaluate(`${chat}.innerText.split("Sessions that last a week").length - 1`), 1, "Times the plan's name shows");
    const at = await evaluate(`(() => { const r = ${button("Change it")}.getBoundingClientRect(); return r.bottom <= document.querySelector(".composer").getBoundingClientRect().top + 1; })()`);
    if (!at) throw new Error("the answers are under the composer");
    await screenshot("plan");
    await press(button("Approve and allow edits"));
    await gone();
    await says("Heard yes with mode acceptEdits.");
    await waitFor(`/accept/i.test(${mode})`, 3000);
  });
  await step("asks: Approve plan goes on with questions before edits, Change it goes back to the composer", async () => {
    await ask("plan");
    await press(button("Approve plan"));
    await gone();
    await says("Heard yes.");
    await waitFor(`!/accept|plan/i.test(${mode})`, 3000);
    await ask("plan");
    await press(button("Change it"));
    await gone();
    if (desk) is(await evaluate("document.activeElement.id"), "composer-input", "The focus after Change it");
  });
  const chosen = `[...${card}.querySelectorAll(".ask-opt.selected, .ask-opt.checked")].filter((e) => e.getClientRects().length).map((e) => e.querySelector(".ask-opt-title").textContent).join(" + ")`;
  await step("asks: a question is asked once; an answer is chosen, then sent", async () => {
    await fresh();
    await ask("question");
    is(await evaluate(`${chat}.innerText.split("Which database should the app use?").length - 1`), 1, "Times the question shows");
    is(await evaluate(buttons), "Next / Dismiss", "The answers");
    await screenshot("question");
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
    await ask("bash");
    const lit = `${card}.querySelector(".perm-opt.selected").textContent.trim()`;
    is(await evaluate(lit), "Allow", "Lit at first");
    const at = await evaluate(`(() => { const r = ${button("Don't allow")}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at[0], y: at[1], button: "none" });
    await sleep(200);
    is(await evaluate(lit), "Allow", "Lit under the pointer");
    await key("ArrowRight");
    is(await evaluate(lit), "Always allow in this chat", "Lit after an arrow");
    await key("ArrowLeft");
    await key("Enter");
    await gone();
    await ask("bash");
    await key("3");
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
  await step("asks: an ask outlives a reload, still without a line that says it ran", async () => {
    await fresh();
    await ask("bash");
    await reload();
    await waitFor(`!!${chat} && !!${card}`, 20000);
    await sleep(1500);
    is(await evaluate(buttons), "Allow / Always allow in this chat / Don't allow", "The answers after a reload");
    is(await evaluate(lines), "", "The tool's line after a reload");
    await press(button("Allow"));
    await gone();
    is(await evaluate(lines), "Ran a command", "The tool's line after the answer");
  });
  await step("asks: Stop takes the ask away and the chat tells the rest", async () => {
    await ask("bash");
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
    await send("ask bash");
    await waitFor(`!!${card}`, 15000);
    await waitFor(`!(${open})`, 3000);
    await sleep(400);
    await press(button("Allow"));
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
  await step("asks: an error of the API is in words, and Try again sends once", async () => {
    await send("api error");
    await waitFor(`!!${button("Try again")}`, 15000);
    await says("is overloaded right now");
    if (/overloaded_error|API Error/.test(await evaluate(`${chat}.innerText`))) throw new Error("the raw error shows");
    await sleep(700);
    await screenshot("api-error");
    await press(button("Try again"));
    await waitFor(`${chat}.innerText.includes("You said: Try again")`, 15000);
    is(await evaluate(`${chat}.querySelectorAll(".bot-trouble-act").length`), 0, "Buttons left after the next prompt");
  });
}

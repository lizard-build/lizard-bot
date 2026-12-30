// The line over the composer as the user meets it: the branch, the changes, and what works in the
// background (agents and commands). pwa.mjs runs this alone as "bar" (a phone with --width 390),
// with a stand-in claude that sends what the real one does (fake-tasks.mjs).
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export default async function bar({ step, evaluate, waitFor, screenshot, sleep, type, cdp, front, work, desk, reload }) {
  const input = `document.getElementById("composer-input")`;
  const messages = `document.querySelector(".chat-messages:not(.hidden)")`;
  const cards = `[...document.querySelectorAll("#tasks-drawer-body .task-card")].map((c) => c.querySelector(".task-card-title").textContent + ": " + c.querySelector(".task-card-status").textContent)`;
  const card = (title) => `[...document.querySelectorAll("#tasks-drawer-body .task-card")].find((c) => c.querySelector(".task-card-title").textContent === ${JSON.stringify(title)})`;
  const count = `document.querySelector("#git-tasks .task-seg-n, .task-seg-n")?.textContent || "0"`;
  const label = `[...document.querySelectorAll("#git-status-bar .git-branch-name, .bot-bar-place, #git-bar-branch")].map((e) => e.innerText.trim()).filter(Boolean).join(" ")`;
  const idle = `!document.getElementById("send-btn").classList.contains("busy")`;
  const git = (dir, ...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const click = async (expr) => {
    const at = await evaluate(`(() => { const e = ${expr}; if (!e) return null; e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    if (!at) throw new Error("nothing to press: " + expr);
    await front();
    if (desk) for (const t of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type: t, x: at.x, y: at.y, button: "left", clickCount: 1 });
    else { await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] }); await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
    await sleep(350);
  };
  const send = async (text, reply) => {
    await evaluate(`${input}.focus()`);
    await type(text);
    await evaluate(`document.getElementById("send-btn").click()`);
    if (reply) await waitFor(`${messages}?.innerText.includes(${JSON.stringify(reply)}) && ${idle}`, 20000);
  };
  const drawer = async (open) => {
    if (await evaluate(`document.getElementById("tasks-drawer").classList.contains("hidden")`) === open) await click(`document.getElementById("git-tasks-chip") || document.querySelector(".tasks-chip")`);
    await waitFor(`document.getElementById("tasks-drawer").classList.contains("hidden") === ${!open}`, 3000);
  };
  // What ended is folded away while something runs.
  const finished = async (open = true) => {
    if (await evaluate(`document.querySelector("#tasks-drawer-body .finished-toggle").getAttribute("aria-expanded")`) !== String(open)) await click(`document.querySelector("#tasks-drawer-body .finished-toggle")`);
  };
  const unfold = async (title) => { if (!await evaluate(`${card(title)}.classList.contains("opened")`)) await click(`${card(title)}.querySelector(".task-card-hit")`); };
  const words = (title) => evaluate(`${card(title)}.innerText.replace(/\\s+/g, " ").trim()`);
  const until = (expr, ms, what) => waitFor(expr, ms).catch(async () => { throw new Error(what + ": " + JSON.stringify(await evaluate(cards)) + ", the count says " + await evaluate(count)); });

  // On a phone: only the two buttons, on the right, each with room for a thumb; Diffs says whose
  // the changes are, and a finger beside the buttons moves the chat.
  const phoneBar = async () => {
    const r = await evaluate(`(() => { const bar = document.getElementById("git-status-bar"), box = document.querySelector(".composer-box").getBoundingClientRect(), b = document.getElementById("git-status-badge").getBoundingClientRect(), t = document.getElementById("git-tasks-chip").getBoundingClientRect();
      const hit = (x, y) => document.elementFromPoint(x, y); return { text: bar.innerText.trim(), of: document.querySelector("#git-diff-drawer-head .git-diff-drawer-title").dataset.of || "",
        right: box.right - t.right, over: box.top - b.bottom, apart: t.left - b.right, high: hit(b.x + b.width / 2, b.top - 4)?.id, beside: !!hit(box.left + 30, b.top + 17)?.closest(".chat-messages"), field: hit(box.left + box.width / 2, box.top + 20)?.id }; })()`);
    if (/site/.test(r.text) || r.of !== "site · fix/header" || r.right < 0 || r.right > 12 || r.over < 4 || r.apart < 4 || r.high !== "git-status-badge" || !r.beside || r.field !== "composer-input") throw new Error(JSON.stringify(r));
    return r.text.replace(/\s+/g, " ") + ", in Diffs: " + r.of;
  };

  // A repository beside the chat's folder, which has none: how chats in /workspace are.
  const site = join(work, "site");
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "a.txt"), "one\ntwo\n");
  writeFileSync(join(site, "b.txt"), "x\n");
  writeFileSync(join(site, "long.txt"), Array.from({ length: 400 }, (_, i) => "line " + i).join("\n") + "\n");
  git(site, "init", "-q", "-b", "main"); git(site, "add", "."); git(site, "commit", "-qm", "one"); git(site, "checkout", "-qb", "fix/header");
  writeFileSync(join(site, "long.txt"), Array.from({ length: 400 }, (_, i) => i % 8 ? "line " + i : "changed " + i).join("\n") + "\n");

  await step("bar: a command alone is open: what it prints, and what it uses", async () => {
    await send("watch the site", "The site is being watched.");
    await waitFor(`${count} === "1"`, 5000);
    await drawer(true);
    const out = `${card("Watch the site")}.querySelector(".task-card-out")`, facts = `${card("Watch the site")}?.querySelector(".task-card-facts")?.innerText.replace(/\\s+/g, " ")`;
    await waitFor(`${out}?.innerText.includes("GET /page-2 200")`, 6000);
    await waitFor(`/Started \\d.*Last output (now|\\ds ago) Port \\d+ CPU (<1|\\d+)% Memory \\d+ MB/.test(${facts})`, 6000).catch(async () => { throw new Error(await evaluate(facts)); });
    if (!await evaluate(`${out}.innerText.startsWith("$ npm run site")`)) throw new Error(await evaluate(`${out}.innerText`));
    await waitFor(`+/CPU (\\d+)%/.exec(${facts})?.[1] > 1`, 8000).catch(async () => { throw new Error("it works all the time: " + await evaluate(facts)); });
    await screenshot("command-open");
    // The output goes on under it: at its end it follows, read further up it stays.
    const place = `({ top: ${out}.scrollTop, left: ${out}.scrollHeight - ${out}.clientHeight - ${out}.scrollTop })`;
    await waitFor(`${out}.scrollHeight > ${out}.clientHeight + 40`, 15000);
    if ((await evaluate(place)).left > 2) throw new Error("it does not follow the output: " + JSON.stringify(await evaluate(place)));
    await evaluate(`${out}.scrollTop = 5`);
    await sleep(2500);
    if ((await evaluate(place)).top !== 5) throw new Error("it moved someone who reads further up: " + JSON.stringify(await evaluate(place)));
    return await evaluate(facts);
  });
  await step("bar: closed, the row has the newest line, and the panel is as tall as its rows", async () => {
    await click(`${card("Watch the site")}.querySelector(".task-card-hit")`);
    const line = `${card("Watch the site")}.querySelector(".bot-task-doing").textContent`, was = await evaluate(line);
    if (!/^GET \/page-\d+ 200$/.test(was)) throw new Error(was);
    await waitFor(`${line} !== ${JSON.stringify(was)}`, 5000);
    await screenshot("command-closed");
    const r = await evaluate(`(() => { const d = document.getElementById("tasks-drawer").getBoundingClientRect(), b = document.getElementById("tasks-drawer-body"); return { height: d.height, short: b.scrollHeight - b.clientHeight, chat: document.querySelector(".chat-stack").getBoundingClientRect().height }; })()`);
    if (r.short > 1 || r.height > 200 || r.height > r.chat / 2) throw new Error(JSON.stringify(r));
    return `${was}; ${Math.round(r.height)} px of ${Math.round(r.chat)}`;
  });
  await step("bar: a stopped command keeps what it printed", async () => {
    await click(`${card("Watch the site")}.querySelector(".task-card-stop")`);
    await until(`${cards}.includes("Watch the site: Stopped")`, 5000, "after Stop");
    await unfold("Watch the site");
    await waitFor(`/GET \\/page-\\d+ 200$/.test(${card("Watch the site")}.querySelector(".task-card-out").innerText.trim())`, 4000).catch(async () => { throw new Error(await words("Watch the site")); });
    const said = await words("Watch the site");
    if (/CPU|killed/.test(said) || !/Ended \d/.test(said)) throw new Error(said);
    await screenshot("command-stopped");
    await click(`document.querySelector("#tasks-drawer-body .finished-clear")`);
    await waitFor(`document.getElementById("tasks-drawer").classList.contains("hidden")`, 3000);
    return said.slice(-60);
  });
  await step("bar: two agents show, with what they do now", async () => {
    await send("start two agents", "Both agents work now.");
    await waitFor(`${count} === "2"`, 5000);
    await drawer(true);
    await waitFor(`${card("Read the docs")}?.innerText.includes("tool use")`, 5000);
    await screenshot("two-agents");
    return await evaluate(`${card("Read the docs")}.innerText.replace(/\\s+/g, " ")`);
  });
  await step("bar: an agent that ended is finished, the other works on", async () => {
    await waitFor(`${messages}.innerText.includes("The first agent counted 42 lines.")`, 10000);
    await until(`document.querySelector("#tasks-drawer-body .finished-head")?.innerText.startsWith("Finished")`, 3000, "it still runs");
    if ((await evaluate(cards)).join() !== "Read the docs: Running") throw new Error("what ended is not folded away: " + await evaluate(cards));
    await finished();
    await until(`${cards}.includes("Count the lines: Completed")`, 1000, "in Finished");
    if (await evaluate(count) !== "1") throw new Error("the count says " + await evaluate(count));
    await screenshot("one-ended");
    return (await evaluate(cards)).join(", ");
  });
  await step("bar: the list stays put while the time goes on", async () => {
    await evaluate(`(() => { const c = ${card("Read the docs")}; window.barStop = c.querySelector(".task-card-stop"); window.barTime = c.querySelector(".task-card-time").textContent; })()`);
    await sleep(2300);
    const now = await evaluate(`({ stop: window.barStop.isConnected, time: ${card("Read the docs")}.querySelector(".task-card-time").textContent, was: window.barTime })`);
    if (now.time === now.was) throw new Error("the time stands still at " + now.time);
    if (!now.stop) throw new Error("the Stop button was made again under the finger");
    return `${now.was} → ${now.time}, the same Stop button`;
  });
  await step("bar: an open agent shows its last steps, each with its time", async () => {
    await unfold("Read the docs");
    const steps = `[...${card("Read the docs")}.querySelectorAll(".task-step")].map((e) => e.innerText.replace(/\\s+/g, " "))`;
    await waitFor(`${steps}.length === 5`, 8000).catch(async () => { throw new Error(JSON.stringify(await evaluate(steps))); });
    const was = await evaluate(steps);
    if (!/^Bash echo step \d+ \d+:\d\d/.test(was[0])) throw new Error(JSON.stringify(was));
    await waitFor(`${steps}[0] !== ${JSON.stringify(was[0])}`, 3000);
    await screenshot("agent-open");
    if (!/Started \d.* Tokens [\d.]+k Tool uses \d+ View transcript$/.test(await words("Read the docs"))) throw new Error(await words("Read the docs"));
    return was.join(" / ");
  });
  await step("bar: an opened step of an agent stays open when the next one comes", async () => {
    await click(`${card("Read the docs")}.querySelector(".task-card-link")`);
    await waitFor(`document.querySelectorAll("#tasks-drawer-body .tool-card").length > 2`, 5000);
    const steps = await evaluate(`document.querySelectorAll("#tasks-drawer-body .tool-card").length`);
    await click(`document.querySelector("#tasks-drawer-body .tool-card .tool-head")`);
    await waitFor(`!document.querySelector("#tasks-drawer-body .tool-card").classList.contains("collapsed")`, 2000);
    await waitFor(`document.querySelectorAll("#tasks-drawer-body .tool-card").length > ${steps}`, 5000);
    await sleep(300);
    await screenshot("agent-steps");
    if (await evaluate(`document.querySelector("#tasks-drawer-body .tool-card").classList.contains("collapsed")`)) throw new Error("it closed by itself");
    if (!await evaluate(`document.getElementById("tasks-drawer-body").innerText.includes("Now I print step 1.")`)) throw new Error("what the agent said before a step is not there");
    return steps + " steps, then more";
  });
  await step("bar: a reload keeps who ended, who works, and an agent's steps", async () => {
    await reload();
    await waitFor(`${messages}?.innerText.includes("The first agent counted 42 lines.")`, 15000);
    await until(`${count} === "1"`, 5000, "after the reload");
    await drawer(true);
    await until(`${cards}.includes("Read the docs: Running")`, 3000, "after the reload");
    await finished();
    await until(`${cards}.includes("Count the lines: Completed")`, 3000, "after the reload");
    if (!/1[0-9](\.\d)?k tokens/.test(await evaluate(`${card("Count the lines")}.innerText`))) throw new Error("its tokens: " + await evaluate(`${card("Count the lines")}.innerText`));
    await unfold("Count the lines");
    await waitFor(`${card("Count the lines")}.querySelectorAll(".task-step").length > 2`, 5000);
    await click(`${card("Count the lines")}.querySelector(".task-card-link")`);
    await waitFor(`document.getElementById("tasks-drawer-body").innerText.includes("There are 42 lines.")`, 5000);
    await screenshot("steps-after-reload");
    await click(`document.getElementById("tasks-drawer-back")`);
    return (await evaluate(cards)).join(", ");
  });
  await step("bar: Stop ends that agent and not the reply", async () => {
    await send("a slow reply please");
    await waitFor(`${messages}.innerText.includes("This slow reply")`, 8000);
    await drawer(true);
    await click(`${card("Read the docs")}.querySelector(".task-card-stop")`);
    await until(`${cards}.includes("Read the docs: Stopped")`, 4000, "after Stop");
    await waitFor(`${messages}.innerText.includes("ends with the word done.")`, 15000).catch(() => { throw new Error("the reply was cut off too"); });
    await screenshot("agent-stopped");
    if (await evaluate(count) !== "0") throw new Error("the count says " + await evaluate(count));
    return (await evaluate(cards)).join(", ");
  });
  await step("bar: an agent the reply waited for is finished with the reply", async () => {
    await waitFor(idle, 10000);
    await send("ask an agent", "The agent said hi.");
    await drawer(true);
    await until(`${cards}.includes("Answer at once: Completed")`, 3000, "after its answer");
    return await evaluate(`${card("Answer at once")}.innerText.replace(/\\s+/g, " ")`);
  });
  await step("bar: a command that fails says so, by its name", async () => {
    await waitFor(idle, 10000);
    await send("a failing command", "The checks failed.");
    await drawer(true);
    await until(`${cards}.includes("Run the checks: Failed")`, 4000, "after the failure");
    if (await evaluate(`!!${card("Run the checks")}.querySelector("a, .task-card-url")`)) throw new Error("it links to an address on this device");
    await waitFor(`${card("Run the checks")}.innerText.includes("FAIL the header is cut")`, 4000).catch(async () => { throw new Error("not what it printed last: " + await words("Run the checks")); });
    const said = await words("Run the checks");
    if (!said.endsWith("exit code 7")) throw new Error(said);
    return said;
  });
  await step("bar: a command its time limit moved to the background shows too", async () => {
    await send("a long command", "The build goes on in the background.");
    await drawer(true);
    await until(`${cards}.includes("Build everything: Running")`, 3000, "after the move");
    await waitFor(`${card("Build everything")}.innerText.includes("no output yet")`, 3000).catch(async () => { throw new Error("it prints nothing: " + await words("Build everything")); });
    await screenshot("long-command");
    await until(`${cards}.includes("Build everything: Completed")`, 9000, "after its end");
    return (await evaluate(cards)).join(", ");
  });
  await step("bar: the line names the repository that was changed", async () => {
    await waitFor(idle, 10000);
    await drawer(false);
    await send("work in site", "Changed two files there.");
    await waitFor(`!!document.querySelector(".git-stat-add")?.getClientRects().length`, 5000).catch(async () => { throw new Error("no changes shown: " + await evaluate(`document.getElementById("git-status-bar").innerText`)); });
    const seen = await evaluate(`document.getElementById("git-status-bar")?.innerText.replace(/\\s+/g, " ").trim() || document.querySelector(".git-stat-add").parentElement.parentElement.innerText.replace(/\\s+/g, " ")`);
    await screenshot("the-repository");
    if (!desk) return phoneBar();
    if (!/site/.test(seen) || !/fix\/header/.test(seen)) throw new Error(seen);
    return seen;
  });
  await step("bar: Diffs keeps its place when a turn ends", async () => {
    await click(`document.querySelector(".git-stat-add")`);
    const body = `document.getElementById("git-diff-drawer-body")`;
    await waitFor(`${body}.scrollHeight > ${body}.clientHeight + 300`, 5000);
    await screenshot("diffs");
    await evaluate(`${body}.scrollTop = 250`);
    await send("and now hello", "You said: and now hello");
    await sleep(1500);
    const top = await evaluate(`${body}.scrollTop`);
    await screenshot("diffs-after-a-turn");
    if (Math.abs(top - 250) > 2) throw new Error("it jumped to " + top);
    return "still at " + top;
  });
  await step("bar: Clear empties the list, and a reload does not bring it back", async () => {
    const chip = `!!document.getElementById("git-tasks").getClientRects().length`;
    await waitFor(idle, 10000);
    await reload();
    await waitFor(chip, 10000).catch(() => { throw new Error("the list is gone after a reload"); });
    await drawer(true);
    await until(`${cards}.length >= 5`, 3000, "after the reload");
    await waitFor(`${card("Run the checks")}.innerText.includes("FAIL the header is cut")`, 4000).catch(async () => { throw new Error("what it printed is lost: " + await words("Run the checks")); });
    await screenshot("all-ended");
    await click(`document.querySelector("#tasks-drawer-body .finished-clear")`);
    await waitFor(`!(${chip})`, 3000);
    await reload();
    await waitFor(`!!document.querySelector(".git-stat-add")?.getClientRects().length`, 10000);
    await sleep(1500);
    if (await evaluate(chip)) throw new Error("it came back");
  });
  if (!desk) await step("bar: a chat at its end stays there when the buttons come", async () => {
    const bar = `document.getElementById("git-status-bar")`, gap = `Math.round(document.querySelector(".composer").getBoundingClientRect().top - [...${messages}.querySelectorAll(".msg")].pop().getBoundingClientRect().bottom)`;
    // Just loaded: the changes came after the chat did.
    const short = await evaluate(`${messages}.scrollHeight - ${messages}.clientHeight - ${messages}.scrollTop`);
    if (short > 2) throw new Error("the chat opened " + short + " px short of its end");
    await evaluate(`${bar}.classList.add("hidden")`);
    await sleep(200);
    await evaluate(`${messages}.scrollTop = ${messages}.scrollHeight`);
    await sleep(200);
    const before = await evaluate(gap);
    await evaluate(`${bar}.classList.remove("hidden")`);
    await sleep(300);
    const after = await evaluate(gap);
    if (Math.abs(after - before) > 2 || after < 20) throw new Error(`${before} px over the composer, then ${after}`);
    // Someone who reads further up is left where they are.
    await evaluate(`${bar}.classList.add("hidden"), ${messages}.scrollTop -= 200`);
    await sleep(200);
    const at = await evaluate(`${messages}.scrollTop`);
    await evaluate(`${bar}.classList.remove("hidden")`);
    await sleep(300);
    if (Math.abs(await evaluate(`${messages}.scrollTop`) - at) > 1) throw new Error("it moved someone who reads further up");
    return after + " px over the buttons";
  });
}

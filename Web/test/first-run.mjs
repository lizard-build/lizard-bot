// The first run (Web/pwa/first-run): the product page, the sign-ins, the computer and its price, the
// billing page in another tab, the AI's sign-in, the first task. `node Web/test/pwa.mjs firstrun`,
// on a phone, or a computer with --width 1440. Lizard is an account of this file's own (`mock`); the
// host, the fake claude and the fake Grok and Gemini are the ones the other scenarios use.

// In the page before its scripts: the account, kept in localStorage as "test.acct".
//   { plan: "none" | "trialing" | "pro" | "pastDue" | "usedUp", eligible, old: a server that knows
//     nothing of studioHost, box: the sandbox's status, name: of its workspace and project }
export const mock = () => `
  window.__opened = JSON.parse(sessionStorage.opened || "[]");
  window.open = (url) => { window.__opened.push(String(url)); sessionStorage.opened = JSON.stringify(window.__opened); return null; };
  window.__acct = (patch) => { const a = { ...JSON.parse(localStorage.getItem("test.acct") || "{}"), ...patch }; if (patch) localStorage.setItem("test.acct", JSON.stringify(a)); return a; };
  window.__firstRunApi = async (p, m, body, json) => {
    const a = window.__acct(), day = 86400000;
    const trial = a.plan === "trialing" || a.plan === "usedUp";
    const sent = () => { const all = JSON.parse(localStorage.getItem("test.sent") || "[]"); all.push([m, p, body]); localStorage.setItem("test.sent", JSON.stringify(all)); };
    if (p === "/api/auth/me") return json({ id: a.user || "u1", username: "new-person" });
    if (p === "/api/workspaces" && m === "GET") return json(a.home ? [{ id: "w1", name: a.name || "Lizard Crew", role: "owner" }] : [{ id: "w9", name: "My Workspace", role: "owner" }]);
    if (p === "/api/workspaces" && m === "POST") { window.__acct({ home: 1, made: [...(a.made || []), "workspace " + body.name] }); return json({ id: "w1", name: body.name, slug: "lizard-crew" }); }
    if (p === "/api/projects" && m === "GET") return json(a.project ? [{ id: "p1", name: a.name || "Lizard Crew", workspaceId: "w1" }] : []);
    if (p === "/api/projects" && m === "POST") { window.__acct({ project: 1, made: [...(a.made || []), "project " + body.name] }); return json({ id: "p1", name: body.name, slug: "lizard-crew" }); }
    if (p === "/api/projects/p1/volumes") return json(m === "POST" ? { id: "v1", sizeGb: 50 } : [{ name: "bot-data", lastUsedBytes: 4000, attachedTo: a.box ? "test-box" : null }]);
    if (p === "/api/projects/p1/sandboxes") return json(a.box ? [{ id: "test-box", status: a.box, size: a.size || "medium", createdAt: "2026-12-26" }] : []);
    if (p === "/api/billing/subscription") return json(a.plan === "none" ? { plan: "none", status: "none", priceCents: 1900, trial: { eligible: a.eligible !== false, days: 7, creditCents: 500 } }
      : a.plan === "pastDue" ? { plan: "pro", status: "past_due", tier: "pro", priceCents: 1900, openInvoiceUrl: "https://invoice.stripe.com/i/test" }
      : { plan: "pro", status: trial ? "trialing" : "active", tier: "pro", priceCents: 1900, trial: trial ? { eligible: false, days: 7, creditCents: 500, endsAt: Date.now() + 6.9 * day } : {} });
    if (p === "/api/sandboxes/limits") {
      const host = a.old ? {} : { studioHost: { trialSizes: ["small", "medium"], trialPause: true } };
      if (trial || a.plan === "none") return json({ tier: "trial", limits: { vcpu: 4, maxSandboxCpus: 4 }, sizeLimits: { small: 3, ...(a.old ? {} : { medium: 1 }) }, ...host });
      return json({ tier: "pro", limits: { vcpu: 64, maxSandboxCpus: 16 }, ...host });
    }
    if (p === "/api/sandboxes" && m === "POST") {
      sent();
      if (["none", "pastDue", "usedUp"].includes(a.plan)) return json({ error: "Your trial's usage is used up. Start Pro to go on." }, 402);
      if (trial && a.old && body.size !== "small") return json({ error: "The trial runs Small.", code: "TRIAL_SANDBOX_SIZE" }, 403);
      if (trial && a.old && body.onTimeout === "pause") return json({ error: "The trial cannot pause.", code: "TRIAL_ON_TIMEOUT_PAUSE" }, 403);
      window.__acct({ box: "creating", size: body.size });
      setTimeout(() => window.__acct({ box: "running" }), 2500);
      return json({ id: "test-box", status: "creating", size: body.size });
    }
    if (p === "/api/sandboxes/test-box" && m === "GET") return a.box ? json({ id: "test-box", status: a.box, size: a.size, exposedPorts: [{ port: 8790 }], accessToken: "t" }) : json({ error: "gone" }, 404);
    if (p === "/api/sandboxes/test-box/resume") {
      sent();
      if (["none", "pastDue", "usedUp"].includes(a.plan)) return json({ error: "Your trial's usage is used up. Start Pro to go on." }, 402);
      window.__acct({ box: "running" });
      return json({});
    }
    return null;
  };`;

export default async function ({ step, evaluate, waitFor, screenshot, sleep, type, cdp, paused, ORIGIN, desk, opened }) {
  const APP = ORIGIN + "/src/panel/panel.html";
  const says = (text) => `document.getElementById("first-run")?.innerText.includes(${JSON.stringify(text)})`;
  const press = async (sel) => {
    const shown = `[...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => e.getClientRects().length && !e.disabled)`;
    await waitFor(`!!${shown}`);
    const at = await evaluate(`(() => { const e = ${shown}; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      const top = document.elementFromPoint(x, y); return { x, y, free: top === e || e.contains(top) || e.closest("label")?.contains(top) }; })()`);
    if (!at.free) throw new Error("covered: " + sel);
    for (const kind of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type: kind, x: at.x, y: at.y, button: "left", clickCount: 1 });
    await sleep(200);
  };
  const calls = () => evaluate(`JSON.parse(localStorage.getItem("test.sent") || "[]")`);
  // A new visitor with this account at Lizard.
  const visit = async (acct, url = APP) => {
    await cdp("Page.navigate", { url: ORIGIN + "/manifest.webmanifest" });
    await sleep(300);
    await cdp("Storage.clearDataForOrigin", { origin: ORIGIN, storageTypes: "all" });
    await evaluate(`sessionStorage.clear(); localStorage.setItem("test.acct", ${JSON.stringify(JSON.stringify(acct))})`);
    await cdp("Page.navigate", { url });
  };
  const signIn = async (way) => {
    const n = paused.length;
    await waitFor(says("Set up Lizard Crew"));
    await press(`[data-provider="${way}"]`);
    await waitFor(`!document.querySelector('[data-provider]') && !!document.querySelector("#first-run .fr-card")`, 25000);
    return paused.slice(n);
  };
  // The names the setup script gives the host.
  const saved = () => evaluate(`chrome.storage.local.get("studioCloud").then(({ studioCloud: s }) => s.workspaceName + "/" + s.projectName)`);
  const receipt = () => evaluate(`document.querySelector(".fr-bill").innerText`);

  // The set-up to try is the app's own first run, which covers a whole window: on the product page it stays in its box.
  await step("the product page scrolls past the set-up to try, and nothing of it covers the page", async () => {
    await visit({ plan: "none" }, ORIGIN + "/");
    await waitFor(`!!document.querySelector(".lp-stage")`);
    await screenshot("landing-top"); // brings the tab to the front: one in the background never draws the set-up
    await evaluate(`document.documentElement.style.scrollBehavior = "auto"; document.querySelector(".lp-stage").scrollIntoView({ block: "center" })`);
    await waitFor(`!!document.querySelector(".lp-stage .fr-film")`, 20000);
    const loose = await evaluate(`[...document.querySelectorAll(".lp-stage, .lp-stage *")].flatMap((e) => ["", "::before", "::after"].filter((p) => { const c = getComputedStyle(e, p || null); return c.position === "fixed" && (!p || c.content !== "none"); }).map((p) => "." + e.className + p)).join(" ")`);
    if (loose) throw new Error("fixed to the window: " + loose);
    const from = await evaluate(`document.querySelector(".lp-stage").scrollIntoView({ block: "center" }), scrollY`);
    const at = await evaluate(`({ x: innerWidth / 2, y: innerHeight / 2, on: !!document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest(".lp-stage") })`);
    if (!at.on) throw new Error("the wheel is not over the set-up");
    await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX: 0, deltaY: 300 });
    await waitFor(`scrollY > ${from} + 200`, 4000).catch(() => { throw new Error("the wheel over the set-up does not scroll the page"); });
    return await screenshot("landing-set-up");
  });
  await step("the product page leads to the app", async () => {
    await visit({ plan: "none" }, ORIGIN + "/");
    await waitFor(`!!document.querySelector(".lp-btn.is-go")`);
    await sleep(500);
    await screenshot("landing");
    await press(".lp-hero .lp-btn.is-go, main .lp-btn.is-go");
    await waitFor(says("Set up Lizard Crew"), 20000);
    await sleep(400);
    const behind = await evaluate(`[...document.body.querySelectorAll("*")].filter((e) => !e.closest("#first-run") && e.getClientRects().length && getComputedStyle(e).visibility !== "hidden").map((e) => e.tagName + "." + e.className + "#" + e.id).slice(0, 8).join(", ")`);
    if (behind) throw new Error("behind it: " + behind);
    return await screenshot("sign-in");
  });
  await step("Google makes the account and comes back signed in", async () => {
    const [url] = await signIn("google");
    const u = new URL(url), next = new URL(u.searchParams.get("redirect"), u.origin);
    if (u.pathname !== "/api/auth/google" || next.pathname !== "/oauth/authorize" || next.searchParams.get("redirect_uri") !== ORIGIN + "/callback" || !next.searchParams.get("code_challenge")) throw new Error(url);
    await waitFor(says("Choose a computer"), 15000);
    await sleep(400);
    await screenshot("computer");
    if (await evaluate(`document.querySelector('[name="fr-size"]:checked').value`) !== "medium") throw new Error("Medium is not picked");
    // Safari hides the copies of a hidden cube, Chrome does not: so ask the cube itself.
    if (await evaluate(`getComputedStyle(document.querySelector("#pc-cube path")).visibility`) !== "visible") throw new Error("the sizes have no picture in Safari");
    const bill = await receipt();
    if (!/Today\s+\$0/.test(bill) || !/a month/.test(bill)) throw new Error(bill);
    if ((await calls()).length) throw new Error("asked for a sandbox before the plan");
    return bill.replace(/\s+/g, " ").slice(0, 200);
  });
  await step("the pace and the sleep change the price for a month", async () => {
    const sum = () => evaluate(`document.querySelector(".fr-sum strong").textContent`);
    const was = await sum();
    await evaluate(`document.querySelector('[name="fr-hours"][value="24"]').click()`);
    const full = await sum();
    await evaluate(`document.querySelector('[name="fr-hours"][value="10"]').click()`);
    if (await sum() !== was || full === was) throw new Error(was + ", " + full);
    await evaluate(`(() => { const s = document.querySelector('select[data-act="idle"]'); s.value = "60"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await waitFor(`document.querySelector('select[data-act="idle"]').value === "60"`);
    return was + ", " + full + " day and night";
  });
  await step("the card form opens in another tab, and the page goes on by itself after it", async () => {
    await press('[data-act="pay"]');
    await waitFor(says("Finish on lizard.build"));
    const url = await evaluate("window.__opened.at(-1)");
    if (url !== "https://lizard.build/profile/account-billing?start_pro=1") throw new Error(url);
    await screenshot("pay");
    // The phone may drop the page meanwhile: it comes back to the same step.
    await cdp("Page.reload");
    await waitFor(says("Finish on lizard.build"), 20000);
    await evaluate(`window.__acct({ plan: "trialing" })`);
    await waitFor(says("Connect your AI"), 15000);
    await screenshot("starting");
    await waitFor(says("Your computer is ready"), 40000);
    const made = (await calls()).filter(([m, p]) => m === "POST" && p === "/api/sandboxes").map(([, , b]) => b);
    if (made.length !== 1 || made[0].size !== "medium" || made[0].onTimeout !== "pause" || made[0].metadata?.lizardStudio !== "host") throw new Error(JSON.stringify(made));
    const idle = await evaluate(`new Promise((r) => chrome.storage.local.get("studioCloud", (d) => r(d.studioCloud.idleMinutes)))`);
    if (idle !== 60) throw new Error("sleeps after " + idle);
    return JSON.stringify(made[0]);
  });
  await step("Claude signs in with the code from its page", async () => {
    await press('[data-act="ai"][data-ai="claude"]');
    await waitFor(`!!document.querySelector('[data-form="code"] input')`);
    await screenshot("claude");
    await press('.fr-steps [data-act="open"]');
    if (!/claude\.ai\/oauth/.test(await evaluate("window.__opened.at(-1)"))) throw new Error("opened " + await evaluate("window.__opened.at(-1)"));
    await evaluate(`document.querySelector('[data-form="code"] input').focus()`);
    await type("wrong-code");
    await press('[data-form="code"] button');
    await waitFor(says("Invalid code"));
    // The page goes away and comes back while the code is fetched.
    await cdp("Page.reload");
    await waitFor(`!!document.querySelector('[data-form="code"] input')`, 20000);
    await evaluate(`document.querySelector('[data-form="code"] input').focus()`);
    await type("good-code-123");
    await press('[data-form="code"] button');
    await waitFor(says("Connected"));
    return await screenshot("claude-connected");
  });
  await step("Grok shows its code, Gemini takes a key, on the computer's own host", async () => {
    await waitFor("window.__botConnected()", 20000);
    await press('[data-act="ai"][data-ai="grok"]');
    await waitFor(says("TEST-C0DE"), 20000);
    await screenshot("grok");
    await waitFor(`[...document.querySelectorAll(".fr-ai")][2].innerText.includes("Connected")`, 20000);
    await press('[data-act="ai"][data-ai="gemini"]');
    await evaluate(`document.querySelector('[data-form="key"] input').focus()`);
    await type("test-gemini");
    await press('[data-form="key"] button');
    await waitFor(`[...document.querySelectorAll(".fr-ai")][3].innerText.includes("Connected")`, 20000);
    if (await evaluate(`JSON.stringify(localStorage).includes("test-gemini")`)) throw new Error("the key is in this browser");
  });
  await step("the first task waits in the composer, on Claude", async () => {
    await press('[data-act="toFirst"]');
    await waitFor(says("What should it do first?"));
    await sleep(400);
    await screenshot("first-task");
    await press('[data-task="0"]');
    await waitFor(`!document.body.classList.contains("fr-open") && ${opened}`);
    await waitFor(`document.getElementById("composer-input").value.startsWith("Build a one-page website")`);
    await sleep(500);
    await screenshot("composer");
    if (!/Claude/.test(await evaluate(`document.getElementById("harness-btn")?.textContent`))) throw new Error("on " + await evaluate(`document.getElementById("harness-btn")?.textContent`));
    await press("#send-btn");
    await waitFor(`document.querySelector(".chat-messages:not(.hidden)")?.textContent.includes("You said: Build a one-page website")`, 30000);
    return await screenshot("first-reply");
  });
  await step("the next visit opens the chats, and the product page knows this browser", async () => {
    await cdp("Page.navigate", { url: APP });
    await waitFor(opened, 20000);
    await sleep(1000);
    if (await evaluate(`document.body.classList.contains("fr-open") || !!document.querySelector("#first-run:not([hidden])")`)) throw new Error("the first run is back");
    await cdp("Page.navigate", { url: ORIGIN + "/" });
    await waitFor(`document.querySelector(".lp-btn.is-go")?.textContent.includes("Open Lizard Crew")`);
  });
  await step("a server without the host's trial rule: Small, for an hour at a time", async () => {
    await visit({ plan: "trialing", old: true });
    const [url] = await signIn("github");
    if (new URL(url).pathname !== "/api/auth/github") throw new Error(url);
    await waitFor(says("In the trial it restarts every hour"));
    await screenshot("old-trial");
    await press('[data-act="choose"]');
    await waitFor(says("Your computer is ready"), 40000);
    const made = (await calls()).map(([, , b]) => `${b.size}/${b.onTimeout}/${b.timeoutMs}`);
    if (made.at(-1) !== "small/delete/3600000") throw new Error(made.join(", "));
    return made.join(", ");
  });
  await step("a Pro account signs in with Lizard and pays nothing more today", async () => {
    await visit({ plan: "pro" });
    const [url] = await signIn("lizard");
    if (new URL(url).pathname !== "/oauth/authorize") throw new Error(url);
    await waitFor(says("Choose a computer"));
    const bill = await receipt();
    if (!/Uses \$/.test(bill) || !/Today\s+\$0/.test(bill) || /Start/.test(bill)) throw new Error(bill);
    await sleep(400);
    await screenshot("pro");
    await evaluate(`document.querySelector('[data-act="sizes"]').click()`);
    if (await evaluate(`document.querySelectorAll('[name="fr-size"]:disabled').length`)) throw new Error("a size is shut");
    await press('[data-act="choose"]');
    await waitFor(says("Your computer is ready"), 40000);
    const made = await evaluate("window.__acct().made.join()"), names = await saved();
    if (made !== "workspace Lizard Crew,project Lizard Crew" || names !== "Lizard Crew/Lizard Crew") throw new Error(made + " " + names);
  });
  // The app was called Lizard Bot until 2026-12-27. A second workspace would be an empty computer.
  await step("an account from before the new name gets its computer in the workspace it has", async () => {
    await visit({ plan: "pro", home: 1, project: 1, name: "Lizard Bot" });
    await signIn("lizard");
    await waitFor(says("Choose a computer"));
    await press('[data-act="choose"]');
    await waitFor(says("Your computer is ready"), 40000);
    const made = await evaluate("window.__acct().made"), names = await saved();
    if (made || names !== "Lizard Bot/Lizard Bot") throw new Error(JSON.stringify(made) + " " + names);
  });
  await step("someone whose bot runs already goes straight to the chats", async () => {
    await visit({ plan: "pro", home: 1, project: 1, box: "running", name: "Lizard Bot" });
    await waitFor(says("Set up Lizard Crew"));
    await press('[data-provider="lizard"]');
    await waitFor(opened + ` && !document.body.classList.contains("fr-open") && window.__botConnected?.()`, 40000);
    if ((await calls()).length || await evaluate("window.__acct().made")) throw new Error(JSON.stringify([await calls(), await evaluate("window.__acct().made")]));
    return await screenshot("back");
  });
  await step("an open invoice and a used-up trial say what to pay", async () => {
    await visit({ plan: "pastDue" });
    await signIn("lizard");
    await waitFor(says("Your last payment didn’t go through"));
    await screenshot("past-due");
    await press('[data-act="pay"]');
    if (await evaluate("window.__opened.at(-1)") !== "https://invoice.stripe.com/i/test") throw new Error("opened " + await evaluate("window.__opened.at(-1)"));
    await visit({ plan: "usedUp", home: 1, project: 1, box: "paused" });
    await waitFor(says("Set up Lizard Crew"));
    await press('[data-provider="lizard"]');
    await waitFor(says("Your computer is paused"), 40000);
    await sleep(400);
    await screenshot("used-up");
    const bill = await receipt();
    if (!/used up/.test(bill)) throw new Error(bill);
    await press('[data-act="pay"]');
    await evaluate(`window.__acct({ plan: "pro" })`);
    await waitFor(`${says("Connect your AI")} || !document.body.classList.contains("fr-open")`, 15000);
    await waitFor("window.__botConnected?.()", 40000);
  });
  await step("a sign-in that fails says so over the buttons", async () => {
    await visit({ plan: "none" }, ORIGIN + "/callback?code=expired&state=other");
    await waitFor(says("This sign-in link expired"), 20000);
    if (!await evaluate(`!!document.querySelector('[data-provider="google"]:not(:disabled)')`)) throw new Error("no buttons");
    return await screenshot("expired");
  });
  // The page's storage as an earlier visit left it, before the app starts.
  const leave = async (local) => {
    await visit({ plan: "pro" }, ORIGIN + "/manifest.webmanifest");
    await sleep(300);
    await evaluate(`new Promise((resolve, reject) => {
      const r = indexedDB.open("lizard-bot", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("local");
      r.onerror = () => reject(r.error);
      r.onsuccess = () => {
        const tx = r.result.transaction("local", "readwrite");
        for (const [k, v] of Object.entries(${JSON.stringify(local)})) tx.objectStore("local").put(v, k);
        tx.oncomplete = () => { r.result.close(); resolve(true); };
      };
    })`);
    await cdp("Page.navigate", { url: APP });
  };
  const computer = { mode: "cloud", workspaceId: "w1", projectId: "p1", sandboxId: "test-box", size: "medium" };
  await step("a computer that is set up, with a sign-in that ended, asks for the sign-in", async () => {
    await leave({ studioCloud: { ...computer, lastUserId: "u1" } });
    await waitFor(says("Welcome back"), 15000);
    if (!await evaluate(`!!document.querySelector('[data-provider="google"]:not(:disabled)')?.getClientRects().length`)) throw new Error("no buttons");
    return await screenshot("signed-out");
  });
  await step("a step left by another account does not cover the chats", async () => {
    await leave({ studioCloud: { ...computer, user: { id: "u1", username: "new-person" } }, lizardBotWelcome: { user: "u2", stage: "ai" },
      studioCloudAuth: { accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 3000000 } });
    await waitFor(`!!window.__botWorker && !document.body.classList.contains("fr-open")`, 15000);
  });
}

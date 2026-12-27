"use strict";
// The first run in the app: first-run.js drawn over the panel while nobody is signed in, no computer
// is picked yet, or a step after that is not done. Lizard Studio's cloud.js does the work (sign-in,
// plan, sandbox); this file asks it, keeps the step in storage, and signs the AI in.
//
//   storage (chrome.storage.local) lizardBotWelcome: { user, stage: "pay" | "ai" | "first", size,
//     hours, idle, from (the account before it paid), done: [the AIs connected],
//     login (Claude's sign-in page is open: a phone may drop this page meanwhile) }
//   localStorage lizardBot.signedIn, for the product page's buttons; lizardBot.provider, the way
//     this browser signed in last
(function () {
  const KEY = "lizardBotWelcome", ID = "bot-welcome";
  const BILLING = "https://lizard.build/profile/account-billing";
  const native = window.__botNative, mac = window.__botMac || window.__botIOS || null; // the app around the page
  const { local, session } = native.storage;
  const HERE = window.__botSignedInBack; // app.js: this page takes a sign-in that came back
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const keep = (key, value) => { try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch (_) {} };
  const kept = (key) => { try { return localStorage.getItem(key); } catch (_) { return null; } };

  const cloud = () => local.studioCloud || {};
  const signedIn = () => !!local.studioCloudAuth?.accessToken;
  const phase = () => session.studioCloudStatus || {};
  // The step belongs to an account: another one on this device starts with its own.
  const step = () => { const w = local[KEY] || {}; return w.user && w.user === cloud().user?.id ? w : {}; };
  const save = (patch) => new Promise((r) => chrome.storage.local.set({ [KEY]: { ...step(), user: cloud().user?.id, ...patch } }, r));
  const forget = () => new Promise((r) => chrome.storage.local.remove(KEY, r));

  // ---- the ways to sign in ------------------------------------------------------------------
  // Google and GitHub go straight to Lizard's own sign-in, which makes the account when there is
  // none and then comes back to the same authorize page. A Mac app from before this can wait only
  // for the plain address.
  const PROVIDERS = mac && !mac.providers ? ["lizard"] : ["google", "github", "lizard"];
  window.__botSignInURL = (url, provider) => {
    if (!["google", "github"].includes(provider) || !PROVIDERS.includes(provider)) return url;
    const u = new URL(url);
    return `${u.origin}/api/auth/${provider}?redirect=${encodeURIComponent(u.pathname + u.search)}`;
  };

  // ---- what cloud.js does for it --------------------------------------------------------------
  const worker = (async () => { while (!window.__botWorker) await wait(50); })();
  const ask = async (action, extra) => {
    await worker;
    return new Promise((resolve) => chrome.runtime.sendMessage({ type: "studioCloud", action, ...extra },
      (r) => resolve(r || { ok: false, error: "Lizard Crew didn’t answer. Reload the page." })));
  };
  let error = "", busy = false, plan = null, asked = 0, up = false, broken = false;
  const logins = {};
  const say = (r) => { error = r?.ok || r?.code === "SIGN_IN_CANCELLED" ? "" : r?.error || "Something went wrong. Try again."; };

  async function readPlan() {
    const mine = ++asked;
    const r = await ask("refreshPlan");
    if (mine !== asked) return null;
    if (r.ok) { plan = r.state?.plan || null; error = ""; } else if (!plan) say(r);
    draw();
    return r.ok ? plan : null;
  }
  // After the billing page opened: the plan again every few seconds, and at once when the user is
  // back in this tab.
  let watching = null;
  function watch() {
    if (watching) return;
    const look = async () => {
      const { stage, from, size, hours, idle } = step();
      if (stage !== "pay" || !signedIn()) { stop(); return; }
      if (document.hidden) return;
      const p = await readPlan();
      if (!p || step().stage !== "pay") return;
      if (["active", "enterprise"].includes(p.account) || p.account === "trialing" && from !== "trialing") { stop(); await choose({ size, hours, idle }); }
    };
    const back = () => { if (!document.hidden) look(); };
    const timer = setInterval(look, 4000);
    document.addEventListener("visibilitychange", back);
    addEventListener("focus", back);
    const stop = () => { clearInterval(timer); document.removeEventListener("visibilitychange", back); removeEventListener("focus", back); watching = null; };
    watching = stop;
  }
  async function choose({ size, hours, idle }) {
    const open = ["big", "large", "medium", "small"].filter((id) => !plan?.blocked?.[id]);
    // Asked for more than the plan runs: the biggest it does.
    if (!open.includes(size)) size = open.find((id) => BotKit.ORDER.indexOf(id) < BotKit.ORDER.indexOf(size)) || open.at(-1) || "small";
    busy = true;
    draw();
    globalThis.StudioCloud?.botActed?.(); // the plan may start while the user is still at the bank's page
    await save({ stage: "ai", size, hours, idle, from: undefined });
    await ask("idle", { minutes: idle });
    const r = await ask("chooseSize", { size });
    busy = false;
    say(r);
    if (!r.ok) await save({ stage: "" });
    draw();
  }

  // ---- signing the AI in ----------------------------------------------------------------------
  const set = (ai, value) => { logins[ai] = value; draw(); };
  const fail = (ai, message) => set(ai, { phase: "error", message });
  function done(ai) {
    set(ai, { phase: "done" });
    save({ done: [...new Set([...(step().done || []), ai])], login: undefined });
  }
  // Claude's goes through the project's Agents page on Lizard, so it works while the computer still
  // starts (Web/bot/worker.js agentsLogin does the same for /login in a chat).
  async function claude() {
    const mine = logins.claude = { phase: "link" };
    draw();
    const api = () => globalThis.StudioCloud._test.api;
    try {
      await worker;
      for (let i = 0; !cloud().projectId; i++) {
        if (i > 180 || logins.claude !== mine) throw new Error("Your computer didn’t start, so there is nothing to connect yet.");
        await wait(500);
      }
      const projectId = cloud().projectId;
      const r = await api()("POST", `/api/projects/${projectId}/agents/credentials/claude/login`, {});
      if (!r?.loginId || !r?.url) throw new Error("Claude gave no sign-in page.");
      if (logins.claude !== mine) return;
      set("claude", { phase: "open", url: r.url, loginId: r.loginId, projectId });
      save({ login: { url: r.url, loginId: r.loginId, projectId, at: Date.now() } });
    } catch (e) {
      if (logins.claude !== mine) return;
      // Where Lizard cannot, the computer's own Claude Code can.
      if (window.__botConnected?.()) { mine.host = true; host("claude", { type: "authLogin" }); }
      else fail("claude", e.message);
    }
  }
  async function claudeCode(code) {
    const l = logins.claude;
    if (/^sk-ant-/.test(code)) { set("claude", { ...l, message: "", phase: "open" }); return fail("claude", "That’s a key. Paste the code Claude’s page shows after you press Authorize."); }
    set("claude", { ...l, phase: "check" });
    try {
      await StudioCloud._test.api("POST", `/api/projects/${l.projectId}/agents/credentials/claude/login/${encodeURIComponent(l.loginId)}`, { code }, { timeoutMs: 120000 });
      done("claude");
      // A computer that runs already takes it now; one that still starts takes it as it connects.
      const sandboxId = cloud().sandboxId;
      if (sandboxId) StudioCloud._test.api("POST", "/api/studio/agent-env", { sandboxId }, { timeoutMs: 30000 }).catch(() => {});
    } catch (e) { fail("claude", e.message); }
  }
  // The others sign in on the computer itself: its host starts the agent's own sign-in and says the
  // address, then whether it worked.
  let atHost = null; // { ai, msg }: the one going on there
  function host(ai, msg) {
    if (msg.type !== "authCode") { atHost = { ai, msg }; set(ai, { ...logins[ai], phase: msg.type === "acpKey" ? "check" : "link", url: "", message: "" }); }
    else set(ai, { ...logins[ai], phase: "check" });
    clearTimeout(host.late);
    if (!window.__botConnected?.()) return; // it goes when the computer is there ("bot-socket")
    // Grok's sign-in may install its CLI first.
    host.late = setTimeout(() => { if (atHost?.ai === ai && ["check", "link"].includes(logins[ai]?.phase)) fail(ai, "No answer from your computer. Try again."); }, 90000);
    if (msg.type !== "authCode" && ai !== "claude") window.__botSigningIn = ai;
    window.__botHostSay({ ...msg, id: ID, agent: ai });
  }
  window.__botHostSaid = (m) => {
    if (!atHost) return;
    const { ai } = atHost;
    if (m.type === "authUrl" && m.id === ID) set(ai, { ...logins[ai], phase: "open", url: m.url, code: m.code });
    // Codex tells every chat that its sign-in ended, or says it without naming one.
    else if (m.type === "authDone" && (m.id === ID || ai === "codex" && m.ok)) {
      atHost = null;
      if (m.ok) done(ai); else if (logins[ai]) fail(ai, m.message || "That didn’t work. Try again.");
    }
  };
  // The connection dropped on the way (the host updates itself): the sign-in starts again there.
  addEventListener("bot-socket", () => {
    if (!atHost || !window.__botConnected?.() || !["link", "open", "check"].includes(logins[atHost.ai]?.phase)) return;
    host(atHost.ai, atHost.msg);
  });

  // ---- what the user does -----------------------------------------------------------------------
  const acts = {
    async signIn({ provider }) {
      busy = provider;
      error = "";
      keep("lizardBot.provider", provider);
      draw();
      const r = await ask("signIn", { provider });
      busy = false;
      say(r);
      if (r.ok) plan = r.state?.plan || null;
      draw();
    },
    choose,
    async pay({ size, hours, idle }) {
      const again = step().stage === "pay";
      const p = plan || {};
      // Opened first: the browser allows a new tab only for the click itself.
      chrome.tabs.create({ url: p.account === "pastDue" && p.invoiceUrl ? p.invoiceUrl : BILLING + (p.account === "pastDue" ? "" : "?start_pro=1") });
      if (!again) await save({ stage: "pay", size, hours, idle, from: p.account });
      watch();
      draw();
    },
    async back() { watching?.(); await save({ stage: "" }); draw(); },
    async retry() {
      error = "";
      draw();
      if (!plan) return readPlan();
      say(await ask("retry"));
      draw();
    },
    async signOut() {
      watching?.();
      await forget();
      for (const k of Object.keys(logins)) delete logins[k];
      plan = null;
      asked = 0;
      error = "";
      await ask("signOut");
      draw();
    },
    login: ({ ai }) => ai === "claude" ? claude() : host(ai, { type: "authLogin" }),
    code: ({ ai, code }) => ai === "claude" && !logins.claude?.host ? claudeCode(code) : host(ai, { type: "authCode", code }),
    key: ({ ai, key }) => host(ai, { type: "acpKey", key }),
    cancel({ ai }) {
      if (logins[ai]?.phase === "done") return;
      if (atHost?.ai === ai) {
        atHost = null;
        if (["link", "open", "check"].includes(logins[ai]?.phase)) window.__botHostSay?.({ type: "authCancel", id: ID, agent: ai });
      }
      delete logins[ai];
      if (ai === "claude" && step().login) save({ login: undefined });
    },
    async toFirst() { await save({ stage: "first" }); draw(); },
    async finish({ text }) {
      const ready = step().done || [];
      const ai = ready.includes("claude") ? "claude" : ready[0];
      while (!globalThis.__botWelcome) await wait(50);
      await forget();
      draw();
      globalThis.__botWelcome(ai, text);
    },
    open: ({ url }) => { chrome.tabs.create({ url }); },
  };

  const driver = {
    home: mac ? "" : "/",
    act(name, args = {}) { if (broken) location.reload(); else acts[name]?.(args); },
    state() {
      const st = cloud(), w = step();
      let now = phase();
      // A short break in the connection is not the computer starting again.
      if (now.phase === "connected") up = true;
      else if (up && ["connecting", "reconnecting", "setup", "waking"].includes(now.phase)) now = { phase: "connected" };
      const inside = signedIn();
      const asks = !st.size || now.phase === "chooseSize";
      return {
        signedIn: inside && !HERE, providers: PROVIDERS, busy, error,
        user: st.user?.username || "",
        returning: !inside && !!(st.lastUserId || kept("lizardBot.here")),
        lastProvider: kept("lizardBot.provider"),
        arriving: HERE,
        plan: plan && { ...plan, needsPro: st.error?.code === "NEEDS_PLAN" && plan.account === "trialing" },
        stage: w.stage || (asks ? "" : "done"),
        exists: !!st.sandboxId,
        size: w.size || st.size, hours: w.hours, idle: w.idle ?? st.idleMinutes ?? 30,
        setup: now, logins,
      };
    },
  };

  // ---- on the page -----------------------------------------------------------------------------
  let view = null, root = null;
  function draw() {
    const inside = signedIn();
    keep("lizardBot.signedIn", inside ? "1" : "");
    if (inside) keep("lizardBot.here", "1");
    const s = driver.state();
    const show = s.arriving || !inside || s.stage !== "done";
    if (!view) {
      // app.js may have hidden the panel for a step of another account's: nothing covers it here.
      if (!show) { document.body.classList.remove("fr-open"); return; }
      root = document.createElement("div");
      root.id = "first-run";
      document.body.appendChild(root);
      view = BotFirstRun.mount(root, driver);
    } else view.draw();
    document.body.classList.toggle("fr-open", show);
    if (!show || !inside || HERE) return;
    if (!plan && !asked) readPlan();
    if (s.stage === "pay") watch();
  }
  for (const ai of step().done || []) logins[ai] = { phase: "done" };
  const open = step().login;
  if (open && Date.now() - open.at < 600000) logins.claude ??= { phase: "open", url: open.url, loginId: open.loginId, projectId: open.projectId };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.studioCloud || changes.studioCloudAuth || changes[KEY]) || area === "session" && changes.studioCloudStatus) {
      // The plan as cloud.js read it by itself (a refused start reads it again).
      const read = changes.studioCloud?.newValue?.plan;
      if (read && plan && read.at > (plan.at || 0)) plan = read;
      draw();
    }
  });
  // Back from the sign-in page with the browser's Back: the page is as it was left, its buttons too.
  addEventListener("pageshow", (e) => { if (e.persisted) { busy = false; draw(); } });
  // app.js could not start: the buttons load the page again.
  window.__botFirstRunFailed = (e) => { broken = true; busy = false; error = "Lizard Crew could not start: " + (e?.message || e); draw(); };
  // A sign-in that failed on its way back, from the page before this one (app.js).
  try { error = sessionStorage.getItem("lizardBot.signInError") || ""; sessionStorage.removeItem("lizardBot.signInError"); } catch (_) {}
  window.__botLoad("link").catch(() => {}).then(draw);
})();

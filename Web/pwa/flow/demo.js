"use strict";
// The app's own first run (first-run.js) with made-up accounts, so anyone can click through what each
// customer sees: on /flow/ and on the product page. The pages of others (Google, Stripe, Claude) are
// stand-ins.
(function () {
  const DAY = 86400000;
  const pro = { account: "active", label: "Pro", priceCents: 1900, blocked: {} };
  const none = { account: "none", label: "No plan", priceCents: 1900, blocked: {}, trialDays: 7, trialCreditCents: 500 };
  const WHO = {
    new: { name: "New to Lizard", user: "sam-ellis", plan: { ...none, trialEligible: true, trialSizes: ["small", "medium"] } },
    today: { name: "New, Small trial", user: "sam-ellis", plan: { ...none, trialEligible: true, trialSizes: ["small"] } },
    used: { name: "Trial used up", user: "ana-roth", plan: none },
    pro: { name: "Pays for Pro", user: "leo-park", plan: pro },
    enterprise: { name: "Enterprise", user: "mia-chen", plan: { account: "enterprise", label: "Enterprise", blocked: {} } },
    unpaid: { name: "Payment failed", user: "leo-park", plan: { ...pro, account: "pastDue", invoiceUrl: "#" } },
    back: { name: "Comes back", user: "leo-park", plan: pro, returning: true, lastProvider: "google", size: "medium" },
  };
  const LINKS = { claude: "claude.ai/oauth/authorize", codex: "auth.openai.com", grok: "accounts.x.ai/device" };

  // app: where it draws. page: the <dialog> for the stand-ins.
  function mount(app, page, who = "new") {
    let st, view = null, run = 0;
    const fresh = () => ({ signedIn: false, plan: null, stage: "", idle: 30, setup: { phase: "", steps: [] }, logins: {}, ...pick(WHO[who]) });
    const pick = ({ returning, lastProvider, size }) => ({ returning, lastProvider, size });
    const wait = (ms) => { const mine = run; return new Promise((r) => setTimeout(() => { if (mine === run) r(); }, ms)); };
    const draw = () => view.draw();

    // Another site's page: what stands there, and what the person does.
    function visit(url, title, text, acts, code) {
      return new Promise((resolve) => {
        page.innerHTML = `<div class="fl-url"><i></i><i></i><i></i>${url}</div><div class="fl-body"><h2>${title}</h2><p>${text}</p>${code ? `<code>${code}</code>` : ""}<div class="fl-acts">${acts.map((a, i) => `<button type="button" value="${i}">${a}</button>`).join("")}</div></div>`;
        page.oncancel = () => resolve(-1); // Esc
        page.onclick = (e) => { const b = e.target.closest("button"); if (b) { page.close(); resolve(Number(b.value)); } };
        page.showModal();
      });
    }

    async function setUp() {
      const names = ["Workspace and project", "Persistent volume", "Sandbox", "Lizard Bot host"];
      const steps = names.map((name) => ({ name, state: "wait" }));
      st.setup = { phase: "setup", steps };
      for (const [i, ms] of [900, 700, 3500, 4500].entries()) {
        steps[i].state = "run"; draw();
        await wait(ms);
        steps[i].state = "done";
      }
      st.setup = { phase: "connected", steps };
      draw();
    }

    const does = {
      async signIn({ provider }) {
        const name = { google: "Google", github: "GitHub", lizard: "Lizard" }[provider];
        st.busy = provider; draw();
        const first = await visit({ google: "accounts.google.com", github: "github.com/login/oauth", lizard: "lizard.build/login" }[provider], `Sign in with ${name}`,
          provider === "lizard" ? "The person signs in to the Lizard account they have." : who === "new" || who === "today" ? "Lizard makes an account from it." : "Lizard finds their account by it.", ["Sign in", "Cancel"]);
        const ok = first === 0 && await visit("lizard.build/oauth/authorize", "Lizard Bot wants to use your Lizard account", "It makes one computer for you and starts and stops it.", ["Allow", "Cancel"]) === 0;
        st.busy = "";
        if (!ok) { draw(); return; }
        Object.assign(st, { signedIn: true, user: WHO[who].user, error: "" });
        draw();
        await wait(900);
        st.plan = WHO[who].plan;
        if (WHO[who].returning) { st.stage = "done"; draw(); chat("Their chats open where they left them."); return; }
        draw();
      },
      async pay({ size, hours, idle }) {
        Object.assign(st, { size, hours, idle, stage: "pay" }); draw();
        const invoice = st.plan.account === "pastDue";
        const paid = await visit("lizard.build → checkout.stripe.com", invoice ? "Pay the invoice: $19.00" : st.plan.trialEligible ? "Start the 7-day trial" : "Start Pro: $19 a month",
          "Stripe’s own card form.", [invoice ? "Pay" : "Add the card", "Close the tab"]) === 0;
        if (!paid) return;
        await wait(1200);
        st.plan = { ...pro, ...(st.plan.trialEligible ? { account: "trialing", label: "Pro trial", trialEndsAt: Date.now() + 7 * DAY, trialSizes: st.plan.trialSizes } : {}) };
        does.choose({ size, hours, idle });
      },
      back() { st.stage = ""; draw(); },
      choose({ size, hours, idle }) { Object.assign(st, { size, hours, idle, stage: "ai", error: "" }); draw(); setUp(); },
      async login({ ai }) {
        st.logins[ai] = { phase: "link" }; draw();
        await wait(900);
        if (st.logins[ai]?.phase !== "link") return;
        st.logins[ai] = { phase: "open", url: LINKS[ai], code: ai === "grok" ? "WXYZ-1234" : "" };
        draw();
      },
      cancel({ ai }) { if (st.logins[ai]?.phase !== "done") delete st.logins[ai]; draw(); },
      async open({ url }) {
        const ai = Object.keys(LINKS).find((k) => LINKS[k] === url);
        if (!ai) { visit(url, "Get an API key", "The provider’s own page.", ["Close"]); return; }
        if (ai === "claude") await visit(url, "Let Claude Code use your Claude plan?", "Press Authorize and Claude shows a code to copy:", ["Copy and close"], "k3Vt9…8Qx#a7f2");
        if (ai === "codex") await visit(url, "Sign in to ChatGPT", "Then the browser lands on an address that won’t load. That address is what we need:", ["Copy and close"], "http://localhost:1455/auth/callback?code=…");
        if (ai === "grok") { if (await visit(url, "Is this your code?", "Grok asks to confirm the code Lizard Bot shows.", ["Yes, connect"], "WXYZ-1234") === 0) { await wait(800); connected(ai); } return; }
        const field = document.getElementById("fr-code-" + ai);
        if (field) { field.value = ai === "claude" ? "k3Vt9…8Qx#a7f2" : "http://localhost:1455/auth/callback?code=…"; field.focus(); }
      },
      async code({ ai }) { st.logins[ai] = { ...st.logins[ai], phase: "check" }; draw(); await wait(1300); connected(ai); },
      async key({ ai }) { st.logins[ai] = { ...st.logins[ai], phase: "check" }; draw(); await wait(900); connected(ai); },
      toFirst() { st.stage = "first"; draw(); },
      finish({ text }) { st.stage = "done"; draw(); chat(text ? "The chat opens with these words in the field:" : "The chat opens, empty.", text); },
      retry() { setUp(); },
      signOut() { again(); },
    };
    function connected(ai) { st.logins[ai] = { phase: "done" }; draw(); }
    function chat(title, text) { visit("Lizard Bot", title, "This is where the first run ends.", ["Start over"], text).then((i) => { if (i === 0) again(); }); }

    function again(next) {
      if (WHO[next]) who = next;
      run++;
      if (page.open) page.close();
      st = fresh();
      app.replaceChildren(document.createElement("div"));
      view = BotFirstRun.mount(app.firstChild, { home: "/", state: () => st, act: (n, a) => does[n]?.(a || {}) });
    }
    again();
    return { again, does, get state() { return st; } };
  }

  window.BotFlow = { WHO, mount };
})();

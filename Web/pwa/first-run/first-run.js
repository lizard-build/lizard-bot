"use strict";
// The first run: sign in, pick the computer and see what a month costs, connect an AI, give the
// first task. It draws over the whole page and knows nothing of Lizard: a driver gives it the state
// and takes what the user does. Two drivers: real.js (the app) and flow.js (/flow/, a try-out with
// made-up accounts).
//
//   BotFirstRun.mount(root, driver) -> { draw() }
//   driver.state() -> {
//     signedIn, user, returning, lastProvider, error, busy,
//     providers: the ways to sign in ("google", "github", "lizard"; all three when left out),
//     arriving: a sign-in that just came back is being taken,
//     exists: the computer is there already and only waits (its trial ended),
//     plan: null while it is read, else what cloud.js planFromLimits() gives (with trialSizes and
//       trialPause), plus needsPro: the trial's usage is gone,
//     stage: "" (sign in or pick the computer) | "pay" | "ai" | "first" | "done",
//     size, hours, idle, setup: { phase, steps, message },
//     logins: { claude: { phase: "link" | "open" | "check" | "done" | "error", url, code, message } } }
//   driver.act(name, args): signIn {provider}, choose {size, hours, idle}, pay, back, retry, signOut,
//     login {ai}, code {ai, code}, key {ai, key}, cancel {ai}, toFirst, finish {text}, open {url}
(function () {
  const K = window.BotKit;
  const M = K.MARKS;
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const PROVIDERS = { google: "Google", github: "GitHub", lizard: "Lizard" };
  const PACE = [[3, "A little"], [10, "Every day"], [24, "Non-stop"]];
  const IDLE = [[15, "15 min"], [30, "30 min"], [60, "1 hour"], [120, "2 hours"], [0, ""]];
  const AIS = [
    { id: "claude", name: "Claude", sub: "Pro or Max plan", paste: "code",
      steps: ["Press Authorize and copy the code", "Paste it here"] },
    { id: "codex", name: "ChatGPT", sub: "Sign in with ChatGPT", paste: "address",
      steps: ["Sign in. The last page won’t load", "Paste that page’s address here"] },
    { id: "grok", name: "Grok", sub: "Account or API key", key: "https://console.x.ai/",
      steps: ["Sign in", "Check the code matches"] },
    { id: "gemini", name: "Gemini", sub: "API key", key: "https://aistudio.google.com/apikey", keyOnly: true },
  ];
  const TASKS = [
    ["Build a page", "With a link to share", "Build a one-page website and give me a link to it. First ask me what it is about."],
    ["Look at my code", "From a GitHub repo", "Clone a GitHub repo of mine and tell me what you would fix first. Ask me for the link."],
    ["Research a topic", "A report with sources", "Research a topic for me and write a short report with links. First ask me what to look into."],
    ["Work on a file", "Spreadsheet or PDF", "I will attach a file. Ask me what I need from it, then do it."],
  ];
  // The setup's steps, as cloud.js names them, in plain words.
  const STEPS = { "Workspace and project": "Making your workspace", "Persistent volume": "Adding a disk for your files", Sandbox: "Creating the computer", "Lizard Crew host": "Putting Lizard Crew on it" };

  function mount(root, driver) {
    const ui = { size: null, hours: null, idle: null, sizes: false, ai: null, key: {}, task: null };
    let shown = "", drawn = "";
    // A sign-in that was open when the page loaded again.
    ui.ai = Object.entries(driver.state().logins || {}).find(([, l]) => ["open", "check", "error"].includes(l.phase))?.[0] || null;
    root.classList.add("fr");
    const page = root.appendChild(document.createElement("div"));
    page.className = "fr-page";

    // The product page's waves behind every step: a picture (first-run.css), then the film that starts from it, never
    // the shader. The film only gets a network nobody waits for: while it still loads, a press on a button drops it.
    const net = navigator.connection;
    const plays = !matchMedia("(prefers-reduced-motion: reduce)").matches && !net?.saveData && !/2g|3g/.test(net?.effectiveType || "");
    let film = null, wait = 0;
    function waves(on, idle) {
      if (on && (idle ? film || wait || !plays : film?.classList.contains("is-on"))) return;
      clearTimeout(wait);
      wait = 0;
      if (film) { film.removeAttribute("src"); film.load(); film.remove(); film = null; }
      if (!on || !idle) return;
      const start = () => { wait = setTimeout(() => {
        wait = 0;
        film = Object.assign(document.createElement("video"), { className: "fr-film", muted: true, loop: true, playsInline: true,
          src: `/pwa/landing/assets/hero-waves-${innerWidth < innerHeight ? "tall" : "wide"}.mp4` });
        const it = film;
        it.setAttribute("aria-hidden", "true");
        it.addEventListener("playing", () => it.classList.add("is-on"), { once: true });
        root.prepend(it);
        it.play().catch(() => {}); // iPhones in Low Power Mode refuse
      }, 500); };
      if (document.readyState === "complete") start();
      else addEventListener("load", draw, { once: true });
    }

    const day = (ms) => new Date(ms).toLocaleDateString("en-US", { month: "long", day: "numeric" });
    const daysLeft = (ms) => Math.max(0, Math.ceil((ms - Date.now()) / 86400000));

    // ---- what the account may run, and what it pays -------------------------------------------
    // kind: new (no plan, a trial to start), noTrial (no plan), trial, ended (a trial whose usage
    // is gone), pro, metered (Enterprise, pay as you go), unpaid.
    function account(plan) {
      const a = plan?.account;
      const kind = a === "none" ? (plan.trialEligible ? "new" : "noTrial") : a === "trialing" ? (plan.needsPro ? "ended" : "trial") : a === "pastDue" ? "unpaid"
        : a === "enterprise" || /pay as you go/i.test(plan?.label || "") ? "metered" : "pro";
      const trialSizes = plan?.trialSizes || ["small"];
      const why = (id) => (kind === "new" || kind === "trial") ? (kind === "trial" && plan.blocked && !plan.blocked[id] || trialSizes.includes(id) ? "" : "With Pro") : (kind === "noTrial" || kind === "ended" ? "" : plan?.blocked?.[id] || "");
      return { kind, why, price: (plan?.priceCents || K.PRO_CENTS) / 100, credit: (plan?.trialCreditCents || K.TRIAL_CENTS) / 100,
        days: plan?.trialDays || K.TRIAL_DAYS, label: plan?.label || "Pro", endsAt: plan?.trialEndsAt || Date.now() + (plan?.trialDays || K.TRIAL_DAYS) * 86400000 };
    }
    function picks(s) {
      const acc = account(s.plan);
      const open = K.ORDER.filter((id) => !acc.why(id));
      const want = ui.size || s.size || K.RECOMMENDED;
      const size = open.includes(want) ? want : open.includes(K.RECOMMENDED) ? K.RECOMMENDED : open[open.length - 1] || "small";
      const idle = ui.idle ?? s.idle ?? 30;
      const hours = idle === 0 ? 24 : ui.hours ?? s.hours ?? K.HOURS;
      return { acc, size, idle, hours };
    }

    // ---- screens --------------------------------------------------------------------------------
    const head = (title, text) => `<header class="fr-head"><h1>${title}</h1>${text ? `<p>${text}</p>` : ""}</header>`;
    const problem = (text) => text ? `<p class="fr-err" role="alert">${esc(text)}</p>` : "";

    function signIn(s) {
      const ways = s.providers || ["google", "github", "lizard"];
      const b = (id, cls) => `<button type="button" class="fr-btn ${cls}" data-act="signIn" data-provider="${id}"${s.busy ? " disabled" : ""}>
          <span class="fr-mark">${M[id]}</span>${id === "lizard" ? "Sign in with Lizard" : "Continue with " + PROVIDERS[id]}${s.lastProvider === id ? '<small>Last used</small>' : ""}${s.busy === id ? '<i class="fr-spin"></i>' : ""}</button>`;
      const quick = [["google", "is-dark"], ["github", "is-dark"]].filter(([id]) => ways.includes(id));
      return `<div class="fr-card is-narrow">
        ${head(s.returning ? "Welcome back" : `Set up Lizard Crew`, s.returning || quick.length ? "" : "New here? Signing in makes your Lizard account.")}
        ${problem(s.error)}
        ${quick.length ? `<div class="fr-stack">${quick.map(([id, cls]) => b(id, cls)).join("")}</div>
        <p class="fr-or"><span>${s.returning ? "or" : "Already have a Lizard account?"}</span></p>` : ""}
        <div class="fr-stack">${b("lizard", quick.length ? "is-line" : "is-dark")}</div>
      </div>`;
    }

    const loading = (s) => `<div class="fr-card is-narrow">${head(s.arriving ? "Signing you in" : "Opening your account")}
      ${s.error ? problem(s.error) + '<div class="fr-stack"><button type="button" class="fr-btn is-go" data-act="retry">Try again</button></div>' : '<p class="fr-wait"><i class="fr-spin"></i></p>'}</div>`;

    function sizeRow(id, size, hours, acc) {
      const z = K.SIZES[id], why = acc.why(id);
      return `<label class="fr-size${why ? " is-shut" : ""}"><input type="radio" name="fr-size" value="${id}"${id === size ? " checked" : ""}${why ? " disabled" : ""}>
        ${K.cubes(id)}<b>${z.label}${id === K.RECOMMENDED ? '<em class="bk-chip">Recommended</em>' : ""}</b><span>${z.cpus} vCPU, ${z.memoryGb} GB</span>
        <span class="fr-price">${why ? M.lock + why : `${K.usd(K.month(id, hours).compute)}<small>a month</small>`}</span></label>`;
    }

    function computer(s) {
      const { acc, size, idle, hours } = picks(s);
      const main = acc.why(K.RECOMMENDED) ? [size, K.RECOMMENDED] : [size];
      const bill = receipt(s, acc, size, hours);
      const list = ui.sizes ? K.ORDER : K.ORDER.filter((id) => main.includes(id));
      return `<div class="fr-card is-wide">
        <div class="fr-pick">
          ${s.exists ? head("Your computer is paused", "Your files and chats are safe.")
            : head("Choose a computer")}
          ${problem(s.error || (s.setup?.phase === "chooseSize" && !["ended", "noTrial", "unpaid"].includes(acc.kind) ? s.setup.message : ""))}
          <div class="bw-panel" role="radiogroup" aria-label="Size of the computer">${list.map((id) => sizeRow(id, size, hours, acc)).join("")}
            <button type="button" class="fr-more" data-act="sizes" aria-expanded="${ui.sizes}">${ui.sizes ? "Fewer sizes" : "Other sizes"}${M.down}</button></div>
          ${acc.why(K.RECOMMENDED) && !s.plan?.trialPause ? '<p class="fr-note">In the trial it restarts every hour.</p>' : ""}
          <fieldset class="bw-panel fr-pace"><legend>Daily use</legend>
            <div class="fr-seg">${PACE.map(([h, name]) => `<label><input type="radio" name="fr-hours" value="${h}"${h === hours ? " checked" : ""}${idle === 0 && h !== 24 ? " disabled" : ""}><span><b>${name}</b>${h} hours</span></label>`).join("")}</div>
            ${K.dayStrip(hours)}
            <p class="fr-key"><span><i class="on"></i>Awake ${hours} h</span>${hours < 24 ? `<span><i></i>Asleep ${24 - hours} h, computer not billed</span>` : ""}</p></fieldset>
          <div class="bw-panel fr-sleep">${M.moon}<b>Sleeps when idle</b>
            <label class="fr-select"><span class="bk-sr">Sleeps when idle</span><select data-act="idle">${IDLE.map(([m, name]) => `<option value="${m}"${m === idle ? " selected" : ""}>${m ? "After " + name : "Never"}</option>`).join("")}</select>${M.down}</label></div>
        </div>
        ${bill.html}
      </div>
      <div class="fr-dock"><p><strong>${K.usd(bill.total)}</strong> a month<span>${bill.today}</span></p>${bill.button}</div>`;
    }

    function receipt(s, acc, size, hours) {
      const m = K.month(size, hours);
      const over = Math.max(0, m.total - acc.price);
      const fits = acc.kind === "metered" ? 0 : Math.min(100, m.total / acc.price * 100);
      const total = acc.kind === "metered" || acc.kind === "pro" ? m.total : acc.price + over;
      const perDay = m.total / K.DAYS, lasts = Math.floor(acc.credit / perDay), left = acc.kind === "trial" ? daysLeft(acc.endsAt) : acc.days;
      const row = (name, value) => `<div class="fr-row"><dt>${name}</dt><dd>${value}</dd></div>`;
      const usage = row(`${M.chip}Computer, ${m.hours} h`, K.usd(m.compute)) + row(`${M.file}Files, about ${K.FILES_GB} GB`, K.usd(m.files));
      const meter = acc.kind === "metered" ? "" : `<div class="fr-meter"><i style="width:${fits.toFixed(1)}%"></i></div>
        <p class="fr-meter-say">${over ? `Uses all ${K.dollars(acc.price * 100)} included` : `Uses ${K.usd(m.total)} of the ${K.dollars(acc.price * 100)} included`}</p>`;
      const full = K.dollars(acc.price * 100), starts = day(acc.kind === "new" ? Date.now() + acc.days * 86400000 : acc.endsAt);
      const onTrial = acc.kind === "new" || acc.kind === "trial";
      const today = acc.kind === "unpaid" ? '<p class="fr-today is-warn">Your last payment didn’t go through</p>'
        : `<dl class="fr-today">${row("Today", ["ended", "noTrial"].includes(acc.kind) ? full : "$0")}${onTrial ? row(starts, full) : ""}</dl>`;
      const tight = onTrial && lasts < left ? `<p class="fr-note">The ${K.dollars(acc.credit * 100)} trial lasts about ${lasts} day${lasts === 1 ? "" : "s"}, then pauses.</p>` : "";
      const go = {
        new: ["pay", `Start ${acc.days}-day trial`], noTrial: ["pay", "Start Pro"], ended: ["pay", "Start Pro"], unpaid: ["pay", "Pay the invoice"],
      }[acc.kind] || ["choose", s.exists ? "Wake my computer" : "Create my computer"];
      const after = {
        new: `Card required. $0 if you cancel before ${starts}.`, trial: `$0 if you cancel before ${starts}.`,
        ended: "Your trial is used up. Cancel any time.", noTrial: "Your trial is used up. Cancel any time.",
        metered: `Goes on your ${acc.label === "Enterprise" ? "Enterprise invoice" : "pay as you go bill"}.`,
      }[acc.kind];
      // The arrow: the card form opens in another tab.
      const button = `<button type="button" class="fr-btn is-go" data-act="${go[0]}"${s.busy ? " disabled" : ""}>${go[1]}${s.busy ? '<i class="fr-spin"></i>' : go[0] === "pay" ? M.out : ""}</button>`;
      const now = { new: "Today: $0", trial: "Today: $0", pro: "Today: $0", metered: "Today: $0", unpaid: "One invoice is open" }[acc.kind] || `Today: ${K.dollars(acc.price * 100)}`;
      // The button and the sum are on screen on a phone too, where the rest is a page long (fr-dock).
      return { total, today: now, button, html: `<div class="fr-bill">
        <h2 class="bk-sr">Price</h2>
        <p class="fr-sum" aria-live="polite"><strong>${K.usd(total)}</strong><span>a month</span></p>
        <dl class="bw-panel">${acc.kind === "metered" || acc.kind === "pro" ? usage + meter + (over && acc.kind === "pro" ? row("Extra usage", K.usd(over)) : "")
          : row(`${M.card}Lizard Pro`, K.usd(acc.price)) + `<div class="fr-in">${usage}</div>` + meter + (over ? row("Extra usage", K.usd(over)) : "")}</dl>
        ${today}${tight}
        ${button}
        ${after ? `<p class="fr-after">${after}</p>` : ""}
      </div>` };
    }

    function pay(s) {
      const acc = account(s.plan);
      const invoice = acc.kind === "unpaid";
      return `<div class="fr-card is-narrow">${head(invoice ? "Pay the invoice" : "Finish on lizard.build")}
        ${problem(s.error)}
        <p class="fr-wait is-left"><i class="fr-spin"></i>Waiting for ${invoice ? "the payment" : "your card"} in the other tab</p>
        <div class="fr-stack"><button type="button" class="fr-btn is-dark" data-act="pay">Open it again${M.out}</button><button type="button" class="fr-link" data-act="back">Back</button></div></div>`;
    }

    // Where the setup stands, over the AI and the first task.
    function setup(s) {
      const p = s.setup || {};
      const steps = (p.steps || []).filter((x) => STEPS[x.name]);
      const ready = p.phase === "connected";
      const failed = p.phase === "error";
      const at = steps.find((x) => x.state === "run") || steps.find((x) => x.state !== "done");
      const doneN = ready ? 4 : steps.filter((x) => x.state === "done").length;
      return `<div class="fr-setup${ready ? " is-ready" : failed ? " is-failed" : ""}" role="status"><span class="fr-setup-ic">${ready ? M.check : failed ? "!" : '<i class="fr-spin"></i>'}</span>
        <p><b>${ready ? "Your computer is ready" : failed ? "Your computer didn’t start" : "Starting your computer"}</b><span>${ready ? [K.SIZES[s.size]?.label, s.idle === 0 ? "never sleeps" : `sleeps after ${idleText(s.idle)}`].filter(Boolean).join(", ").replace(/^./, (c) => c.toUpperCase())
          : failed ? esc(p.message || "Lizard didn’t answer.") : (at ? STEPS[at.name] : "About a minute") + "…"}</span></p>
        ${failed ? '<button type="button" class="fr-mini" data-act="retry">Try again</button>' : `<span class="fr-dots" aria-hidden="true">${[0, 1, 2, 3].map((i) => `<i class="${i < doneN ? "on" : i === doneN && !ready ? "run" : ""}"></i>`).join("")}</span>`}</div>`;
    }
    const idleText = (m) => (IDLE.find(([x]) => x === m) || [0, (m ?? 30) + " min"])[1];

    function ai(s) {
      const logins = s.logins || {};
      const connected = AIS.filter((a) => logins[a.id]?.phase === "done");
      return `<div class="fr-card is-mid">
        ${setup(s)}
        ${head("Connect your AI", "Use the plan you already pay for.")}
        <div class="bw-panel fr-ais">${AIS.map((a) => aiRow(a, logins[a.id] || {}, s)).join("")}</div>
        <div class="fr-stack"><button type="button" class="fr-btn ${connected.length ? "is-go" : "is-dark"}" data-act="toFirst">${connected.length ? "Continue" : "Skip for now"}</button></div>
      </div>`;
    }

    function aiRow(a, l, s) {
      const open = ui.ai === a.id && l.phase !== "done";
      const ready = s.setup?.phase === "connected";
      const side = l.phase === "done" ? `<span class="bk-chip">${M.check}Connected</span>` : open ? "" : `<button type="button" class="fr-mini" data-act="ai" data-ai="${a.id}">Connect</button>`;
      return `<section class="fr-ai${open ? " is-open" : ""}"><div class="fr-ai-row"><span class="fr-mark">${M[a.id]}</span><p><b>${a.name}</b><span>${a.sub}</span></p>${side}</div>${open ? aiBody(a, l, ready) : ""}</section>`;
    }

    function aiBody(a, l, ready) {
      const err = l.phase === "error" ? problem(l.message || "That didn’t work. Try again.") : "";
      const close = `<button type="button" class="fr-link" data-act="aiClose" data-ai="${a.id}">Cancel</button>`;
      const checking = l.phase === "check";
      const field = (kind, label, hint) => `<form class="fr-field" data-form="${kind}" data-ai="${a.id}"><input name="v" id="fr-${kind}-${a.id}" ${kind === "key" ? 'type="password"' : 'type="text"'} aria-label="${label}" placeholder="${label}" autocomplete="off" autocapitalize="off" spellcheck="false"${checking ? " disabled" : ""}>
        <button type="submit" class="fr-mini is-go"${checking ? " disabled" : ""}>${checking ? '<i class="fr-spin"></i>' : kind === "key" ? "Save" : "Connect"}</button></form>${hint || ""}`;
      const keyPart = a.key ? `<p class="fr-say">${a.keyOnly ? "" : "Or use an API key: "}<a href="${a.key}" data-act="open" data-url="${a.key}">${a.keyOnly ? "Get a key" : "get one"}${M.out}</a></p>${field("key", a.name + " API key")}` : "";
      // Only Claude's sign-in goes through Lizard; the others run on the computer itself.
      if (a.id !== "claude" && !ready) return `<div class="fr-ai-body"><p class="fr-wait is-left"><i class="fr-spin"></i>Opens when your computer is ready</p>${close}</div>`;
      if (a.keyOnly) return `<div class="fr-ai-body">${err}${keyPart}${close}</div>`;
      if (!l.url) return `<div class="fr-ai-body">${err}${l.phase === "error" ? `<div class="fr-inline"><button type="button" class="fr-mini is-go" data-act="ai" data-ai="${a.id}">Try again</button>${close}</div>` : `<p class="fr-wait is-left"><i class="fr-spin"></i>Opening ${a.name}</p>${close}`}${l.phase === "error" ? keyPart : ""}</div>`;
      return `<div class="fr-ai-body">${err}<ol class="fr-steps">${a.steps.map((t, i) => `<li><b>${i + 1}</b><div><span>${t}</span>${i === 0 ? `<button type="button" class="fr-mini is-go" data-act="open" data-url="${esc(l.url)}">Open ${a.name}${M.out}</button>` : ""}
        ${i === 1 && l.code ? `<code class="fr-code">${esc(l.code)}</code>` : ""}${i === 1 && a.paste ? field("code", a.paste === "address" ? "http://localhost:1455/…" : "Code from Claude") : ""}</div></li>`).join("")}</ol>
        ${a.id === "grok" ? `<p class="fr-wait is-left"><i class="fr-spin"></i>Waiting for Grok</p>${keyPart}` : ""}${close}</div>`;
    }

    function first(s) {
      const waits = ui.task != null && s.setup?.phase !== "connected";
      return `<div class="fr-card is-mid">${setup(s)}
        ${head("What should it do first?")}
        <div class="fr-tasks">${TASKS.map(([name, sub], i) => `<button type="button" data-act="task" data-task="${i}"${ui.task === i ? ' aria-pressed="true"' : ""}><b>${name}</b><span>${sub}</span></button>`).join("")}</div>
        <div class="fr-stack"><button type="button" class="fr-btn is-dark" data-act="task" data-task="-1"${waits ? " disabled" : ""}>${waits ? '<i class="fr-spin"></i>Starting your computer' : "Empty chat"}</button></div></div>`;
    }

    // ---- drawing --------------------------------------------------------------------------------
    function screen(s) {
      if (s.arriving) return "loading";
      // Before "done": an account that is set up can be signed out too (its sign-in expired), and the
      // page under this one is hidden then.
      if (!s.signedIn) return "signIn";
      if (s.stage === "done") return "";
      if (s.stage === "ai") return s.setup?.phase === "chooseSize" ? "computer" : "ai";
      if (s.stage === "first") return s.setup?.phase === "chooseSize" ? "computer" : "first";
      if (!s.plan) return "loading";
      return s.stage === "pay" ? "pay" : "computer";
    }
    const STEP = { signIn: 1, loading: 2, computer: 2, pay: 2, ai: 3, first: 3 };
    const SCREENS = { signIn, loading, computer, pay, ai, first };
    function draw() {
      const s = driver.state();
      const id = screen(s);
      root.hidden = !id;
      waves(!!id, id !== "loading" && !s.busy);
      if (!id) { page.replaceChildren(); shown = drawn = ""; return; }
      if (id === "first" && ui.task != null && s.setup?.phase === "connected") {
        const text = ui.task >= 0 ? TASKS[ui.task][2] : "";
        ui.task = null;
        driver.act("finish", { text });
        return;
      }
      const step = STEP[id];
      const bar = s.returning && id === "signIn" ? "" : `<ol class="fr-bar" aria-label="Step ${step} of 3">${["Sign in", "Computer", "Your AI"].map((n, i) => `<li class="${i + 1 < step ? "done" : i + 1 === step ? "now" : ""}"${i + 1 === step ? ' aria-current="step"' : ""}><i>${i + 1 < step ? M.check : i + 1}</i><span>${n}</span></li>`).join("")}</ol>`;
      const html = `<div class="fr-top">${driver.home === "" ? `<span class="fr-brand">${M.lizard}<b>Lizard Crew</b></span>` : `<a class="fr-brand" href="${esc(driver.home || "/")}">${M.lizard}<b>Lizard Crew</b></a>`}${bar}${s.signedIn ? `<button type="button" class="fr-who" data-act="signOut" title="Sign out"><em>${s.user ? "@" + esc(s.user) : "Signed in"}</em><span>Sign out</span></button>` : '<span class="fr-who"></span>'}</div><main class="fr-main">${SCREENS[id](s)}</main>`;
      if (html === drawn) return;
      // The words being typed, the focus and the scroll stay through a redraw.
      const typed = new Map([...root.querySelectorAll("input[id]")].map((i) => [i.id, i.value]));
      const focus = document.activeElement && root.contains(document.activeElement) ? focusKey(document.activeElement) : null;
      const top = root.scrollTop;
      page.innerHTML = drawn = html;
      for (const [k, v] of typed) { const i = document.getElementById(k); if (i) i.value = v; }
      if (id !== shown) {
        root.scrollTop = 0;
        root.querySelector(".fr-card")?.classList.add("is-in");
        root.querySelector("h1")?.setAttribute("tabindex", "-1");
        if (shown) root.querySelector("h1")?.focus({ preventScroll: true });
        shown = id;
      } else {
        root.scrollTop = top;
        if (focus) root.querySelector(focus)?.focus({ preventScroll: true });
      }
    }
    function focusKey(e) {
      if (e.id) return "#" + CSS.escape(e.id);
      if (e.name && e.type === "radio") return `input[name="${e.name}"][value="${e.value}"]`;
      const d = e.dataset || {};
      if (!d.act) return null;
      return `[data-act="${d.act}"]` + ["provider", "ai", "task"].filter((k) => d[k] != null).map((k) => `[data-${k}="${d[k]}"]`).join("");
    }

    // ---- what the user does ---------------------------------------------------------------------
    function act(name, el) {
      const s = driver.state();
      const { size, hours, idle } = picks(s);
      if (name === "sizes") { ui.sizes = !ui.sizes; return draw(); }
      if (name === "pay" || name === "choose") return driver.act(name, { size, hours, idle });
      if (name === "ai") {
        const id = el.dataset.ai;
        if (ui.ai && ui.ai !== id) driver.act("cancel", { ai: ui.ai });
        ui.ai = id;
        if (!AIS.find((a) => a.id === id).keyOnly) driver.act("login", { ai: id });
        return draw();
      }
      if (name === "aiClose") { ui.ai = null; driver.act("cancel", { ai: el.dataset.ai }); return draw(); }
      if (name === "task") { ui.task = Number(el.dataset.task); return draw(); }
      if (name === "open") return driver.act("open", { url: el.dataset.url });
      driver.act(name, { ...el.dataset });
    }
    root.addEventListener("click", (e) => {
      const el = e.target.closest("[data-act]");
      if (!el || el.tagName === "SELECT" || el.disabled) return;
      e.preventDefault();
      act(el.dataset.act, el);
    });
    root.addEventListener("change", (e) => {
      const t = e.target;
      if (t.name === "fr-size") ui.size = t.value;
      else if (t.name === "fr-hours") ui.hours = Number(t.value);
      else if (t.dataset.act === "idle") { ui.idle = Number(t.value); if (ui.idle && ui.hours === 24) ui.hours = null; }
      else return;
      draw();
    });
    const send = (form) => {
      const value = form.elements.v.value.trim();
      if (!value) { form.elements.v.focus(); return; }
      const ai = form.dataset.ai;
      form.elements.v.value = form.dataset.form === "key" ? "" : value;
      driver.act(form.dataset.form, form.dataset.form === "key" ? { ai, key: value } : { ai, code: value });
    };
    root.addEventListener("submit", (e) => { if (e.target.matches(".fr-field")) { e.preventDefault(); send(e.target); } });
    // A pasted code goes at once.
    root.addEventListener("paste", (e) => { const form = e.target.closest?.('.fr-field[data-form="code"]'); if (form) setTimeout(() => { if (form.isConnected) send(form); }, 0); });
    draw();
    return { draw };
  }

  window.BotFirstRun = { mount, AIS };
})();

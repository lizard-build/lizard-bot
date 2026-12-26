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
  const IDLE = [[15, "15 minutes"], [30, "30 minutes"], [60, "1 hour"], [120, "2 hours"], [0, "Never"]];
  const AIS = [
    { id: "claude", name: "Claude", sub: "Your Claude Pro or Max plan", paste: "code",
      steps: ["Open Claude’s page and press Authorize.", "Copy the code it shows.", "Paste the code here."] },
    { id: "codex", name: "ChatGPT", sub: "Your ChatGPT plan", paste: "address",
      steps: ["Open ChatGPT’s page and sign in.", "The last page won’t load. That’s fine: copy its address.", "Paste the address here."] },
    { id: "grok", name: "Grok", sub: "Your Grok account or an API key", key: "https://console.x.ai/",
      steps: ["Open Grok’s page and sign in.", "Check that it shows the same code."] },
    { id: "gemini", name: "Gemini", sub: "A Gemini API key", key: "https://aistudio.google.com/apikey", keyOnly: true },
  ];
  const TASKS = [
    ["Build a page", "A small website, with a link you can share", "Build a one-page website and give me a link to it. First ask me what it is about."],
    ["Look at my code", "It clones a GitHub repo and reads it", "Clone a GitHub repo of mine and tell me what you would fix first. Ask me for the link."],
    ["Research a topic", "A short report with sources", "Research a topic for me and write a short report with links. First ask me what to look into."],
    ["Work on a file", "A spreadsheet, a PDF, a pile of notes", "I will attach a file. Ask me what I need from it, then do it."],
  ];
  // The setup's steps, as cloud.js names them, in plain words.
  const STEPS = { "Workspace and project": "Making your workspace", "Persistent volume": "Adding a disk for your files", Sandbox: "Creating the computer", "Lizard Bot host": "Putting Lizard Bot on it" };

  function mount(root, driver) {
    const ui = { size: null, hours: null, idle: null, sizes: false, ai: null, key: {}, task: null };
    let shown = "", drawn = "";
    // A sign-in that was open when the page loaded again.
    ui.ai = Object.entries(driver.state().logins || {}).find(([, l]) => ["open", "check", "error"].includes(l.phase))?.[0] || null;
    root.classList.add("fr");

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
      const quick = [["google", "is-light"], ["github", "is-dark"]].filter(([id]) => ways.includes(id));
      return `<div class="fr-card is-narrow">
        ${head(s.returning ? "Welcome back" : "Set up Lizard Bot", s.returning ? "Sign in to open your chats. Your computer and files are where you left them."
          : "Your own AI agent on its own computer in the cloud. Three steps, about two minutes.")}
        ${problem(s.error)}
        ${quick.length ? `<div class="fr-stack">${quick.map(([id, cls]) => b(id, cls)).join("")}</div>
        <p class="fr-or"><span>Already have a Lizard account?</span></p>` : ""}
        <div class="fr-stack">${b("lizard", quick.length ? "is-line" : "is-light")}</div>
        ${s.returning ? "" : `<ol class="fr-next" aria-label="What happens next">
          <li><b>1</b><span>Sign in. New here? ${quick.length ? "Google or GitHub makes your Lizard account." : "Signing in makes your Lizard account."}</span></li>
          <li><b>2</b><span>Pick a computer and see its price for a month.</span></li>
          <li><b>3</b><span>Connect Claude, ChatGPT, Grok or Gemini.</span></li></ol>`}
        <p class="fr-foot">Signing in costs nothing. We show the price before we ask for a card.</p>
      </div>`;
    }

    const loading = (s) => `<div class="fr-card is-narrow">${head("One moment", s.arriving ? "Signing you in." : "Reading your Lizard account" + (s.user ? ", @" + esc(s.user) : "") + ".")}
      ${s.error ? problem(s.error) + '<div class="fr-stack"><button type="button" class="fr-btn is-go" data-act="retry">Try again</button></div>' : '<p class="fr-wait"><i class="fr-spin"></i></p>'}</div>`;

    function sizeRow(id, size, hours, acc) {
      const z = K.SIZES[id], why = acc.why(id);
      return `<label class="fr-size${why ? " is-shut" : ""}"><input type="radio" name="fr-size" value="${id}"${id === size ? " checked" : ""}${why ? " disabled" : ""}>
        ${K.cubes(id)}<b>${z.label}${id === K.RECOMMENDED ? '<em class="bk-chip">Recommended</em>' : ""}</b><span>${z.cpus} vCPU, ${z.memoryGb} GB of memory</span>
        <span class="fr-price">${why ? M.lock + why : `${K.usd(K.month(id, hours).compute)}<small>a month</small>`}</span></label>`;
    }

    function computer(s) {
      const { acc, size, idle, hours } = picks(s);
      const main = acc.why(K.RECOMMENDED) ? [size, K.RECOMMENDED] : [size];
      const bill = receipt(s, acc, size, hours);
      const list = ui.sizes ? K.ORDER : K.ORDER.filter((id) => main.includes(id));
      return `<div class="fr-card is-wide">
        <div class="fr-pick">
          ${s.exists ? head("Your computer is paused", acc.kind === "unpaid" ? "Your files and chats are safe. It wakes when the invoice is paid." : "Your files and chats are safe. It wakes when Pro starts.")
            : head("Your agent’s computer", "It runs in the cloud, so your agent keeps working when you close your laptop.")}
          ${problem(s.error || (s.setup?.phase === "chooseSize" && !["ended", "noTrial", "unpaid"].includes(acc.kind) ? s.setup.message : ""))}
          <div class="bw-panel" role="radiogroup" aria-label="Size of the computer">${list.map((id) => sizeRow(id, size, hours, acc)).join("")}
            <button type="button" class="fr-more" data-act="sizes" aria-expanded="${ui.sizes}">${ui.sizes ? "Fewer sizes" : "Other sizes"}${M.down}</button></div>
          ${acc.why(K.RECOMMENDED) ? `<p class="fr-note">The trial runs a Small computer${s.plan?.trialPause ? "" : " and starts it again every hour"}. When Pro starts, switch to Medium in Settings: your files and chats stay.</p>` : ""}
          <fieldset class="bw-panel fr-pace"><legend>How much will it work?</legend>
            <div class="fr-seg">${PACE.map(([h, name]) => `<label><input type="radio" name="fr-hours" value="${h}"${h === hours ? " checked" : ""}${idle === 0 && h !== 24 ? " disabled" : ""}><span><b>${name}</b>${h} h a day</span></label>`).join("")}</div>
            ${K.dayStrip(hours)}
            <p class="fr-key"><span><i class="on"></i>Awake, ${hours} h</span><span><i></i>Asleep, ${24 - hours} h. No charge for the computer</span></p></fieldset>
          <div class="bw-panel fr-sleep">${M.moon}<p><b>Falls asleep after</b><span>${idle === 0 ? "It stays awake day and night." : "with nothing to do. Your next message wakes it in a few seconds."}</span></p>
            <label class="fr-select"><span class="bk-sr">Falls asleep after</span><select data-act="idle">${IDLE.map(([m, name]) => `<option value="${m}"${m === idle ? " selected" : ""}>${name}</option>`).join("")}</select>${M.down}</label></div>
        </div>
        ${bill.html}
      </div>
      <div class="fr-dock"><p><strong>${K.usd(bill.total)}</strong> a month<span>${bill.today}</span></p>${bill.button}</div>`;
    }

    function receipt(s, acc, size, hours) {
      const z = K.SIZES[size], m = K.month(size, hours), most = K.month(size, 24);
      const over = Math.max(0, m.total - acc.price);
      const fits = acc.kind === "metered" ? 0 : Math.min(100, m.total / acc.price * 100);
      const total = acc.kind === "metered" || acc.kind === "pro" ? m.total : acc.price + over;
      const perDay = m.total / K.DAYS, lasts = Math.floor(acc.credit / perDay), left = acc.kind === "trial" ? daysLeft(acc.endsAt) : acc.days;
      const row = (name, value, sub = "", cls = "") => `<div class="fr-row ${cls}"><dt>${name}${sub ? `<small>${sub}</small>` : ""}</dt><dd>${value}</dd></div>`;
      const usage = row(`${M.chip}The computer`, K.usd(m.compute), `${z.label}, awake ${m.hours} h a month`) + row(`${M.file}Your files`, K.usd(m.files), `About ${K.FILES_GB} GB, kept while it sleeps`);
      const meter = acc.kind === "metered" ? "" : `<div class="fr-meter"><i style="width:${fits.toFixed(1)}%"></i></div>
        <p class="fr-meter-say">${over ? `${K.usd(acc.price)} of it is included in ${esc(acc.label === "No plan" ? "Pro" : acc.label)}` : `All of it is included in ${acc.kind === "pro" ? "your plan’s" : "Pro’s"} ${K.dollars(acc.price * 100)} of usage`}</p>`;
      const today = {
        new: `<p class="fr-today"><b>Today: $0</b>The ${acc.days}-day trial needs a card. We charge ${K.dollars(acc.price * 100)} on ${day(Date.now() + acc.days * 86400000)}, unless you cancel before.</p>`,
        ended: `<p class="fr-today"><b>Today: ${K.dollars(acc.price * 100)}</b>You have used up the ${K.dollars(acc.credit * 100)} in your trial, so Pro starts now. Cancel any time.</p>`,
        noTrial: `<p class="fr-today"><b>Today: ${K.dollars(acc.price * 100)}</b>Your account has used its trial, so Pro starts now. Cancel any time.</p>`,
        trial: `<p class="fr-today"><b>Today: $0</b>Your trial runs until ${day(acc.endsAt)}. Then Pro is ${K.dollars(acc.price * 100)} a month, unless you cancel.</p>`,
        pro: `<p class="fr-today"><b>Today: $0</b>It draws on the ${K.dollars(acc.price * 100)} of usage in your ${esc(acc.label)} plan. Past that you pay as you go.</p>`,
        metered: `<p class="fr-today"><b>Today: $0</b>It goes on your ${acc.label === "Enterprise" ? "Enterprise invoice" : "pay as you go bill"}.</p>`,
        unpaid: `<p class="fr-today is-warn"><b>Your last payment didn’t go through</b>Pay the open invoice, and the computer can start.</p>`,
      }[acc.kind];
      const tight = (acc.kind === "new" || acc.kind === "trial") && lasts < left
        ? `<p class="fr-note">The trial includes ${K.dollars(acc.credit * 100)} of usage: about ${lasts} day${lasts === 1 ? "" : "s"} at this pace. Then the computer pauses until Pro starts.</p>` : "";
      const go = {
        new: ["pay", `Start ${acc.days}-day trial`], noTrial: ["pay", `Start Pro for ${K.dollars(acc.price * 100)} a month`],
        ended: ["pay", `Start Pro for ${K.dollars(acc.price * 100)} a month`], unpaid: ["pay", "Pay the invoice"],
      }[acc.kind] || ["choose", s.exists ? "Wake my computer" : "Create my computer"];
      const after = go[0] === "pay" ? `${M.out}${acc.kind === "unpaid" ? "The invoice" : "The card form"} opens in another tab. Then come back here.` : `${M.clock}Takes about a minute. You connect your AI meanwhile.`;
      const button = `<button type="button" class="fr-btn is-go" data-act="${go[0]}"${s.busy ? " disabled" : ""}>${go[1]}${s.busy ? '<i class="fr-spin"></i>' : ""}</button>`;
      const now = { new: "Today: $0", trial: "Today: $0", pro: "Today: $0", metered: "Today: $0", unpaid: "One invoice is open" }[acc.kind] || `Today: ${K.dollars(acc.price * 100)}`;
      // The button and the sum are on screen on a phone too, where the rest is a page long (fr-dock).
      return { total, today: now, button, html: `<div class="fr-bill">
        <h2>${acc.kind === "pro" ? "What it uses" : "What you pay"}</h2>
        <p class="fr-sum" aria-live="polite"><strong>${K.usd(total)}</strong><span>a month</span></p>
        <dl class="bw-panel">${acc.kind === "metered" || acc.kind === "pro" ? usage + row("Together", K.usd(m.total), "", "is-total") + meter
          : row(`${M.card}Lizard Pro`, K.usd(acc.price), `Includes ${K.dollars(acc.price * 100)} of usage`) + `<div class="fr-in">${usage}</div>` + meter + (over ? row("Above the included usage", K.usd(over)) : "")}</dl>
        ${today}${tight}
        ${button}
        <p class="fr-after">${after}</p>
        ${hours < 24 ? `<p class="fr-most">If it never slept, this computer and its files would cost ${K.usd(most.total)} a month. Pause it, resize it or delete it any time.</p>` : `<p class="fr-most">Pause it, resize it or delete it any time.</p>`}
      </div>` };
    }

    function pay(s) {
      const acc = account(s.plan);
      const invoice = acc.kind === "unpaid";
      return `<div class="fr-card is-narrow">${head(invoice ? "Pay the open invoice" : "Finish on lizard.build", invoice
        ? "It opened in another tab. This page moves on by itself once the payment is in."
        : "The card form opened in another tab. This page moves on by itself once you’re done there.")}
        ${problem(s.error)}
        <p class="fr-wait"><i class="fr-spin"></i>Waiting for Lizard to say it’s done</p>
        <div class="fr-stack"><button type="button" class="fr-btn is-dark" data-act="pay">${M.out}Open the page again</button><button type="button" class="fr-link" data-act="back">Back to the price</button></div>
        <p class="fr-foot">Stripe takes the card. Lizard Bot never sees its number.</p></div>`;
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
        <p><b>${ready ? "Your computer is ready" : failed ? "Your computer didn’t start" : "Your computer is starting"}</b><span>${ready ? `${K.SIZES[s.size]?.label || ""}. Sleeps after ${idleText(s.idle)} with nothing to do.`.replace(/^\. /, "").replace("Sleeps after never with nothing to do.", "Stays awake day and night.")
          : failed ? esc(p.message || "Lizard didn’t answer.") : (at ? STEPS[at.name] : "About a minute") + "…"}</span></p>
        ${failed ? '<button type="button" class="fr-mini" data-act="retry">Try again</button>' : `<span class="fr-dots" aria-hidden="true">${[0, 1, 2, 3].map((i) => `<i class="${i < doneN ? "on" : i === doneN && !ready ? "run" : ""}"></i>`).join("")}</span>`}</div>`;
    }
    const idleText = (m) => m === 0 ? "never" : (IDLE.find(([x]) => x === m) || [0, (m ?? 30) + " minutes"])[1];

    function ai(s) {
      const logins = s.logins || {};
      const connected = AIS.filter((a) => logins[a.id]?.phase === "done");
      return `<div class="fr-card is-mid">
        ${setup(s)}
        ${head("Connect your AI", "Use the plan you already pay for. What it costs stays between you and them: Lizard charges only for the computer.")}
        <div class="bw-panel fr-ais">${AIS.map((a) => aiRow(a, logins[a.id] || {}, s)).join("")}</div>
        <div class="fr-stack"><button type="button" class="fr-btn ${connected.length ? "is-go" : "is-dark"}" data-act="toFirst">${connected.length ? "Continue" : "Do this later"}</button></div>
        <p class="fr-foot">${connected.length ? "Add more later: pick another agent in a chat, and it asks you to sign in." : "Lizard Bot can’t answer until one of them is connected. Your first message will ask again."}</p>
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
      const keyPart = a.key ? `<p class="fr-say">${a.keyOnly ? "" : "Or use an API key. "}<a href="${a.key}" data-act="open" data-url="${a.key}">Get a key${M.out}</a></p>${field("key", a.name + " API key")}
        <p class="fr-tiny">The key is kept on your computer in the cloud.</p>` : "";
      // Only Claude's sign-in goes through Lizard; the others run on the computer itself.
      if (a.id !== "claude" && !ready) return `<div class="fr-ai-body"><p class="fr-wait is-left"><i class="fr-spin"></i>${a.name} signs in on your computer. It opens here as soon as the computer is ready.</p>${close}</div>`;
      if (a.keyOnly) return `<div class="fr-ai-body">${err}${keyPart}${close}</div>`;
      if (!l.url) return `<div class="fr-ai-body">${err}${l.phase === "error" ? `<div class="fr-inline"><button type="button" class="fr-mini is-go" data-act="ai" data-ai="${a.id}">Try again</button>${close}</div>` : `<p class="fr-wait is-left"><i class="fr-spin"></i>Getting your sign-in page</p>${close}`}${l.phase === "error" ? keyPart : ""}</div>`;
      return `<div class="fr-ai-body">${err}<ol class="fr-steps">${a.steps.map((t, i) => `<li><b>${i + 1}</b><div><span>${t}</span>${i === 0 ? `<button type="button" class="fr-mini is-go" data-act="open" data-url="${esc(l.url)}">Open ${a.name}’s page${M.out}</button>` : ""}
        ${i === 1 && l.code ? `<code class="fr-code">${esc(l.code)}</code>` : ""}${i === 2 ? field("code", a.paste === "address" ? "http://localhost:1455/…" : "Code from Claude") : ""}</div></li>`).join("")}</ol>
        ${a.id === "grok" ? `<p class="fr-wait is-left"><i class="fr-spin"></i>Waiting for Grok</p>${keyPart}` : ""}${close}</div>`;
    }

    function first(s) {
      const waits = ui.task != null && s.setup?.phase !== "connected";
      return `<div class="fr-card is-mid">${setup(s)}
        ${head("What should it do first?", "Pick one to start with. You can change the words before you send them.")}
        <div class="fr-tasks">${TASKS.map(([name, sub], i) => `<button type="button" data-act="task" data-task="${i}"${ui.task === i ? ' aria-pressed="true"' : ""}><b>${name}</b><span>${sub}</span></button>`).join("")}</div>
        <div class="fr-stack"><button type="button" class="fr-btn is-dark" data-act="task" data-task="-1"${waits ? " disabled" : ""}>${waits ? '<i class="fr-spin"></i>Opens when your computer is ready' : "Start with an empty chat"}</button></div>
        <p class="fr-foot">Close the page whenever you like. It keeps working, and wakes when you write.</p></div>`;
    }

    // ---- drawing --------------------------------------------------------------------------------
    function screen(s) {
      if (s.arriving) return "loading";
      if (s.stage === "done") return "";
      if (!s.signedIn) return "signIn";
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
      if (!id) { root.replaceChildren(); shown = drawn = ""; return; }
      if (id === "first" && ui.task != null && s.setup?.phase === "connected") {
        const text = ui.task >= 0 ? TASKS[ui.task][2] : "";
        ui.task = null;
        driver.act("finish", { text });
        return;
      }
      const step = STEP[id];
      const bar = s.returning && id === "signIn" ? "" : `<ol class="fr-bar" aria-label="Step ${step} of 3">${["Sign in", "Computer", "Your AI"].map((n, i) => `<li class="${i + 1 < step ? "done" : i + 1 === step ? "now" : ""}"${i + 1 === step ? ' aria-current="step"' : ""}><i>${i + 1 < step ? M.check : i + 1}</i><span>${n}</span></li>`).join("")}</ol>`;
      const html = `<div class="fr-top">${driver.home === "" ? `<span class="fr-brand">${M.lizard}<b>Lizard Bot</b></span>` : `<a class="fr-brand" href="${esc(driver.home || "/")}">${M.lizard}<b>Lizard Bot</b></a>`}${bar}${s.signedIn ? `<button type="button" class="fr-who" data-act="signOut" title="Sign out"><em>${s.user ? "@" + esc(s.user) : "Signed in"}</em><span>Sign out</span></button>` : '<span class="fr-who"></span>'}</div><main class="fr-main">${SCREENS[id](s)}</main>`;
      if (html === drawn) return;
      // The words being typed, the focus and the scroll stay through a redraw.
      const typed = new Map([...root.querySelectorAll("input[id]")].map((i) => [i.id, i.value]));
      const focus = document.activeElement && root.contains(document.activeElement) ? focusKey(document.activeElement) : null;
      const top = root.scrollTop;
      root.innerHTML = drawn = html;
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

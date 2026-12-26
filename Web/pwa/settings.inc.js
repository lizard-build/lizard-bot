  // The Settings window: General, Computer, Agents, Models. Studio's own window has a tab for each
  // agent's files and one for the cloud; build.sh puts this in its place (renderSettings) and
  // keeps Studio's file editor, reading and saving. On a phone it opens with the list of the four,
  // and the header has the way back.
  //
  // settingsTab: "home" (a phone's list), "connection" (General), "cloud" (Computer), "agents",
  // "models", or "claude" / "codex" while a file of that agent is open (Studio's isConfigTab).
  const BOT_TABS = [
    { id: "connection", label: "General", icon: "gear" },
    { id: "cloud", label: "Computer", icon: "laptop" },
    { id: "agents", label: "Agents", icon: "robot" },
    { id: "models", label: "Models", icon: "stack" },
  ];
  // Each agent's files: a plain name, the file's own, and what it is for.
  const BOT_FILES = {
    claude: [
      ["claudemd", "Instructions", "What Claude reads before every chat", "CLAUDE.md"],
      ["skills", "Skills", "Tasks Claude knows how to do"],
      ["plugins", "Plugins", "Turn installed plugins on or off"],
      ["mcp", "MCP servers", "Outside tools and services Claude can use"],
      ["hooks", "Hooks", "Commands that run before or after Claude's steps"],
    ],
    codex: [
      ["agents", "Instructions", "What ChatGPT reads before every chat", "AGENTS.md"],
      ["skills", "Skills", "Tasks ChatGPT knows how to do"],
      ["config", "Configuration", "Default model and MCP servers", "config.toml"],
      ["hooks", "Hooks", "Commands that run before or after ChatGPT's steps"],
    ],
  };
  const botFileOf = (agent, key) => BOT_FILES[agent].find((f) => f[0] === key);
  const botCloud = () => globalThis.StudioCloudPanel?.bot;
  const botOnPhone = () => document.body.classList.contains("lizard-phone");

  let botAgentOpen = null;  // the agent whose page is open in Agents
  let botSetAsk = "";       // a question shown in place, waiting for a yes: "pause", "delete", "size:big", "update"
  let botSetScreen = "";    // what was drawn last, to keep the scroll position on a redraw
  let botSetWatched = false;

  // ---- pieces ---------------------------------------------------------------------------------
  function botSetGroup(title, ...rows) {
    const s = el("div", "settings-section");
    if (title) s.appendChild(el("div", "settings-section-title", title));
    const list = el("div", "settings-toggle-list bot-set-list");
    list.append(...rows.filter(Boolean));
    s.appendChild(list);
    return s;
  }
  // One row: a name, a line under it, and what is on the right. With `open` the whole row is a button.
  function botSetRow(name, { sub = "", icon = "", side = null, open = null, key = "" } = {}) {
    const row = el(open ? "button" : "div", "bot-set-row" + (open ? " bot-set-open" : ""));
    if (open) { row.type = "button"; row.addEventListener("click", open); }
    if (key) row.dataset.key = key;
    if (icon) { const i = el("span", "bot-set-icon"); i.innerHTML = icon; row.appendChild(i); }
    const main = el("span", "bot-set-main");
    main.appendChild(el("span", "bot-set-name", name));
    if (sub) main.appendChild(typeof sub === "string" ? el("span", "bot-set-sub", sub) : sub);
    row.appendChild(main);
    if (side) row.appendChild(typeof side === "string" ? el("span", "bot-set-value", side) : side);
    if (open) { const c = el("span", "bot-set-chevron"); c.innerHTML = ICON("caret-left", 12); row.appendChild(c); }
    return row;
  }
  function botSetButton(label, act, cls = "", busy = false) {
    const b = el("button", "bot-set-btn" + (cls && " " + cls));
    b.type = "button";
    if (busy) { b.disabled = true; b.appendChild(el("span", "login-spinner")); }
    b.append(label);
    b.dataset.key = "b:" + label;
    b.addEventListener("click", act);
    return b;
  }
  function botSetSwitch(name, sub, on, change) {
    const sw = el("button", "settings-switch" + (on ? " on" : ""));
    sw.type = "button";
    sw.setAttribute("role", "switch");
    sw.setAttribute("aria-label", name);
    sw.setAttribute("aria-checked", String(on));
    sw.dataset.key = "s:" + name;
    sw.appendChild(el("span", "settings-switch-knob"));
    sw.addEventListener("click", () => change(!on, sw));
    return botSetRow(name, { sub, side: sw });
  }
  // How often the Mac app asks before an agent acts on this Mac. Its own window changes it, not
  // this page. Only in the app, from the version that has the two calls.
  let botMacAsks = "";
  function botSetMac() {
    const mac = window.__botMac;
    if (!mac?.settings) return null;
    mac.call("macControl").then((label) => {
      if (label === botMacAsks) return;
      botMacAsks = label;
      if (settingsOpen() && settingsTab === "cloud") renderSettings();
    }).catch(() => {});
    return botSetRow("Permission to act on this Mac", { sub: botMacAsks, side: botSetButton("Change…", () => mac.call("openSettings").catch(() => {})) });
  }
  if (window.__botMac?.settings) window.addEventListener("focus", () => { if (settingsOpen() && settingsTab === "cloud") botSetMac(); });
  function botSetSelect(name, options, value, change) {
    const s = el("select", "cloud-select");
    s.setAttribute("aria-label", name);
    s.dataset.key = "v:" + name;
    for (const [v, label, off] of options) {
      const o = el("option", null, label);
      o.value = String(v);
      o.disabled = !!off;
      o.selected = String(v) === String(value);
      s.appendChild(o);
    }
    s.addEventListener("change", () => change(s.value, s));
    const row = botSetRow(name, { side: s });
    row.classList.add("bot-set-pick");
    return row;
  }
  function botSetLink(label, href) {
    const a = el("a", "bot-set-link", label);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.insertAdjacentHTML("beforeend", ICON("window-open", 12));
    return a;
  }
  // A question under the row that asked it.
  function botSetConfirm(text, yes, act, danger) {
    const box = el("div", "bot-set-ask");
    const acts = el("div", "bot-set-acts");
    acts.append(botSetButton("Cancel", () => { botSetAsk = ""; renderSettings(); }), botSetButton(yes, (e) => { botSetAsk = ""; act(e.currentTarget); }, danger ? "danger" : "main"));
    box.append(el("div", "bot-set-ask-text", text), acts);
    return box;
  }
  const botAsk = (what) => { botSetAsk = botSetAsk === what ? "" : what; renderSettings(); };
  const botRunning = () => [...chats.values()].filter((c) => c.turnRunning).length;
  const botChatsRun = (n) => n === 1 ? "1 chat is running" : n + " chats are running";

  // ---- the bot's version ----------------------------------------------------------------------
  // The host in the sandbox says its release in `ready`. It updates itself when no chat runs, which
  // on a busy sandbox can take days: here is what it runs, what is newest, and a button.
  let botHostBuild = "", botNewest = "", botNewestAt = 0, botUpdate = null;
  const botOlder = (a, b) => {
    const x = a.split(".").map(Number), y = b.split(".").map(Number);
    for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
    return false;
  };
  const botIsRelease = (v) => /^\d+(\.\d+)+$/.test(v || "");
  const botHasUpdate = () => botIsRelease(botHostBuild) && !!botNewest && botOlder(botHostBuild, botNewest);
  function botHostReady(msg) {
    botHostBuild = String(msg.build || "");
    botAccountsKnown = !!msg.accounts;
    if (botUpdate && !(botIsRelease(botHostBuild) && botOlder(botHostBuild, botUpdate.want))) botUpdateEnd(null);
  }
  async function botFindNewest() {
    if (Date.now() - botNewestAt < 10 * 60000) return;
    botNewestAt = Date.now();
    try {
      const r = await fetch("https://api.github.com/repos/lizard-build/lizard-bot/releases/latest", { credentials: "omit", referrerPolicy: "no-referrer" });
      const tag = String((await r.json()).tag_name || "").replace(/^v/, "");
      if (botIsRelease(tag)) botNewest = tag;
      else botNewestAt = 0;
    } catch { botNewestAt = 0; }
    refreshSettingsIfOpen();
  }
  function botUpdateEnd(next) {
    clearTimeout(botUpdate?.timer);
    botUpdate = next;
    refreshSettingsIfOpen();
  }
  async function botRunUpdate(now) {
    const want = botNewest, mine = { step: now ? "restart" : "load", want };
    clearTimeout(botUpdate?.timer);
    botUpdate = mine;
    renderSettings();
    try {
      const said = await globalThis.__botUpdateHost(want, now);
      if (botUpdate !== mine) return;
      if (said === "waits") return botUpdateEnd({ step: "waits", want });
      mine.step = "restart";
      mine.timer = setTimeout(() => { if (botUpdate === mine) botUpdateEnd({ step: "error", want, text: "The bot didn't come back after the update. Try again." }); }, 90000);
      refreshSettingsIfOpen();
    } catch (e) {
      if (botUpdate === mine) botUpdateEnd({ step: "error", want, text: e?.message || String(e) });
    }
  }
  function botVersionRows() {
    const u = botUpdate, version = botIsRelease(botHostBuild) ? botHostBuild : botHostBuild ? "Development build" : "";
    const old = botHasUpdate();
    if (!connected || !hostReady) {
      return [botSetRow(window.__botName || "Lizard Bot", { sub: u?.step === "restart" ? "Restarting…" : ["paused", "signedOut"].includes(botCloud()?.status.phase) ? "The computer is paused" : "Connecting…",
        side: u?.step === "restart" ? botSetButton("Updating", () => {}, "", true) : version || null })];
    }
    if (u?.step === "load" || u?.step === "restart") {
      return [botSetRow(window.__botName || "Lizard Bot", { sub: u.step === "load" ? `Downloading ${u.want}…` : "Restarting…", side: botSetButton("Updating", () => {}, "", true) })];
    }
    if (u?.step === "waits" && old) {
      return [botSetRow(window.__botName || "Lizard Bot", { sub: `${u.want} installs when no chat is running`, side: botSetButton("Update now", () => botAsk("update"), "main") }),
        botSetAsk === "update" && botSetConfirm("Updating now stops the replies that are running. The chats stay.", "Stop and update", () => botRunUpdate(true), true)];
    }
    if (old) {
      return [botSetRow(window.__botName || "Lizard Bot", { sub: u?.step === "error" ? el("span", "bot-set-sub bad", u.text) : `${version} · ${botNewest} is out`, side: botSetButton(u?.step === "error" ? "Try again" : "Update", () => botRunUpdate(false), "main") })];
    }
    return [botSetRow(window.__botName || "Lizard Bot", { sub: botIsRelease(botHostBuild) && botNewest ? "Up to date" : "", side: version || null })];
  }

  // ---- General --------------------------------------------------------------------------------
  function botSetGeneral(body) {
    const old = botHasUpdate() || !!botUpdate, about = () => body.appendChild(botSetGroup("Version", ...botVersionRows()));
    if (old) about();
    body.appendChild(botSetGroup("Notifications", botSetSwitch("Completion sound", "A soft chime when a chat finishes or needs you.", soundOnDone, (on, sw) => {
      soundOnDone = on;
      savePrefs();
      if (on) playDoneChime();
      renderSettings();
    })));
    const c = botCloud();
    if (c?.signedIn) {
      const rows = [botSetRow(c.state.user?.username || "Lizard account", { sub: "Signed in with Lizard", side: botSetButton("Sign out", () => botAsk("signout")) }),
        botSetAsk === "signout" && botSetConfirm("Signing out pauses the computer. Your chats and files stay.", "Sign out", (b) => c.run("signOut", {}, b))];
      if (c.planLabel()) rows.push(botSetRow("Plan", { sub: c.planLabel(), side: botSetLink("Manage", "https://lizard.build/profile/account-billing") }));
      rows.push(botSetRow("Workspace", { sub: "Apps and databases your bot makes", side: botSetLink("Open", c.dashboardURL()) }));
      body.appendChild(botSetGroup("Account", ...rows));
    } else if (c) {
      body.appendChild(botSetGroup("Account", botSetRow("Not signed in", { sub: "Sign in with Lizard to run your chats", side: botSetButton("Sign in", (e) => c.run("signIn", {}, e.currentTarget), "main") })));
    }
    if (!old) about();
    const links = el("div", "bot-set-links");
    for (const [label, url] of [["lizard.build", "https://lizard.build"], ["GitHub", "https://github.com/lizard-build"], ["Discord", "https://discord.gg/VM52J59VxU"], ["X", "https://x.com/LizardBuild"]]) {
      const a = el("a", null, label);
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      links.appendChild(a);
    }
    body.appendChild(links);
  }

  // ---- Computer -------------------------------------------------------------------------------
  const BOT_PHASES = { connected: "Running", paused: "Paused", waking: "Waking up…", setup: "Setting up…", error: "Error" };
  function botComputerState() {
    const c = botCloud(), phase = c?.status.phase;
    if (!c?.signedIn) return "Not signed in";
    if (phase === "takenOver") return c.state.takenBy === "mac" ? "Open in the Mac app" : "Open in another window";
    return BOT_PHASES[phase] || (c.state.sandboxId ? "Connecting…" : "Not set up yet");
  }
  function botSetComputer(body) {
    const c = botCloud();
    if (!c?.signedIn) {
      body.appendChild(botSetGroup("", botSetRow("Not signed in", { sub: "Your chats run on a computer in the cloud. Sign in with Lizard to get one.",
        side: c && botSetButton("Sign in", (e) => c.run("signIn", {}, e.currentTarget), "main") })));
      return;
    }
    const st = c.state, phase = c.status.phase, size = st.size || st.defaultSize || "medium";
    if (c.error) body.appendChild(el("div", "cloud-note err", c.error));

    // What it does now, what that costs, and the button for it.
    const sub = el("span", "bot-set-sub bot-set-state");
    const spec = c.sizeSpec(size), price = c.price(size);
    sub.textContent = [phase === "paused" ? "Starts by itself when you send a message" : price && ["connected", "waking", "setup"].includes(phase) ? price.replace("/h", " an hour") : "", phase !== "paused" && spec].filter(Boolean).join(" · ");
    const paused = phase === "paused", busy = phase === "waking" || phase === "setup";
    const pause = () => c.run("pause", {}, els.settingsBody.querySelector(".bot-set-power"));
    const power = botSetButton(paused ? "Start" : phase === "error" ? "Try again" : "Pause", (e) => {
      if (paused || phase === "error") return c.run("retry", {}, e.currentTarget);
      if (botRunning()) return botAsk("pause");
      pause();
    }, "bot-set-power" + (paused || phase === "error" ? " main" : ""));
    power.disabled = busy;
    const now = botSetRow(botComputerState(), { sub: sub.textContent ? sub : "", side: st.sandboxId && phase !== "takenOver" ? power : null });
    const dot = el("span", "settings-kv-dot" + (phase === "connected" ? " ok" : phase === "error" ? " bad" : ""));
    now.querySelector(".bot-set-name").prepend(dot);
    now.classList.add("bot-set-now");
    body.appendChild(botSetGroup("", now,
      phase === "error" && c.status.message && el("div", "bot-set-ask bot-set-ask-text", c.status.message),
      botSetAsk === "pause" && botSetConfirm(`${botChatsRun(botRunning())}. Pausing stops ${botRunning() === 1 ? "it" : "them"}.`, "Pause", pause)));

    const sizes = c.SIZE_ORDER.map((id) => {
      const why = c.blockedWhy(id);
      return [id, [c.sizeInfo(id).label, c.sizeSpec(id), c.price(id), why && "not on your plan"].filter(Boolean).join(" · "), why];
    });
    const asked = botSetAsk.startsWith("size:") ? botSetAsk.slice(5) : "";
    const setSize = (id) => c.run(st.sandboxId ? "resize" : "chooseSize", { size: id }, els.settingsBody.querySelector('[data-key="v:Size"]'));
    const proxy = el("div", "bot-proxy-slot");
    body.appendChild(botSetGroup("Machine",
      botSetSelect("Size", sizes, asked || size, (id) => {
        if (!st.sandboxId) return setSize(id);
        botSetAsk = id === size ? "" : "size:" + id;
        renderSettings();
      }),
      asked && botSetConfirm(`Switching to ${c.sizeInfo(asked).label} restarts the computer and stops running replies. Chats and files stay.`, "Switch", () => setSize(asked)),
      botSetSelect("Pause when idle", [[15, "After 15 min"], [30, "After 30 min"], [60, "After 1 hour"], [120, "After 2 hours"], [0, "Never"]], Number(st.idleMinutes ?? 30), (m, s) => c.run("idle", { minutes: Number(m) }, s)),
      botSetRow("Storage", { side: `${st.volumeGb || 50} GB` }),
      botSetRow("Region", { side: st.region || "us-east-1" }),
      proxy));
    globalThis.__botProxy?.mount(proxy);

    body.appendChild(botSetGroup("Your Mac", botSetMac(), botSetSwitch("Use Chrome on your Mac", "Chats can read pages, click and type in your tabs while the Mac app is open.", st.browserAccess !== false, (on, sw) => c.run("browserAccess", { on }, sw))));

    body.appendChild(botSetGroup("", botSetRow("Delete everything", { sub: "The computer with all chats and files", side: botSetButton("Delete…", () => botAsk("delete"), "danger") }),
      botSetAsk === "delete" && botSetConfirm(`This deletes the computer, every chat and file on it, and the ${globalThis.__STUDIO_CLOUD__?.name || "Lizard Bot"} workspace on Lizard with everything in it. You can't undo it.`, "Delete everything", (b) => c.run("deleteAll", {}, b), true)));
  }

  // ---- Agents ---------------------------------------------------------------------------------
  // { claude: { signedIn, email, plan } | null, … } from the host (host/src/accounts.rs); null: not
  // asked yet, or a host from before it.
  let botAccounts = null, botAccountsKnown = false;
  function botAskAccounts() {
    if (botAccountsKnown && connected && hostReady) post({ type: "agentAccounts" });
    globalThis.__botShareLogins?.();
  }
  globalThis.__botTakeProject = () => { if (settingsOpen() && settingsTab === "agents") renderSettings(); };
  // Whether an agent this computer starts in another sandbox is signed in there (Web/bot/worker.js
  // shareLogins). Null where there is nothing to say: not signed in here either, or an older Lizard.
  const BOT_KINDS = { claude: ["claude", "anthropic_key"], codex: ["chatgpt", "openai_key"], gemini: ["gemini", "gemini_key"] };
  function botSetSandboxes(id) {
    const p = globalThis.__botProjectLogins;
    if (!p || !botAccounts?.[id]?.signedIn) return null;
    if (!BOT_KINDS[id]) return botSetRow("Other sandboxes", { sub: harnessLabel(id) + " doesn’t run there yet" });
    if (BOT_KINDS[id].some((k) => p.connected.includes(k))) return botSetRow("Other sandboxes", { sub: "Signed in there too" });
    if (id !== "claude") return botSetRow("Other sandboxes", { sub: "Not signed in there. Change the account above to sign in again" });
    return botSetRow("Other sandboxes", { sub: "Claude needs one more sign-in for them. This computer keeps its own",
      side: botSetButton("Sign in", () => { globalThis.__botForSandboxes = Date.now(); botAgentSignIn("claude"); }, "main") });
  }
  function botTakeAccounts(msg) {
    botAccounts = msg.agents || {};
    if (settingsOpen() && settingsTab === "agents") renderSettings();
  }
  const botPlanName = (p) => p === "API key" ? p : p.charAt(0).toUpperCase() + p.slice(1) + " plan";
  const botPiModels = () => botAllModels().filter((m) => m.agents.includes("pi"));
  function botAgentSays(id) {
    if (id === "pi") { const n = botPiModels().length; return n ? (n === 1 ? "1 model of yours" : n + " models of yours") : "Runs your own models"; }
    if (hostReady && harnessChecked[id] && !harnessReady[id]) return botAcp(id) ? `Update ${window.__botName || "Lizard Bot"} to use it` : "Not installed";
    const a = botAccounts?.[id];
    return !a ? "" : !a.signedIn ? "Not signed in" : [a.email || "Signed in", a.plan && botPlanName(a.plan)].filter(Boolean).join(" · ");
  }
  function botSetAgents(body) {
    if (!botAgentOpen) {
      body.appendChild(botSetGroup("", ...botMenuHarnesses().map((h) => botSetRow(h.label, { icon: HARNESS_ICON(h.id, 18), sub: botAgentSays(h.id), key: "agent:" + h.id,
        open: () => { botAgentOpen = h.id; botSetAsk = ""; renderSettings(); } }))));
      return;
    }
    const id = botAgentOpen;
    if (id === "pi") {
      const models = botPiModels();
      body.appendChild(botSetGroup("Models", ...models.map((m) => botSetRow(m.label, { sub: botOwnStatus(m) })),
        botSetRow(models.length ? "Manage models" : "Add a model", { sub: models.length ? "" : "Pi needs an open model on your GPU or server", open: () => botSetGo("models") })));
      return;
    }
    const a = botAccounts?.[id], broken = hostReady && harnessChecked[id] && !harnessReady[id];
    body.appendChild(botSetGroup("Account", botSetRow(a?.signedIn ? a.email || (a.plan === "API key" ? "API key" : "Signed in") : a ? "Not signed in" : harnessLabel(id) + " account", {
      sub: broken ? botAgentSays(id) : a?.signedIn ? (a.plan && !(a.plan === "API key" && !a.email) ? botPlanName(a.plan) : "") : botAcp(id) ? (id === "grok" ? "A Grok account or an API key" : "Works with an API key") : "",
      side: botSetButton(a?.signedIn ? "Change" : "Sign in", () => botAgentSignIn(id), a && !a.signedIn ? "main" : "") }), botSetSandboxes(id)));
    if (BOT_FILES[id]) {
      body.appendChild(botSetGroup("Settings", ...BOT_FILES[id].map(([key, name, about]) => botSetRow(name, { sub: about, key: "file:" + key, open: () => {
        cfgKeyBy[id] = key;
        cfgEdit = null;
        settingsTab = id;
        renderSettings();
      } }))));
    }
  }
  // Sign-in is a card in a chat with that agent, as with /login: the open one if it has the agent
  // and nothing runs in it, else a new one.
  function botAgentSignIn(id) {
    closeSettings();
    let chat = chats.get(activeId);
    if (!chat || botFace(chat) !== id || chat.turnRunning) {
      if (chat && !chat.turnRunning) botChooseHarness(chat, id);
      chat = chats.get(activeId);
      if (!chat || botFace(chat) !== id || chat.turnRunning) { createChat({ where: defaultWhere(), cwd: defaultCwd(), harness: id }); chat = chats.get(activeId); }
    }
    if (botAcp(id) && hostReady && !harnessReady[id]) return globalThis.__botUpdateAgents();
    startLogin(chat);
  }
  // Studio's editor (renderSettingsConfig) asks for its first line.
  const botFileAbout = (agent, key) => botFileOf(agent, key)[2] + ".";

  // ---- the window -----------------------------------------------------------------------------
  function botSetGo(tab) {
    settingsTab = tab;
    botAgentOpen = null;
    botSetAsk = "";
    cfgEdit = null;
    modelRemoveId = null;
    renderSettings();
  }
  // openSettings: a phone starts at the list.
  function botSettingsStart() {
    botAgentOpen = null;
    botSetAsk = botSetScreen = "";
    const c = botCloud();
    if (c && !botSetWatched) {
      botSetWatched = true;
      c.watch(() => { if (settingsOpen() && ["home", "connection", "cloud"].includes(settingsTab) && !els.settingsBody.querySelector(".bot-proxy-input:focus, select:focus")) renderSettings(); });
    }
    c?.refresh();
    botAskAccounts();
    botFindNewest();
    return botOnPhone() ? "home" : "connection";
  }
  // The open screen's name and the way back from it (null: it is a tab's own page).
  function botSetWhere() {
    if (isConfigTab(settingsTab)) {
      const id = settingsTab;
      return { title: botFileOf(id, cfgKeyBy[id])[1], back: () => { cfgEdit = null; settingsTab = "agents"; botAgentOpen = id; renderSettings(); } };
    }
    if (settingsTab === "agents" && botAgentOpen) return { title: harnessLabel(botAgentOpen), back: () => { botAgentOpen = null; renderSettings(); } };
    if (settingsTab === "models" && botOwnDraft) return { title: botOwnDraft.id ? botOwnWas.label : "New model", back: botOwnBack, own: true };
    return null;
  }
  function botSetHead(where) {
    const head = els.settingsTabs.parentElement.querySelector(".settings-head"), phone = botOnPhone();
    const tab = BOT_TABS.find((t) => t.id === settingsTab);
    const back = phone && (where?.back || (tab && (() => botSetGo("home"))));
    let b = head.querySelector(".bot-set-back");
    if (!b) {
      b = el("button", "icon-btn bot-set-back");
      b.type = "button";
      b.setAttribute("aria-label", "Back");
      b.innerHTML = ICON("caret-left", 18);
      head.prepend(b);
    }
    b.hidden = !back;
    b.onclick = back || null;
    head.querySelector(".settings-title").textContent = phone && (where?.title || tab?.label) || "Settings";
  }
  function botSetHome(body) {
    const says = { connection: botHasUpdate() ? "An update is out" : "", cloud: botComputerState(), agents: "", models: "" };
    body.appendChild(botSetGroup("", ...BOT_TABS.map((t) => botSetRow(t.label, { icon: ICON(t.icon, 18), side: says[t.id] || null, key: "tab:" + t.id, open: () => botSetGo(t.id) }))));
  }
  function botRenderSettings() {
    const body = els.settingsBody, where = botSetWhere();
    const tabOf = isConfigTab(settingsTab) ? "agents" : settingsTab;
    els.settingsTabs.replaceChildren(...BOT_TABS.map((t) => {
      const b = el("button", "settings-tab" + (t.id === tabOf ? " active" : ""), t.label);
      b.type = "button";
      if (t.id === "connection" && botHasUpdate()) b.appendChild(el("span", "bot-set-new"));
      b.addEventListener("click", () => { if (settingsTab !== t.id || where && !where.own) botSetGo(t.id); });
      return b;
    }));
    botSetHead(where);
    botOwnKeepFocus();
    const held = !document.activeElement?.closest?.(".bot-own-form") && body.contains(document.activeElement) ? document.activeElement.dataset.key : "";
    const screen = [settingsTab, botAgentOpen, isConfigTab(settingsTab) && cfgKeyBy[settingsTab], !!where].join(), top = screen === botSetScreen ? body.scrollTop : 0;
    botSetScreen = screen;
    body.replaceChildren();
    if (where && !where.own && !botOnPhone()) {
      const back = el("button", "bot-own-back");
      back.type = "button";
      back.innerHTML = ICON("caret-left", 14);
      back.append(el("span", null, where.title));
      back.addEventListener("click", where.back);
      body.appendChild(back);
    }
    if (settingsTab === "home") botSetHome(body);
    else if (settingsTab === "cloud") botSetComputer(body);
    else if (settingsTab === "agents") botSetAgents(body);
    else if (settingsTab === "models") renderSettingsModels();
    else if (isConfigTab(settingsTab)) renderSettingsConfig(settingsTab);
    else botSetGeneral(body);
    body.scrollTop = top;
    if (held) body.querySelector(`[data-key="${CSS.escape(held)}"]`)?.focus({ preventScroll: true });
  }
  // Escape goes back a screen first, then closes the window.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !settingsOpen()) return;
    const where = botSetWhere();
    if (!botSetAsk && (!where || where.own)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (botSetAsk) { botSetAsk = ""; renderSettings(); } else where.back();
  }, true);

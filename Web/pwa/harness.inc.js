  // Only hosts that advertise the ACP bridge can receive Grok or Gemini messages.
  // Older ones interpret an unknown agent as Claude.
  function botAcp(id) { return id === "grok" || id === "gemini"; }
  // Agents whose model, effort and permission mode this panel sets: the host lists them in
  // ready.acpControls. An older host only runs the CLI's defaults.
  const acpControls = { grok: false, gemini: false };
  function botAcpControls(id) { return !!acpControls[id]; }
  function botAcpReady(agents, controls) {
    for (const id of ["grok", "gemini"]) {
      harnessReady[id] = Array.isArray(agents) && agents.includes(id);
      harnessChecked[id] = true;
      agentInstalled[id] = harnessReady[id];
      acpControls[id] = harnessReady[id] && Array.isArray(controls) && controls.includes(id);
    }
    botAcpLoadCatalog();
    if (els.harnessMenu && menuIsOpen(els.harnessMenu)) renderHarnessMenu();
    if (mounted) syncComposer();
  }

  // Grok's ACP has two modes of its own (ask, plan) and two per-session switches (always-approve,
  // auto). Its plan approval is not in the protocol, so plan stays out. The host approves
  // edits inside the chat's folder for Accept edits.
  const GROK_MODES = [
    { id: "default", label: "Ask permissions", short: "Ask", hint: "Grok asks before edits and commands that change things.", cls: "mode-default" },
    { id: "acceptEdits", label: "Accept edits", short: "Accept", hint: "Edits in the project folder run without asking; Grok still asks before commands.", cls: "mode-accept" },
    { id: "auto", label: "Auto mode", short: "Auto", hint: "Grok's safety check runs safe tool calls and asks about the rest.", cls: "mode-auto" },
    { id: "bypassPermissions", label: "Always approve", short: "Always", hint: "Grok runs every tool without asking. Use with care.", cls: "mode-bypass" },
  ];
  const ACP_DEFAULT_MODE = [{ id: "default", label: "Default", hint: "Agent defaults", cls: "mode-default" }];
  function botAcpModes(harness) { return botAcpControls(harness) && harness === "grok" ? GROK_MODES : ACP_DEFAULT_MODE; }

  // Each model and its reasoning levels, as the CLI reports them (host acp::grok_models), kept
  // between visits so the picker has rows before the host answers.
  const ACP_CATALOG_KEY = "lizardBotAcpModels";
  const acpCatalog = {
    grok: { at: 0, asked: 0, fetching: false, error: "", timer: null, models: [], defaultModel: "" },
    gemini: { at: 0, asked: 0, fetching: false, error: "", timer: null, models: [], defaultModel: "" },
  };
  let acpCatalogLoaded = false;
  function botAcpLoadCatalog() {
    if (acpCatalogLoaded) return;
    acpCatalogLoaded = true;
    try {
      chrome.storage.local.get([ACP_CATALOG_KEY], (r) => {
        const saved = r && r[ACP_CATALOG_KEY];
        for (const id of Object.keys(acpCatalog)) {
          if (!acpCatalog[id].models.length && saved?.[id]) botAcpTakeCatalog(saved[id], false);
        }
        if (mounted) syncComposer();
      });
    } catch (_) {}
  }
  function botAcpTakeCatalog(msg, fresh) {
    const cat = acpCatalog[msg.agent];
    const models = Array.isArray(msg.models) ? msg.models.filter((m) => m && typeof m.id === "string" && m.id).map((m) => ({
      id: m.id, label: m.label || m.id, description: m.description || "",
      efforts: Array.isArray(m.efforts) ? m.efforts.filter((e) => typeof e === "string") : [],
      effortInfo: m.effortInfo || {}, defaultEffort: m.defaultEffort || null,
    })) : [];
    if (!models.length) return false;
    cat.models = models;
    cat.defaultModel = models.some((m) => m.id === msg.defaultModel) ? msg.defaultModel : models[0].id;
    if (fresh) {
      cat.at = Date.now();
      try {
        chrome.storage.local.get([ACP_CATALOG_KEY], (r) => {
          const all = { ...(r && r[ACP_CATALOG_KEY]) };
          all[msg.agent] = { agent: msg.agent, models, defaultModel: cat.defaultModel };
          chrome.storage.local.set({ [ACP_CATALOG_KEY]: all });
        });
      } catch (_) {}
    }
    return true;
  }
  // Chat.js's "models"/"modelsError" case: true when the message was an ACP agent's.
  function botAcpCatalog(msg) {
    if (!botAcp(msg.agent)) return false;
    const cat = acpCatalog[msg.agent];
    clearTimeout(cat.timer);
    Object.assign(cat, { fetching: false, timer: null, error: "" });
    if (msg.type !== "models" || !botAcpTakeCatalog(msg, true)) cat.error = msg.error || "Couldn’t refresh models. Try again.";
    for (const c of chats.values()) if (c.harness === msg.agent) botAcpSettle(c);
    syncComposer();
    if (els.modelMenu && menuIsOpen(els.modelMenu)) renderModelMenu();
    if (els.effortMenu && menuIsOpen(els.effortMenu)) renderEffortMenu();
    return true;
  }
  function botAcpModels(harness) {
    const cat = acpCatalog[harness];
    return botAcpControls(harness) && cat?.models.length ? cat.models : [{ id: "default", label: harnessLabel(harness) }];
  }
  function botAcpDefaultModel(harness) {
    return (botAcpControls(harness) && acpCatalog[harness]?.defaultModel) || "default";
  }
  function botAcpRow(chat) {
    return botAcpControls(chat?.harness) ? acpCatalog[chat.harness].models.find((m) => m.id === chat.model) : null;
  }
  function botAcpEfforts(chat) {
    const row = botAcpRow(chat);
    return row ? row.efforts.map((id) => ({ id, label: EFFORT_LABELS[id] || id, hint: row.effortInfo[id] || "" })) : [];
  }
  function botAcpDefaultEffort(chat) {
    const row = botAcpRow(chat);
    return row && row.efforts.includes(row.defaultEffort) ? row.defaultEffort : null;
  }
  function botAcpEffortTip(chat, effortId) {
    return botAcpEfforts(chat).find((e) => e.id === effortId)?.hint || CODEX_EFFORT_TIP;
  }
  // A chat holds only what its agent offers: a model the catalog lists (its default otherwise),
  // a rung that model has, and a mode the agent takes.
  function botAcpSettle(chat) {
    if (!botAcpControls(chat.harness)) {
      chat.model = "default";
      chat.mode = "default";
      chat.effort = null;
      return;
    }
    const cat = acpCatalog[chat.harness];
    if (cat.models.length && !cat.models.some((m) => m.id === chat.model)) chat.model = cat.defaultModel;
    if (!botAcpModes(chat.harness).some((m) => m.id === chat.mode)) chat.mode = "default";
    if (cat.models.length) clampEffort(chat);
  }
  function botAcpRefresh(harness) {
    const cat = acpCatalog[harness];
    if (!botAcpControls(harness) || !connected || !hostReady || cat.fetching) return;
    cat.asked = Date.now();
    refreshAgentModels(harness);
  }

  function botAcpComposer(chat) {
    const acp = botAcp(chat.harness);
    const fixed = acp && !botAcpControls(chat.harness);
    document.body.classList.toggle("bot-acp", acp);
    document.body.classList.toggle("bot-acp-fixed", fixed);
    els.modelBtn.disabled = fixed;
    els.modelBtn.title = fixed ? harnessLabel(chat.harness) + " uses its default model" : "Model";
    if (!acp) return;
    botAcpSettle(chat);
    // The list again every 10 minutes while a chat of this agent is open, at most once a minute on errors.
    const cat = acpCatalog[chat.harness];
    if (!fixed && Date.now() - cat.at > 600000 && Date.now() - cat.asked > 60000) botAcpRefresh(chat.harness);
  }

  function botAcpLogin(chat, auto) {
    const provider = harnessLabel(chat.harness);
    const gemini = chat.harness === "gemini";
    // Grok's CLI also signs in with a Grok account (`grok login --device-auth` on the host).
    const account = chat.harness === "grok";
    chat.loginCard?.remove();
    const card = chat.loginCard = el("div", "login-card waiting");
    card._auto = auto;
    const title = el("div", "login-title-row");
    card._icon = el("span", "login-icon");
    card._icon.innerHTML = HARNESS_ICON(chat.harness, 16);
    title.append(card._icon, el("span", "login-title", "Connect " + provider));
    card._status = el("div", "login-status", account
      ? "Sign in with your Grok account or paste an API key. This sandbox stores it, and anyone with access to the sandbox can use it."
      : "This sandbox stores the key. Anyone with access to the sandbox can use it.");
    const open = el("button", account ? "rc-copy" : "login-open", "Get an API key");
    open.type = "button";
    open.onclick = () => chrome.tabs.create({ url: gemini ? "https://aistudio.google.com/apikey" : "https://console.x.ai/" });
    let actions = open;
    if (account) {
      const signIn = el("button", "login-open", "Sign in with Grok");
      signIn.type = "button";
      signIn.onclick = () => {
        if (chat.loginCard !== card || signIn.disabled) return;
        if (!connected || !harnessReady.grok || !post({ type: "authLogin", id: chat.id })) {
          card._status.textContent = "Reconnect to the sandbox and try again.";
          return;
        }
        signIn.disabled = true;
        card._status.textContent = "Starting sign-in…";
      };
      actions = el("div", "rc-actions");
      actions.append(signIn, open);
    }
    const row = el("form", "login-row");
    const input = el("input", "login-input");
    input.type = "password";
    input.autocomplete = "off";
    input.placeholder = provider + " API key";
    input.setAttribute("aria-label", input.placeholder);
    input.required = true;
    const submit = el("button", "login-submit", "Save");
    submit.type = "submit";
    row.append(input, submit);
    row.onsubmit = (e) => {
      e.preventDefault();
      if (chat.loginCard !== card || !input.value.trim() || submit.disabled) return;
      if (!connected || !harnessReady[chat.harness] || !post({ type: "acpKey", id: chat.id, key: input.value.trim() })) {
        card._status.textContent = "Reconnect to the sandbox and try again.";
        return;
      }
      input.value = "";
      submit.disabled = true;
    };
    const cancel = el("button", "login-fallback", "Cancel");
    cancel.type = "button";
    cancel.onclick = () => {
      input.value = "";
      chat.loginCard = null;
      card.remove();
      if (auto) chat.queue = chat.queue.filter((q) => !q.silent);
    };
    card.append(title, card._status, actions, row, cancel);
    card._controls = [actions, row, cancel];
    append(chat, card);
    if (chat.id === activeId) input.focus({ preventScroll: true });
  }

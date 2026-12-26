  // Settings → Models, "Your models": an open model on the user's own GPU account, or their own
  // server. The host keeps them (host/src/own_models.rs) and sends `ownModels` whenever one changes.
  // Pi in the harness menu runs them; one set to Claude Code is in that agent's model menu.
  const BOT_OWN_KEY = "lizardBot.ownModels";
  // The host's last ownModels frame (no keys in it); null: a host from before them. Kept for the
  // next start, so a chat shows its model before the host is there.
  let botOwn = null;
  try { botOwn = JSON.parse(localStorage.getItem(BOT_OWN_KEY)); } catch {}
  let botOwnDraft = null, botOwnFound = null, botOwnError = "", botOwnBusy = "", botOwnArmed = "";
  let botOwnLookTimer = null;

  const botOwnGb = (bytes) => (bytes / 1e9).toFixed(bytes < 1e10 ? 1 : 0) + " GB";
  const botOwnUsd = (n) => "$" + n.toFixed(2) + "/h";
  const botOwnRow = (id) => botOwn?.models.find((m) => m.id === id);
  const botOwnModels = () => (botOwn?.models || []).filter((m) => m.ready).map((m) => ({ id: m.id, label: m.label, custom: true,
    description: m.provider === "modal" ? `Modal · ${m.gpu} · sleeps after ${Math.round(m.idle / 60)} min` : "Your server" }));
  const BOT_OWN_IDLE = [1, 2, 5, 10, 15, 30, 60];

  // Pi, an agent of its own in the harness menu. To the host its chats are Claude Code chats on one
  // of these models (host/src/pi), so chat.harness stays "claude"; botFace is what the user sees.
  const botOnPi = (model) => /^own-/.test(model || "") && botOwnRow(model)?.agent !== "claude";
  const botFace = (chat) => chat?.harness === "claude" && botOnPi(chat.model) ? "pi" : chat?.harness || DEFAULT_HARNESS;
  const botMenuHarnesses = () => botOwn ? [...HARNESSES, { id: "pi", label: "Pi" }] : HARNESSES;
  const botSideModels = (side) => modelsFor("claude").filter((m) => botOnPi(m.id) === (side === "pi"));
  const botMenuModels = (chat, agent) => agent === "claude" ? botSideModels(botFace(chat)) : modelsFor(agent);
  // Auto asks Anthropic about each step, so a chat on Pi has no such mode.
  const botModes = (chat) => modesFor(chat?.harness).filter((m) => m.id !== "auto" || botFace(chat) !== "pi");
  function botPiComposer(chat) {
    if (chat.mode === "auto" && botFace(chat) === "pi") chat.mode = "acceptEdits";
  }
  // The model and mode each of the two was left on.
  const BOT_SIDES_KEY = "lizardBot.piOrClaude";
  function botChooseHarness(chat, id) {
    let sides = {};
    try { sides = JSON.parse(localStorage.getItem(BOT_SIDES_KEY)) || {}; } catch {}
    const last = lastBy.claude, from = chat.harness === "claude" ? chat : last;
    sides[botOnPi(from.model) ? "pi" : "claude"] = { model: from.model, mode: from.mode };
    try { localStorage.setItem(BOT_SIDES_KEY, JSON.stringify(sides)); } catch {}
    if (id !== "pi" && id !== "claude") return chooseHarness(chat, id);
    if (botIncRefuses(chat, "claude")) return;
    const models = botSideModels(id), kept = sides[id];
    if (!models.length) { openSettings(); settingsTab = "models"; renderSettings(); return; }
    last.model = models.find((m) => m.id === kept?.model)?.id || (id === "pi" ? models[0].id : defaultModelFor("claude"));
    if (kept?.mode) last.mode = kept.mode;
    if (chat.harness !== "claude") return chooseHarness(chat, "claude");
    // What was said to one is not handed to the other: a chat in use stays, a new one opens.
    if ((!chat.empty && !chatHasEmptyView(chat)) || chat.turnRunning || chat.queue.length) {
      createChat({ where: defaultWhere(), cwd: defaultCwd(), harness: "claude", model: last.model, mode: last.mode });
      return;
    }
    chat.mode = last.mode;
    applyModel(chat, last.model);
  }

  function botOwnFrame(msg) {
    if (msg.type === "ownModels") {
      botOwn = msg;
      try { localStorage.setItem(BOT_OWN_KEY, JSON.stringify(msg)); } catch {}
      // A model that was removed leaves the next chat, and the empty one that is open, to Claude.
      const gone = (model) => /^own-/.test(model || "") && !botOwnRow(model);
      if (gone(lastBy.claude.model)) { lastBy.claude.model = defaultModelFor("claude"); savePrefs(); }
      for (const c of chats.values()) if (gone(c.model) && c.empty && !c.sessionId) c.model = lastBy.claude.model;
      syncComposer();
      if (menuIsOpen(els.modelMenu)) renderModelMenu();
      if (els.harnessMenu && menuIsOpen(els.harnessMenu)) renderHarnessMenu();
      if (!botOwnShown()) return;
      // The form stays as it is while someone types in it.
      const list = els.settingsBody.querySelector(".bot-own-list");
      if (list && botOwnDraft) list.replaceWith(botOwnList());
      else renderSettings();
      return;
    }
    if (msg.type === "ownModelFiles") {
      if (!botOwnDraft || msg.repo !== botOwnDraft.repo) return;
      botOwnBusy = "";
      botOwnError = msg.error || "";
      botOwnFound = msg.found || null;
      if (botOwnFound) {
        const d = botOwnDraft;
        if (!d.label) d.label = botOwnFound.label;
        if (!botOwnFound.options.some((o) => o.name === d.file)) { d.file = botOwnFound.pick; d.gpu = ""; }
      }
    } else if (msg.type === "ownModelSaved") {
      botOwnBusy = "";
      botOwnError = msg.error || "";
      if (!msg.error) botOwnDraft = botOwnFound = null;
    }
    if (botOwnShown()) renderSettings();
  }
  const botOwnShown = () => settingsOpen() && settingsTab === "models";

  // In a chat, in place of the working line's words.
  function botOwnWaking(chat) {
    const m = botOwnRow(chat.model);
    return m?.phase === "waking" ? "Waking " + m.label : "";
  }

  function botOwnStatus(m) {
    if (m.phase === "awake") return "Awake";
    if (m.phase === "waking") return "Waking up";
    if (m.phase === "removing") return m.detail + "…";
    if (m.phase === "error") return m.detail;
    if (m.phase === "setup") {
      const p = m.progress;
      return m.detail + (p && p[1] ? ` · ${Math.floor(p[0] / p[1] * 100)}% of ${botOwnGb(p[1])}` : "…");
    }
    return m.detail || (m.provider === "modal" ? "Asleep, costs nothing" : "Ready");
  }

  function botOwnButton(text, act, cls) {
    const b = el("button", "custom-model-act" + (cls || ""), text);
    b.type = "button";
    b.addEventListener("click", act);
    return b;
  }

  function botOwnList() {
    const list = el("div", "custom-model-list bot-own-list");
    for (const m of botOwn.models) {
      const row = el("div", "custom-model-row bot-own-row");
      row.dataset.phase = m.phase;
      const main = el("div", "custom-model-main");
      main.appendChild(el("div", "custom-model-label", m.label));
      main.appendChild(el("div", "bot-own-about", m.provider === "modal"
        ? `Modal · ${m.gpu}${m.price ? " · " + botOwnUsd(m.price) + " while awake" : ""} · sleeps after ${Math.round(m.idle / 60)} min`
        : m.baseUrl));
      const status = el("div", "bot-own-status");
      status.append(el("span", "bot-own-dot"), el("span", null, botOwnStatus(m)));
      main.appendChild(status);
      row.appendChild(main);
      const acts = el("div", "custom-model-row-acts");
      const settled = m.phase !== "setup" && m.phase !== "removing";
      if (m.phase === "awake" && m.provider === "modal") acts.appendChild(botOwnButton("Sleep now", () => post({ type: "ownModelSleep", model: m.id })));
      if (m.phase === "error") acts.appendChild(botOwnButton("Set up again", () => post({ type: "ownModelSetup", model: m.id })));
      if (settled) {
        acts.appendChild(botOwnButton("Edit", () => {
          botOwnDraft = { ...m, agent: m.agent || "pi", apiKey: "", hfToken: "", idle: Math.round((m.idle || 300) / 60) };
          botOwnFound = null; botOwnError = ""; botOwnArmed = "";
          if (m.provider === "modal") botOwnLook();
          renderSettings();
        }));
        const armed = botOwnArmed === m.id;
        acts.appendChild(botOwnButton(armed ? "Confirm" : "Remove", () => {
          botOwnArmed = armed ? "" : m.id;
          if (armed) post({ type: "ownModelRemove", model: m.id });
          renderSettings();
        }, " danger" + (armed ? " armed" : "")));
      }
      row.appendChild(acts);
      list.appendChild(row);
    }
    return list;
  }

  function botOwnLook() {
    clearTimeout(botOwnLookTimer);
    botOwnFound = null;
    botOwnError = "";
    botOwnBusy = post({ type: "ownModelLook", repo: botOwnDraft.repo, hfToken: botOwnDraft.hfToken || undefined }) ? "look" : "";
    if (!botOwnBusy) botOwnError = "Connect to the sandbox first.";
  }

  function botOwnForm() {
    const d = botOwnDraft;
    const form = el("div", "custom-model-form bot-own-form");
    form.appendChild(el("div", "custom-model-form-title", d.id ? "Edit model" : "New model"));
    const field = (parent, key, label, placeholder, opts = {}) => {
      const wrap = el("label", "set-field");
      wrap.appendChild(el("span", "set-field-label", label));
      const input = el("input", "set-field-input" + (opts.mono ? " mono" : ""));
      input.type = opts.secret ? "password" : "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.dataset.key = key;
      input.value = d[key] || "";
      input.placeholder = placeholder || "";
      input.addEventListener("input", () => { d[key] = input.value.trim(); opts.change?.(); });
      wrap.appendChild(input);
      parent.appendChild(wrap);
      return input;
    };
    const select = (parent, key, label, options, change) => {
      const wrap = el("label", "set-field");
      wrap.appendChild(el("span", "set-field-label", label));
      const node = el("select", "set-field-input");
      node.dataset.key = key;
      for (const [value, text, off] of options) {
        const o = el("option", null, text);
        o.value = value;
        o.disabled = !!off;
        o.selected = String(d[key]) === String(value);
        node.appendChild(o);
      }
      node.addEventListener("change", () => { d[key] = node.value; change?.(); });
      wrap.appendChild(node);
      parent.appendChild(wrap);
    };

    if (!d.id) select(form, "provider", "Where it runs", [["modal", "Modal: a GPU that sleeps when idle"], ["url", "My own server"]], () => { botOwnError = ""; renderSettings(); });
    if (d.provider === "modal") {
      const look = () => {
        clearTimeout(botOwnLookTimer);
        botOwnLookTimer = setTimeout(() => {
          if (botOwnDraft !== d || !/[^/\s]+\/[^/\s]+/.test(d.repo || "")) return;
          botOwnLook();
          renderSettings();
        }, 600);
      };
      field(form, "repo", "Model on Hugging Face (GGUF)", "huggingface.co/owner/model-GGUF", { mono: true, change: look });
      if (botOwnBusy === "look") form.appendChild(el("div", "bot-own-note", "Looking at the files…"));
      if (botOwnFound) {
        field(form, "label", "Name", "My model");
        select(form, "file", "File", botOwnFound.options.map((o) => [o.name,
          `${o.name.split("/").pop()} · ${botOwnGb(o.size)}${o.name === botOwnFound.pick ? " · recommended" : ""}${o.gpu ? "" : " · too big for one GPU"}`, !o.gpu]),
          () => { d.gpu = ""; renderSettings(); });
        const file = botOwnFound.options.find((o) => o.name === d.file);
        const least = botOwn.gpus.findIndex((g) => g.name === file?.gpu);
        if (!d.gpu) d.gpu = file?.gpu || "";
        const pair = el("div", "set-field-pair");
        select(pair, "gpu", "GPU", botOwn.gpus.filter((g, i) => i >= least || g.name === d.gpu).map((g) => [g.name, `${g.name} · ${g.gb} GB · ${botOwnUsd(g.price)}`]));
        select(pair, "idle", "Sleep after", BOT_OWN_IDLE.map((n) => [n, n + (n === 1 ? " minute idle" : " minutes idle")]));
        form.appendChild(pair);
        form.appendChild(el("div", "bot-own-note", "Modal bills you for the GPU while the model is awake, idle minutes included, plus a little for CPU and memory. Asleep, it costs nothing."));
      }
      if (/private model/.test(botOwnError) || d.hfToken) field(form, "hfToken", "Hugging Face token", "hf_…", { mono: true, secret: true, change: look });
      if (!botOwn.modal) {
        const pair = el("div", "set-field-pair");
        field(pair, "modalId", "Modal token ID", "ak-…", { mono: true, secret: true });
        field(pair, "modalSecret", "Modal token secret", "as-…", { mono: true, secret: true });
        form.appendChild(pair);
        const link = botOwnButton("Get a token on modal.com", () => openExternal("https://modal.com/settings/tokens"));
        link.classList.add("bot-own-link");
        form.appendChild(link);
      }
    } else {
      field(form, "label", "Name", "GPU box");
      field(form, "baseUrl", "Address (speaks Anthropic's Messages API)", "http://1.2.3.4:8080", { mono: true });
      field(form, "name", "Model id", "local", { mono: true });
      const pair = el("div", "set-field-pair");
      field(pair, "apiKey", "API key", d.id && botOwnRow(d.id)?.apiKey ? "saved" : "if it needs one", { mono: true, secret: true });
      field(pair, "context", "Context window", "131072", { mono: true });
      form.appendChild(pair);
    }

    if (d.provider === "url" || botOwnFound) {
      select(form, "agent", "Agent", [["pi", "Pi: short prompt, no telemetry"], ["claude", "Claude Code: hooks, subagents, your MCP servers"]]);
    }

    const error = el("div", "set-error", botOwnError);
    error.setAttribute("role", "status");
    form.appendChild(error);
    const acts = el("div", "custom-model-acts");
    const save = el("button", "settings-save-btn", botOwnBusy === "save" ? "Saving…" : d.id ? "Save" : "Add model");
    save.type = "button";
    save.disabled = !!botOwnBusy || (d.provider === "modal" && !botOwnFound);
    save.addEventListener("click", () => {
      const row = { ...d, context: parseInt(d.context, 10) || undefined, idle: Number(d.idle) * 60 };
      botOwnError = "";
      botOwnBusy = post({ type: "ownModelSave", row }) ? "save" : "";
      if (!botOwnBusy) botOwnError = "Connect to the sandbox first.";
      renderSettings();
    });
    const cancel = el("button", "custom-model-cancel", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => {
      botOwnDraft = botOwnFound = null;
      botOwnError = botOwnBusy = "";
      renderSettings();
    });
    acts.append(save, cancel);
    form.appendChild(acts);
    return form;
  }

  // The settings are drawn again after every answer: the field in use keeps the cursor.
  let botOwnFocus = [];
  function botOwnKeepFocus() {
    const at = document.activeElement?.closest?.(".bot-own-form") ? document.activeElement : null;
    botOwnFocus = [at?.dataset.key, at?.selectionStart];
  }

  function botOwnSection(body) {
    if (!botOwn) return;
    body.appendChild(el("div", "settings-section-title", "Your models"));
    body.appendChild(el("div", "set-blurb", "Run an open model on your own GPU account. It wakes when you write to it and sleeps when you stop. To use it, pick Pi where you pick the agent."));
    if (botOwn.models.length) body.appendChild(botOwnList());
    if (botOwnDraft) {
      const [key, from] = botOwnFocus;
      const form = botOwnForm();
      body.appendChild(form);
      if (key) requestAnimationFrame(() => {
        const input = form.querySelector(`[data-key="${key}"]`);
        input?.focus({ preventScroll: true });
        if (from != null) input?.setSelectionRange?.(from, from);
      });
    } else {
      const add = el("button", "custom-model-add" + (botOwn.models.length ? "" : " solo"));
      add.type = "button";
      const icon = el("span", "custom-model-add-ic");
      icon.innerHTML = ICON("plus", 14);
      add.append(icon, el("span", null, "Add a model"));
      add.addEventListener("click", () => {
        botOwnDraft = { provider: "modal", agent: "pi", repo: "", label: "", file: "", gpu: "", idle: 5 };
        botOwnFound = null;
        botOwnError = botOwnBusy = botOwnArmed = "";
        renderSettings();
      });
      body.appendChild(add);
    }
    body.appendChild(el("div", "settings-section-title bot-own-next", "Models for ChatGPT chats"));
  }


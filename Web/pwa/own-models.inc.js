  // Settings → Models: an open model on the user's own GPU account, or their own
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
    description: botOwnStatus(m) }));
  const BOT_OWN_BUSY = ["setup", "waking", "stopping", "removing"];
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
  function botChooseHarness(chat, id, model) {
    let sides = {};
    try { sides = JSON.parse(localStorage.getItem(BOT_SIDES_KEY)) || {}; } catch {}
    const last = lastBy.claude, from = chat.harness === "claude" ? chat : last;
    sides[botOnPi(from.model) ? "pi" : "claude"] = { model: from.model, mode: from.mode };
    try { localStorage.setItem(BOT_SIDES_KEY, JSON.stringify(sides)); } catch {}
    if (id !== "pi" && id !== "claude") return chooseHarness(chat, id);
    if (botIncRefuses(chat, "claude")) return;
    const models = botSideModels(id), kept = sides[id];
    if (!models.length) { openSettings(); settingsTab = "models"; renderSettings(); return; }
    last.model = models.find((m) => m.id === (model || kept?.model))?.id || (id === "pi" ? models[0].id : defaultModelFor("claude"));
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
      botOwnSettled(msg.models);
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
      if (!botOwnDraft) renderSettings();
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
  // The model menu: one of the user's own shows whether it is up, as in Settings, by a dot in place
  // of a logo (a server's state is not known: its icon); Pi's menu, which has only those, leads to where they are added and changed.
  function botDressModels(chat) {
    const menu = els.modelMenu;
    // Drawn again while open (a state changed, the list came): it stays where it is.
    menu.classList.toggle("bot-still", menuIsOpen(menu));
    for (const row of menu.querySelectorAll(".model-item")) {
      const m = botOwnRow(row.dataset.modelId);
      if (!m) continue;
      row.dataset.phase = m.phase;
      const mark = row.querySelector(".model-item-logo");
      if (m.provider === "modal" || m.phase === "error") mark.replaceChildren(el("span", BOT_OWN_BUSY.includes(m.phase) ? "bot-own-spin" : "bot-own-dot"));
      else mark.innerHTML = ICON("server", 15);
      if (m.phase === "error") row.title = m.detail;
    }
    if (botFace(chat) !== "pi") return;
    menu.querySelector(".model-group")?.remove();
    const refresh = menu.querySelector(".model-refresh"), focused = refresh === document.activeElement;
    const manage = el("button", "model-refresh", "Manage");
    manage.type = "button";
    manage.addEventListener("click", () => { hideModelMenu(); openSettings(); settingsTab = "models"; renderSettings(); });
    refresh.replaceWith(manage);
    if (focused) manage.focus({ preventScroll: true });
  }
  const botOwnShown = () => settingsOpen() && settingsTab === "models";

  // In a chat, in place of the working line's words.
  function botOwnWaking(chat) {
    const m = botOwnRow(chat.model);
    return m?.phase === "waking" ? "Waking " + m.label : "";
  }

  // One line: is it up, and what it costs or where it is.
  function botOwnStatus(m) {
    if (m.phase === "error") return m.detail;
    if (m.phase === "removing") return m.detail + "…";
    if (m.phase === "setup") {
      const p = m.progress;
      return m.detail + (p && p[1] ? ` · ${Math.floor(p[0] / p[1] * 100)}% of ${botOwnGb(p[1])}` : "…");
    }
    if (m.provider !== "modal") return m.baseUrl.replace(/^https?:\/\//, "");
    if (m.phase === "stopping") return "Going to sleep…";
    if (m.phase === "awake" && m.detail) return m.detail;
    const now = m.phase === "awake" ? "Awake" : m.phase === "waking" ? "Waking up" : m.detail || "Asleep";
    return [now, m.gpu, m.price && botOwnUsd(m.price)].filter(Boolean).join(" · ");
  }

  function botOwnButton(text, act, cls) {
    const b = el("button", "custom-model-act" + (cls || ""), text);
    b.type = "button";
    b.addEventListener("click", act);
    return b;
  }

  // Both kinds in one list: the host's (own-…) and the panel's own for ChatGPT chats.
  const botAllModels = () => [...(botOwn?.models || []).map((m) => ({ ...m, agent: m.agent || "pi" })),
    ...CUSTOM_MODELS.map((m) => ({ id: m.id, label: m.label, provider: "url", agent: "codex", phase: "asleep", baseUrl: m.baseUrl,
      name: m.model, apiKey: m.apiKey, context: m.contextWindow || "", wireApi: m.wireApi, ready: true }))];

  function botOwnEdit(m) {
    botOwnDraft = m ? { ...m, apiKey: m.agent === "codex" ? m.apiKey : "", hfToken: "", idle: Math.round((m.idle || 300) / 60) }
      : { provider: "modal", agent: "pi", repo: "", label: "", file: "", gpu: "", idle: 5, wireApi: "responses" };
    botOwnFound = null;
    botOwnError = botOwnBusy = botOwnArmed = "";
    botOwnMore = false;
    botOwnFocus = m || !matchMedia("(pointer: fine)").matches ? [] : ["repo"];
    if (m?.provider === "modal") botOwnLook();
    renderSettings();
  }
  function botOwnBack() {
    botOwnDraft = botOwnFound = null;
    botOwnError = botOwnBusy = botOwnArmed = "";
    renderSettings();
  }

  // A chat with this model, from its row.
  function botOwnChat(m) {
    const chat = chats.get(activeId);
    closeSettings();
    if (!chat) return;
    if (m.agent !== "codex") return botChooseHarness(chat, m.agent, m.id);
    lastBy.codex.model = m.id;
    if (chat.harness !== "codex") return botChooseHarness(chat, "codex");
    if ((!chat.empty && !chatHasEmptyView(chat)) || chat.turnRunning || chat.queue.length)
      createChat({ where: defaultWhere(), cwd: defaultCwd(), harness: "codex", model: m.id });
    else applyModel(chat, m.id);
  }

  // Pressed here, and the host has not answered yet: the row changes at once.
  const botOwnStopping = new Map();
  function botOwnSleep(m) {
    if (botOwnStopping.has(m.id) || !post({ type: "ownModelSleep", model: m.id })) return;
    const done = () => { clearTimeout(botOwnStopping.get(m.id)); botOwnStopping.delete(m.id); if (botOwnShown() && !botOwnDraft) renderSettings(); };
    botOwnStopping.set(m.id, setTimeout(done, 60000));
    renderSettings();
  }
  function botOwnSettled(models) {
    for (const [id, timer] of botOwnStopping) {
      const m = models.find((x) => x.id === id);
      if (m?.phase === "awake" && !m.detail) continue;
      clearTimeout(timer);
      botOwnStopping.delete(id);
    }
  }

  function botOwnList() {
    const list = el("div", "custom-model-list bot-own-list");
    for (const one of botAllModels()) {
      const m = botOwnStopping.has(one.id) ? { ...one, phase: "stopping" } : one;
      const row = el("div", "custom-model-row bot-own-row");
      row.dataset.phase = m.phase;
      const open = el("button", "bot-own-open");
      open.type = "button";
      open.title = "Edit";
      open.disabled = ["setup", "removing", "stopping"].includes(m.phase);
      const mark = el("span", "bot-own-mark");
      mark.innerHTML = HARNESS_ICON(m.agent, 16);
      mark.title = harnessLabel(m.agent);
      const main = el("span", "custom-model-main");
      const status = el("span", "bot-own-status");
      if (m.provider === "modal" || m.phase === "error") status.appendChild(el("span", BOT_OWN_BUSY.includes(m.phase) ? "bot-own-spin" : "bot-own-dot"));
      status.appendChild(el("span", "bot-own-text", botOwnStatus(m)));
      main.append(el("span", "custom-model-label", m.label), status);
      open.append(mark, main);
      if (!open.disabled) { const pen = open.appendChild(el("span", "bot-own-pen")); pen.innerHTML = ICON("edit", 14); }
      open.addEventListener("click", () => botOwnEdit(m));
      const acts = el("div", "custom-model-row-acts");
      if (m.phase === "awake" && m.provider === "modal") acts.appendChild(botOwnButton("Sleep", () => botOwnSleep(m)));
      if (m.phase === "stopping") {
        const b = botOwnButton("Sleep", () => {}, " bot-own-busy");
        b.disabled = true;
        b.setAttribute("aria-busy", "true");
        b.prepend(el("span", "bot-own-spin"));
        acts.appendChild(b);
      }
      if (m.phase === "error") acts.appendChild(botOwnButton("Try again", () => post({ type: "ownModelSetup", model: m.id }), " bot-own-main"));
      else if (m.ready && m.phase !== "removing" && m.phase !== "stopping") acts.appendChild(botOwnButton("Chat", () => botOwnChat(m), " bot-own-main"));
      row.append(open);
      if (acts.childElementCount) row.append(acts);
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

  function botOwnSave() {
    const d = botOwnDraft;
    botOwnError = "";
    if (d.agent !== "codex") {
      const row = { ...d, context: parseInt(d.context, 10) || undefined, idle: Number(d.idle) * 60 };
      botOwnBusy = post({ type: "ownModelSave", row }) ? "save" : "";
      if (!botOwnBusy) botOwnError = "Connect to the sandbox first.";
      return renderSettings();
    }
    // ChatGPT's are kept by the panel (Studio's custom models), not by the host.
    const id = d.id || providerId(d.label), context = parseInt(d.context, 10);
    if (!d.label || !d.baseUrl || !d.name) botOwnError = "Fill in the name, the address and the model id.";
    else if (!/^https?:\/\//i.test(d.baseUrl)) botOwnError = "The address has to start with http:// or https://.";
    else if (!d.id && customModel(id)) botOwnError = "A model with that name already exists.";
    if (botOwnError) return renderSettings();
    const row = { id, label: d.label, model: d.name, baseUrl: d.baseUrl.replace(/\/+$/, ""), apiKey: d.apiKey || "", wireApi: d.wireApi || "responses",
      contextWindow: context > 0 ? context : null };
    const at = CUSTOM_MODELS.findIndex((m) => m.id === id);
    if (at >= 0) CUSTOM_MODELS[at] = row; else CUSTOM_MODELS.push(row);
    saveCustomModels();
    botOwnBack();
    syncComposer();
  }

  function botOwnRemove() {
    const d = botOwnDraft;
    if (botOwnArmed !== d.id) { botOwnArmed = d.id; return renderSettings(); }
    if (d.agent === "codex" && customModel(d.id)) {
      CUSTOM_MODELS = CUSTOM_MODELS.filter((m) => m.id !== d.id);
      saveCustomModels();
      if (lastBy.codex.model === d.id) lastBy.codex.model = null;
      for (const c of chats.values()) if (c.model === d.id) c.model = defaultModelFor(c.harness);
      syncComposer();
    } else if (!post({ type: "ownModelRemove", model: d.id })) {
      botOwnError = "Connect to the sandbox first.";
      return renderSettings();
    }
    botOwnBack();
  }

  function botOwnForm() {
    const d = botOwnDraft, modal = d.provider === "modal";
    const form = el("div", "custom-model-form bot-own-form");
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
      input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); form.querySelector(".bot-own-save:not(:disabled)")?.click(); } });
      wrap.appendChild(input);
      parent.appendChild(wrap);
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
    const choice = (parent, key, label, options, change) => {
      const wrap = el("div", "set-field");
      if (label) wrap.appendChild(el("span", "set-field-label", label));
      const seg = el("div", "settings-scope bot-own-choice");
      seg.setAttribute("role", "group");
      seg.setAttribute("aria-label", label || "Where it runs");
      for (const [value, text] of options) {
        const b = el("button", "settings-scope-btn" + (d[key] === value ? " active" : ""), text);
        b.type = "button";
        b.dataset.key = key + "-" + value;
        b.setAttribute("aria-pressed", String(d[key] === value));
        b.addEventListener("click", () => { d[key] = value; botOwnError = ""; change?.(); renderSettings(); });
        seg.appendChild(b);
      }
      wrap.appendChild(seg);
      parent.appendChild(wrap);
    };
    const pair = () => form.appendChild(el("div", "set-field-pair"));
    const more = el("details", "bot-own-more");
    more.open = botOwnMore;
    more.addEventListener("toggle", () => { botOwnMore = more.open; });
    more.appendChild(el("summary", null, "Advanced"));
    const extra = more.appendChild(el("div", "bot-own-extra"));
    const agents = [["pi", "Pi"], ["claude", "Claude Code"]];

    // ChatGPT takes a server only: Modal's is behind the host's proxy.
    if (!d.id) choice(form, "provider", "", [["modal", "Modal GPU"], ["url", "My server"]], () => { if (d.agent === "codex") d.agent = "pi"; });
    if (modal) {
      const look = () => {
        clearTimeout(botOwnLookTimer);
        botOwnLookTimer = setTimeout(() => {
          if (botOwnDraft !== d || !/[^/\s]+\/[^/\s]+/.test(d.repo || "")) return;
          botOwnLook();
          renderSettings();
        }, 600);
      };
      field(form, "repo", "Hugging Face link (GGUF)", "huggingface.co/owner/model-GGUF", { mono: true, change: look });
      if (botOwnBusy === "look" && !d.id) form.appendChild(el("div", "bot-own-note", "Looking at the files…"));
      if (/private model/.test(botOwnError) || d.hfToken) field(form, "hfToken", "Hugging Face token", "hf_…", { mono: true, secret: true, change: look });
      if (botOwnFound || d.id) {
        field(form, "label", "Name", "My model");
        const file = botOwnFound?.options.find((o) => o.name === d.file);
        const least = botOwn.gpus.findIndex((g) => g.name === file?.gpu);
        if (!d.gpu) d.gpu = file?.gpu || "";
        const two = pair();
        select(two, "gpu", "GPU", botOwn.gpus.filter((g, i) => i >= least || g.name === d.gpu).map((g) => [g.name, `${g.name} · ${botOwnUsd(g.price)}`]));
        select(two, "idle", "Sleep after", BOT_OWN_IDLE.map((n) => [n, n + " min idle"]));
        if (file && !file.gpu) form.appendChild(el("div", "set-error", "This file is too big for one GPU."));
        if (botOwnFound) select(extra, "file", "File", botOwnFound.options.map((o) => [o.name,
          `${o.name.split("/").pop()} · ${botOwnGb(o.size)}${o.name === botOwnFound.pick ? " · recommended" : ""}${o.gpu ? "" : " · too big"}`, !o.gpu]),
          () => { d.gpu = ""; renderSettings(); });
        choice(extra, "agent", "Runs in", agents);
      }
      if (!botOwn.modal) {
        const two = pair();
        field(two, "modalId", "Modal token ID", "ak-…", { mono: true, secret: true });
        field(two, "modalSecret", "Modal token secret", "as-…", { mono: true, secret: true });
        const link = botOwnButton("Get a token", () => openExternal("https://modal.com/settings/tokens"));
        link.classList.add("bot-own-link");
        form.appendChild(link);
      }
      if (extra.childElementCount) form.appendChild(more);
    } else {
      // One kept by the host and one kept by the panel do not turn into each other.
      if (d.id ? d.agent !== "codex" : true) choice(form, "agent", "Runs in", d.id ? agents : [...agents, ["codex", "ChatGPT"]]);
      field(form, "label", "Name", "GPU box");
      field(form, "baseUrl", d.agent === "codex" ? "Address (OpenAI API)" : "Address (Anthropic API)", d.agent === "codex" ? "http://1.2.3.4:8080/v1" : "http://1.2.3.4:8080", { mono: true });
      const two = pair();
      field(two, "name", "Model id", "local", { mono: true });
      field(two, "apiKey", "API key", d.id && d.agent !== "codex" && botOwnRow(d.id)?.apiKey ? "saved" : "optional", { mono: true, secret: true });
      field(extra, "context", "Context window, tokens", d.agent === "codex" ? "262144" : "131072", { mono: true });
      if (d.agent === "codex") choice(extra, "wireApi", "API", [["responses", "Responses"], ["chat", "Chat completions"]]);
      form.appendChild(more);
    }

    const error = el("div", "set-error", botOwnError);
    error.setAttribute("role", "status");
    form.appendChild(error);
    const acts = el("div", "custom-model-acts");
    const save = el("button", "settings-save-btn bot-own-save", botOwnBusy === "save" ? "Saving…" : d.id ? "Save" : "Add model");
    save.type = "button";
    save.disabled = botOwnBusy === "save" || (modal && !d.id && !botOwnFound);
    save.addEventListener("click", botOwnSave);
    acts.appendChild(save);
    if (d.id) acts.appendChild(botOwnButton(botOwnArmed === d.id ? "Remove for good" : "Remove", botOwnRemove, " danger bot-own-remove" + (botOwnArmed === d.id ? " armed" : "")));
    form.appendChild(acts);
    return form;
  }

  // The settings are drawn again after every answer: the field in use keeps the cursor.
  let botOwnFocus = [], botOwnMore = false;
  function botOwnKeepFocus() {
    const at = document.activeElement?.closest?.(".bot-own-form") ? document.activeElement : null;
    if (at) botOwnFocus = [at.dataset.key, at.selectionStart];
  }

  // The whole tab: the list, or the one model being added or edited. false: a host from before
  // them, which gets Studio's own tab.
  function botModelsTab(body) {
    if (!botOwn) return false;
    if (botOwnDraft) {
      const back = el("button", "bot-own-back");
      back.type = "button";
      back.innerHTML = ICON("caret-left", 14);
      back.append(el("span", null, botOwnDraft.id ? botOwnDraft.label || "Model" : "New model"));
      back.setAttribute("aria-label", "Back to the models");
      back.addEventListener("click", botOwnBack);
      const [key, from] = botOwnFocus, form = botOwnForm();
      botOwnFocus = [];
      body.append(back, form);
      if (key) requestAnimationFrame(() => {
        const input = form.querySelector(`[data-key="${key}"]`);
        input?.focus({ preventScroll: true });
        if (from != null) input?.setSelectionRange?.(from, from);
      });
      return true;
    }
    const any = botAllModels().length;
    if (any) body.appendChild(botOwnList());
    else body.appendChild(el("div", "bot-own-empty", "Chat with an open model on your own GPU or server."));
    const add = el("button", "custom-model-add");
    add.type = "button";
    const icon = el("span", "custom-model-add-ic");
    icon.innerHTML = ICON("plus", 14);
    add.append(icon, el("span", null, "Add a model"));
    add.addEventListener("click", () => botOwnEdit(null));
    body.appendChild(add);
    return true;
  }


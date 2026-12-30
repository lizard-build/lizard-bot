  // ---- Lizard Crew: incognito chats (Web/pwa/incognito.inc.js) ---------------------------------
  // build.sh puts this into Studio's chat.js, inside its scope. An incognito chat is in no history,
  // no search and no other app, and is deleted when it ends (host/src/incognito.rs). Here it is a
  // chat like the others with `incognito`:
  //   rule   what ends it: "leave" (another chat is opened), "hour" (after the last message), "end"
  //   used   something was said in it
  //   left   another chat was opened while the agent worked: it ends an hour after the reply
  //   over   End: hidden, and deleted for good when Undo goes
  // What is saved of it on this device is that and its settings, never a word (botIncSaved).
  // One that ended is remembered by its id until the host says it is gone (app.js __botIncognito).
  const BOT_INC_TITLE = "Incognito chat";
  const BOT_INC_UNDO_MS = 8000;
  const botInc = globalThis.__botIncognito;
  const botIncEnds = new Map(); // chat id -> when it ends, on this device's clock
  const botIncHeld = new Map(); // chat id -> { timer, queue }, while Undo shows
  let botIncShown = null; // the chat on screen, to know which one the user leaves
  let botIncHost = null; // whether the host knows incognito chats; null until it has said
  let botIncTouched = 0;
  const botIncAgent = (id) => id === "claude" || id === "codex";
  const botIncSend = (type, id, more) => post({ type, id, where: "cloud", ...more });
  // Nothing was said in the chat on screen yet, so the hat can turn incognito on or off.
  const botIncOpen = (chat) => !!chat && chat.where === "cloud" && chatHasEmptyView(chat) && !resumableSessionId(chat) && !chat.queue?.length && !chat.incognito?.used;
  // The host has something of it, so it hears of the end and of Undo.
  const botIncSaid = (chat) => !!(chat.incognito.used || chat.sessionId);
  // Nothing was typed or attached either: it goes without a word when the user leaves it.
  const botIncBlank = (chat) => !chat.incognito.used && globalThis.__botBlankChat(chat) && !chat.contexts?.length && !chat.attachments?.length;
  function botIncBusy(chat) {
    const host = botHostState(chat);
    return !!(chat.turnRunning || chat.queue?.length || chat.permCards?.size || chat.bashRuns?.size || host?.running || host?.waiting);
  }

  // What chatPrefsSnapshot saves of a chat. `undefined` is not written, and a save that comes back
  // leaves such a field alone, so what is typed stays.
  function botIncSaved(chat) {
    if (chat.incognito === undefined) return {};
    if (!chat.incognito) return { incognito: null };
    return { incognito: { ...chat.incognito }, title: BOT_INC_TITLE, queue: undefined, bashHistory: undefined, draft: undefined, contexts: undefined,
      attachments: undefined, bashMode: undefined, closedQuestionIds: undefined, moveNote: undefined };
  }
  globalThis.__botIncognitoTabs = () => mounted && order.length ? [...chats.values()] : null;

  // ---- on and off ------------------------------------------------------------------------------
  function botIncReady() {
    if (botIncHost !== false) return true;
    globalThis.__botPhone?.toast("Incognito chats need an update. It installs by itself when no chat is working.");
    return false;
  }
  // The empty chat on screen becomes another one, with what is typed there: the host has it as an
  // ordinary chat already, or as an incognito one.
  function botIncSwap(chat, incognito) {
    if (composerChatId === chat.id) chat.draft = els.input.value;
    const same = !incognito || botIncAgent(chat.harness);
    botIncShown = null;
    const fresh = createChat({ where: chat.where, cwd: chat.cwd, harness: same ? chat.harness : "claude", model: same ? chat.model : undefined,
      effort: same ? chat.effort : undefined, mode: same ? chat.mode : undefined, draft: chat.draft, contexts: chat.contexts, attachments: chat.attachments,
      ...(incognito ? { incognito, title: BOT_INC_TITLE } : {}) });
    if (chat.incognito) botIncForget(chat); else closeChat(chat.id);
    return fresh;
  }
  // draft: typed before the panel was up (app.js showFirstView).
  function botIncNew(draft) {
    if (!botIncReady()) return null;
    const chat = chats.get(activeId), incognito = { rule: botInc.rule() };
    if (!draft && botIncOpen(chat)) return chat.incognito ? chat : botIncSwap(chat, incognito);
    return createChat({ where: "cloud", cwd: defaultCwd("cloud"), harness: botIncAgent(lastHarness) ? lastHarness : "claude", incognito, title: BOT_INC_TITLE, draft });
  }
  function botIncToggle() {
    const chat = chats.get(activeId);
    if (!botIncOpen(chat)) return;
    if (chat.incognito) botIncSwap(chat); else botIncNew();
  }
  function botIncRefuses(chat, harness) {
    if (!chat?.incognito || botIncAgent(harness)) return false;
    globalThis.__botPhone?.toast("Incognito chats work with Claude and ChatGPT only.");
    return true;
  }

  // ---- the end ---------------------------------------------------------------------------------
  // Out of this app, and off the host if it is still there.
  function botIncForget(chat) {
    clearTimeout(botIncHeld.get(chat.id)?.timer);
    botIncHeld.delete(chat.id);
    botIncEnds.delete(chat.id);
    if (chat.incognito.used) botInc.end(chat.id);
    chat.incognito.over = true;
    if (activeId === chat.id) botInPlace(botNewChat);
    botIncSend("close", chat.id);
    chat.started = false; // closeChat has nothing left to say
    closeChat(chat.id);
  }
  function botIncEnd(chat) {
    if (!chat?.incognito || chat.incognito.over) return;
    const { id } = chat;
    if (activeId === id && composerChatId === id) chat.draft = els.input.value;
    if (botIncBlank(chat)) return botIncForget(chat);
    chat.incognito.over = true;
    if (botIncSaid(chat)) botInc.end(id);
    // What waited to be sent waits no more, unless Undo.
    botIncHeld.set(id, { queue: chat.queue, timer: setTimeout(() => { const c = chats.get(id); if (c?.incognito?.over) botIncForget(c); }, BOT_INC_UNDO_MS) });
    chat.queue = [];
    if (activeId === id) botInPlace(botNewChat);
    if (botIncSaid(chat)) botIncSend("incognitoEnd", id);
    renderTabs();
    savePrefs();
    globalThis.__botPhone?.toast("Incognito chat ended", "info", { action: "Undo", run: () => botIncUndo(id), ms: BOT_INC_UNDO_MS });
  }
  function botIncUndo(id) {
    const chat = chats.get(id), held = botIncHeld.get(id);
    if (!chat?.incognito || !held) return;
    clearTimeout(held.timer);
    botIncHeld.delete(id);
    botInc.keep(id);
    Object.assign(chat.incognito, { over: false, left: false });
    chat.queue = held.queue;
    if (botIncSaid(chat)) botIncSend("incognitoKeep", id);
    setActive(id);
    flushQueuedIfIdle(chat);
  }
  // The user opened another chat.
  function botIncLeave(chat) {
    if (chat.incognito.over) return;
    if (botIncBlank(chat)) return botIncForget(chat);
    if (chat.incognito.rule !== "leave") return;
    if (!botIncBusy(chat)) return botIncEnd(chat);
    chat.incognito.left = true;
    botIncSend("incognitoRule", chat.id, { rule: "leave", left: true });
  }
  window.addEventListener("rk-chat-view", () => {
    if (!mounted) return;
    if (botIncShown !== activeId) {
      const from = chats.get(botIncShown), chat = chats.get(activeId);
      botIncShown = activeId;
      if (from?.incognito) botIncLeave(from);
      if (chat?.incognito?.left) {
        chat.incognito.left = false;
        botIncSend("incognitoRule", chat.id, { rule: chat.incognito.rule, left: false });
      }
    }
    botIncPaint();
  });

  // ---- what the host says (Web/bot/worker.js hands it over, whether the panel is up or not) ------
  globalThis.__botIncognitoHeard = (msg) => {
    const { id } = msg, chat = chats.get(id);
    if (msg.type === "incognitoEnded") {
      botInc.gone(id);
      // A chat nobody wrote in (its agent was just switched, say) starts again with the first prompt.
      if (chat?.incognito && !botIncSaid(chat)) { chat.started = false; return; }
      if (!chat?.incognito) return;
      const shown = activeId === id;
      botIncForget(chat);
      botInc.gone(id);
      if (shown) globalThis.__botPhone?.toast("Incognito chat ended");
      return;
    }
    if (!chat?.incognito) return;
    if (msg.type === "incognitoSaved") {
      if (!msg.ok) { globalThis.__botPhone?.toast(msg.error || "Could not save the chat.", "error"); return; }
      botIncEnds.delete(id);
      Object.assign(chat, { incognito: null, title: msg.title || DEFAULT_TITLE, titleEdited: false });
      renderTabs();
      syncComposer();
      savePrefs();
      globalThis.__botPhone?.toast("Saved to chats", "success");
      return;
    }
    chat.incognito.rule = msg.rule;
    // A prompt that waited went out after the user had left: the chat is still left.
    if (chat.incognito.left && !msg.left && id !== activeId) botIncSend("incognitoRule", id, { rule: msg.rule, left: true });
    else chat.incognito.left = msg.left;
    if (Number.isFinite(msg.endsIn)) botIncEnds.set(id, Date.now() + msg.endsIn); else botIncEnds.delete(id);
    savePrefsSoon();
    renderChatMenuList();
    botIncPaint();
  };
  // From onHostMessage: true for what the lines above have dealt with.
  function botIncHeard(msg) {
    if (msg?.type === "ready" && msg.where === "cloud") {
      botIncHost = msg.incognito === true;
      const chat = chats.get(activeId);
      if (!botIncHost && chat?.incognito && botIncOpen(chat)) { botIncSwap(chat); botIncReady(); }
    }
    return ["incognito", "incognitoEnded", "incognitoSaved"].includes(msg?.type);
  }
  // Typing counts as being there: the hour begins again.
  document.addEventListener("input", (e) => {
    if (e.target?.id !== "composer-input" || Date.now() - botIncTouched < 30000 || !botIncEnds.has(activeId)) return;
    botIncTouched = Date.now();
    botIncSend("incognitoTouch", activeId);
  }, { capture: true, passive: true });
  setInterval(() => {
    if (!botIncEnds.size) return;
    // Without a connection nobody else says that the time is up.
    for (const [id, at] of [...botIncEnds]) {
      const chat = chats.get(id);
      if (!chat?.incognito) botIncEnds.delete(id);
      if (!chat?.incognito || chat.incognito.over || connected || Date.now() < at + 5000) continue;
      globalThis.__botIncognitoHeard({ type: "incognitoEnded", id });
      botInc.end(id); // the host hears it when the connection is back
    }
    renderChatMenuList();
    botIncPaint();
  }, 15000);

  // ---- what shows ------------------------------------------------------------------------------
  const BOT_INC_ICON = (path, cls = "") => `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  const botIncTouch = document.body.classList.contains("lizard-phone");
  const BOT_INC_RULES = [["leave", "When I open another chat"], ["hour", "1 hour after the last message"], ["end", botIncTouch ? "Only when I tap End" : "Only when I click End chat"]];
  // How long it has, in words; "" when nothing counts down.
  function botIncLeft(chat) {
    if (!botIncEnds.has(chat.id)) return "";
    const min = Math.ceil((botIncEnds.get(chat.id) - Date.now()) / 60000);
    return min >= 60 ? "1 hour" : `${Math.max(1, min)} min`;
  }
  const botIncWords = (chat) => ({ leave: "Ends when you open another chat", end: "Stays until you end it", hour: `Ends in ${botIncLeft(chat) || "1 hour"}` })[chat.incognito.rule];
  // Its row in the chat list says no more than what it is.
  function botIncRow(row, chat) {
    row.classList.add("bot-inc");
    row.title = BOT_INC_TITLE;
    const title = row.querySelector(".chat-menu-row-title");
    title.insertAdjacentHTML("beforebegin", botInc.HAT);
    if (botIncLeft(chat)) title.after(el("span", "bot-inc-left", botIncLeft(chat)));
  }
  let botIncUI = null;
  function botIncBuild() {
    const pocket = document.getElementById("bot-pocket");
    if (!pocket) return null;
    const button = (cls, html) => {
      const b = el("button", cls);
      b.type = "button";
      b.innerHTML = html;
      b.addEventListener("mousedown", (e) => e.preventDefault()); // the keyboard stays up
      return b;
    };
    const line = el("div", "bot-inc-line");
    const rule = button("bot-inc-rule", botInc.HAT + '<span class="bot-inc-words"><span>Not saved</span><span></span></span>' + BOT_INC_ICON('<path d="m6 9 6 6 6-6"/>', "bot-inc-more"));
    const end = button("bot-inc-end", "");
    const menu = el("div", "bot-inc-menu");
    menu.hidden = true;
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "When this chat ends");
    line.append(rule, end);
    pocket.prepend(menu, line);
    pocket.insertAdjacentHTML("beforeend", '<svg class="bot-inc-edge" aria-hidden="true"><rect width="100%" height="100%" rx="27.25"/></svg>');
    const items = () => [...menu.querySelectorAll("button")];
    const show = (on) => {
      if (menu.hidden === !on) return;
      if (on) for (const other of menuRegistry) closeMenu(other);
      menu.hidden = !on;
      rule.setAttribute("aria-expanded", String(on));
      if (on && !botIncTouch) menu.querySelector("[aria-checked=true]")?.focus();
      else if (!on && menu.contains(document.activeElement)) els.input.focus({ preventScroll: true });
    };
    const chat = () => chats.get(activeId);
    for (const [id, label] of BOT_INC_RULES) {
      const b = button("bot-inc-item", BOT_INC_ICON('<path d="m5 12.5 4.5 4.5L19 7.5"/>') + "<span></span>");
      b.lastChild.textContent = label;
      b.dataset.rule = id;
      b.setAttribute("role", "menuitemradio");
      b.onclick = () => {
        show(false);
        if (!chat()?.incognito) return;
        chat().incognito.rule = id;
        botInc.rule(id);
        botIncSend("incognitoRule", activeId, { rule: id, left: false });
        savePrefs();
        botIncPaint();
      };
      menu.append(b);
    }
    const save = button("bot-inc-item", BOT_INC_ICON('<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19.5h14"/>') + "<span>Save to chats</span>");
    save.setAttribute("role", "menuitem");
    save.onclick = () => { show(false); botIncSave(activeId); };
    menu.append(el("div", "bot-inc-rule-line"), save);
    menu.addEventListener("keydown", (e) => {
      const all = items(), at = all.indexOf(document.activeElement);
      const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[e.key];
      if (e.key !== "Escape" && to === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") show(false); else all[(to + all.length) % all.length].focus();
    });
    document.addEventListener("pointerdown", (e) => { if (!menu.contains(e.target) && !rule.contains(e.target)) show(false); }, true);
    rule.setAttribute("aria-haspopup", "menu");
    rule.setAttribute("aria-expanded", "false");
    rule.onclick = () => show(menu.hidden);
    end.onclick = () => { if (botIncOpen(chat())) botIncToggle(); else botIncEnd(chat()); };
    const empty = el("div", "bot-inc-empty");
    // The lizard's outline: its mark up to the end of the first shape.
    const outline = / d="([^z]+z)/i.exec(window.RKLizardHTML(64))?.[1] || "";
    empty.innerHTML = `<svg viewBox="3 2 94 96" aria-hidden="true"><path d="${outline}"/></svg>` + "<h2>Incognito chat</h2><p>No history and no memory. Files it makes stay in workspace.</p>";
    els.stack.append(empty);
    return { rule, end, menu, show, words: rule.querySelector(".bot-inc-words").lastChild, stamp: "" };
  }
  function botIncPaint() {
    if (!mounted) return;
    const chat = chats.get(activeId), inc = chat?.incognito, open = botIncOpen(chat);
    const body = document.body.classList;
    body.toggle("bot-can-hide", open);
    body.toggle("bot-incognito", !!inc);
    body.toggle("bot-incognito-empty", !!inc && open);
    const hat = open && document.querySelector(".bot-hat");
    if (hat && hat.getAttribute("aria-pressed") !== String(!!inc)) {
      hat.setAttribute("aria-pressed", String(!!inc));
      hat.title = inc ? "Turn incognito off" : "Incognito chat";
    }
    if (!inc) { botIncUI?.show(false); return; }
    const ui = botIncUI ||= botIncBuild();
    if (!ui) return;
    const stamp = open ? "open" : inc.rule + botIncWords(chat);
    if (stamp === ui.stamp) return;
    ui.stamp = stamp;
    if (open) ui.show(false);
    ui.rule.disabled = open;
    ui.rule.dataset.rule = open ? "" : inc.rule;
    ui.words.textContent = open ? "" : botIncWords(chat);
    ui.end.textContent = open ? "Turn off" : botIncTouch ? "End" : "End chat";
    for (const b of ui.menu.querySelectorAll("[data-rule]")) b.setAttribute("aria-checked", String(b.dataset.rule === inc.rule));
  }
  function botIncSave(id) {
    if (!connected || !hostReady || !botIncSend("incognitoSave", id)) globalThis.__botPhone?.toast("Connect first, then save the chat.");
  }
  // The buttons in the header, in the list and in a row's menu (Web/pwa/phone.js, desk-lists.js).
  globalThis.__botIncognitoChat = { make: () => { botGo("chats", { chat: false }); return botIncNew(); }, toggle: botIncToggle, end: (id) => botIncEnd(chats.get(id)), save: botIncSave };


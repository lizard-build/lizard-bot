  // Apply local clicks and typing before activate() tells the host which
  // conversation is in front. Never transfer edits by row number or title.
  function restoreFirstView() {
    const first = globalThis.__botView.take?.();
    globalThis.__botDeskLists?.mount(first?.tool);
    if (!first) return;
    const matches = (a, b) => a?.where === "cloud" && a.id === b.id &&
      (a.sessionId || "") === (b.sessionId || "") && (!b.harness || a.harness === b.harness);
    const { selected, edits, cursor, newRow } = first;
    // A bot's chat opens with its first look, not with the app.
    for (const { id } of [...edits.keys(), selected?.bot && selected.chat].filter(Boolean)) if (globalThis.__botIsBot(id)) botOpenBot(id, { activate: false });
    for (const [tab, draft] of edits) {
      if (tab === newRow) continue;
      const chat = chats.get(tab.id);
      if (!matches(chat, tab)) continue;
      chat.draft = draft;
      if (chat.id === activeId) { els.input.value = draft; autosize(); }
    }
    // A new draft can be left in the background if the user switched chats.
    if (first.incognito && selected === newRow) botIncNew(edits.get(newRow));
    else if (selected === newRow || edits.get(newRow)) {
      createChat({ where: defaultWhere(), cwd: defaultCwd(), draft: edits.get(newRow) }, { activate: selected === newRow });
    }
    if (selected?.item) {
      const item = history.find((h) => matches(h, selected.item));
      if (item) reopenFromHistory(item);
    } else if (selected?.chat && matches(chats.get(selected.chat.id), selected.chat)) {
      if (activeId !== selected.chat.id) setActive(selected.chat.id);
    }
    if (cursor && (selected === newRow || selected?.chat?.id === activeId)) {
      els.input.focus({ preventScroll: true });
      els.input.setSelectionRange(...cursor);
    }
    if (edits.size) savePrefs();
    if (first.menu) openChatMenu({ focusSearch: false });
    if (first.scroll) els.chatMenuList.scrollTop = first.scroll;
  }

  // A read-only preview or placeholder. It lives beside the real
  // message list, so replay, chat sync and tool handlers never consume it.
  const { LAST_VIEW, VIEW_HTML_MAX, viewScope, viewKey, recentViews, savedFor, paintView, paintSkeleton, cleanView } = globalThis.__botView;
  const localView = globalThis.__botNative.storage.local;
  let savedPane = null, savedWatch = null, savedBox = null, savedKey = null, saveViewTimer = 0;
  // Keep the original on-disk format for the latest chat. Bound all eight
  // together, including on devices where storage falls back to localStorage.
  function writeViews(views) {
    if (!views.length) {
      if (localView[LAST_VIEW]) chrome.storage.local.remove(LAST_VIEW).catch(() => {});
      return;
    }
    let left = 200000;
    const [latest, ...recent] = views.slice(0, 8).filter(v => {
      const size = v.items.reduce((n, m) => n + m.text.length + (m.html?.length || 0), 0);
      if (size > left) return false;
      left -= size;
      return true;
    });
    if (latest) chrome.storage.local.set({ [LAST_VIEW]: { ...latest, recent } }).catch(() => {});
  }
  function forgetViews(matches) {
    botPages.drop(matches);
    const entries = recentViews(), keep = entries.filter(v => !matches(v));
    if (entries.length === keep.length) return;
    if (savedKey && entries.some(v => v.key === savedKey && matches(v))) hideLastView();
    writeViews(keep);
  }
  // Only visible prose. No HTML, links with their targets, images, permission
  // buttons, file contents from context chips or tool output.
  const viewNodes = (row) => [...row.querySelectorAll(":scope > .bubble > .md, :scope > .assistant-body > .md, :scope > .assistant-body > .assistant-stream > .md")];
  function viewText(row) {
    return viewNodes(row).map((node) => node.innerText.trim()).filter(Boolean).join("\n");
  }
  // The same prose as it is drawn, with its formatting (app.js cleanView keeps only that).
  function viewHtml(row) {
    const holder = document.createElement("div");
    for (const node of viewNodes(row)) holder.append(cleanView(node.innerHTML));
    return holder.innerHTML.length <= VIEW_HTML_MAX ? holder.innerHTML : undefined;
  }
  const viewRows = (box) => [...box.querySelectorAll(":scope > .msg-user:not(.queued), :scope > .msg-assistant")];
  function saveLastView() {
    clearTimeout(saveViewTimer);
    saveViewTimer = 0;
    const chat = chats.get(activeId);
    const key = viewKey(chat);
    if (!key || savedPane || chat.botKept || !hostReady || backgroundRestoring || chat.historyRequest ||
        chat.historyError || chat.botPrevious || chat.backgroundDeferred || chat.turnRunning) return;
    const box = chat.messagesEl;
    if (!box?.clientHeight || !box.isConnected) return;
    const rows = viewRows(box);
    const top = box.getBoundingClientRect().top;
    const first = atBottom(chat) ? -1 : rows.findIndex((row) => row.getBoundingClientRect().bottom > top);
    const start = first < 0 ? Math.max(0, rows.length - 10) : first;
    const items = [];
    let budget = 24000;
    for (let i = start; i < Math.min(rows.length, start + 10); i++) {
      const row = rows[i];
      const text = viewText(row);
      if (!text) continue;
      items.push({ user: row.classList.contains("msg-user"), text: text.slice(0, 8000), html: text.length <= 8000 ? viewHtml(row) : undefined });
      budget -= items.at(-1).text.length;
    }
    // At the bottom prefer the newest messages, including a long final reply.
    while (items.length > 1 && budget < 0) budget += (first < 0 ? items.shift() : items.pop()).text.length;
    if (!items.length) {
      if (chat.historyLoaded) forgetViews(v => v.key === key);
      return;
    }
    const offset = first < 0 ? null : Math.round(rows[first].getBoundingClientRect().top - top);
    const saved = { key, scope: viewScope(), sessionId: chat.sessionId, items, offset };
    const old = localView[LAST_VIEW];
    if (old?.key === key && old.at > Date.now() - 86400000 && old.offset === offset && JSON.stringify(old.items) === JSON.stringify(items)) return;
    writeViews([{ ...saved, at: Date.now() }, ...recentViews().filter(v => v.key !== key)]);
  }
  function saveLastViewSoon() {
    clearTimeout(saveViewTimer);
    saveViewTimer = setTimeout(saveLastView, 350);
  }
  function hideLastView() {
    savedWatch?.disconnect();
    savedWatch = null;
    savedPane?.remove();
    savedPane = savedBox = savedKey = null;
  }
  function clearLastView() {
    hideLastView();
    clearTimeout(saveViewTimer);
    if (localView[LAST_VIEW]) chrome.storage.local.remove(LAST_VIEW).catch(() => {});
  }
  function syncLastView() {
    const chat = chats.get(activeId), key = viewKey(chat) || chat?.incognito && chat.sessionId && chat.id; // an incognito one gets outlines only
    if (savedKey !== key || savedBox !== chat?.messagesEl) hideLastView();
    if (!key || !resumableSessionId(chat)) {
      hideLastView();
      return;
    }
    const box = chat.messagesEl, saved = savedFor(chat);
    if (chat.historyLoaded || chat.historyError || chat.queue?.length ||
        chat.permCards?.size || chat.loginCard || box.querySelector(".msg, .perm-card, .session-failure")) {
      if (savedPane && chat.historyLoaded && saved?.offset != null && !chat.turnRunning) {
        // Restore the location only if we can still identify the message.
        const anchor = saved.items[0];
        const matches = viewRows(box).filter((r) => r.classList.contains("msg-user") === anchor?.user &&
          viewText(r).slice(0, 8000) === anchor.text);
        if (matches.length === 1) {
          box.scrollTop += matches[0].getBoundingClientRect().top - box.getBoundingClientRect().top - saved.offset + savedPane.scrollTop;
          rememberScroll(chat);
        }
      }
      hideLastView();
      return;
    }
    if (savedPane) return;
    savedBox = box;
    savedKey = key;
    savedPane = saved ? paintView(els.stack, saved) : paintSkeleton(els.stack);
    // The worker can replace the whole active list while reconnecting.
    savedWatch = new MutationObserver(syncLastView);
    savedWatch.observe(els.stack, { childList: true });
    savedWatch.observe(box, { childList: true });
  }
  window.addEventListener("rk-chat-view", () => { syncLastView(); saveLastViewSoon(); });
  document.addEventListener("scroll", (e) => {
    if (e.target === chats.get(activeId)?.messagesEl) saveLastViewSoon();
  }, true);
  document.addEventListener("visibilitychange", () => { if (document.hidden) saveLastView(); });
  window.addEventListener("pagehide", saveLastView);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || (!changes.studioCloud && !changes.studioCloudAuth)) return;
    const saved = localView[LAST_VIEW];
    if (!viewScope() || (saved && saved.scope !== viewScope())) clearLastView();
  });

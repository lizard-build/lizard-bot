  // A read-only view of the last open conversation. It lives beside the real
  // message list, so replay, chat sync and tool handlers never consume it.
  const { LAST_VIEW, viewScope, viewKey, savedFor, paintView } = globalThis.__botView;
  const localView = globalThis.__botNative.storage.local;
  let savedPane = null, savedWatch = null, saveViewTimer = 0;
  // Only visible prose. No HTML, links with their targets, images, permission
  // buttons, file contents from context chips or tool output.
  function viewText(row) {
    return [...row.querySelectorAll(":scope > .bubble > .md, :scope > .assistant-body > .md, :scope > .assistant-body > .assistant-stream > .md")]
      .map((node) => node.innerText.trim()).filter(Boolean).join("\n");
  }
  const viewRows = (box) => [...box.querySelectorAll(":scope > .msg-user:not(.queued), :scope > .msg-assistant")];
  function saveLastView() {
    clearTimeout(saveViewTimer);
    const chat = chats.get(activeId);
    const key = viewKey(chat);
    if (!key || savedPane || !hostReady || backgroundRestoring || chat.historyRequest ||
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
      items.push({ user: row.classList.contains("msg-user"), text: text.slice(0, 8000) });
      budget -= items.at(-1).text.length;
    }
    // At the bottom prefer the newest messages, including a long final reply.
    while (items.length > 1 && budget < 0) budget += (first < 0 ? items.shift() : items.pop()).text.length;
    if (!items.length) {
      if (chat.historyLoaded && localView[LAST_VIEW]?.key === key) clearLastView();
      return;
    }
    const offset = first < 0 ? null : Math.round(rows[first].getBoundingClientRect().top - top);
    const saved = { key, scope: viewScope(), sessionId: chat.sessionId, items, offset };
    const old = localView[LAST_VIEW];
    if (old?.key === key && old.at > Date.now() - 86400000 && old.offset === offset && JSON.stringify(old.items) === JSON.stringify(items)) return;
    chrome.storage.local.set({ [LAST_VIEW]: { ...saved, at: Date.now() } }).catch(() => {});
  }
  function saveLastViewSoon() {
    clearTimeout(saveViewTimer);
    saveViewTimer = setTimeout(saveLastView, 350);
  }
  function hideLastView() {
    savedWatch?.disconnect();
    savedWatch = null;
    savedPane?.remove();
    savedPane = null;
  }
  function clearLastView() {
    hideLastView();
    clearTimeout(saveViewTimer);
    if (localView[LAST_VIEW]) chrome.storage.local.remove(LAST_VIEW).catch(() => {});
  }
  function syncLastView() {
    const chat = chats.get(activeId), saved = savedFor(chat);
    if (!saved) {
      hideLastView();
      return;
    }
    const box = chat.messagesEl;
    if (chat.historyLoaded || chat.historyError || chat.turnRunning || chat.queue?.length ||
        chat.permCards?.size || chat.loginCard || box.querySelector(".msg, .perm-card, .session-failure")) {
      if (savedPane && chat.historyLoaded && saved.offset != null && !chat.turnRunning) {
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
    savedPane = paintView(els.stack, saved);
    // The worker can replace the whole active list while reconnecting.
    savedWatch = new MutationObserver(syncLastView);
    savedWatch.observe(els.stack, { subtree: true, childList: true });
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

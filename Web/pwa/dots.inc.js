  // The dots in the chat list and on the tab, spliced into chat.js by build.sh: the host says
  // which chats run a turn, ask something or have a result nobody has read (chatStates, kept by
  // Web/bot/worker.js), so every app on it shows the same, for past chats too. With an older
  // host, and for a chat it does not have yet, the panel goes by what it saw itself.
  const botHostState = (c) => globalThis.__botStates?.of(c.id, c.sessionId) || null;
  function botDotRunning(c) {
    if (c.queue?.length) return true;
    const host = botHostState(c);
    if (!host) return !!c.turnRunning;
    // A prompt sent here reaches the host a moment later, or when the connection is back.
    return host.running || !!c.turnRunning && (!connected || !hostReady || Date.now() - (c.turnStartedAt || 0) < 4000);
  }
  function botDotWaiting(c) {
    // An open chat has its own cards: answered here, the dot goes at once.
    if (chats.get(c.id) === c && !c.backgroundDeferred) return tabDotWaiting(c);
    const host = botHostState(c);
    return host ? host.waiting : tabDotWaiting(c);
  }
  function botDotUnseen(c) {
    // The chat on screen is read, unless a page of another section covers it.
    const here = c.id === activeId && !document.body.dataset.page && !globalThis.__botHidden();
    return !here && (workerUnread.has(c.id) || !!botHostState(c)?.unread);
  }
  // Past chats' rows; updateTabDots does the open ones.
  function botPaintPastDots() {
    for (const row of els.chatMenuList?.children || []) if (row.botPast) paintTabDot(row, row.botPast);
  }
  globalThis.__botPaintDots = () => { if (mounted) updateTabDots(); };
  // Reading a chat here reads its result under every id the host knows it by.
  window.addEventListener("rk-chat-view", () => {
    const chat = chats.get(window.RKChat?.getVisibleChatId?.());
    if (chat?.sessionId) globalThis.__botStates?.read(chat.sessionId);
  });


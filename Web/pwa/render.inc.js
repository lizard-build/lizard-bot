  // ---- Lizard Crew: less work per change on screen (Web/pwa/render.inc.js) --------------------
  // build.sh puts this into Studio's chat.js, inside its scope.

  // Opening or sending in a chat saves the list of chats three or four times in one task, and
  // each save compares and copies every chat. Save once, after the frame that shows the click;
  // leaving the page saves at once. A save someone waits for (done) still runs right away.
  let botSaveTimer = 0, botSavingNow = false;
  function botSaveLater() {
    if (botSavingNow || !prefsSync || applyingSharedPrefs || sharedRendering || backgroundRestoring) return false;
    botSaveTimer ||= setTimeout(botSaveNow, 60);
    return true;
  }
  function botSaveNow() {
    if (!botSaveTimer) return;
    clearTimeout(botSaveTimer);
    // savePrefs drops a save while the chats are being restored.
    botSaveTimer = backgroundRestoring && !document.hidden ? setTimeout(botSaveNow, 100) : 0;
    if (botSaveTimer) return;
    botSavingNow = true;
    try { savePrefs(); } finally { botSavingNow = false; }
  }
  window.addEventListener("pagehide", botSaveNow);
  document.addEventListener("visibilitychange", () => { if (document.hidden) botSaveNow(); });

  // The user's own message, the status line and the stop button show in the frame that empties the
  // composer. Studio drew them only after it had asked for the open browser tabs (on a Mac,
  // AppleScript) and posted the prompt. In one task, as before: phone.js puts the message at the
  // top of the screen by what stands under it.
  function botDrawSent(chat, text, contexts, attachments, messageId, silent) {
    botPastTrouble(chat);
    const isCommand = /^\//.test(text);
    const has = (kind) => contexts.some((c) => c.kind === kind);
    const hint = !contexts.length ? "" : has("page") ? "_(attached current tab)_" : has("file") ? "_(attached file)_"
      : has("selection") ? "_(selected text)_" : "_(selected page element)_";
    const real = !USAGE_CMD_RE.test(text), wasEmpty = chat.empty, oldStatus = chat.turnStatusText;
    const row = silent ? null : userBubble(chat, text || hint, attachments, real
      ? { real: true, messageId, contexts: !isCommand && contexts.length ? contexts.slice() : null } : null);
    const show = () => {
      if (chat.id === activeId) { setRunningUI(chat.turnRunning); updateSetup(); }
      renderTurnStatus(chat);
    };
    chat.empty = false;
    chat.turnStatusText = "";
    chat.compacting = false;
    chat.turnStartedAt = Date.now();
    chat.turnTokens = 0;
    chat.curMsgTokens = 0;
    refreshStatusWord(chat);
    if (chat.id === activeId) startStatusTicker();
    show();
    // The prompt did not go out: it waits in the queue, which has a bubble of its own.
    return { undo() {
      row?.remove();
      if (row && real) chat.turnIndexCounter--;
      chat.turnRunning = false;
      chat.empty = wasEmpty;
      chat.turnStatusText = oldStatus;
      show();
    } };
  }

  // The end of a streamed block: only its unfinished tail is drawn again. The blocks above it are
  // what a render of the whole text gives (Web/test/stream-render.mjs), and drawing a long reply
  // anew cost a slow frame and dropped the reader's selection. False: draw it all (the final copy of
  // the message took this node over, or an A2UI block never closed).
  function botFinishStream(blk) {
    if (blk.md?.parentNode !== blk.el || blk.a2uiOpen) return false;
    advanceStreamScan(blk, blk.buf.length);
    for (const node of [...R.markdown(blk.buf.slice(blk.stable)).childNodes]) blk.md.insertBefore(node, blk.live);
    blk.live.remove();
    return true;
  }

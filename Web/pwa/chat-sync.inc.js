  // ---- Lizard Bot: a chat moved on in another app (Web/pwa/chat-sync.inc.js) -----------------
  // build.sh puts this into Studio's chat.js, inside its scope. A tab reads its conversation from
  // the host once (chat.replayed); turns another app on the same host ran after that never came
  // here, so the Mac app and a phone showed the same chat with different turns. Web/bot/worker.js
  // calls this when the host says the conversation moved (cloudSessions): an idle tab with that
  // session drops what it shows and reads the transcript again, now if on screen, else when shown.
  // tab: the chat that moved it (the host sends that chat's events to every app, so a tab with its
  // id already shows them). A busy tab is left alone.
  globalThis.__botReloadChat = (sessionId, tab) => {
    for (const chat of chats.values()) {
      if (!sessionId || chat.sessionId !== sessionId || chat.id === tab || !chat.replayed) continue;
      if (chat.turnRunning || chat.historyRequest || chat.backgroundDeferred || chat.loginCard) continue;
      if (chat.permCards.size || chat.queue.length || chat.bashRuns.size) continue;
      chat.historyCursor = null;
      chat.historyLoaded = false;
      chat.historySeen.clear();
      chat.historyBashSeen.clear();
      chat.historyNav = null;
      chat.historyError = false;
      chat.messagesEl.innerHTML = "";
      chat.sessionFailure = null;
      chat.lastHostError = null;
      chat.statusEl = null;
      chat.toolCards.clear();
      chat.toolGroup = null;
      chat.emittedToolIds.clear();
      chat.currentAssistantId = null;
      chat.currentAssistantBody = null;
      chat.turnStatusText = "";
      chat.streamBlocks.clear();
      chat.streamedMsgIds.clear();
      chat.streamedText.clear();
      chat.streamMsgId = null;
      chat.agents.clear();
      chat.bgTasks.clear();
      chat.bgShell.clear();
      chat.agentTask.clear();
      chat.previews.clear();
      chat.previewServer.clear();
      chat.transcriptAgentId = null;
      chat._bashIdx = 0;
      chat.empty = false;
      chat.replayed = false;
      if (chat.id === activeId) { renderTurnStatus(chat); maybeReplay(chat); syncComposer(); }
    }
  };

  // Claude's sign-in on the project's Agents page (Web/bot/worker.js): nothing opens a tab or
  // finishes it by itself, so the card says to open the page and shows the field for the code.
  globalThis.__botPasteLogin = (chat) => {
    const card = chat.loginCard;
    if (!card) return;
    card._status.textContent = "Open the sign-in page, click Authorize, then paste the code it shows here. The project's sandboxes keep this login.";
    card.querySelector(".login-fallback")?.classList.add("hidden");
    card.querySelector(".login-row")?.classList.remove("hidden");
  };


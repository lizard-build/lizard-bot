  // ---- Lizard Crew: a prompt lost with the connection (Web/pwa/resend.inc.js) -----------------
  // build.sh puts this into Studio's chat.js, inside its scope. A cloud chat's prompt can go into
  // a WebSocket that has already died: post() succeeds and the host never gets it. The host
  // answers each prompt with promptAck and, when an app connects, lists each chat's last
  // promptIds (host/src/daemon.rs attach). After a reconnect, a prompt with no ack whose id the
  // host does not list goes again, once. The restore draws the chat afresh from its transcript,
  // so it goes after that history has loaded (sent sooner, the history could hold it as well and
  // show it twice), as a new message with its own bubble.
  const botUnacked = new Map(); // chat id -> the prompt in flight, { promptId, text, contexts, attachments, silent }
  const botLost = new Map(); // chat id -> a prompt the host never got, to send again
  // Older than this, a prompt the host never acked is not sent again: it is no longer what the
  // user is waiting for (an ack drops only with the connection, which a reconnect follows soon).
  const BOT_RESEND_MS = 5 * 60 * 1000;
  // again: the id of a prompt that goes a second time. The host takes an id once, so one that was
  // only late, or that the list missed, is not answered twice.
  function botPromptOut(chat, prompt, again) {
    if (chat.where !== "cloud") return undefined;
    if (chat.incognito) chat.incognito.used = true;
    const promptId = again || newId();
    botUnacked.set(chat.id, { ...prompt, promptId, at: Date.now() });
    return promptId;
  }
  // A full restore without the chat: the host lost it (it restarted, say), and whether it got
  // the prompt first can't be told. The chat says "Host disconnected mid-turn."; nothing goes again.
  function botForgetMissing(restoredIds) {
    for (const id of [...botUnacked.keys()]) if (!restoredIds.has(id)) botUnacked.delete(id);
  }
  // Every host message (onHostMessage): true for promptAck, which is for this file alone.
  function botPromptHeard(msg) {
    const p = botUnacked.get(msg?.id);
    if (msg?.type === "promptAck") {
      if (p && msg.promptId === p.promptId) botUnacked.delete(msg.id);
      return true;
    }
    // The chat's claude ended: whatever happened to the prompt, the next one starts it again.
    if (p && msg.type === "exit") botUnacked.delete(msg.id);
    return false;
  }
  // A prompt "from another app" that is this one's own, late over the line that died: true when it
  // is on screen already. One that still waits to go again needs to no more.
  function botPromptMine(msg) {
    if (!msg.promptId) return false;
    if (botLost.get(msg.id)?.promptId === msg.promptId) botLost.delete(msg.id);
    return botUnacked.get(msg.id)?.promptId === msg.promptId;
  }
  // The restore after a reconnect, for each chat the host still has (backgroundRestoreEnd).
  function botCheckLost(chat, state) {
    const p = botUnacked.get(chat.id);
    // A chat whose replay waits until it is opened comes back here then.
    if (!p || chat.backgroundDeferred) return;
    botUnacked.delete(chat.id);
    // An older host lists no promptIds: it can't tell, and nothing goes twice.
    if (!Array.isArray(state?.promptIds) || state.promptIds.includes(p.promptId) || Date.now() - p.at > BOT_RESEND_MS) return;
    botLost.set(chat.id, p);
    botResendLost(chat);
  }
  // Also when a history page lands (chat.historyLoaded).
  function botResendLost(chat) {
    const p = botLost.get(chat.id);
    if (!p || chat.backgroundDeferred || backgroundRestoring) return;
    if (resumableSessionId(chat) && (!chat.historyLoaded || chat.botKept)) return;
    botLost.delete(chat.id);
    const entry = { text: p.text, contexts: p.contexts || [], attachments: p.attachments || [], silent: !!p.silent, promptId: p.promptId };
    if (chat.turnRunning || chat.sessionFailure || chat.rewindPending || chat.permCards.size) {
      // Something else holds the chat: first in line after it.
      if (!Array.isArray(chat.queue)) chat.queue = [];
      chat.queue.unshift(entry);
      entry.el = renderQueuedBubble(chat, entry, { atFront: true });
      return;
    }
    deliverPrompt(chat, entry.text, { entry, silent: entry.silent });
  }


  // ---- Lizard Crew: a reconnect leaves the chat as it is (Web/pwa/resend.inc.js) --------------
  // The restore after a reconnect made every chat anew: the messages went, and came back from the
  // transcript a round trip later, at the bottom. An idle chat whose words are here keeps them,
  // its scroll position and its state. Then the host says whether the transcript is still the one
  // shown (`revision`); when it moved, the chat is read again with the old words up until then
  // (__botReloadChat).
  // One that shows only the page kept on this device stays by botHeld (kept-pages.inc.js).
  // botRevision is the file as read (chat-sync.inc.js); a turn since then moved it (endTurn).
  const botCurrent = (chat) => !!chat.botRevision && chat.botStale !== chat.botRevision;
  function botStays(old, state) {
    const quiet = old && old.where === "cloud" && old.harness === "claude" && state.agent === "claude" && old.sessionId && old.sessionId === state.sessionId
      && (old.historyLoaded || old.botPrevious) && (old.replayed || old.botStayed) && !old.botKept && !old.historyRequest && !old.turnRunning && !state.running && !state.failed && !state.waiting
      && !old.sessionFailure && !old.loginCard && !old.permCards.size && !old.bashRuns.size && !old.restartPending && !pendingAsyncQuestion(old)
      && ![old.agents, old.bgTasks, old.previews].some((m) => [...m.values()].some((t) => t.status === "running"));
    // The line died while the chat was being read again: its words are still here, and it is read again.
    if (quiet && old.botPrevious) { old.botPrevious = null; old.botStale = old.botRevision; }
    // A reader further up keeps the place only when nothing has to be drawn again.
    if (!quiet || (old.id === activeId && !botCurrent(old) && !atBottom(old))) return null;
    for (const entry of old.queue) { entry.el?.remove(); entry.el = null; } // drawn again by the restore
    Object.assign(old, { cwd: state.spec.cwd || old.cwd, model: state.spec.model || old.model, botStayed: true, suppressEvents: false, restartFlush: false, lastEventTs: 0 });
    return old;
  }
  // From maybeReplay: true when a kept chat needs no replay.
  function botStaysShown(chat) {
    if (!chat?.botStayed || chat.id !== activeId || chat.backgroundDeferred || backgroundRestoring || !connected || !hostReady) return false;
    chat.botStayed = false;
    chat.replayed = true;
    botRecheck(chat);
    return true;
  }
  // Reads the chat again when its transcript is no longer the one shown.
  function botRecheck(chat) {
    const sid = chat.sessionId, revision = chat.botRevision;
    const again = () => {
      if (chats.get(chat.id) !== chat || chat.sessionId !== sid || chat.botStayed || chat.botRevision !== revision) return;
      if (chat.turnRunning || chat.historyRequest || chat.queue.length) setTimeout(again, 1000); // __botReloadChat leaves a busy chat alone
      else globalThis.__botReloadChat(sid, null, false);
    };
    if (!botCurrent(chat)) again();
    else globalThis.__botRead({ type: "loadTranscript", id: chat.id, agent: chat.harness, sessionId: sid, cwd: chat.cwd,
      paged: true, recent: true, pageBytes: 1, ifRevision: revision }).then((msg) => { if (msg?.revision !== revision) again(); });
  }
  // The host's list says this conversation moved on while the connection was down (Web/bot/worker.js
  // takeChatList). A host that restarted restores none of its chats, so nothing else says it.
  globalThis.__botMoved = (sid) => {
    for (const chat of chats.values()) {
      if (chat.sessionId === sid && chat.where === "cloud" && chat.harness === "claude" && chat.replayed && chat.historyLoaded && !chat.historyRequest && !chat.botKept && !chat.turnRunning) botRecheck(chat);
    }
  };
  // A prompt that goes out while the chat's newest page is being read can be on that page as well,
  // and showed twice; and until the page is here the chat does not know how many turns it has: the
  // prompt would count as its first, and an edit of it would cut all the others. It waits in the
  // queue until then, 20 s at most.
  function botHold(chat) {
    // Nobody asked yet: a turn ran as the connection went, which took the words, and the chat has
    // not been opened since; or it shows only the page kept on this device.
    if (chat.where === "cloud" && !chat.replayed && !chat.historyRequest && !chat.historyError && !chat.backgroundDeferred && connected && hostReady
        && (!chat.historyLoaded || chat.botKept) && resumableSessionId(chat)) {
      chat.replayed = true;
      requestHistoryPage(chat);
    }
    const request = chat.historyRequest;
    if (!request?.initial || Date.now() - (request.heldAt ??= Date.now()) > 20000) return false;
    if (!request.holds) {
      request.holds = true;
      setTimeout(() => { request.holds = false; if (chats.get(chat.id) === chat) flushQueuedIfIdle(chat); }, 50);
    }
    return true;
  }
  // A prompt typed without a connection in a chat the user has left since: it goes out too, not
  // only when that chat is opened (finishAgentCheck sends the open one's). Also when the turn it
  // waits for ends there (backgroundSessionState).
  function botSendWaiting() {
    for (const chat of [...chats.values()]) {
      if (chat.id === activeId || chat.where !== "cloud" || chat.turnRunning || !chat.queue?.length || !harnessReady[chat.harness]) continue;
      if (chat.backgroundDeferred) {
        if (!chat.backgroundReplayRequested) chat.backgroundReplayRequested = post({ type: "backgroundReplaySession", id: chat.id });
        continue;
      }
      if (!chat.started && !chat.sessionFailure) startChatSession(chat);
      if (chat.started) dispatchNextQueued(chat);
    }
  }

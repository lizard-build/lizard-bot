  // ---- Lizard Bot: a prompt lost with the connection (Web/pwa/resend.inc.js) -----------------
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
  function botPromptOut(chat, prompt) {
    if (chat.where !== "cloud") return undefined;
    const promptId = newId();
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
    const entry = { text: p.text, contexts: p.contexts || [], attachments: p.attachments || [], silent: !!p.silent };
    if (chat.turnRunning || chat.sessionFailure || chat.rewindPending || chat.permCards.size) {
      // Something else holds the chat: first in line after it.
      if (!Array.isArray(chat.queue)) chat.queue = [];
      chat.queue.unshift(entry);
      entry.el = renderQueuedBubble(chat, entry, { atFront: true });
      return;
    }
    deliverPrompt(chat, entry.text, { entry, silent: entry.silent });
  }


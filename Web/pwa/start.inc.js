  // ---- Lizard Crew: a chat's claude, up in time (Web/pwa/start.inc.js) --------------------------
  // build.sh puts this into Studio's chat.js, inside its scope. A claude takes seconds to come up
  // with the user's hooks, plugins and MCP servers. Studio started one for every tab shown; the
  // host now waits (`lazy` in the start message) until the user is about to write: they stay on
  // the chat, touch the composer or type. It hears so with chatWake; a prompt always starts one.
  const BOT_STAY_MS = 2500;
  // While they write, now and then: the host ends the claudes used least.
  const BOT_WAKE_AGAIN_MS = 20000;
  const botWoken = new Map(); // chat id -> when
  let botStayTimer;
  function botWakeChat() {
    const chat = chats.get(activeId);
    if (!chat || chat.harness !== "claude" || chat.where !== "cloud" || chat.turnRunning || chat.sessionFailure || chat.backgroundDeferred) return;
    if (!connected || !hostReady || backgroundRestoring || Date.now() - (botWoken.get(chat.id) || 0) < BOT_WAKE_AGAIN_MS) return;
    if (!chat.started) startChatSession(chat);
    if (chat.started && post({ type: "chatWake", id: chat.id })) botWoken.set(chat.id, Date.now());
  }
  function botStay() {
    clearTimeout(botStayTimer);
    botStayTimer = setTimeout(() => { if (!document.hidden) botWakeChat(); }, BOT_STAY_MS);
  }
  window.addEventListener("rk-chat-view", botStay);
  // A new connection may be a host that restarted: it knows nothing of this chat's claude.
  window.addEventListener("bot-socket", () => { botWoken.clear(); botStay(); });
  for (const type of ["input", "pointerdown"]) {
    document.addEventListener(type, (e) => { if (e.target?.id === "composer-input") botWakeChat(); }, { capture: true, passive: true });
  }
  // The prompt went to a claude that is still coming up: the chat says so until its turn begins.
  function botStartHeard(msg) {
    const chat = chats.get(msg?.id);
    if (msg?.type === "chatStarting") {
      if (chat?.turnRunning) { chat.botStarting = true; renderTurnStatus(chat); }
      return true;
    }
    if (chat?.botStarting && ["event", "exit", "error", "interrupted"].includes(msg.type)) { chat.botStarting = false; renderTurnStatus(chat); }
    return false;
  }


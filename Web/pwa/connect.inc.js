  // ---- Lizard Crew: connecting and coming back (Web/pwa/connect.inc.js) -----------------------
  // build.sh puts this into Studio's cloud.js, inside its scope. Studio asked Lizard about the
  // sandbox before each connection, and ran the host's whole setup when the first try failed: from
  // far away that was most of the wait. Here the saved address is opened at once (app.js opens the
  // first one before these scripts are here), and the account and the sandbox are checked beside it.
  // When the check says this is not the account's sandbox, or that it sleeps or is gone, the
  // connection goes and ensure() does what it always did.

  // Waits that end early when the user or the network comes back (botReturn).
  const botWaits = new Set();
  const botPause = (ms) => new Promise((resolve) => {
    const end = () => { clearTimeout(timer); botWaits.delete(end); resolve(); };
    const timer = setTimeout(end, ms);
    botWaits.add(end);
  });
  const botJitter = (ms) => ms * (0.75 + Math.random() / 2);

  // The workspace check (app.js __botHomeReady) may have moved this app to another sandbox: its
  // word is in storage before onChanged brings it here.
  async function botHome() {
    await globalThis.__botHomeReady;
    await new Promise((resolve) => chrome.storage.local.get([STATE_KEY], (d) => { state = d?.[STATE_KEY] || state; resolve(); }));
  }
  let botDoubt = false; // the last check disagreed: ask Lizard before the next connection
  const botSaved = () => !botDoubt && !!(auth?.accessToken && state.size && state.sandboxId && state.projectId
    && state.bridgeKey && state.host?.hostname) && !NEEDS_USER.has(state.error?.code);
  // Whether the saved sandbox is this account's and runs. Not reaching Lizard says nothing about
  // the sandbox: the connection stays.
  async function botCheck() {
    const id = state.sandboxId;
    await botHome();
    if (state.sandboxId !== id) return false;
    let sb;
    try { sb = await globalThis.__botInitialSandbox?.(id) || await sandboxInfo(id); }
    catch (e) { return e.code !== "SIGNED_OUT" && ![401, 403].includes(e.status); }
    if (state.sandboxId !== id || !auth?.accessToken) return false;
    if (!sb || sb.status !== "running" || (sb.projectId && sb.projectId !== state.projectId)) return false;
    if (sb.accessToken && state.host?.hostname && state.host.token !== sb.accessToken) await saveState({ host: { ...state.host, token: sb.accessToken } });
    if (state.error) await saveState({ error: undefined });
    api("POST", "/api/studio/agent-env", { sandboxId: id }, { timeoutMs: 30000 }).catch(() => {}); // as ensure() does on each connect
    return true;
  }

  // The setup, for doEnsure(). A sandbox that slept wakes with its host still running, so where the
  // key and address are known nothing waits for the script: botConnect() keeps knocking meanwhile.
  let botSettingUp = null;
  function botSetup(id) {
    if (!botSettingUp) {
      chrome.storage.local.set({ lizardBotSetupAt: Date.now() }); // not again from worker.js keepHostCurrent
      botSettingUp = runSetup(id).finally(() => { botSettingUp = null; });
      botSettingUp.catch(() => {});
    }
    return state.bridgeKey && state.host?.hostname ? undefined : botSettingUp;
  }

  // Pauses between tries at an address that should answer: a host that restarts is back within a
  // second. After BOT_SETUP_MS of nothing, the setup is asked to revive it, and the tries go on.
  const BOT_KNOCKS = [150, 200, 300, 450, 700, 1000], BOT_SETUP_MS = 3500;
  async function botConnect(open, closed, giveUp) {
    await botSlumber();
    if (closed()) return;
    if (status.phase !== "reconnecting") setStatus({ phase: "connecting" });
    if (navigator.onLine === false) await botPause(5000);
    let setup = false;
    if (botSaved()) {
      let fine = null;
      botCheck().catch(() => true).then((ok) => {
        fine = ok;
        if (!ok) { botDoubt = true; giveUp("The sandbox changed."); }
      });
      const start = Date.now();
      for (let i = 0; fine !== false && !closed(); i++) {
        try { await open(bridgeURL()); return; } catch (_) {}
        if (fine && Date.now() - start > BOT_SETUP_MS) { setup = true; break; }
        if (fine !== false) await botPause(botJitter(BOT_KNOCKS[Math.min(i, BOT_KNOCKS.length - 1)]));
      }
    }
    if (closed()) return;
    for (;;) {
      try { await ensure({ setup }); break; }
      catch (e) {
        if (e.code !== "ASLEEP") throw e;
        await botSlumber();
        if (closed()) return;
      }
    }
    botDoubt = false;
    while (!closed()) {
      const running = botSettingUp;
      try { await open(bridgeURL()); return; }
      catch (e) {
        if (closed()) return;
        // The setup's own failure ends this; else one more setup, once, then the error.
        if (running) await Promise.race([running, botPause(botJitter(700))]);
        else if (!setup) { setup = true; await ensure({ setup }); }
        else throw e;
      }
    }
  }
  // While a connection is up, what ensure() still does behind it is not news for the panel.
  const botOpen = () => [...ports].some((p) => p.botTest);

  // app.js sent the first frames itself as soon as its socket opened: each goes once.
  const botSend = (socket, msg) => { if (!socket.botSent?.delete(msg.type)) socket.send(JSON.stringify(msg)); };

  // ---- asleep
  // The host pauses its sandbox when nothing has happened for a while, also with apps open
  // (daemon.rs tick): it closes their lines with 4010. An app nobody is at must not wake it again:
  // it keeps the chat on screen and connects when its user does something. The same goes for one
  // that finds the sandbox asleep by itself, as a laptop does that woke for a minute in the night.
  //   "idle"   it fell asleep: any key, press or a look at the window wakes it
  //   "asked"  Pause now in Settings: the panel shows Wake, and writing in the composer wakes it
  let botSleep = "", botActedAt = globalThis.__botQuietStart || document.hidden ? 0 : Date.now(), botToldAt = 0;
  const botSleepers = new Set();
  const botSlumber = () => {
    if (!botSleep) return undefined;
    setStatus(botSleep === "idle" ? { phase: "paused", slept: true } : { phase: "paused" });
    return new Promise((resolve) => botSleepers.add(resolve));
  };
  function botFallAsleep(why) {
    botSleep = why;
    document.body.classList.toggle("bot-asleep", why === "idle");
    setStatus(why === "idle" ? { phase: "paused", slept: true } : { phase: "paused" });
  }
  // Pause now. Asleep first: the line goes before Lizard answers, and must not wake it.
  async function botPauseNow() {
    botFallAsleep("asked");
    try { if (state.sandboxId) await api("POST", `/api/sandboxes/${state.sandboxId}/pause`, {}); }
    catch (e) { botWake(); throw e; }
  }
  function botWake() {
    if (!botSleep) return;
    botSleep = "";
    botFails = 0;
    botDownAt = Date.now();
    document.body.classList.remove("bot-asleep");
    setStatus(botOpen() ? { phase: "connected", size: state.size, sandboxId: state.sandboxId } : { phase: "connecting" });
    for (const go of [...botSleepers]) go();
    botSleepers.clear();
    globalThis.__botConnectNow?.();
  }
  // The user is here. The host hears it once a minute, to stay awake.
  function botActed() {
    botActedAt = Date.now();
    if (botSleep === "idle") botWake();
    if (botActedAt - botToldAt < 60000) return;
    botToldAt = botActedAt;
    for (const p of [...ports]) if (p.botTest) p.postMessage({ type: "clientActive" });
  }
  const botAttended = () => Date.now() - botActedAt < 120000;
  const botConfig = () => ({ type: "cloudConfig", idleMinutes: idleMinutes(), sleeps: true, quietMs: Date.now() - botActedAt });
  // What the user asks the cloud for (handle): Pause now lets it sleep, the rest wakes it.
  function botAsked(action) {
    if (["state", "refreshPlan"].includes(action)) return;
    botActed();
    if (action !== "idle" && action !== "pause") botWake();
  }
  for (const kind of ["pointerdown", "keydown", "wheel"]) addEventListener(kind, botActed, { capture: true, passive: true });
  addEventListener("focus", botActed);
  addEventListener("pageshow", (e) => { if (e.persisted) botActed(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) botActed(); });
  addEventListener("input", (e) => { if (e.target?.id === "composer-input") botWake(); }, true);
  addEventListener("click", (e) => { if (e.target?.closest?.("#send-btn")) botWake(); }, true);

  // ---- coming back
  // The wait before the panel connects again (build.sh's patch of chat.js scheduleReconnect): none
  // after a connection that worked, then longer each time.
  // botDownAt: when the connection that worked went (for the panel, a blip is not an error).
  let botFails = 0, botUpAt = 0, botDownAt = Date.now();
  function retryDelay() {
    if (botUpAt) botDownAt = Date.now();
    if (botUpAt && Date.now() - botUpAt > 10000) botFails = 0;
    botUpAt = 0;
    return botJitter([0, 400, 1000, 2000, 4000, 8000, 15000][Math.min(botFails++, 6)]);
  }
  // Does this connection still live? After a sleep or a network change a dead one looks open.
  // Any frame counts as an answer. left: the bytes that have not gone yet; bigAt: when a big message
  // (a file, pictures) went last. The question waits behind them, on a slow line for a while.
  const BOT_BIG = 100000;
  function botTester(heard, ping, lost, left, bigAt) {
    let timer = 0;
    return function test(ms = 2000) {
      if (timer || Date.now() - heard() < 1000) return;
      const asked = Date.now(), unsent = left();
      if (unsent > BOT_BIG || asked - bigAt() < 30000) ms = Math.max(ms, 8000);
      ping();
      timer = setTimeout(() => {
        timer = 0;
        if (heard() >= asked) return;
        // The page itself stood still meanwhile: the answer may wait behind this timer.
        if (Date.now() - asked > ms + 1500 || unsent > BOT_BIG && left() < unsent) test(ms);
        else lost("The cloud stopped answering.");
      }, ms);
    };
  }
  // The user, the network or the computer is back: test the line, or try now what waits.
  let botReturned = 0;
  function botReturn() {
    if (Date.now() - botReturned < 1000) return;
    botReturned = Date.now();
    botFails = 0;
    for (const p of [...ports]) if (p.botTest) p.botTest(); else p.botHurry?.();
    for (const end of [...botWaits]) end();
    globalThis.__botConnectNow?.();
  }
  const botNetwork = () => { botReturned = 0; botReturn(); };
  addEventListener("online", botNetwork);
  addEventListener("focus", botReturn);
  addEventListener("pageshow", (e) => { if (e.persisted) botReturn(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) botReturn(); });
  navigator.connection?.addEventListener?.("change", botNetwork);
  // A laptop that wakes with the window in front sends no event: the clock jumps instead.
  let botTick = Date.now();
  setInterval(() => {
    const slept = Date.now() - botTick > 8000;
    botTick = Date.now();
    if (slept && !globalThis.__botHidden?.()) botReturn();
  }, 2000);


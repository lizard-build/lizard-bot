"use strict";
// Lizard Crew's stand-in for Lizard Studio's background.js: the part of the worker a chat needs.
// session-runtime.js keeps the host connection and the chats; cloud.js signs in and keeps the
// sandbox. Browser and Mac tools go to the app (Chrome through AppleScript, the Mac directly)
// instead of chrome.debugger. No toolbar, page tools or side panel: this is a window.
(function () {
  const native = window.__botNative;

  // ---- browser and Mac tools: the host's `browser` frames, answered by the app -------------
  function createBotBrowser() {
    return {
      async handleBrowserOp(msg, reply) {
        let r;
        try { r = await native.call("browserOp", { op: msg.op, args: msg.args || {}, session: msg.session || null }); }
        catch (e) { r = { ok: false, error: String(e?.message || e) }; }
        reply({ type: "browserResult", bid: msg.bid, ok: !!r?.ok, data: r?.data ?? null, error: r?.error ?? null });
      },
      detachAllCdp() {},
      setContextTab() {},
    };
  }

  // ---- unread results and running chats (background.js, without the toolbar badge) --------
  const panelPorts = new Map();
  const unreadResults = new Map();
  let running = 0, serial = 0;
  const prefix = Date.now().toString(36);
  const activityMessage = () => ({ cmd: "sessionActivity", count: running, unread: [...unreadResults] });
  function publishActivity() {
    const message = activityMessage();
    for (const [port, windowId] of panelPorts) if (windowId != null) { try { port.postMessage(message); } catch (_) {} }
    native.call("activity", { running, unread: unreadResults.size }).catch(() => {});
  }
  // Read on any device is read on all: the host keeps when each chat was last read (chatSeen)
  // and tells every device. `elsewhere`: the host said so, nothing to send back.
  let hostPost = null;
  const resultTimes = new Map();
  // Each chat's state as the host says it (host/src/daemon.rs tell_states): the whole of it in
  // cloudHello, then what changes. The panel draws its dots from it (Web/pwa/dots.inc.js), and
  // the unread results here follow it, so they are the same in every app and after a reload.
  const states = new Map(), idsOf = new Map();
  const readHere = new Map(); // id -> the result read here, which the host may not have heard yet
  function takeStates(chats, whole) {
    if (whole) { states.clear(); idsOf.clear(); }
    let changed = false;
    for (const [id, c] of Object.entries(chats || {})) {
      if (typeof c?.unread !== "boolean") continue; // an older host
      states.set(id, c);
      if (c.sessionId) idsOf.set(c.sessionId, (idsOf.get(c.sessionId) || new Set()).add(id));
      if (c.lastResultAt > (resultTimes.get(id) || 0)) resultTimes.set(id, c.lastResultAt);
      const unread = c.unread && !(readHere.get(id) >= c.lastResultAt);
      if (unread === unreadResults.has(id)) continue;
      if (unread) unreadResults.set(id, prefix + "-" + ++serial); else unreadResults.delete(id);
      changed = true;
    }
    if (changed) publishActivity();
    globalThis.__botPaintDots?.();
  }
  globalThis.__botStates = {
    of(id, sid) {
      const ids = new Set(sid && idsOf.get(sid) || []).add(id);
      const known = [...ids].filter((i) => states.has(i));
      if (!known.length) return null;
      const any = (k) => known.some((i) => states.get(i)[k]);
      return { running: any("running"), waiting: any("waiting"), unread: known.some((i) => unreadResults.has(i)) };
    },
    read(sid) { for (const id of idsOf.get(sid) || []) resultStatus(id, false); },
    all: () => [...states].map(([id, c]) => ({ id, sessionId: c.sessionId, running: !!c.running, waiting: !!c.waiting, unread: unreadResults.has(id) })),
  };
  function resultStatus(id, unread, elsewhere) {
    if (typeof id !== "string" || !id) return;
    if (unread) { unreadResults.set(id, prefix + "-" + ++serial); notifyDone(id); }
    else if (readHere.set(id, resultTimes.get(id)), !unreadResults.delete(id)) return;
    else if (!elsewhere && hostPost) { try { hostPost({ type: "chatSeen", where: "cloud", id, resultAt: resultTimes.get(id) }); } catch (_) {} }
    publishActivity();
  }
  const readSince = (c) => !!c && Number(c.seenAt) >= Number(c.lastResultAt || 0) && Number(c.seenAt) > 0;
  // A chat that finished while this device was away is new only if no device has read it since.
  const finishedWhileAway = StudioCloud.finishedWhileAway;
  StudioCloud.finishedWhileAway = function (hello) {
    // On a fresh install there is no previous visit to compare against.
    // Establish the baseline without notifying for the entire archive.
    const previousVisit = Number(this._test.state.lastSeenAt);
    const finished = finishedWhileAway.call(this, hello) || [];
    return previousVisit > 0 ? finished.filter((id) => hello?.chats?.[id]?.unread ?? !readSince(hello?.chats?.[id])) : [];
  };

  // The host port is watched here, both ways.
  const connectHost = StudioCloud.connectHost;
  StudioCloud.connectHost = function () {
    const port = connectHost.apply(this, arguments);
    port.onMessage.addListener((msg) => {
      if (msg?.type === "cloudSessions") { nameTabs(msg.sessions); noteChatTimes(msg.sessions, msg.reqId === "live"); }
      if (msg?.type === "cloudHello") keepHostCurrent();
      // During rollout the web build can arrive a few minutes before the host.
      if (msg?.type === "ready" && (!msg.acp || !msg.incognito)) keepHostCurrent(true);
      if (["incognito", "incognitoEnded", "incognitoSaved"].includes(msg?.type)) { incognitoNews.push(msg); tellIncognito(); }
      if (msg?.type === "chatList") quietly("chat list", () => takeChatList(msg));
      quietly("bots", () => takeHub(msg));
      if (msg?.type === "promptElsewhere") quietly("a prompt from another app", () => globalThis.__botPromptElsewhere?.(msg));
      if (msg?.type === "event" && msg.resultAt > (resultTimes.get(msg.id) || 0)) resultTimes.set(msg.id, msg.resultAt);
      if (msg?.type === "chatSeen" && msg.at === resultTimes.get(msg.id)) resultStatus(msg.id, false, true);
      if (msg?.type === "chatStates") quietly("chat dots", () => takeStates(msg.chats));
      if (msg?.type === "cloudHello") {
        quietly("chat dots", () => takeStates(msg.chats, true));
        for (const [id, c] of Object.entries(msg.chats || {})) {
          resultTimes.set(id, c.lastResultAt);
          if (readSince(c)) resultStatus(id, false, true);
        }
      }
    });
    const post = port.postMessage.bind(port);
    hostPost = post;
    // Claude's sign-in (/login, and the card a dead token brings up) on the project's Agents page
    // instead of inside the sandbox: Lizard runs `claude setup-token`, keeps the login with the
    // project, and /api/studio/agent-env gives it to this sandbox (CLAUDE_CODE_OAUTH_TOKEN, read
    // at each claude start), so every sandbox and device of the project has it. The panel's
    // messages stay the host's (authLogin, authUrl, authCode, authDone). Where Lizard refuses the
    // sign-in, the host's own one runs, as before.
    const listeners = [];
    const addListener = port.onMessage.addListener.bind(port.onMessage);
    port.onMessage.addListener = (fn) => { listeners.push(fn); return addListener(fn); };
    const emit = (m) => { for (const fn of listeners) { try { fn({ ...m, where: "cloud" }); } catch (e) { console.error("[Lizard Crew] sign-in", e); } } };
    const logins = new Map();
    // Which agent each chat runs: Claude's sign-in goes to the Agents page, ChatGPT's (Codex)
    // stays the host's own.
    const agents = new Map();
    const agentOf = (id) => agents.has(id) ? Promise.resolve(agents.get(id))
      : new Promise((r) => chrome.storage.local.get([StudioCloud.storeKey?.() || "rkChatV2"], (d) => {
        const tab = (Object.values(d || {})[0]?.tabs || []).find((t) => t.id === id);
        r(tab?.harness || "claude");
      }));
    async function agentsLogin(msg) {
      const cloud = globalThis.StudioCloud?._test;
      const st = cloud?.state || {};
      // Settings → Claude → Other sandboxes: this computer keeps the login it has.
      const forSandboxes = Date.now() - (globalThis.__botForSandboxes || 0) < 5000;
      globalThis.__botForSandboxes = 0;
      if (!cloud?.api || !st.projectId || (msg.agent || await agentOf(msg.id)) !== "claude") return post(msg);
      try {
        const r = await cloud.api("POST", `/api/projects/${st.projectId}/agents/credentials/claude/login`, {});
        if (!r?.loginId || !r?.url) throw new Error("Lizard gave no sign-in link");
        logins.set(msg.id, { loginId: r.loginId, projectId: st.projectId, forSandboxes });
        emit({ type: "authUrl", id: msg.id, url: r.url, paste: true });
      } catch (e) {
        if (forSandboxes) { emit({ type: "authDone", id: msg.id, ok: false, message: e?.message || String(e) }); return; }
        console.warn("[Lizard Crew] Agents sign-in refused, signing in in the sandbox", e?.message || e);
        post(msg);
      }
    }
    async function agentsCode(msg, login) {
      const cloud = globalThis.StudioCloud._test;
      try {
        await cloud.api("POST", `/api/projects/${login.projectId}/agents/credentials/claude/login/${encodeURIComponent(login.loginId)}`,
          { code: String(msg.code || "").trim(), ...(login.forSandboxes ? { for: "sandboxes" } : {}) }, { timeoutMs: 120000 });
      } catch (e) {
        emit({ type: "authDone", id: msg.id, ok: false, message: e?.message || String(e) });
        return;
      }
      logins.delete(msg.id);
      try {
        if (!cloud.state?.sandboxId) throw new Error("no sandbox");
        await shareLogins();
        emit({ type: "authDone", id: msg.id, ok: true });
      } catch (e) {
        emit({ type: "authDone", id: msg.id, ok: false,
          message: `signed in on the project's Agents page, but this sandbox could not take it (${e?.message || e}). A new sandbox of the project will` });
      }
    }
    port.onDisconnect?.addListener?.(() => { if (hostPost === post) { hostPost = null; hubLeft(); } });
    port.postMessage = (msg) => {
      if ((msg?.type === "start" || msg?.type === "prewarm") && msg.id) agents.set(msg.id, msg.agent || "claude");
      if (msg?.type === "authLogin" || msg?.type === "acpKey") agentOf(msg.id).then((agent) => { agent = msg.agent || agent; if (agent !== "claude") globalThis.__botSigningIn = agent; });
      if (msg?.type === "authLogin" && msg.id) { agentsLogin(msg); return; }
      if (msg?.type === "authCode" && logins.has(msg.id)) { agentsCode(msg, logins.get(msg.id)); return; }
      if (msg?.type === "authCancel" && logins.has(msg.id)) {
        logins.delete(msg.id);
        emit({ type: "authDone", id: msg.id, ok: false, message: "Sign-in cancelled" });
        return;
      }
      return post(msg);
    };
    return port;
  };

  // The logins of this computer and the project's (platform routes/studio.ts): the ones made here,
  // ChatGPT's and the keys, go to the project's other sandboxes, and the project's come here. The
  // panel asks on each connect; here also right after a sign-in (signedIn: which agent's, app.js)
  // and when Settings opens, which shows the answer: { connected: [kind], claudeOwn }.
  async function shareLogins(signedIn) {
    const cloud = globalThis.StudioCloud?._test, sandboxId = cloud?.state?.sandboxId;
    if (!sandboxId) return;
    const r = await cloud.api("POST", "/api/studio/agent-env", { sandboxId, ...(signedIn ? { signedIn } : {}) }, { timeoutMs: 30000 });
    globalThis.__botProjectLogins = Array.isArray(r?.connected) ? r : null;
    globalThis.__botTakeProject?.();
  }
  globalThis.__botShareLogins = (signedIn) => shareLogins(signedIn).catch((e) => console.warn("[Lizard Crew] sharing sign-ins", e?.message || e));

  // The addresses of the bots' webhooks need a Lizard key on the computer (host/src/bots/cloud.rs).
  // One made before the app asked for a key has none, and so has never gone to sleep: it gets the key
  // and goes on staying up. Returns what went wrong, or nothing.
  globalThis.__botCloudKey = async () => {
    const cloud = globalThis.StudioCloud?._test, id = cloud?.state?.sandboxId;
    if (!id || !hostPost) return "Not connected. Try again in a moment.";
    try {
      hostPost({ type: "cloudConfig", idleMinutes: 0, stayUp: true, where: "cloud" });
      await cloud.api("POST", `/api/sandboxes/${id}/session-key`, { scope: "project" }, { timeoutMs: 60000 });
      await cloud.saveState({ idleMinutes: 0 });
    } catch (e) { return e?.message || String(e); }
  };
  // Settings, "Pause when idle": the user's own choice, over what an address left.
  globalThis.__botIdlePicked = (minutes) => { try { hostPost?.({ type: "cloudConfig", idleMinutes: minutes, picked: true, where: "cloud" }); } catch (_) {} };

  // A turn that ended while the app was in the background: a notification with the chat's title.
  function notifyDone(id) {
    chrome.storage.local.get(["rkChatV2"], (d) => {
      const tab = (d?.rkChatV2?.tabs || []).find((t) => t.id === id);
      if (tab?.incognito?.over) return;
      native.call("turnDone", { id, title: tab?.title || "Lizard Crew" }).catch(() => {});
    });
  }

  const prefsStore = StudioPrefsSync.createStore(chrome);

  // The chat list's order (phone.js __botChatOrder): when each conversation last moved, as the
  // host says (cloudSessions: its transcript's time, and a live entry when a prompt goes out and
  // when a reply lands). Every app on the host gets the same times, so the Mac and a phone list
  // the chats in one order. The panel's own lastActivityAt counts only what this app saw, and a
  // reconnect that replays a turn stamped it "now". Kept in storage for the next start.
  const TIMES_KEY = "lizardBotChatTimes";
  const chatTimes = globalThis.__botChatTimes = new Map();
  // An error thrown here while the panel starts would end it on "Couldn't open chats": these
  // hooks into the panel never throw, and reading a chat again waits until the panel is up.
  const quietly = (what, fn) => { try { fn(); } catch (e) { console.warn("[Lizard Crew] " + what, e); } };
  const panelUp = () => globalThis.RKPanelStartup?.snapshot?.().finished !== false;
  chrome.storage.local.get([TIMES_KEY], (d) => {
    // What the host said since the page started is newer than what was saved.
    for (const [sid, t] of Object.entries(d?.[TIMES_KEY] || {})) if (!chatTimes.has(sid)) chatTimes.set(sid, t);
    quietly("chat list", () => globalThis.__botRenderChats?.());
  });
  let timesSave = 0;
  // A conversation that moved on elsewhere is read again in its tab here (__botReloadChat,
  // Web/pwa/chat-sync.inc.js): on every live entry, and on a later full list for what moved while
  // the connection was down. Not on this page's first list: its tabs have just read the host.
  let listsSeen = 0;
  // A chat grew and no live entry said so: it moved on while the connection was down
  // (Web/pwa/resend.inc.js). Not up to the page's first whole list. After a host restart a delta
  // or the past chats can bring the news before the whole list does.
  let listed = false;
  const movedAway = (sid) => { if (listed) quietly("a chat that moved on", () => globalThis.__botMoved?.(sid)); };
  const reloads = new Map();
  function reloadSoon(sid, tab, delay = 0) {
    clearTimeout(reloads.get(sid));
    // Coalesce notifications in the same task. Only wait if the panel or
    // an earlier request is still busy. A late disk write is checked on receipt.
    reloads.set(sid, setTimeout(() => {
      if (!panelUp()) { reloadSoon(sid, tab, 250); return; }
      reloads.delete(sid);
      quietly("reading a chat again", () => {
        if (globalThis.__botReloadChat?.(sid, tab)) reloadSoon(sid, tab, 250);
      });
    }, delay));
  }
  function noteChatTimes(list, live) {
    if (!Array.isArray(list)) return;
    const reload = live || listsSeen++ > 0;
    let changed = false;
    for (const s of list) {
      const t = Number(s?.updatedAt);
      if (typeof s?.sessionId !== "string" || !s.sessionId || !(t > 0) || chatTimes.get(s.sessionId) >= t) continue;
      const known = chatTimes.has(s.sessionId);
      chatTimes.set(s.sessionId, t);
      changed = true;
      if (reload && (live || known)) reloadSoon(s.sessionId, live ? s.tab : null);
      else if (known) movedAway(s.sessionId);
    }
    if (!changed) return;
    quietly("chat list", () => globalThis.__botRenderChats?.());
    saveTimes();
  }
  // Called for every change of the times: a chat that moved has a newer page to keep, too.
  function saveTimes() {
    globalThis.__botFillPages?.();
    clearTimeout(timesSave);
    timesSave = setTimeout(() => {
      const newest = [...chatTimes].sort((a, b) => b[1] - a[1]).slice(0, 1000);
      chrome.storage.local.set({ [TIMES_KEY]: Object.fromEntries(newest) });
    }, 1000);
  }

  // ---- keeping the host current -------------------------------------------------------------
  // cloud.js runs the host's setup only when it makes, wakes or revives the sandbox, so a sandbox
  // that is always in use kept the host it started with for days, and every fix to the host with
  // it. The page runs the setup itself (the site's setup-script.js) once the host says hello, at
  // most every 3 hours per app: it installs a newer release when no turn runs, else leaves it to
  // take over when none does (update-when-idle.sh). Either way the chats go on.
  const SETUP_KEY = "lizardBotSetupAt";
  let setupRunning = false;
  globalThis.__botUpdateAgents = () => {
    globalThis.__botPhone?.toast("Checking for a host update. Try again after it connects.");
    keepHostCurrent(true);
  };
  async function keepHostCurrent(requested = false) {
    const cloud = globalThis.StudioCloud?._test;
    const id = cloud?.state?.sandboxId;
    if (setupRunning || !cloud?.api || !id || typeof globalThis.__botSetupScript !== "function") return;
    setupRunning = true;
    try {
      const last = await new Promise((r) => chrome.storage.local.get([SETUP_KEY], (d) => r(Number(d?.[SETUP_KEY]) || 0)));
      if (Date.now() - last < (requested ? 30000 : 3 * 3600 * 1000)) return;
      chrome.storage.local.set({ [SETUP_KEY]: Date.now() });
      await cloud.api("POST", `/api/sandboxes/${id}/exec`, { cmd: ["bash", "-c", globalThis.__botSetupScript(id, "https://lizard.build")], timeoutMs: 300000 },
        { timeoutMs: 320000 });
    } catch (e) {
      console.warn("[Lizard Crew] host update", e?.message || e);
    } finally { setupRunning = false; }
  }

  // Settings → General → Update (Web/pwa/settings.inc.js): "done", "waits" for running chats, or an error.
  globalThis.__botUpdateHost = async (want, now) => {
    const cloud = globalThis.StudioCloud?._test, id = cloud?.state?.sandboxId;
    if (!cloud?.api || !id) throw new Error("Not connected to the sandbox yet.");
    let r = await cloud.api("POST", `/api/sandboxes/${id}/exec`, { cmd: ["bash", "-c", globalThis.__botUpdateScript(id, "https://lizard.build", want, now)], timeoutMs: 300000 },
      { timeoutMs: 320000 });
    for (const until = Date.now() + 320000; r?.operationId && r.exitCode == null && Date.now() < until;) {
      await new Promise((ok) => setTimeout(ok, 1500));
      const p = await cloud.api("GET", `/api/sandboxes/${id}/exec-operations/${r.operationId}`);
      const done = p?.result || p;
      if (done?.exitCode != null || ["done", "failed"].includes(p?.status)) { r = done; break; }
    }
    const said = /@@UPDATE@@(\w+)/.exec(r?.stdout || "")?.[1];
    if (said !== "done" && said !== "waits") throw new Error("The update didn't install. Try again.");
    return said;
  };

  // ---- the host's chat list (host/src/chat_book.rs, the chatList frame) ----------------------
  // One list for every app: the whole of it when this app connects, then each line that changes.
  // __botApplyChatBook (Web/pwa/chat-sync.inc.js) makes the panel's tabs and history match it.
  // A name given or a chat removed here goes to the host, and again on each connect until the
  // host's list has it (it may have been sent while the connection was down).
  // moved: a conversation a chat left for a new one (host/src/chat_book.rs Book::replace), old to new.
  const book = globalThis.__botChatBook = { chats: new Map(), removed: new Set(), moved: new Map() };
  const outbox = new Map();
  const sendHost = (msg) => {
    outbox.set(msg.type + ":" + msg.sessionId, msg);
    try { hostPost?.(msg); } catch (_) {}
  };
  globalThis.__botRenamed = (target) => {
    if (target?.sessionId && target.titleEdited && target.title) sendHost({ type: "chatRename", sessionId: target.sessionId, title: target.title });
  };
  globalThis.__botForget = (item) => {
    if (!item?.sessionId) return;
    globalThis.__botPages?.drop((page) => page.sessionId === item.sessionId);
    sendHost({ type: "chatRemove", sessionId: item.sessionId });
  };
  function takeChatList(msg) {
    if (!msg.delta) for (const e of book.chats.values()) delete e.tab;
    let moved = false;
    for (const e of Array.isArray(msg.chats) ? msg.chats : []) {
      if (typeof e?.sessionId !== "string" || !e.sessionId) continue;
      book.chats.set(e.sessionId, e);
      book.removed.delete(e.sessionId);
      const t = Number(e.updatedAt);
      if (t > chatTimes.get(e.sessionId)) movedAway(e.sessionId);
      // A whole list is the host's word, also when it is older than what this app kept: a host
      // restart used to stamp dozens of old chats "now" (the file's time), and each app kept it.
      if (t > 0 && (msg.delta ? !(chatTimes.get(e.sessionId) >= t) : chatTimes.get(e.sessionId) !== t)) { chatTimes.set(e.sessionId, t); moved = true; }
    }
    for (const sid of Array.isArray(msg.removed) ? msg.removed : []) {
      if (typeof sid !== "string") continue;
      book.removed.add(sid);
      book.chats.delete(sid);
    }
    for (const [from, to] of Object.entries(msg.moved && typeof msg.moved === "object" ? msg.moved : {})) {
      if (typeof to !== "string" || !to || from === to) continue;
      book.moved.set(from, to);
      book.chats.delete(from);
      const t = chatTimes.get(from);
      if (t && !(chatTimes.get(to) >= t)) { chatTimes.set(to, t); moved = true; }
    }
    for (const [key, m] of outbox) {
      const done = m.type === "chatRemove" ? book.removed.has(m.sessionId) : book.chats.get(m.sessionId)?.title === m.title;
      if (done) outbox.delete(key);
      else if (!msg.delta) { try { hostPost?.(m); } catch (_) {} }
    }
    if (moved) saveTimes();
    if (!msg.delta) listed = true;
    applyBook();
  }
  // ---- the bots, the groups and the board (host/src/bots, docs/bots.md) -----------------------
  // The host owns them and sends the whole of `bots` and `board` on each connect and after each
  // change. __botHub keeps the latest for Web/pwa/sections.inc.js and bots.inc.js:
  //   bots() rooms() board() info()   what the last frames say (info: the frame `bots`, with root, tz,
  //                                   alarm, skills and servers); before the first one, the bots this
  //                                   device kept from last time
  //   live()                          the host of this connection keeps bots
  //   send(frame)                     to the host; a promise of its answer, { ok, error?, id? } or the
  //                                   frame asked for (botDetail, roomLog). It never rejects.
  //   on(kind, fn)                    fn(frame) at each frame of that type; "bots" also when the kept
  //                                   ones go. Returns a function that stops it.
  const HUB_KEY = "lizardBotBots", HUB_WAIT = 20000;
  const hubFns = new Map(), hubAsks = new Map();
  let hubBots = null, hubBoard = [], hubLive = false, hubSerial = 0;
  const hubScope = () => globalThis.__botView?.viewScope() || null;
  const hubTell = (msg) => { for (const fn of [...hubFns.get(msg.type) || []]) quietly("bots", () => fn(msg)); };
  const hubKept = globalThis.__botNative?.storage.local[HUB_KEY];
  if (hubKept?.scope && hubKept.scope === hubScope()) hubBots = { type: "bots", root: hubKept.root, bots: hubKept.bots || [], rooms: hubKept.rooms || [] };
  function takeHub(msg) {
    const ask = typeof msg?.reqId === "string" && hubAsks.get(msg.reqId);
    if (ask) { hubAsks.delete(msg.reqId); clearTimeout(ask.timer); ask.done(msg); }
    if (msg?.type === "bots" && Array.isArray(msg.bots)) {
      const first = !hubLive;
      hubBots = msg;
      hubLive = true;
      // Routines, skills and old conversations stay out of what this device keeps.
      const bots = msg.bots.map(({ id, name, chat, look, agent, model, effort, folder, sid, pinned, hidden, primary, muted, order, last }) =>
        ({ id, name, chat, look, agent, model, effort, folder, sid, pinned, hidden, primary, muted, order, last }));
      const kept = { scope: hubScope(), root: msg.root, bots, rooms: (msg.rooms || []).map((r) => ({ ...r, busy: [] })) };
      if (kept.scope && JSON.stringify(kept) !== JSON.stringify(globalThis.__botNative.storage.local[HUB_KEY])) chrome.storage.local.set({ [HUB_KEY]: kept });
      // The host plans routines in the user's own time zone.
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (first && tz && msg.tz !== tz) globalThis.__botHub.send({ type: "botsGet", tz });
    } else if (msg?.type === "board" && Array.isArray(msg.tasks)) hubBoard = msg.tasks;
    if (msg?.type && hubFns.has(msg.type)) hubTell(msg);
  }
  function hubLeft() {
    hubLive = false;
    for (const ask of hubAsks.values()) { clearTimeout(ask.timer); ask.done({ type: "botDone", ok: false, error: "The connection dropped. Try again." }); }
    hubAsks.clear();
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.studioCloud && !changes.studioCloudAuth || !hubBots) return;
    const kept = globalThis.__botNative.storage.local[HUB_KEY];
    if (!kept || kept.scope === hubScope()) return;
    hubBots = null;
    hubBoard = [];
    chrome.storage.local.remove(HUB_KEY);
    hubTell({ type: "bots", bots: [], rooms: [] });
    hubTell({ type: "board", tasks: [] });
  });
  globalThis.__botHub = {
    bots: () => hubBots?.bots || [],
    rooms: () => hubBots?.rooms || [],
    board: () => hubBoard,
    info: () => hubBots,
    live: () => hubLive,
    // A bot's conversation, now or before "Start fresh": Bots shows it, no other list.
    holds: (sid) => !!sid && !!hubBots?.bots.some((b) => b.sid === sid || b.chats?.some((c) => c.sid === sid)),
    async send(frame) {
      const reqId = "hub-" + ++hubSerial, no = (error) => ({ type: "botDone", reqId, ok: false, error });
      const up = () => hostPost && globalThis.__botConnected?.();
      // The host says `bots` right after it connects; an older one never does.
      for (let i = 0; i < 20 && up() && !hubLive; i++) await new Promise((r) => setTimeout(r, 150));
      if (!up()) return no("Not connected. Try again in a moment.");
      if (!hubLive) return no("Your computer has an older version. Update it in Settings.");
      return new Promise((done) => {
        const timer = setTimeout(() => { hubAsks.delete(reqId); done(no("Your computer did not answer. Try again.")); }, HUB_WAIT);
        hubAsks.set(reqId, { done, timer });
        try { hostPost({ ...frame, reqId, where: "cloud" }); } catch (_) { hubAsks.delete(reqId); clearTimeout(timer); done(no("Not connected. Try again in a moment.")); }
      });
    },
    on(kind, fn) {
      if (!hubFns.has(kind)) hubFns.set(kind, new Set());
      hubFns.get(kind).add(fn);
      return () => hubFns.get(kind).delete(fn);
    },
  };

  // What the host says of the incognito chats (Web/pwa/incognito.inc.js), in its order, once the
  // panel is up: which of them ended comes with the first connection.
  const incognitoNews = [];
  let incognitoTimer = 0;
  function tellIncognito() {
    clearTimeout(incognitoTimer);
    if (!panelUp() || !globalThis.__botIncognitoHeard) { incognitoTimer = setTimeout(tellIncognito, 250); return; }
    for (const msg of incognitoNews.splice(0)) quietly("an incognito chat", () => globalThis.__botIncognitoHeard(msg));
  }
  let bookTimer = 0;
  // Once the panel is up, whatever the host: two chats here on one conversation become one.
  setTimeout(() => applyBook(), 1500);
  function applyBook() {
    clearTimeout(bookTimer);
    if (!panelUp() || !globalThis.__botApplyChatBook) { bookTimer = setTimeout(applyBook, 500); return; }
    quietly("chat list", () => globalThis.__botApplyChatBook());
    quietly("chat list", () => globalThis.__botRenderChats?.());
  }

  // A chat started in another app on the same host (the phone, the Mac) opens here as a tab when
  // this app connects, but the panel names a tab only after a prompt sent from this app, so it
  // read "New chat". The host's list of past chats (cloudSessions) has each chat's first words:
  // an unnamed tab with that session takes them. A name the user gave stays.
  function nameTabs(list) {
    if (!Array.isArray(list) || !list.length) return;
    const titles = new Map(list.filter((s) => s?.sessionId && s.title).map((s) => [s.sessionId, String(s.title)]));
    if (!titles.size) return;
    const unnamed = (t) => t?.sessionId && titles.has(t.sessionId) && !t.titleEdited && (!t.title || t.title === "New chat");
    const apply = () => chrome.storage.local.get([StudioCloud.storeKey?.() || "rkChatV2"], (d) => {
      const prefs = Object.values(d || {})[0];
      if (!(prefs?.tabs || []).some(unnamed)) return;
      prefsStore.update((p) => ({ ...p, tabs: (p.tabs || []).map((t) => unnamed(t) ? { ...t, title: titles.get(t.sessionId) } : t) }))
        .catch((e) => console.error("[Lizard Crew] Chat names", e));
    });
    // The tabs for the host's chats are saved a moment after it connects.
    apply();
    setTimeout(apply, 3000);
    setTimeout(apply, 10000);
  }
  const sessions = createStudioSessions({ chrome, prefsStore, createBrowser: createBotBrowser, resultStatus,
    // session-runtime.js says so after every frame; each telling draws the tab's icon again.
    activity(count) { if (globalThis.__botRunning === count) return; running = globalThis.__botRunning = count; publishActivity(); } });

  chrome.runtime.onConnect.addListener((port) => {
    if (sessions.connect(port)) return;
    if (port.name !== "rk-sidepanel") return;
    panelPorts.set(port, null);
    port.onMessage.addListener((msg) => {
      if (msg?.type === "resultRead") {
        if (typeof msg.token === "string" && unreadResults.get(msg.id) === msg.token) resultStatus(msg.id, false);
        return;
      }
      if (msg?.type !== "panelReady" || !Number.isInteger(msg.windowId)) return;
      panelPorts.set(port, msg.windowId);
      try { port.postMessage(activityMessage()); } catch (_) {}
    });
    port.onDisconnect.addListener(() => panelPorts.delete(port));
  });

  // Settings → Computer and the setup screens ask the worker, which holds the Lizard sign-in.
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== "studioCloud") return;
    StudioCloud.handle(msg).then((result) => {
      if (result?.reset && !(StudioCloud.reconnectCloud && StudioCloud.reconnectCloud())) sessions.resetAll();
      native.call("cloudState", result?.state || null).catch(() => {});
      try { sendResponse(result); } catch (_) {}
    });
    return true;
  });

  window.__botWorker = { sessions, resultStatus };
})();

"use strict";
// Lizard Bot on a phone: Lizard Studio's panel as a web app on the Home Screen.
//
// The Mac app shows the same panel (Web/studio with Web/bot) in a web view and answers its
// window.__botNative from Swift (Sources/LizardBot/Web). Here this file answers it:
//   storage    IndexedDB for chrome.storage.local, sessionStorage for chrome.storage.session
//   sign-in    Lizard's sign-in page in this window, back to /callback (the server sends that to
//              this page with ?signin=1), then to cloud.js as the sign-in tab's new address
//   setup      the host's setup script (setup-script.js: the newest release)
//   sandbox    the Mac app's sandbox, when it has one: never a second sandbox on the same volume
//   push       the host's Web Push (host/src/push.rs): its key, this phone's subscription, and
//              whether the app is on screen (a turn that ends while it is not gets a push)
// The panel itself is Studio's; phone.css and phone.js make it fit a phone.
(async function () {
  const PAGE = "/src/panel/panel.html";
  const REDIRECT = location.origin + "/callback";
  const params = new URLSearchParams(location.search);
  const back = params.get("signin") === "1" ? (() => {
    params.delete("signin");
    return REDIRECT + "?" + params.toString();
  })() : null;
  const openChat = params.get("chat");
  // The code must not stay in the address: a reload would send it twice.
  if (back || openChat) history.replaceState(null, "", PAGE);

  // ---- a computer -----------------------------------------------------------------------------
  // A window 900 px wide or more, on a screen that is not a phone's (a phone on its side can be
  // that wide): the Mac app's layout, with the chat list as a column beside the chat (the panel's
  // ?mode=tab, Web/studio/src/panel/window-mode.js) and lizard-desk in place of lizard-phone.
  // The panel picks its layout once, at start: a window that crosses the line starts again.
  const DESK_W = 900;
  const wide = () => innerWidth >= DESK_W && Math.min(screen.width, screen.height) >= 600;
  const desk = wide();
  document.body.classList.toggle("lizard-desk", desk);
  document.body.classList.toggle("lizard-phone", !desk);
  if (desk) history.replaceState(null, "", PAGE + "?mode=tab&sourceWindowId=1");
  else if (new URLSearchParams(location.search).has("mode")) history.replaceState(null, "", PAGE);
  let resized = 0;
  addEventListener("resize", () => {
    clearTimeout(resized);
    resized = setTimeout(() => { if (wide() !== desk) location.reload(); }, 500);
  });

  // ---- storage ------------------------------------------------------------------------------
  const STORE = "local";
  let db = null;
  try {
    db = await new Promise((resolve, reject) => {
      const r = indexedDB.open("lizard-bot", 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  } catch (e) { console.warn("[Lizard Bot] No IndexedDB, keeping storage in localStorage", e); }
  const readLocal = () => new Promise((resolve) => {
    if (!db) { try { resolve(JSON.parse(localStorage.getItem("lizardBot.local")) || {}); } catch (_) { resolve({}); } return; }
    const out = {};
    const req = db.transaction(STORE).objectStore(STORE).openCursor();
    req.onsuccess = () => { const c = req.result; if (c) { out[c.key] = c.value; c.continue(); } else resolve(out); };
    req.onerror = () => resolve(out);
  });
  const local = await readLocal();
  // Web/test/pwa.mjs starts the page signed in, as mock.mjs does for the Mac app's tests.
  if (window.__botTestSeed && !Object.keys(local).length) {
    Object.assign(local, JSON.parse(JSON.stringify(window.__botTestSeed)));
    if (db) await new Promise((r) => { const tx = db.transaction(STORE, "readwrite"); for (const [k, v] of Object.entries(local)) tx.objectStore(STORE).put(v, k); tx.oncomplete = r; tx.onerror = r; });
  }
  let localMirror = db ? null : local;
  function writeLocal(values, removed) {
    if (!db) {
      for (const k of removed) delete localMirror[k];
      for (const [k, v] of Object.entries(values)) if (v === null) delete localMirror[k]; else localMirror[k] = v;
      try { localStorage.setItem("lizardBot.local", JSON.stringify(localMirror)); } catch (_) {}
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      for (const k of removed) store.delete(k);
      for (const [k, v] of Object.entries(values)) if (v === null) store.delete(k); else store.put(v, k);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  const SESSION = "lizardBot.session", RESCUE = "lizardBot.signIn";
  let session = {};
  try { session = JSON.parse(sessionStorage.getItem(SESSION)) || {}; } catch (_) {}
  // Lizard's sign-in page and the way back keep this window, so sessionStorage holds the
  // sign-in's verifier; a copy in localStorage covers a browser that dropped it.
  if (back && !session.studioCloudSignIn) {
    try {
      const saved = JSON.parse(localStorage.getItem(RESCUE));
      if (saved && Date.now() - saved.at < 15 * 60 * 1000) session.studioCloudSignIn = saved.flow;
    } catch (_) {}
  }
  const saveSession = () => { try { sessionStorage.setItem(SESSION, JSON.stringify(session)); } catch (_) {} };

  // ---- the native side, as the Mac app gives it -------------------------------------------
  let pendingSignIn = null; // the sign-in URL, opened once cloud.js has saved its flow
  function openSignIn() {
    if (!pendingSignIn) return;
    const url = pendingSignIn;
    pendingSignIn = null;
    try { localStorage.setItem(RESCUE, JSON.stringify({ at: Date.now(), flow: session.studioCloudSignIn })); } catch (_) {}
    location.assign(url);
  }
  const ops = {
    async storageSet({ area, values, removed }) {
      if (area === "session") {
        for (const k of removed || []) delete session[k];
        for (const [k, v] of Object.entries(values || {})) if (v === null) delete session[k]; else session[k] = v;
        saveSession();
        if (pendingSignIn && session.studioCloudSignIn) openSignIn();
        return true;
      }
      await writeLocal(values || {}, removed || []);
      return true;
    },
    async openURL({ url }) {
      const u = new URL(url);
      if (u.origin === "https://lizard.build" && u.pathname === "/oauth/authorize" && u.searchParams.get("redirect_uri") === REDIRECT) {
        // cloud.js saves the flow right after this "tab" opens: leave once it is saved.
        pendingSignIn = url;
        setTimeout(openSignIn, 1500);
        return true;
      }
      if (!["https:", "http:", "mailto:"].includes(u.protocol)) throw new Error("Not a link");
      window.open(url, "_blank", "noopener");
      return true;
    },
    chromeTabs: async () => [],
    browserOp: async () => ({ ok: false, error: "Lizard Bot is open on a phone: there is no Mac or Chrome to reach from here." }),
    macApproved: async () => true,
    setupScript: async ({ sandbox, api }) => globalThis.__botSetupScript(sandbox, api),
    async activity({ unread }) {
      try {
        if (unread > 0) await navigator.setAppBadge?.(unread);
        else await navigator.clearAppBadge?.();
      } catch (_) {}
      return true;
    },
    cloudState: async () => true,
    async turnDone({ id, title }) {
      // The host pushes when this phone subscribed; this covers a page that still runs unseen.
      if (!document.hidden || push.endpoint || Notification?.permission !== "granted") return true;
      const reg = await navigator.serviceWorker?.getRegistration();
      await reg?.showNotification("Lizard Bot – Claude", { body: title || "The reply is in.", tag: id, data: { chat: id }, icon: "/pwa/icons/icon-192.png" });
      return true;
    },
    testShot: async () => true,
    testDone: async () => true,
  };
  window.__botVersion = "web";
  window.__botOS = /Android/i.test(navigator.userAgent) ? "android" : /iPhone|iPad|iPod/i.test(navigator.userAgent) ? "ios" : "web";
  window.__botRedirectURL = REDIRECT;
  window.__botNative = {
    storage: { local, session },
    call(op, payload) {
      const fn = ops[op];
      return fn ? fn(payload || {}) : Promise.reject(new Error("Unknown op " + op));
    },
  };

  // ---- the host's socket: on screen or not, and Web Push ------------------------------------
  const push = { key: null, endpoint: null, subscribed: false, listeners: new Set() };
  let bridge = null;
  const sendBridge = (msg) => { try { if (bridge?.readyState === 1) bridge.send(JSON.stringify(msg)); } catch (_) {} };
  const RealWebSocket = window.WebSocket;
  window.WebSocket = class extends RealWebSocket {
    constructor(url, protocols) {
      super(url, protocols);
      if (!/\/bot\?/.test(String(url))) return;
      bridge = this;
      this.addEventListener("open", () => {
        sendBridge({ type: "clientState", hidden: document.hidden });
        sendBridge({ type: "pushConfig", endpoint: push.endpoint || "" });
      });
      this.addEventListener("message", (e) => {
        let m;
        try { m = JSON.parse(e.data); } catch (_) { return; }
        if (m?.type === "pushConfig") {
          push.key = m.key || null;
          push.subscribed = !!m.subscribed;
          // Allowed before, from this phone: the host may be new (another sandbox, a new volume).
          if (push.endpoint && !m.subscribed) resubscribe();
          changed();
        } else if (m?.type === "pushSubscribed") {
          push.subscribed = !!m.ok;
          changed();
        }
      });
    }
  };
  const changed = () => { for (const fn of push.listeners) { try { fn(push); } catch (_) {} } };
  document.addEventListener("visibilitychange", () => sendBridge({ type: "clientState", hidden: document.hidden }));
  window.addEventListener("pagehide", () => sendBridge({ type: "clientState", hidden: true }));

  const b64 = (text) => {
    const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  };
  const sameKey = (a, b) => a && b && a.byteLength === b.byteLength && new Uint8Array(a).every((x, i) => x === b[i]);
  async function registration() {
    if (!("serviceWorker" in navigator)) return null;
    return navigator.serviceWorker.getRegistration("/");
  }
  async function currentSubscription() {
    const reg = await registration();
    return reg?.pushManager ? reg.pushManager.getSubscription() : null;
  }
  async function resubscribe() {
    const sub = await currentSubscription().catch(() => null);
    if (!sub || !push.key) return;
    if (!sameKey(sub.options?.applicationServerKey, b64(push.key))) return; // another host's key: needs the user's tap
    sendBridge({ type: "pushSubscribe", subscription: sub.toJSON() });
  }
  window.__botPush = {
    state: push,
    supported: () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window,
    onChange: (fn) => { push.listeners.add(fn); return () => push.listeners.delete(fn); },
    // From a tap: the browser asks for notifications, then this phone subscribes with the host's key.
    async enable() {
      if (!window.__botPush.supported()) throw new Error("Add Lizard Bot to the Home Screen first: notifications work only there.");
      if (!push.key) throw new Error("Connect to your sandbox first.");
      const permission = await Notification.requestPermission();
      if (permission !== "granted") throw new Error("Notifications are off for Lizard Bot. Turn them on in Settings → Notifications.");
      const reg = await registration() || await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      let sub = await reg.pushManager.getSubscription();
      if (sub && !sameKey(sub.options?.applicationServerKey, b64(push.key))) { await sub.unsubscribe(); sub = null; }
      sub = sub || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(push.key) });
      push.endpoint = sub.endpoint;
      sendBridge({ type: "pushSubscribe", subscription: sub.toJSON() });
    },
    async disable() {
      const sub = await currentSubscription();
      if (sub) { sendBridge({ type: "pushUnsubscribe", endpoint: sub.endpoint }); await sub.unsubscribe().catch(() => {}); }
      push.endpoint = null;
      push.subscribed = false;
      changed();
    },
  };
  try { push.endpoint = (await currentSubscription())?.endpoint || null; } catch (_) {}

  // ---- the sandbox the Mac app made ---------------------------------------------------------
  // Lizard Studio's cloud.js finds the workspace and project by name but not their sandbox, and a
  // second sandbox can't take the volume the first one holds. Before it makes one, this looks
  // for a sandbox in any "Lizard Bot" project of the account (running first, then the newest)
  // and starts the page again with it.
  // Not "crashed": cloud.js gives up on a sandbox that will not resume, and must not get it back.
  const ALIVE = ["running", "resuming", "pausing", "paused"];
  async function findSandbox(call) {
    const list = (v, k) => (Array.isArray(v) ? v : v?.[k] || []);
    const workspaces = list(await call("GET", "/api/workspaces"), "workspaces").filter((w) => w.name === "Lizard Bot");
    const projects = list(await call("GET", "/api/projects"), "projects")
      .filter((p) => p.name === "Lizard Bot" && workspaces.some((w) => w.id === (p.workspaceId || p.workspace_id)));
    const found = [];
    for (const p of projects) {
      const boxes = list(await call("GET", `/api/projects/${p.id}/sandboxes`).catch(() => []), "sandboxes");
      for (const sb of boxes) if (ALIVE.includes(sb.status)) found.push({ sb, p, w: workspaces.find((w) => w.id === (p.workspaceId || p.workspace_id)) });
    }
    found.sort((a, b) => (b.sb.status === "running") - (a.sb.status === "running") || String(b.sb.createdAt).localeCompare(String(a.sb.createdAt)));
    return found[0] || null;
  }
  async function adopt(pick) {
    const state = (await new Promise((r) => chrome.storage.local.get("studioCloud", r)))?.studioCloud || {};
    await new Promise((r) => chrome.storage.local.set({ studioCloud: { ...state, mode: "cloud",
      workspaceId: pick.w?.id, workspaceSlug: pick.w?.slug, projectId: pick.p.id, projectSlug: pick.p.slug,
      sandboxId: pick.sb.id, size: pick.sb.size || state.size || "medium", bridgeKey: undefined, host: undefined, error: undefined } }, r));
    // storage.set writes on; give IndexedDB its moment before the page starts again.
    await writeLocal({}, []);
    location.replace(PAGE);
  }
  const bearer = (token) => (method, path) => fetch("https://lizard.build" + path, { method, headers: { Authorization: `Bearer ${token}` } })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${path} answered ${r.status}`))));

  // ---- Studio's scripts, in the order panel.html of the Mac app has them --------------------
  const load = (src) => new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.async = false;
    s.onload = resolve;
    s.onerror = () => reject(new Error("Could not load " + src));
    document.body.appendChild(s);
  });
  for (const src of ["/bot/shim.js", "/bot/config.js", "/pwa/config.js", "../cloud.js", "../prefs-sync.js", "../session-runtime.js", "/bot/worker.js", "/pwa/phone.js", "/pwa/search.js", "startup.js"]) {
    await load(src);
  }

  const cloud = globalThis.__STUDIO_CLOUD__;
  const image = cloud.image;
  cloud.image = async (api) => {
    const pick = await findSandbox(api).catch(() => null);
    if (pick) { await adopt(pick); return new Promise(() => {}); }
    return image(api);
  };

  // Back from Lizard's sign-in: hand the address to cloud.js as its sign-in tab's, wait for the
  // sign-in to land, take the Mac app's sandbox if there is one, and start again signed in.
  if (back && session.studioCloudSignIn) {
    const flow = session.studioCloudSignIn;
    const auth = new Promise((resolve) => {
      const seen = (changes, area) => {
        if (area === "local" && changes.studioCloudAuth?.newValue?.accessToken) { chrome.storage.onChanged.removeListener(seen); resolve(changes.studioCloudAuth.newValue); }
      };
      chrome.storage.onChanged.addListener(seen);
    });
    window.__bot.tabUpdated(flow.tabId, back);
    const signed = await Promise.race([auth, new Promise((r) => setTimeout(r, 30000))]);
    try { localStorage.removeItem(RESCUE); } catch (_) {}
    if (signed) {
      const state = (await new Promise((r) => chrome.storage.local.get("studioCloud", r)))?.studioCloud || {};
      const pick = state.sandboxId ? null : await findSandbox(bearer(signed.accessToken)).catch(() => null);
      if (pick) await adopt(pick);
      else { await writeLocal({}, []); location.replace(PAGE); }
    }
  }

  if (openChat) window.__botPhone?.openChat(openChat);
  navigator.serviceWorker?.addEventListener("message", (e) => { if (e.data?.type === "openChat") window.__botPhone?.openChat(e.data.chat); });

  // ---- the service worker: the app's files offline, and the pushes --------------------------
  if ("serviceWorker" in navigator && location.protocol === "https:") {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((e) => console.warn("[Lizard Bot] service worker", e));
    // iOS keeps a Home Screen app's page alive for hours: each time it comes back on screen it
    // asks for a newer build. A new build that took over starts at once unless the user is in
    // the middle of something (a field in use, text in the composer), else when the app next
    // leaves the screen.
    let fresh = !navigator.serviceWorker.controller;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) navigator.serviceWorker.getRegistration("/").then((r) => r?.update()).catch(() => {});
    });
    const busy = () => {
      const a = document.activeElement;
      return !!(a && /^(INPUT|TEXTAREA)$/.test(a.tagName)) || !!document.getElementById("composer-input")?.value.trim();
    };
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (fresh) { fresh = false; return; }
      // Never under the user's eyes: the new build loads when the app goes to the background.
      if (document.hidden) { location.reload(); return; }
      document.addEventListener("visibilitychange", () => { if (document.hidden) location.reload(); });
    });
  }
})().catch((e) => {
  console.error("[Lizard Bot]", e);
  const msg = document.getElementById("panel-startup-message");
  if (msg) msg.textContent = "Lizard Bot could not start: " + (e?.message || e);
  const retry = document.getElementById("panel-startup-retry");
  if (retry) { retry.hidden = false; retry.onclick = () => location.reload(); }
});

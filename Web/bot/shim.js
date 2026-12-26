"use strict";
// The chrome.* APIs Lizard Studio's panel and worker scripts use, for Lizard Crew's web view.
//
// Lizard Crew shows Lizard Studio's own panel (src/panel, synced from lizard-build/lizard-studio)
// and runs its worker scripts (cloud.js, session-runtime.js, prefs-sync.js) in the same page.
// What an extension gets from Chrome comes from here: ports and messages between panel and
// worker stay in the page; storage, opening links, the Lizard sign-in redirect and the browser
// and Mac tools go to the app through window.__botNative (see Sources/LizardBot/Web).
//
// window.__botNative: { call(op, payload) -> Promise, storage: { local, session } } is set by
// Web/pwa/app.js before this file runs (over window.__botMac or window.__botIOS in an app). The app
// calls window.__bot.tabUpdated(id, url) when the Lizard sign-in comes back. The web app sets
// window.__botRedirectURL (the sign-in comes back to its own site) and window.__botOS.
(function () {
  const native = window.__botNative;
  if (!native) throw new Error("Lizard Crew: no native bridge");
  const ORIGIN = location.origin;
  const ID = "lizard-bot";
  const PANEL_URL = ORIGIN + "/src/panel/panel.html";
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const later = (fn) => setTimeout(fn, 0);

  function event() {
    const fns = [];
    return {
      addListener: (fn) => { if (!fns.includes(fn)) fns.push(fn); },
      removeListener: (fn) => { const i = fns.indexOf(fn); if (i >= 0) fns.splice(i, 1); },
      hasListener: (fn) => fns.includes(fn),
      emit: (...args) => { for (const fn of [...fns]) { try { fn(...args); } catch (e) { console.error("[Lizard Crew]", e); } } },
      fns,
    };
  }
  // Callback or Promise, as chrome.* calls take both.
  function both(promise, cb) {
    if (typeof cb === "function") { promise.then((v) => cb(v), (e) => { console.error("[Lizard Crew]", e); cb(undefined); }); return undefined; }
    return promise;
  }

  // ---- storage: local is saved by the app, session lives as long as the app runs -----------
  const onChanged = event();
  function area(name, data) {
    const pick = (keys) => {
      if (keys == null) return clone(data);
      if (typeof keys === "string") keys = [keys];
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, clone(data[k])]));
      return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in data ? clone(data[k]) : d]));
    };
    const changed = (changes) => {
      if (!Object.keys(changes).length) return;
      const saved = native.call("storageSet", { area: name, values: Object.fromEntries(Object.keys(changes).map((k) => [k, data[k] ?? null])),
        removed: Object.keys(changes).filter((k) => !(k in data)) });
      later(() => onChanged.emit(clone(changes), name));
      return saved;
    };
    return {
      get: (keys, cb) => both(Promise.resolve(pick(keys)), cb),
      set(values, cb) {
        const changes = {};
        for (const [k, v] of Object.entries(values || {})) {
          if (v === undefined) continue;
          changes[k] = { oldValue: clone(data[k]), newValue: clone(v) };
          data[k] = clone(v);
        }
        return both(Promise.resolve(changed(changes)).then(() => undefined), cb);
      },
      remove(keys, cb) {
        const changes = {};
        for (const k of typeof keys === "string" ? [keys] : keys || []) {
          if (!(k in data)) continue;
          changes[k] = { oldValue: clone(data[k]) };
          delete data[k];
        }
        return both(Promise.resolve(changed(changes)).then(() => undefined), cb);
      },
      clear(cb) { return this.remove(Object.keys(data), cb); },
      setAccessLevel: () => Promise.resolve(),
    };
  }

  // ---- runtime: ports and one-shot messages between the panel and the worker ---------------
  const onConnect = event();
  const onMessage = event();
  const sender = { id: ID, url: PANEL_URL, origin: ORIGIN };
  function makePort(name) {
    const port = { name, sender, onMessage: event(), onDisconnect: event(), other: null, closed: false };
    port.postMessage = (msg) => {
      if (port.closed) throw new Error("Attempting to use a disconnected port object");
      const peer = port.other;
      const copy = clone(msg);
      later(() => { if (peer && !peer.closed) peer.onMessage.emit(copy, peer); });
    };
    port.disconnect = () => {
      if (port.closed) return;
      port.closed = true;
      const peer = port.other;
      later(() => { if (peer && !peer.closed) { peer.closed = true; peer.onDisconnect.emit(peer); } });
    };
    return port;
  }
  function connect(info) {
    const name = typeof info === "string" ? info : info?.name || "";
    const mine = makePort(name), theirs = makePort(name);
    mine.other = theirs; theirs.other = mine;
    later(() => onConnect.emit(theirs));
    return mine;
  }
  // No Studio host on this Mac: Lizard Crew's chats all run in the cloud. cloud.js reads a port
  // that drops before it ever answered as "no helper here" and goes cloud only.
  function connectNative() {
    const port = makePort("native");
    port.postMessage = () => {};
    later(() => { port.closed = true; chrome.runtime.lastError = { message: "Specified native messaging host not found." };
      try { port.onDisconnect.emit(port); } finally { chrome.runtime.lastError = undefined; } });
    return port;
  }
  function sendMessage(msg, cb) {
    const copy = clone(msg);
    const done = new Promise((resolve) => {
      let answered = false, kept = false;
      const respond = (v) => { if (!answered) { answered = true; resolve(clone(v)); } };
      for (const fn of [...onMessage.fns]) {
        try { if (fn(copy, sender, respond) === true) kept = true; } catch (e) { console.error("[Lizard Crew]", e); }
      }
      if (!kept) later(() => respond(undefined));
    });
    return both(done, cb);
  }

  // ---- tabs: links open in the default browser; the sign-in tab comes back through the app -
  let nextTab = 1000;
  const onUpdated = event(), onRemoved = event(), onActivated = event();
  const tabs = {
    create(props, cb) {
      const id = ++nextTab;
      const p = native.call("openURL", { url: props?.url || "", tabId: id }).then(() => ({ id, windowId: 1, url: props?.url, active: true }));
      return both(p, cb);
    },
    remove: (ids, cb) => both(Promise.resolve(), cb),
    update: (id, props, cb) => both(Promise.resolve({ id, windowId: 1 }), cb),
    get: (id, cb) => both(Promise.resolve({ id, windowId: 1 }), cb),
    getCurrent: (cb) => both(Promise.resolve(undefined), cb),
    // Chrome's tabs as context for a first prompt: the app lists them through AppleScript.
    query: (q, cb) => both(native.call("chromeTabs", q || {}).then((list) => list || []).catch(() => []), cb),
    sendMessage: () => {},
    captureVisibleTab: (w, o, cb) => both(Promise.resolve(undefined), typeof o === "function" ? o : cb),
    onUpdated, onRemoved, onActivated,
  };

  // A page from the app's own URL scheme may not count as a secure context, and then WebKit has
  // no crypto.subtle (cloud.js hashes its sign-in verifier with it) or crypto.randomUUID.
  if (!crypto.randomUUID) {
    crypto.randomUUID = () => {
      const b = crypto.getRandomValues(new Uint8Array(16));
      b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
      const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    };
  }
  if (!crypto.subtle) {
    const K = new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
    const sha256 = (input) => {
      const data = new Uint8Array(input instanceof ArrayBuffer ? input : input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength));
      const len = data.length, total = ((len + 9 + 63) >> 6) << 6;
      const m = new Uint8Array(total); m.set(data); m[len] = 0x80;
      const v = new DataView(m.buffer); v.setUint32(total - 4, len * 8); v.setUint32(total - 8, Math.floor(len / 0x20000000));
      const H = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
      const W = new Uint32Array(64), r = (x, n) => (x >>> n) | (x << (32 - n));
      for (let o = 0; o < total; o += 64) {
        for (let i = 0; i < 16; i++) W[i] = v.getUint32(o + i * 4);
        for (let i = 16; i < 64; i++) W[i] = (r(W[i-15], 7) ^ r(W[i-15], 18) ^ (W[i-15] >>> 3)) + W[i-16] + (r(W[i-2], 17) ^ r(W[i-2], 19) ^ (W[i-2] >>> 10)) + W[i-7];
        let [a, b, c, d, e, f, g, h] = H;
        for (let i = 0; i < 64; i++) {
          const t1 = (h + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) >>> 0;
          const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
          h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
      }
      const out = new DataView(new ArrayBuffer(32));
      H.forEach((x, i) => out.setUint32(i * 4, x));
      return out.buffer;
    };
    Object.defineProperty(crypto, "subtle", { value: { digest: async (alg, data) => {
      if (String(alg?.name || alg).toUpperCase() !== "SHA-256") throw new Error("Only SHA-256 here");
      return sha256(data);
    } } });
  }

  const oauthPort = Number(window.__botOAuthPort) || 47789;
  window.chrome = {
    runtime: {
      id: ID,
      lastError: undefined,
      getURL: (p) => ORIGIN + "/" + String(p || "").replace(/^\//, ""),
      getManifest: () => ({ version: String(window.__botVersion || "0.0.0"), name: "Lizard Crew" }),
      getPlatformInfo: (cb) => both(Promise.resolve({ os: window.__botOS || "mac", arch: "arm" }), cb),
      connect, connectNative, sendMessage,
      sendNativeMessage: (h, m, cb) => both(Promise.reject(new Error("No native host")), cb),
      onConnect, onMessage, onInstalled: event(), onStartup: event(),
      getContexts: () => Promise.resolve([]),
    },
    storage: {
      local: area("local", native.storage?.local || {}),
      session: area("session", native.storage?.session || {}),
      onChanged,
    },
    tabs,
    windows: {
      WINDOW_ID_CURRENT: -2,
      getCurrent: (q, cb) => both(Promise.resolve({ id: 1, type: "normal", focused: true }), typeof q === "function" ? q : cb),
      get: (id, q, cb) => both(Promise.resolve({ id, type: "normal", focused: true }), typeof q === "function" ? q : cb),
      update: (id, p, cb) => both(Promise.resolve({ id }), cb),
      onFocusChanged: event(),
    },
    identity: { getRedirectURL: () => window.__botRedirectURL || `http://127.0.0.1:${oauthPort}/callback` },
    sidePanel: { open: () => Promise.resolve(), close: () => Promise.resolve(), setPanelBehavior: () => Promise.resolve(), setOptions: () => Promise.resolve() },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {}, onClicked: event() },
    commands: { onCommand: event() },
  };

  window.__bot = {
    // The Lizard sign-in reached its redirect (the app's loopback listener) or was given up.
    tabUpdated(tabId, url) { onUpdated.emit(tabId, { url, status: "complete" }, { id: tabId, url }); },
    tabRemoved(tabId) { onRemoved.emit(tabId, { windowId: 1, isWindowClosing: false }); },
  };
})();

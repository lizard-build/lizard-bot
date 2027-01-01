"use strict";
// Lizard Crew on a phone: Lizard Studio's panel as a web app on the Home Screen.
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
//
// The Mac app shows this same site in its window (Sources/LizardBot/Web/WebPanel.swift) and gives
// this page window.__botMac, on this site's address only: storage (a file and the Keychain), the
// sign-in through the default browser, the Mac and Chrome tools (each asked, logged, pausable),
// notifications and the Dock badge. Then the page keeps the computer layout and leaves the
// phone's parts (push, the service worker) out.
//
// The iPhone app (ios/) shows this site too and gives it window.__botIOS: the same storage and
// sign-in calls, and Apple's notifications in place of Web Push. It keeps the phone's layout.
// What the app itself can do ships through TestFlight; everything on screen comes from here.
(async function () {
  // Why the panel did not start: Studio's startup screen says only "Couldn't open chats" and puts
  // the reason in the console, which nobody sees. Keep the last errors (localStorage
  // lizardBot.errors) and show the reason under the message, small, so a screenshot carries it.
  const ERRORS = "lizardBot.errors";
  const keepError = (e) => {
    try {
      const list = JSON.parse(localStorage.getItem(ERRORS) || "[]");
      list.push({ at: new Date().toISOString(), ...e });
      localStorage.setItem(ERRORS, JSON.stringify(list.slice(-10)));
    } catch (_) {}
  };
  addEventListener("error", (e) => keepError({ kind: "error", message: String(e.message || ""), where: e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : "",
    stack: String(e.error?.stack || "").slice(0, 2000) }));
  addEventListener("unhandledrejection", (e) => keepError({ kind: "rejection", message: String(e.reason?.message || e.reason || ""), stack: String(e.reason?.stack || "").slice(0, 2000) }));
  const warn = console.warn.bind(console);
  console.warn = (...args) => {
    const line = args.map(String).join(" ");
    if (line.startsWith("[Lizard Studio] Panel startup failed")) {
      keepError({ kind: "startup", message: line.slice(0, 600) });
      const message = document.getElementById("panel-startup-message");
      if (message && !document.getElementById("panel-startup-why")) {
        const why = document.createElement("span");
        why.id = "panel-startup-why";
        why.style.cssText = "display:block;max-width:560px;margin-top:8px;font-size:12px;color:#7b8494;text-align:center;overflow-wrap:anywhere";
        why.textContent = line.replace("[Lizard Studio] Panel startup failed", "Failed");
        message.after(why);
      }
    }
    warn(...args);
  };
  const mac = window.__botMac || null, ios = mac ? null : window.__botIOS || null;
  const app = mac || ios; // an app around the page: its storage, its sign-in, no service worker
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
  const desk = mac ? true : wide();
  document.body.classList.toggle("lizard-desk", desk);
  document.body.classList.toggle("lizard-phone", !desk);
  if (desk) try { document.body.classList.toggle("desk-collapsed", !!localStorage.getItem("lizardBot.deskCollapsed")); } catch (_) {}
  // ---- the sections -----------------------------------------------------------------------------
  // Bots, Chats, Kanban and Files: buttons on the page's left (#rail in panel.html), on a phone a
  // menu under the chat list's name. The body says which one the user is in, so the first frame
  // is already in it; sections.inc.js takes the buttons over once the panel is up. A bot's chats are
  // the host's chats whose ids start with "bot-" (docs/bots.md): only Bots shows them.
  const SECTION = "lizardBot.section", PAGES = { kanban: "Kanban", files: "Files" };
  const rail = document.getElementById("rail"), side = document.getElementById("first-side");
  window.__botIsBot = (id) => /^bot-[a-z0-9]{8}(-|$)/.test(String(id));
  window.__botSetSection = (name) => {
    const at = document.body.dataset;
    at.section = name;
    if (PAGES[name]) at.page = name;
    else { at.list = name; delete at.page; }
    for (const button of rail.querySelectorAll("[data-go]")) {
      if (button.dataset.go === name) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
    }
    const page = document.querySelector("#first-page header span");
    if (page) page.textContent = PAGES[name] || "";
    try { localStorage.setItem(SECTION, name); } catch (_) {}
  };
  // On a phone the list's name is the button that opens them, in the first frame and in the panel.
  const sectionsMenu = (open) => {
    document.body.classList.toggle("sections-open", open);
    for (const button of document.querySelectorAll(".sections-btn")) button.setAttribute("aria-expanded", String(open));
  };
  window.__botSectionsMenu = sectionsMenu;
  window.__botSectionsHead = (title) => {
    if (!title || title.querySelector(".in-bots")) return;
    title.innerHTML = '<span class="in-chats">Chats</span><span class="in-bots">Bots</span>';
    if (desk) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sections-btn";
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-controls", "rail");
    button.append(...title.childNodes);
    button.insertAdjacentHTML("beforeend", '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg><i></i>');
    title.replaceChildren(button);
  };
  if (!desk) {
    side.append(rail);
    const name = document.querySelector("#first-head strong");
    name.replaceChildren();
    window.__botSectionsHead(name);
    document.addEventListener("click", ({ target }) => {
      const open = document.body.classList.contains("sections-open");
      if (target.closest?.(".sections-btn")) sectionsMenu(!open);
      // Settings pressed before the panel is up waits in the open menu (desk-lists.js closes it).
      else if (open && !target.closest?.("#rail [aria-busy]")) sectionsMenu(false);
    });
    addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !document.body.classList.contains("sections-open")) return;
      e.preventDefault();
      e.stopPropagation();
      sectionsMenu(false);
      [...document.querySelectorAll(".sections-btn")].find((b) => b.getClientRects().length)?.focus();
    }, true);
  }
  // A notification's chat says the section; else it is the last one here.
  let section = "chats";
  try { section = localStorage.getItem(SECTION) || section; } catch (_) {}
  if (openChat) section = window.__botIsBot(openChat) ? "bots" : "chats";
  window.__botSetSection(["bots", "chats", "kanban", "files"].includes(section) ? section : "chats");
  if (desk) history.replaceState(null, "", PAGE + "?mode=tab&sourceWindowId=1");
  else if (new URLSearchParams(location.search).has("mode")) history.replaceState(null, "", PAGE);
  // The panel auto-focuses its empty composer on startup. That alone must
  // not keep a desktop browser in the phone layout after a resize.
  const busy = (resize = false) => !!(globalThis.__botRunning || document.getElementById("composer-input")?.value || globalThis.__botDictation?.state
    || globalThis.__botView?.take?.()?.edits.size
    || (!resize && document.activeElement?.id === "composer-input")
    || document.querySelector("input:focus,textarea:focus:not(#composer-input),[contenteditable=true]:focus,.perm-card,.login-card,#attach-thumbs:not(:empty),#context-chips:not(:empty),.bot-pending-file"));
  window.__botBusy = busy;
  let resized = 0;
  addEventListener("resize", () => {
    clearTimeout(resized);
    resized = setTimeout(() => { if (!mac && wide() !== desk && !busy(true)) location.reload(); }, 500);
  });

  // ---- storage ------------------------------------------------------------------------------
  const STORE = "local";
  let db = null;
  if (!app) try {
    db = await new Promise((resolve, reject) => {
      const r = indexedDB.open("lizard-bot", 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  } catch (e) { console.warn("[Lizard Crew] No IndexedDB, keeping storage in localStorage", e); }
  const readLocal = () => new Promise((resolve, reject) => {
    if (!db) { try { resolve(JSON.parse(localStorage.getItem("lizardBot.local")) || {}); } catch (_) { resolve({}); } return; }
    const tx = db.transaction(STORE);
    const store = tx.objectStore(STORE);
    const keys = store.getAllKeys(), values = store.getAll();
    tx.oncomplete = () => resolve(Object.fromEntries(keys.result.map((key, i) => [key, values.result[i]])));
    tx.onabort = () => reject(tx.error);
  });
  const local = app ? app.storage.local : await readLocal();
  // Web/test/pwa.mjs starts the page signed in, as mock.mjs does for the Mac app's tests.
  if (!app && window.__botTestSeed && !Object.keys(local).length) {
    Object.assign(local, JSON.parse(JSON.stringify(window.__botTestSeed)));
    if (db) await new Promise((r) => { const tx = db.transaction(STORE, "readwrite"); for (const [k, v] of Object.entries(local)) tx.objectStore(STORE).put(v, k); tx.oncomplete = r; tx.onerror = r; });
  }
  // The first run (first-run/real.js) covers the page while nobody is signed in or a step of the
  // set-up is left. It draws once the scripts are here: until then the page is only dark, not a list
  // of chats that are not there.
  window.__botSignedInBack = !!back;
  document.body.classList.toggle("fr-open", !!back || !local.studioCloudAuth?.accessToken || !local.studioCloud?.size || !!local.lizardBotWelcome?.stage);
  // Show recent conversations as soon as local storage is open. Use the
  // same scope and text-only renderer before and after the panel mounts.
  const LAST_VIEW = "lizardBotLastView";
  function viewScope() {
    const st = local.studioCloud, auth = local.studioCloudAuth;
    // An access token lasts an hour. With a refresh token the account is still signed in, and its
    // chats show while cloud.js renews it; a refused renewal signs out, which wipes them.
    if (!auth?.accessToken || (auth.expiresAt && auth.expiresAt <= Date.now() && !auth.refreshToken) ||
        !st?.user?.id || !st.workspaceId || !st.projectId || st.mode !== "cloud") return null;
    return JSON.stringify([st.user.id, st.workspaceId, st.projectId]);
  }
  // Incognito chats (incognito.inc.js): what the page knows of them before the panel is up, and what
  // it tells the host with each connection. Those that ended here stay in `over` until the host has
  // confirmed it: End may be tapped without a connection.
  const HAT = '<svg class="bot-hat-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 18a2 2 0 0 0-4 0"/><path d="m19 11-2.11-6.657a2 2 0 0 0-2.752-1.148l-1.276.61A2 2 0 0 1 12 4H8.5a2 2 0 0 0-1.925 1.456L5 11"/><path d="M2 11h20"/><circle cx="17" cy="18" r="3"/><circle cx="7" cy="18" r="3"/></svg>';
  window.__botIncognito = (() => {
    const OVER = "lizardBot.incognitoOver", RULE = "lizardBot.incognitoRule";
    const read = (key) => { try { return localStorage.getItem(key); } catch (_) { return null; } };
    const write = (key, value) => { try { localStorage.setItem(key, value); } catch (_) {} };
    let over = [];
    try { over = JSON.parse(read(OVER)) || []; } catch (_) {}
    const set = (ids) => { over = ids.slice(-50); write(OVER, JSON.stringify(over)); };
    const gone = (id) => { if (over.includes(id)) set(over.filter((x) => x !== id)); };
    return {
      HAT, gone, keep: gone,
      end(id) { if (!over.includes(id)) set([...over, id]); },
      // What ends a new one: the user's last choice.
      rule(next) { if (next) write(RULE, next); const rule = next || read(RULE); return ["hour", "end"].includes(rule) ? rule : "leave"; },
      // The saved tabs that open again: not one that ended, nor an empty one that was not on screen.
      keeps: (t, activeId) => !t?.incognito || !t.incognito.over && !over.includes(t.id) && !!(t.incognito.used || t.sessionId || t.id === activeId),
      attach() {
        const tabs = window.__botIncognitoTabs?.() || local.rkChatV2?.tabs || [];
        return { incognito: tabs.filter((t) => t?.incognito && !over.includes(t.id) && (t.incognito.used || t.sessionId)).map((t) => t.id), incognitoOver: over };
      },
    };
  })();
  function viewKey(chat) {
    const scope = viewScope();
    return scope && chat?.where === "cloud" && chat.sessionId && !chat.incognito
      ? JSON.stringify([scope, chat.harness, chat.sessionId]) : null;
  }
  // A saved message keeps the panel's own rendering of it (last-view.inc.js), so the view shows
  // formatted at once, before the panel and its Markdown renderer load. Only formatting comes
  // back: these tags and their classes. A template parses without running or loading anything;
  // buttons, icons and pictures go, and other tags (links too) give up their text.
  const VIEW_HTML_MAX = 24000;
  const VIEW_TAGS = new Set("P H1 H2 H3 H4 H5 H6 UL OL LI STRONG B EM I DEL S CODE PRE BLOCKQUOTE HR BR TABLE THEAD TBODY TR TH TD SPAN DIV".split(" "));
  const VIEW_DROP = new Set("BUTTON SVG SCRIPT STYLE IMG PICTURE VIDEO AUDIO IFRAME OBJECT EMBED INPUT TEXTAREA SELECT NOSCRIPT TEMPLATE LINK META FORM".split(" "));
  function cleanView(html) {
    const t = document.createElement("template");
    t.innerHTML = html;
    (function walk(parent) {
      for (const node of [...parent.childNodes]) {
        if (node.nodeType === Node.TEXT_NODE) continue;
        const tag = node.nodeName.toUpperCase();
        if (node.nodeType !== Node.ELEMENT_NODE || VIEW_DROP.has(tag)) { node.remove(); continue; }
        walk(node);
        if (!VIEW_TAGS.has(tag)) { node.replaceWith(...node.childNodes); continue; }
        for (const { name } of [...node.attributes]) if (name !== "class") node.removeAttribute(name);
      }
    })(t.content);
    return t.content;
  }
  function recentViews() {
    const latest = local[LAST_VIEW], scope = viewScope();
    if (!scope || latest?.scope !== scope) return [];
    const { recent, ...first } = latest;
    return [first, ...(Array.isArray(recent) ? recent.slice(0, 7) : [])].filter(saved =>
      saved?.key && saved.scope === scope && saved.at > Date.now() - 86400000 &&
      Array.isArray(saved.items) && saved.items.length && saved.items.length <= 10 &&
      saved.items.every(m => typeof m?.text === "string" && m.text.length <= 8000 &&
        (m.html === undefined || typeof m.html === "string" && m.html.length <= VIEW_HTML_MAX)));
  }
  function savedFor(chat) {
    const key = viewKey(chat);
    return key && recentViews().find(saved => saved.key === key);
  }
  // The newest page of the chats at the top of the list, and of those the list was scrolled to, as
  // the host sent it (its events, never HTML), so a chat opens with its real words before any answer
  // (kept-pages.inc.js). A database of its own, in the Mac app too: its storage bridge writes one
  // whole file per change. Pages stay in memory as text, so a click never waits for the disk.
  const PAGES_MAX = 120, PAGES_BYTES = 16e6, PAGE_MAX_BYTES = 1e6;
  // The pages before the newest one, once they were read here (older-pages.inc.js says what is
  // kept): their text stays on the disk, and only what each page is stays in memory:
  // { id, key, scope, sessionId, cursor, next, mid, size, used }. The least recently read go first.
  const OLDER_BYTES = 120e6, OLDER_PAGE_BYTES = 2e6;
  const olderPages = (() => {
    const known = new Map(); // id -> the above
    let db = null, wipes = 0, bytes = 0;
    const idOf = (key, cursor, next) => [key, JSON.stringify(cursor), next].join("\n");
    const write = (fn) => { try { if (db) { const t = db.transaction(["about", "text"], "readwrite"); fn(t.objectStore("about"), t.objectStore("text")); } } catch (_) {} };
    function forget(gone) {
      for (const p of gone) if (known.delete(p.id)) bytes -= p.size;
      if (gone.length) write((about, text) => { for (const p of gone) { about.delete(p.id); text.delete(p.id); } });
    }
    const read = (id) => new Promise((done) => {
      try {
        const r = db.transaction("text").objectStore("text").get(id);
        r.onsuccess = () => done(r.result);
        r.onerror = () => done(null);
      } catch (_) { done(null); }
    });
    const ready = new Promise((resolve) => {
      const r = indexedDB.open("lizard-bot-older", 1);
      r.onupgradeneeded = () => { r.result.createObjectStore("about", { keyPath: "id" }); r.result.createObjectStore("text"); };
      r.onerror = r.onblocked = resolve;
      r.onsuccess = () => {
        db = r.result;
        db.onversionchange = () => { db.close(); db = null; };
        const was = wipes, all = db.transaction("about").objectStore("about").getAll();
        all.onerror = resolve;
        all.onsuccess = () => {
          if (was === wipes) for (const p of all.result) if (!known.has(p.id)) { known.set(p.id, p); bytes += p.size; }
          resolve();
          window.__botPages.tidy();
        };
      };
    }).catch(() => {});
    return {
      ready,
      // The page asked for with this cursor, right above the event `next` stands for.
      async find(key, cursor, next) {
        await ready;
        const p = key && next && known.get(idOf(key, cursor, next));
        if (!p) return null;
        let page = null;
        try { page = JSON.parse(await read(p.id)); } catch (_) {}
        if (known.get(p.id) !== p) return null;
        if (!page) { forget([p]); return null; }
        if (Date.now() - p.used > 60000) { p.used = Date.now(); write((about) => about.put(p)); }
        return page;
      },
      of: (key) => key ? [...known.values()].filter((p) => p.key === key) : [],
      // mid: the page below it opens in the middle of a turn.
      put({ key, scope, sessionId, cursor, next, mid }, { events, nextCursor, continues }) {
        if (!key || !scope || scope !== viewScope() || !events.length) return;
        const text = JSON.stringify({ events, nextCursor, continues }), size = new Blob([text]).size, id = idOf(key, cursor, next);
        if (size > OLDER_PAGE_BYTES) return;
        if (known.has(id)) forget([known.get(id)]);
        const p = { id, key, scope, sessionId, cursor, next, mid: !!mid, size, used: Date.now() };
        known.set(id, p);
        bytes += size;
        write((about, texts) => { about.put(p); texts.put(text, id); });
        if (bytes <= OLDER_BYTES) return;
        // A tenth at once, so not every page that comes sorts them all.
        const gone = [];
        let left = bytes;
        for (const q of [...known.values()].sort((a, b) => a.used - b.used)) { if (left <= OLDER_BYTES * .9) break; gone.push(q); left -= q.size; }
        forget(gone);
      },
      drop: (matches) => forget([...known.values()].filter(matches)),
      wipe() { wipes++; known.clear(); bytes = 0; ready.then(() => { known.clear(); bytes = 0; write((about, text) => { about.clear(); text.clear(); }); }); },
    };
  })();
  window.__botPages = (() => {
    const pages = new Map(); // viewKey -> { key, scope, sessionId, revision, time, used, checked, size, text }
    let db = null, wipes = 0;
    const others = "BroadcastChannel" in window ? new BroadcastChannel("lizard-bot-pages") : null;
    const write = (fn) => { try { if (db) fn(db.transaction("pages", "readwrite").objectStore("pages")); } catch (_) {} };
    // Kept while the conversation is near the top of the list, or was opened here lately.
    const rank = (p) => Math.max(p.time || 0, p.used || 0);
    function save(page) {
      const gone = [];
      let bytes = 0, count = 0;
      for (const p of [...pages.values()].sort((a, b) => rank(b) - rank(a))) {
        if (++count > PAGES_MAX || (bytes += p.size) > PAGES_BYTES) { pages.delete(p.key); gone.push(p.key); }
      }
      write((store) => {
        for (const key of gone) store.delete(key);
        if (page && pages.has(page.key)) { const { checked, ...row } = page; store.put(row); }
      });
    }
    function drop(matches) {
      const gone = [...pages.values()].filter(matches).map((p) => p.key);
      for (const key of gone) pages.delete(key);
      if (gone.length) write((store) => { for (const key of gone) store.delete(key); });
      if (gone.length) others?.postMessage(gone);
    }
    // The chat went, or its account: with all the pages before its newest one.
    function dropAll(matches) {
      drop(matches);
      olderPages.drop(matches);
    }
    // Signed out: everything, whatever this page has read so far. Another account or workspace: its pages.
    function tidy() {
      const scope = viewScope();
      if (!local.studioCloudAuth?.accessToken) { wipes++; pages.clear(); olderPages.wipe(); write((store) => store.clear()); others?.postMessage("all"); }
      else if (scope) dropAll((p) => p.scope !== scope);
    }
    if (others) others.onmessage = ({ data }) => {
      if (data === "all") { wipes++; pages.clear(); olderPages.wipe(); }
      else if (Array.isArray(data)) for (const key of data) pages.delete(key);
    };
    const ready = new Promise((resolve) => {
      const r = indexedDB.open("lizard-bot-pages", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("pages", { keyPath: "key" });
      r.onerror = r.onblocked = resolve;
      r.onsuccess = () => {
        db = r.result;
        db.onversionchange = () => { db.close(); db = null; };
        const was = wipes, all = db.transaction("pages").objectStore("pages").getAll();
        all.onerror = resolve;
        all.onsuccess = () => {
          if (was === wipes) for (const p of all.result) if (typeof p.text === "string" && !pages.has(p.key)) pages.set(p.key, p);
          tidy();
          resolve();
        };
      };
    }).catch(() => {});
    return {
      ready, drop: dropAll, tidy, older: olderPages,
      info: (key) => pages.get(key),
      get(key) {
        const p = key && pages.get(key);
        if (!p) return null;
        try { return JSON.parse(p.text); } catch (_) { drop((x) => x === p); return null; }
      },
      // time: when the list said the conversation last moved, as the page was asked for.
      put(key, scope, sessionId, msg, time) {
        // The answer can land after a sign-out or another account's sign-in.
        if (!key || !scope || scope !== viewScope()) return;
        const { events, nextCursor, totalTurns, continues, revision } = msg;
        const text = JSON.stringify({ events, nextCursor, totalTurns, continues, revision });
        const size = new Blob([text]).size, old = pages.get(key);
        if (size > PAGE_MAX_BYTES || !events.length) { drop((p) => p.key === key); return; }
        const page = { key, scope, sessionId, revision, time: time || 0, used: old?.used || 0, checked: Date.now(), size, text };
        pages.set(key, page);
        save(page);
      },
      // The host said the page is still the newest, or the user opened it.
      touch(key, { time, used }) {
        const p = pages.get(key);
        if (!p) return;
        if (time !== undefined) { p.checked = Date.now(); if (!(time > p.time)) return; p.time = time; }
        if (used) p.used = Date.now();
        save(p);
      },
    };
  })();
  // A kept page as plain messages, for the first view: the panel's renderer is not there yet.
  function pageView(key) {
    const items = [];
    for (const { type, message } of (window.__botPages.get(key)?.events || []).slice().reverse()) {
      if (items.length >= 10) break;
      const content = message?.content, user = type === "user";
      if (!content || (!user && type !== "assistant")) continue;
      let text = typeof content === "string" ? content : content.filter((b) => b?.type === "text").map((b) => b.text).join("\n\n");
      if (user) text = text.replace(/<([a-z][a-z-]*)>[\s\S]*?<\/\1>\n*/g, "").replace(/\u200b{3}[\s\S]*?\u200c{3}\n*/g, "");
      text = text.replace(/^#{1,6} /gm, "").replace(/\*\*|```\w*\n?|`/g, "").trim().slice(-8000);
      if (text) items.unshift({ user, text });
    }
    return items.length ? { items, offset: null } : null;
  }
  function paintSkeleton(parent) {
    const pane = document.createElement("div");
    pane.className = "bot-skeleton";
    pane.setAttribute("aria-hidden", "true");
    pane.innerHTML = "<span></span><span><i></i><i></i><i></i></span><span></span><span><i></i><i></i><i></i><i></i></span>";
    parent.prepend(pane);
    return pane;
  }
  function paintView(parent, saved) {
    const div = (cls) => { const node = document.createElement("div"); node.className = cls; return node; };
    const pane = div("bot-saved-view");
    pane.setAttribute("aria-label", "Saved messages");
    for (const { user, text, html } of saved.items) {
      const row = div(user ? "msg msg-user" : "msg msg-assistant");
      const body = div(user ? "bubble" : "assistant-body");
      const content = div("md");
      if (html) {
        content.classList.add("bot-saved-html");
        content.append(cleanView(html));
      } else content.textContent = text;
      body.appendChild(content);
      row.appendChild(body);
      pane.appendChild(row);
    }
    parent.prepend(pane);
    pane.scrollTop = saved.offset == null ? pane.scrollHeight : Math.max(0, -saved.offset);
    // The font, the styles and the composer's height come after it: keep the last words where they
    // are, until the reader scrolls.
    if (saved.offset == null) {
      const follow = new ResizeObserver(() => { pane.scrollTop = pane.scrollHeight; });
      for (const node of [pane, ...pane.children]) follow.observe(node);
      for (const type of ["wheel", "touchmove", "pointerdown", "keydown"]) pane.addEventListener(type, () => follow.disconnect(), { once: true, passive: true });
    }
    return pane;
  }
  // Nothing in it yet, here or in another app: no conversation, no turn, no prompt waiting, no
  // message drawn, no name given, no words left unsent (a draft keeps its row, so it is never
  // out of sight). A saved tab (no page yet) has only its fields.
  // ChatGPT gives a chat the id of its conversation as the chat opens, the other agents with the
  // first prompt. Until a prompt went out (the panel and the host keep that) the id names nothing,
  // and an empty chat was listed as "New chat", one more with each press of New chat.
  const unsaid = (chat) => !chat.sessionId || chat.harness === "codex" && chat.codexHasSubmittedTurn === false &&
    !globalThis.__botChatBook?.chats?.has(chat.sessionId);
  window.__botBlankChat = (chat) => !!chat && unsaid(chat) && !chat.turnRunning && !chat.queue?.length &&
    !chat.bashHistory?.length && !chat.titleEdited && !String(chat.draft || "").trim() && !chat.messagesEl?.querySelector(".msg");
  window.__botView = { LAST_VIEW, VIEW_HTML_MAX, viewScope, viewKey, recentViews, savedFor, paintView, paintSkeleton, cleanView };
  // The chat list: newest activity first, open and past chats together (build.sh's hook in
  // chat.js). A stable sort, so chats with the same time keep the panel's order.
  // One row per Claude session: a past chat whose session is open in a tab, or listed twice (the
  // host's list of chats can add one before the open tab has saved its session), shows once.
  // An open tab still called "New chat" (another app's chat, open here before its name came)
  // takes the name of the past chat it hides.
  // A chat with nothing sent yet is not listed (as ChatGPT): it joins the list with its first
  // prompt. New chat opens the empty one there is (chat-sync.inc.js __botNewChat).
  // A past row the host says an open chat here holds (its chat list's `tab`) is that chat: the
  // host lists a new conversation before the chat that started it hears its id from claude.
  // An incognito chat stays on top while it lasts; one that has ended is gone, Undo or not.
  // A bot's chats are in Bots, not here.
  window.__botChatOrder = (rows, times = globalThis.__botChatTimes, selectedId) => {
    rows = rows.filter((r) => !r.chat?.incognito?.over && !window.__botIsBot((r.chat || r.item)?.id) &&
      !globalThis.__botHub?.holds((r.chat || r.item)?.sessionId));
    const book = globalThis.__botChatBook?.chats;
    const openChats = new Map(rows.filter((r) => r.open && r.chat?.id).map((r) => [r.chat.id, r.chat]));
    const heldHere = (sid) => {
      const holder = sid && openChats.get(book?.get(sid)?.tab);
      return !!holder && (!holder.sessionId || holder.sessionId === sid);
    };
    // Names from every past row, the hidden ones too: they name the open chat that holds them.
    const names = new Map(rows.filter((r) => !r.open && r.item?.sessionId && r.item.title).map((r) => [r.item.sessionId, r.item.title]));
    const heldBy = new Map();
    for (const [sid, e] of book || []) if (e?.tab && heldHere(sid)) heldBy.set(e.tab, sid);
    rows = rows.filter((r) => !(r.open ? window.__botBlankChat(r.chat) : heldHere(r.item?.sessionId)));
    const seen = new Set(rows.filter((r) => r.open && r.chat?.sessionId).map((r) => r.chat.sessionId));
    for (const r of rows) {
      const name = r.open && !r.chat?.titleEdited && (!r.chat?.title || r.chat.title === "New chat") &&
        names.get(r.chat?.sessionId || heldBy.get(r.chat?.id));
      // The chat itself too: the panel names an unnamed chat after the next prompt sent from here.
      if (name) { r.title = name; r.chat.title = name; }
    }
    // Two open chats on one conversation (until __botApplyChatBook makes them one): the one on
    // screen is listed.
    const openRow = new Map();
    for (const r of rows) {
      const sid = r.open && r.chat?.sessionId;
      if (sid && (!openRow.has(sid) || r.chat.id === selectedId || r.chat.messagesEl?.classList.contains("hidden") === false)) openRow.set(sid, r);
    }
    const out = rows.filter((r) => {
      if (r.open) return !r.chat?.sessionId || openRow.get(r.chat.sessionId) === r;
      const id = r.item?.sessionId;
      if (!id) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    // The host's time for the conversation (Web/bot/worker.js), the same in every app; this app's
    // own time only for a chat the host has not reported yet (a new one).
    const when = (r) => {
      const sid = r.open ? r.chat?.sessionId : r.item?.sessionId;
      return (sid && times?.get(sid)) || r.ts || 0;
    };
    const first = (r) => (r.open && r.chat?.incognito ? 1 : 0);
    return out.sort((a, b) => first(b) - first(a) || when(b) - when(a));
  };

  // What the first frame shows of the bots: the host's last list of them, kept on this device for
  // the account that owns it (Web/bot/worker.js), and the chat each section was left on.
  window.__botCachedBots = () => {
    const kept = local.lizardBotBots;
    return kept?.scope && kept.scope === viewScope() ? kept.bots || [] : [];
  };
  window.__botLastChats = () => {
    try { return JSON.parse(localStorage.getItem("lizardBot.sectionChats")) || {}; } catch (_) { return {}; }
  };
  // The faces a bot can have: the lizards in faces.js (__botFaces), in each of the nine colors.
  const FACE_COLORS = ["#10b981", "#3b82f6", "#22d3ee", "#a78bfa", "#f472b6", "#f87171", "#fb923c", "#fbbf24", "#cbd5e1"];
  // A bot nobody chose a face for (another bot made it) has one by its id.
  window.__botLook = (bot) => {
    const look = { ...bot?.look };
    let n = 0;
    for (const c of String(bot?.id || "")) n = (n * 31 + c.charCodeAt(0)) >>> 0;
    if (!look.shape) look.shape = window.__botFaces[n % window.__botFaces.length];
    else if (look.shape === "lizard") look.shape = "gecko"; // the first bots'
    if (!look.color) look.color = bot?.id ? FACE_COLORS[(n >>> 8) % 9] : bot ? FACE_COLORS[0] : "#cbd5e1";
    return look;
  };
  // The marks of bots from before the faces. Lucide's (ISC license, lucide.dev).
  window.__botMarks = {
    calendar: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/>',
    compass: '<path d="m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z"/><circle cx="12" cy="12" r="10"/>',
    news: '<path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2Zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2"/><path d="M18 14h-8"/><path d="M15 18h-5"/><path d="M10 6h8v4h-8V6Z"/>',
    eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
    code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
    pen: '<path d="M12 20h9"/><path d="M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z"/>',
    chart: '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
    mail: '<rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
    megaphone: '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
    rocket: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
    wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
    cart: '<circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/>',
    book: '<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>',
    flask: '<path d="M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2"/><path d="M6.453 15h11.094"/><path d="M8.5 2h7"/>',
    heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
    star: '<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/>',
  };
  // A bot in the column: its tile, its name, the last words and when they came.
  // `live`: a big face, which breathes and looks around.
  window.__botTile = (bot, live = false) => {
    const tile = document.createElement("span"), look = window.__botLook(bot);
    const color = /^#[0-9a-f]{6}$/i.test(look.color) ? look.color : FACE_COLORS[0], mark = window.__botMarks[look.shape];
    tile.className = "bot-tile";
    tile.setAttribute("aria-hidden", "true");
    tile.style.cssText = `color:${color};background-color:${color}2e`;
    if (/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(look.image || "")) {
      tile.classList.add("picture");
      tile.style.backgroundImage = `url(${look.image})`;
    } else if (mark) {
      tile.classList.add("mark");
      tile.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${mark}</svg>`;
    } else {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
      tile.classList.add("face");
      tile.style.backgroundColor = "";
      if (r * 0.3 + g * 0.59 + b * 0.11 > 185) tile.style.setProperty("--eye", "#1b1b1b"); // white eyes don't show on a light lizard
      tile.head = window.__botHead(tile, look.shape, { live });
    }
    return tile;
  };
  window.__botAgo = (at) => {
    const m = Math.max(0, Math.floor((Date.now() - at) / 60000));
    return !at ? "" : m < 1 ? "now" : m < 60 ? m + "m" : m < 1440 ? Math.floor(m / 60) + "h" : Math.floor(m / 1440) + "d";
  };
  window.__botRosterRow = (bot) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "bot-row";
    row.dataset.bot = bot.id;
    row.innerHTML = '<span class="bot-row-text"><span class="bot-row-name"></span><span class="bot-row-last"></span></span><span class="bot-row-side"><span></span><i></i></span>';
    row.prepend(window.__botTile(bot));
    row.querySelector(".bot-row-name").textContent = bot.name || "";
    row.querySelector(".bot-row-last").textContent = String(bot.last?.text || "").replace(/\s+/g, " ");
    row.querySelector(".bot-row-side span").textContent = window.__botAgo(bot.last?.at);
    return row;
  };

  // A chat opens as the mouse button goes down, not as it comes up about 100 ms later (Telegram's
  // web app does the same). A finger opens it on the tap: it may be about to scroll. On window, so
  // whatever closes on a press elsewhere has closed; the click that follows was this one.
  let pressed = false;
  document.addEventListener("pointerdown", () => { pressed = false; }, true);
  addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "mouse" || e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const row = e.target.closest?.(".chat-menu-item, .bot-row, #first-list button, .first-inc"), part = e.target.closest?.("button, input, a");
    if (!row || part && part !== row || row.disabled || row.classList.contains("editing")) return;
    pressed = true;
    row.click();
  });
  // The press would take the focus from the message box again.
  document.addEventListener("mousedown", (e) => { if (pressed) e.preventDefault(); }, true);
  document.addEventListener("click", (e) => {
    if (!pressed || !e.isTrusted || !e.detail) return; // a key's click has no detail
    pressed = false;
    e.stopImmediatePropagation();
    e.preventDefault();
  }, true);

  // Use the same ordering and session deduplication as the full panel. Only
  // the cloud account that owns the local preferences can open them early.
  const startup = document.getElementById("panel-startup");
  const firstScope = viewScope();
  function showFirstView() {
    const scope = firstScope, prefs = local.rkChatV2;
    if (!scope || back || openChat || (local[LAST_VIEW]?.scope && local[LAST_VIEW].scope !== scope)) return;
    const list = document.getElementById("first-list");
    const menu = document.getElementById("first-menu");
    const title = document.getElementById("first-title");
    const messages = document.getElementById("first-messages");
    const input = document.getElementById("first-draft");
    const fresh = document.getElementById("first-new");
    const compose = document.getElementById("first-compose");
    const hat = document.getElementById("first-hat");
    const newRow = {}, bots = window.__botCachedBots();
    const cloud = (items) => Array.isArray(items) ? items.filter((t) => t?.where === "cloud") : [];
    const open = cloud(prefs?.tabs);
    const tabs = open.filter((tab) => !window.__botIsBot(tab.id) && window.__botIncognito.keeps(tab, prefs.activeId)).map((tab) => ({ open: true, chat: { ...tab }, title: tab.title, ts: tab.lastActivityAt }));
    const past = cloud(prefs?.history).map((item) => ({ open: false, item, title: item.title, ts: item.ts }));
    const rows = window.__botChatOrder([...tabs, ...past], new Map(Object.entries(local.lizardBotChatTimes || {})), prefs?.activeId);
    const edits = new Map();
    let selected = null, current = null, tool = null, incognito = false;
    const picked = {};
    // Search, New bot and Settings open with the panel. Remember an early click only until this
    // user selects another section or chat.
    function chooseTool(button) {
      tool?.removeAttribute("aria-busy");
      tool = button;
      tool?.setAttribute("aria-busy", "true");
    }
    for (const button of [...startup.querySelectorAll("[data-desk-tool]"), rail.querySelector('[data-go="settings"]')]) {
      button.disabled = false;
      button.onclick = () => chooseTool(tool === button ? null : button);
    }
    function drawer(open) {
      if (desk) {
        document.body.classList.toggle("desk-collapsed", !open);
        try { localStorage.setItem("lizardBot.deskCollapsed", open ? "" : "1"); } catch (_) {}
      } else {
        startup.classList.toggle("first-menu-open", open);
        if (!open) sectionsMenu(false);
      }
      menu.setAttribute("aria-expanded", String(open));
    }
    function label(where, row) {
      where.textContent = row?.title || "New chat";
      if (row?.chat?.incognito) where.insertAdjacentHTML("afterbegin", window.__botIncognito.HAT);
    }
    function select(row, button) {
      chooseTool(null);
      current?.removeAttribute("aria-current");
      current = button;
      current?.setAttribute("aria-current", "true");
      selected = row;
      picked[row.bot ? "bots" : "chats"] = [row, button];
      incognito = false;
      label(title, row);
      input.disabled = !row.chat && row !== newRow;
      input.value = edits.get(row.chat || row) ?? row.chat?.draft ?? "";
      messages.replaceChildren();
      const chat = row.chat || row.item;
      paintMessages();
      if (!desk) drawer(false);
    }
    function paintMessages() {
      const chat = selected?.chat || selected?.item;
      const saved = savedFor(chat) || pageView(viewKey(chat));
      if (saved) {
        messages.replaceChildren();
        paintView(messages, saved);
        performance.mark("bot-saved-view");
      } else if ((viewKey(chat) || chat?.incognito && chat.sessionId) && !messages.firstChild) paintSkeleton(messages);
    }
    window.__botPages.ready.then(() => { if (window.__botView.take && messages.querySelector(".bot-skeleton")) paintMessages(); });
    // An empty chat on screen has no row (__botChatOrder), yet it stays the one on screen: else the
    // first listed chat opened in its place and its unread reply counted as read.
    const last = window.__botLastChats(), activeId = window.__botIsBot(prefs?.activeId) ? last.chats : prefs?.activeId;
    const blank = tabs.find((r) => r.chat.id === activeId && window.__botBlankChat(r.chat));
    const active = rows.find((r) => r.chat?.id && r.chat.id === activeId) || blank || rows.find((r) => r.open);
    // Same initial page as chat.js, including all open tabs.
    for (const row of rows.slice(0, tabs.length + 40)) {
      const button = document.createElement("button");
      button.type = "button";
      label(button, row);
      button.onclick = () => select(row, button);
      // On a computer an incognito chat stands above the heading, as in the panel.
      if (row.chat?.incognito) button.className = "first-inc";
      if (row.chat?.incognito && desk) list.previousElementSibling.before(button); else list.appendChild(button);
      if (row === active) row.button = button;
    }
    const botRows = bots.map((bot) => {
      const chat = open.find((t) => t.id === bot.chat);
      const row = { bot, title: bot.name, chat: { ...chat, id: bot.chat, where: "cloud", harness: bot.agent === "pi" ? "claude" : bot.agent, sessionId: chat?.sessionId || bot.sid } };
      row.button = window.__botRosterRow(bot);
      row.button.onclick = () => select(row, row.button);
      document.getElementById("first-bots").appendChild(row.button);
      return row;
    });
    // Each section opens on the chat it was left on.
    function show(name) {
      if (picked[name]) return select(...picked[name]);
      // A group is a page over the chat; its messages come with the panel.
      if (name === "bots" && /^room-/.test(last.bots || "")) return void (document.body.dataset.page = "room");
      const row = name === "bots" ? botRows.find((r) => r.bot.chat === last.bots) || botRows[0] : active;
      if (row) select(row, row.button);
      else if (name === "bots") document.body.dataset.page = "bots";
    }
    if (section === "bots" || section === "chats") show(section);
    rail.onclick = ({ target }) => {
      const name = target.closest("button")?.dataset.go;
      if (!name || name === "settings" || name === document.body.dataset.section) return;
      chooseTool(null);
      window.__botSetSection(name);
      if (PAGES[name]) { if (!desk) drawer(false); }
      else show(name);
      if (!desk && !PAGES[name]) drawer(true);
    };
    const pageMenu = document.getElementById("first-page-menu");
    pageMenu.disabled = false;
    pageMenu.onclick = () => drawer(true);
    const hide = document.getElementById("first-hide");
    hide.disabled = false;
    hide.onclick = () => drawer(false);
    fresh.disabled = compose.disabled = menu.disabled = hat.disabled = false;
    compose.onclick = fresh.onclick = () => select(newRow, fresh);
    hat.onclick = () => { select(newRow, hat); incognito = true; label(title, { title: "Incognito chat", chat: { incognito } }); };
    menu.onclick = () => drawer(!startup.classList.contains("first-menu-open"));
    document.getElementById("first-chat").onclick = (event) => {
      if (!desk && !menu.contains(event.target)) drawer(false);
    };
    document.getElementById("first-page").onclick = (event) => {
      if (!desk && !pageMenu.contains(event.target)) drawer(false);
    };
    input.oninput = () => { if (selected) edits.set(selected.chat || selected, input.value); };
    // The panel consumes the selection and changed drafts once, before
    // attaching to the host. It validates each tab again against live prefs.
    window.__botView.take = () => scope === viewScope() ? {
      selected, edits, newRow, tool, incognito, scroll: list.scrollTop, menu: startup.classList.contains("first-menu-open"),
      cursor: document.activeElement === input ? [input.selectionStart, input.selectionEnd] : null,
    } : null;
    performance.mark("bot-first-chats");
  }
  function clearFirstView() {
    delete window.__botView.take;
    const chat = document.getElementById("first-chat");
    chat.onclick = null;
    // The phone's sections live on in the panel's list (desk-lists.js).
    if (startup.contains(rail) && startup.hidden) document.querySelector(".chat-menu-panel")?.append(rail);
    if (startup.hidden) {
      startup.replaceChildren();
      return;
    }
    // An account or workspace changed before the panel was ready. Keep
    // the empty interface and any retry notice, with no private content.
    document.getElementById("first-list").replaceChildren();
    document.getElementById("first-bots").replaceChildren();
    document.getElementById("first-messages").replaceChildren();
    document.getElementById("first-title").textContent = "";
    document.getElementById("first-draft").value = "";
    for (const control of startup.querySelectorAll("textarea, button:not(#panel-startup-retry, [data-go])")) {
      control.disabled = true;
      control.onclick = control.oninput = null;
    }
  }
  showFirstView();
  const firstObserver = new MutationObserver(() => {
    if (!startup.hidden) return;
    firstObserver.disconnect();
    clearFirstView();
  });
  firstObserver.observe(startup, { attributes: true, attributeFilter: ["hidden"] });
  let localMirror = db ? null : local;
  function writeLocal(values, removed) {
    // The app answers a write after the ones before it: all are saved when the page starts again.
    if (app) return app.call("storageSet", { area: "local", values, removed });
    if (!db) {
      for (const k of removed) delete localMirror[k];
      for (const [k, v] of Object.entries(values)) if (v === null) delete localMirror[k]; else localMirror[k] = v;
      try { localStorage.setItem("lizardBot.local", JSON.stringify(localMirror)); } catch (e) { return Promise.reject(e); }
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      for (const k of removed) store.delete(k);
      for (const [k, v] of Object.entries(values)) if (v === null) store.delete(k); else store.put(v, k);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
  const SESSION = "lizardBot.session", RESCUE = "lizardBot.signIn";
  let session = {};
  if (app) session = app.storage.session;
  else try { session = JSON.parse(sessionStorage.getItem(SESSION)) || {}; } catch (_) {}
  // Lizard's sign-in page and the way back keep this window, so sessionStorage holds the
  // sign-in's verifier; a copy in localStorage covers a browser that dropped it.
  if (back && session.studioCloudSignIn?.state !== params.get("state")) {
    try {
      const saved = JSON.parse(localStorage.getItem(RESCUE));
      if (saved?.flow?.state === params.get("state") && Date.now() - saved.at < 15 * 60 * 1000) session.studioCloudSignIn = saved.flow;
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
  // Lizard's sign-in on its way to this site: the authorize page, or Google's or GitHub's sign-in
  // that goes on to it (first-run/real.js __botSignInURL).
  function isSignIn(u) {
    if (u.origin !== "https://lizard.build") return false;
    if (/^\/api\/auth\/(google|github)$/.test(u.pathname)) {
      const next = u.searchParams.get("redirect") || "";
      return next.startsWith("/oauth/authorize?") && isSignIn(new URL(next, u.origin));
    }
    return u.pathname === "/oauth/authorize" && u.searchParams.get("redirect_uri") === REDIRECT;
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
      if (isSignIn(u)) {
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
    browserOp: async () => ({ ok: false, error: "Lizard Crew is open on a phone: there is no Mac or Chrome to reach from here." }),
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
      await reg?.showNotification("Lizard Crew – Claude", { body: title || "The reply is in.", tag: id, data: { chat: id }, icon: "/pwa/icons/icon-192.png" });
      return true;
    },
    testShot: async () => true,
    testDone: async () => true,
  };
  if (app) {
    // On a Mac every op is the app's. On an iPhone only what needs iOS: the rest is answered here,
    // where it changes without a new app. The sign-in comes back to a one-shot listener on 127.0.0.1 there
    // (shim.js's redirect URL without __botRedirectURL), which hands it to cloud.js.
    window.__botVersion = app.version;
    window.__botOS = mac ? "mac" : "ios";
    window.__botOAuthPort = app.oauthPort;
    window.__botNative = { storage: { local, session }, call: (op, payload) =>
      (mac || ["storageSet", "openURL", "activity", "turnDone"].includes(op) ? app.call(op, payload) : ops[op](payload || {})) };
  } else {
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
  }

  // ---- the host's socket: on screen or not, and Web Push ------------------------------------
  // On a Mac the app says when its window is on screen (window.__botMacVisible): a page in a
  // closed window is not hidden to the browser, and a reply that lands then goes to the phone.
  let macHidden = false;
  // A page that loads itself again (a new build) is not its user coming back: it leaves a sandbox
  // that sleeps alone (connect.inc.js).
  const QUIET = "lizardBot.quietStart";
  let quietStart = document.hidden;
  try { quietStart ||= !!sessionStorage.getItem(QUIET); sessionStorage.removeItem(QUIET); } catch (_) {}
  window.__botQuietStart = quietStart;
  function reloadQuietly() { try { sessionStorage.setItem(QUIET, "1"); } catch (_) {} location.reload(); }
  const hidden = () => (mac ? macHidden : document.hidden);
  window.__botMacVisible = (on) => {
    macHidden = !on;
    sendBridge({ type: "clientState", hidden: hidden() });
    if (on) window.dispatchEvent(new Event("rk-chat-view"));
    if (on) { globalThis.StudioCloud?.botActed?.(); globalThis.StudioCloud?.botReturn?.(); }
  };
  window.__botHidden = hidden;
  const push = { key: null, endpoint: null, subscribed: false, listeners: new Set() };
  let bridge = null;
  // These reads belong to one socket and must not reach the normal replay
  // handlers. Old hosts announce no capabilities and keep the exec path.
  const reads = new Map();
  let features = {}, requestNumber = 0, bridgeScope = null;
  const readScope = () => JSON.stringify([viewScope(), local.studioCloud?.sandboxId]);
  function cancelReads(socket) {
    for (const read of reads.values()) if (read.socket === socket) read.finish(null);
  }
  window.__botRead = (frame, signal, timeout = 5000) => new Promise(resolve => {
    const socket = bridge, scope = readScope();
    if (!viewScope() || scope !== bridgeScope || !window.__botConnected() || signal?.aborted || reads.size >= 12) return resolve(null);
    const history = frame.type === "loadTranscript";
    const id = "bot-read-" + ++requestNumber;
    const abort = () => finish(null);
    const finish = value => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reads.delete(id);
      resolve(socket === bridge && scope === readScope() && !value?.error ? value : null);
    };
    const timer = setTimeout(abort, timeout);
    reads.set(id, { socket, finish });
    signal?.addEventListener("abort", abort, { once: true });
    try { socket.send(JSON.stringify({ ...frame, [history ? "requestId" : "reqId"]: id })); }
    catch { abort(); }
  });
  window.__botSupports = key => !!features[key] && bridgeScope === readScope() && !!viewScope() && window.__botConnected();
  window.__botConnected = () => bridge?.readyState === RealWebSocket.OPEN;
  const sendBridge = (msg) => { try { if (bridge?.readyState === 1) bridge.send(JSON.stringify(msg)); } catch (_) {} };
  window.__botHostSay = sendBridge;
  // The host packs what waits for this app into one message (host/src/wire.rs): a frame a line,
  // and a long one as gzip in a binary message. An older host does not know `pack` and sends a
  // message a frame, as before. Without DecompressionStream (Safari before 16.4), lines only.
  let pack = typeof DecompressionStream === "function" ? "gzip" : "lines";
  const unzip = (data) => new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  // The frames this file reads. The panel parses every frame itself (cloud.js): a page of
  // history is worth parsing only once.
  const OURS = /"bot-read-|"type":"(?:cloudHello|daemonRestoreDone|pushConfig|pushSubscribed|authUrl|authDone)"/;
  const RealWebSocket = window.WebSocket;
  window.WebSocket = class extends RealWebSocket {
    constructor(url, protocols) {
      const ours = /\/bot\?/.test(String(url));
      super(ours ? url + "&pack=" + pack : url, protocols);
      if (!ours) return;
      this.binaryType = "arraybuffer";
      // Unpacking takes a moment: what comes after waits for it, the close too, so every frame
      // reaches the listeners below in the order the host sent it.
      let waiting = 0, turn = Promise.resolve(), ready = false, broken = false;
      const deliver = (event) => { ready = true; try { this.dispatchEvent(event); } finally { ready = false; } };
      const frames = (text) => { for (const data of text.split("\n")) deliver(new MessageEvent("message", { data })); };
      const inTurn = (fn) => { waiting++; turn = turn.then(fn).catch((e) => {
        // A message that does not unpack: connect again, without gzip.
        console.warn("[Lizard Crew] unpacking", e);
        broken = true;
        pack = "lines";
        this.close(4000, "unpacking failed");
      }).then(() => { waiting--; }); };
      this.addEventListener("message", (e) => {
        if (ready) return;
        const zipped = typeof e.data !== "string";
        if (!zipped && !waiting && !e.data.includes("\n")) return;
        e.stopImmediatePropagation();
        if (!zipped && !waiting) { frames(e.data); return; }
        const text = zipped ? unzip(e.data) : e.data;
        inTurn(async () => { const all = broken || await text; if (!broken) frames(all); });
      });
      this.addEventListener("close", (e) => {
        if (ready || !waiting) return;
        e.stopImmediatePropagation();
        inTurn(() => deliver(new CloseEvent("close", { code: e.code, reason: e.reason, wasClean: e.wasClean })));
      });
      cancelReads(bridge);
      features = {};
      bridge = this;
      bridgeScope = readScope();
      this.addEventListener("open", () => {
        window.dispatchEvent(new Event("bot-socket"));
        sendBridge({ type: "clientState", hidden: hidden() });
        if (!mac) sendBridge({ type: "pushConfig", endpoint: push.endpoint || "" });
      });
      this.addEventListener("close", () => {
        cancelReads(this);
        if (bridge === this) window.dispatchEvent(new Event("bot-socket"));
      });
      this.addEventListener("message", (e) => {
        if (!OURS.test(e.data)) return;
        let m;
        try { m = JSON.parse(e.data); } catch (_) { return; }
        if (m?.type === "cloudHello" && this === bridge) features = { previewRanges: m.previewRanges, searchIndex: m.searchIndex, tidy: m.tidy };
        const id = m?.requestId || m?.reqId;
        if (typeof id === "string" && id.startsWith("bot-read-")) {
          e.stopImmediatePropagation();
          // Oversized speculative pages go back through the normal paged
          // reader on click, which already handles multipart responses.
          const read = reads.get(id);
          if (read?.socket === this) read.finish(m.type === "transcriptPart" ? null : m);
          return;
        }
        // The first run signs an AI in with no chat of its own (first-run/real.js).
        if ((m?.type === "authUrl" || m?.type === "authDone") && this === bridge) {
          if (m.id === "bot-welcome") e.stopImmediatePropagation();
          window.__botHostSaid?.(m);
          // Signed in from this app: the project's other sandboxes get the login too (Web/bot/worker.js).
          if (m.type === "authDone") {
            const agent = window.__botSigningIn;
            window.__botSigningIn = "";
            if (m.ok && agent) window.__botShareLogins?.(agent);
          }
          return;
        }
        if (m?.type === "daemonRestoreDone" && this === bridge) window.__botWarmActive?.();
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
  if (!mac) {
    document.addEventListener("visibilitychange", () => sendBridge({ type: "clientState", hidden: document.hidden }));
    window.addEventListener("pagehide", () => sendBridge({ type: "clientState", hidden: true }));
  }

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
  // The iPhone app's notifications come from Apple (APNs), which takes them only from the app's
  // developer, not from each sandbox. So the host sends its Web Push, unchanged and encrypted for
  // this phone, to the relay (ios/relay), which hands it to Apple unread; the app decrypts it.
  // The address is here and not in the app, so it can change without a new app.
  const PUSH_RELAY = window.__botPushRelay || "https://lizard-crew-push-a3d91.onlizard.com";
  const iosSubscription = (p) => (PUSH_RELAY && p?.token
    ? { endpoint: `${PUSH_RELAY}/apns/${p.env}/${p.token}`, keys: { p256dh: p.p256dh, auth: p.auth } } : null);
  async function resubscribe() {
    if (ios) {
      const sub = iosSubscription(await ios.call("pushState").catch(() => null));
      if (sub) sendBridge({ type: "pushSubscribe", subscription: sub });
      return;
    }
    const sub = await currentSubscription().catch(() => null);
    if (!sub || !push.key) return;
    if (!sameKey(sub.options?.applicationServerKey, b64(push.key))) return; // another host's key: needs the user's tap
    sendBridge({ type: "pushSubscribe", subscription: sub.toJSON() });
  }
  if (ios) window.__botPush = {
    state: push,
    supported: () => !!PUSH_RELAY,
    onChange: (fn) => { push.listeners.add(fn); return () => push.listeners.delete(fn); },
    async enable() {
      if (!push.key) throw new Error("Connect to your sandbox first.");
      const sub = iosSubscription(await ios.call("pushEnable"));
      if (!sub) throw new Error("Notifications are not available yet.");
      push.endpoint = sub.endpoint;
      sendBridge({ type: "pushSubscribe", subscription: sub });
    },
    async disable() {
      if (push.endpoint) sendBridge({ type: "pushUnsubscribe", endpoint: push.endpoint });
      await ios.call("pushDisable");
      push.endpoint = null;
      push.subscribed = false;
      changed();
    },
  };
  else if (!mac) window.__botPush = {
    state: push,
    supported: () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window,
    onChange: (fn) => { push.listeners.add(fn); return () => push.listeners.delete(fn); },
    // From a tap: the browser asks for notifications, then this phone subscribes with the host's key.
    async enable() {
      if (!window.__botPush.supported()) throw new Error("Add Lizard Crew to the Home Screen first: notifications work only there.");
      if (!push.key) throw new Error("Connect to your sandbox first.");
      const permission = await Notification.requestPermission();
      if (permission !== "granted") throw new Error("Notifications are off for Lizard Crew. Turn them on in Settings → Notifications.");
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
  // Notification setup must not block the composer. If a socket won the
  // race, send the endpoint once discovered so its subscription is checked.
  if (!mac) (ios ? ios.call("pushState").then(iosSubscription) : currentSubscription()).then((sub) => {
    if (!sub || push.endpoint) return;
    push.endpoint = sub.endpoint;
    sendBridge({ type: "pushConfig", endpoint: push.endpoint });
  }).catch(() => {});

  // ---- the first connection, before Studio's scripts are here --------------------------------
  // The saved address, key and token are enough to open the socket. It sends what the panel would
  // (attach, cloud.js's two frames, the open chat's newest page) and keeps the answers until
  // cloud.js opens the same address and takes it over (Web/pwa/connect.inc.js); the workspace and
  // the sandbox are checked beside it, below and there.
  let early = null;
  function openEarly() {
    const st = local.studioCloud, auth = local.studioCloudAuth;
    if (back || !auth?.accessToken || (auth.expiresAt && auth.expiresAt <= Date.now() && !auth.refreshToken) || st?.mode !== "cloud" ||
        !st.user?.id || !st.workspaceId || !st.projectId || !st.sandboxId || !st.size || !st.bridgeKey || !st.host?.hostname || st.takenOver || st.error) return;
    const url = `wss://${st.host.hostname}/bot?k=${encodeURIComponent(st.bridgeKey)}&lizard_token=${encodeURIComponent(st.host.token || "")}&client=${mac ? "mac" : "phone"}`;
    const held = [], socket = new WebSocket(url);
    // Held from cloud.js too, whose handler is set a moment before the held ones go to it.
    const hold = (e) => { held.push(e.data); e.stopImmediatePropagation(); };
    early = { url, socket, held, hold };
    socket.addEventListener("message", hold);
    socket.addEventListener("open", () => {
      const prefs = local.rkChatV2, picked = window.__botView.take?.()?.selected;
      const chat = picked?.chat || picked?.item || prefs?.tabs?.find((t) => t?.id === prefs.activeId);
      const first = [{ type: "runtimeAttach", windowId: 1, activeId: picked?.chat?.id || prefs?.activeId, ...window.__botIncognito.attach() }, { type: "cloudHello" },
        { type: "cloudConfig", idleMinutes: Number.isFinite(st.idleMinutes) ? st.idleMinutes : 30, sleeps: true, quietMs: quietStart ? 1e9 : 0 }];
      socket.botSent = new Set(first.map((msg) => msg.type));
      for (const msg of first) socket.send(JSON.stringify(msg));
      // The same read as chat-sync.inc.js botWarmPage, which hands it to the panel.
      const key = viewKey(chat);
      if (!key || chat.bashHistory?.length || savedFor(chat)?.offset != null) return;
      window.__botEarlyPage = { sid: chat.sessionId, key, data: window.__botRead({ type: "loadTranscript", id: chat.id, agent: chat.harness || "claude",
        sessionId: chat.sessionId, cwd: chat.cwd, paged: true, recent: true, pageBytes: 48000, ifRevision: window.__botPages.info(key)?.revision }, null, 10000) };
      window.__botTakeEarly?.();
    });
    setTimeout(closeEarly, 30000); // the panel never came
  }
  function closeEarly() {
    const was = early;
    early = null;
    delete window.__botEarlyPage;
    try { was?.socket.close(); } catch (_) {}
  }
  window.__botSocket = (url) => {
    if (!early) return null;
    if (early.url !== url || early.socket.readyState > 1) { closeEarly(); return null; }
    const { socket, held, hold } = early;
    early = null;
    // cloud.js sets its handlers in this same task: what came before goes to them first.
    queueMicrotask(() => {
      socket.removeEventListener("message", hold);
      if (socket.readyState !== 1) return;
      socket.onopen?.();
      for (const data of held) socket.onmessage?.({ data });
    });
    return socket;
  };
  openEarly();

  // ---- the sandbox the Mac app made: /bot/sandbox.js ----------------------------------------
  async function adopt(pick) {
    await window.__botSandbox.adopt(pick);
    // storage.set writes on; give IndexedDB its moment before the page starts again.
    await writeLocal({}, []);
    location.replace(PAGE);
  }
  const bearer = (token, signal = AbortSignal.timeout(12000)) => (method, path) => fetch("https://lizard.build" + path, { signal, method, headers: { Authorization: `Bearer ${token}` } })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${path} answered ${r.status}`))));

  // Publish the credentials and the account together. Never start the panel with
  // a new token and a previous account's workspace, bridge or chat list.
  window.__botSignIn = async (auth, previous) => {
    const me = await bearer(auth.accessToken)("GET", "/api/auth/me");
    if (!me?.id) throw new Error("Could not load your profile. Sign in again.");
    const owner = previous.user?.id || previous.lastUserId;
    const same = owner === me.id;
    const state = { ...(same ? previous : {}), mode: "cloud", user: { id: me.id, username: me.username || me.githubLogin || "" } };
    delete state.error;
    delete state.takenOver;
    delete state.lastUserId;
    const values = { studioCloud: state, studioCloudAuth: auth };
    if (!same) {
      values[LAST_VIEW] = null;
      values.botVerifiedHome = null;
      const keys = ["rkChatV2", "rkChatV2Cloud", "lizardBotChatTimes"];
      if (owner) values["botChats:" + owner] = await chrome.storage.local.get(keys);
      const saved = local["botChats:" + me.id] || {};
      for (const k of keys) values[k] = saved[k] || {};
    }
    await chrome.storage.local.set(values);
    if (app && !(same && state.sandboxId)) { location.replace(PAGE); return new Promise(() => {}); }
    return { state, me };
  };

  // ---- one workspace for every app: /bot/sandbox.js ------------------------------------------
  // Before cloud.js starts: an app that saved another workspace of ours moves to the
  // account's one, where the Mac app and the other apps keep the volume with the chats.
  // boot.js runs them. build.sh takes the files' names from this line and from "const scripts".
  for (const src of ["/pwa/setup-script.js", "/bot/sandbox.js", "/bot/shim.js", "/pwa/first-run/kit.js", "/pwa/first-run/first-run.js", "/pwa/first-run/real.js"]) await window.__botRun(src);

  // Start rendering local tabs now. The saved sandbox is connected beside this
  // check, and dropped when it disagrees (connect.inc.js botCheck). Share a
  // short-lived confirmation across tabs, never across accounts, projects or
  // sandbox replacements.
  const binding = () => {
    const { user, workspaceId, projectId, sandboxId } = local.studioCloud || {};
    return user?.id && workspaceId && projectId && sandboxId && local.studioCloudAuth?.accessToken
      ? JSON.stringify([user.id, workspaceId, projectId, sandboxId]) : null;
  };
  window.__botHomeReady = (async () => {
    const token = local.studioCloudAuth?.accessToken;
    if (!token || back || !local.studioCloud?.workspaceId) return;
    const key = binding();
    // Only overlap a read-only, authenticated metadata lookup. Setup and any
    // mutations still await the workspace decision.
    const checkBox = () => {
      const st = local.studioCloud, id = st?.sandboxId, start = Date.now();
      if (!key || key !== binding() || token !== local.studioCloudAuth?.accessToken ||
          !viewScope() || st.takenOver || local.studioCloudAuth.expiresAt < start + 60000) return;
      const pending = bearer(token, AbortSignal.timeout(3500))("GET", "/api/sandboxes/" + encodeURIComponent(id)).catch(() => null);
      window.__botInitialSandbox = async wanted => {
        delete window.__botInitialSandbox;
        if (wanted !== id || binding() !== key) return;
        const sb = await pending;
        if (sb?.id === id && (!sb.projectId || sb.projectId === st.projectId) &&
            sb.status === "running" && !sb.deletedAt && Date.now() - start < 4000 &&
            binding() === key && token === local.studioCloudAuth?.accessToken && viewScope()) return sb;
      };
    };
    checkBox();
    const fresh = recent => key && recent?.key === key && recent.at <= Date.now() && Date.now() - recent.at < 300000;
    if (viewScope() && (fresh(session.botHome) || fresh(local.botVerifiedHome))) return;
    const signal = AbortSignal.timeout(3500);
    const api = bearer(token, signal);
    // On a return visit, start the previous candidates' volume reads with
    // both lists. Only pick() can use them, for projects it still finds.
    const previous = local.botVerifiedHome, pending = new Map(), volumes = [];
    const volumePath = /^\/api\/projects\/[a-zA-Z0-9_-]+\/volumes$/;
    if (key && viewScope() && !(local.studioCloudAuth.expiresAt <= Date.now()) && previous?.key === key && previous.at > Date.now() - 86400000 && Array.isArray(previous.volumes)) {
      for (const path of previous.volumes.slice(0, 6)) {
        if (typeof path !== "string" || !volumePath.test(path) || pending.has(path)) continue;
        const read = api("GET", path);
        read.catch(() => {});
        pending.set(path, read);
      }
    }
    let verified = false;
    const moved = await window.__botSandbox.pin((method, path) => {
      if (method === "GET" && volumePath.test(path) && volumes.length < 6) volumes.push(path);
      return pending.get(path) || api(method, path);
    }, local.studioCloud, () => { verified = true; });
    signal.throwIfAborted();
    if (token !== local.studioCloudAuth?.accessToken || binding() !== key) return;
    if (moved) { closeEarly(); await chrome.storage.local.set({ studioCloud: moved, [LAST_VIEW]: null }); }
    if (binding() && (verified || moved)) {
      const proof = { key: binding(), at: Date.now(), volumes };
      await chrome.storage.session.set({ botHome: proof });
      chrome.storage.local.set({ botVerifiedHome: proof }).catch(() => {});
    }
  })().catch((e) => { delete window.__botInitialSandbox; console.warn("[Lizard Crew] workspace check", e); });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.studioCloud || changes.studioCloudAuth) window.__botPages.tidy();
    if (!startup.hidden && firstScope && (changes.studioCloud || changes.studioCloudAuth) && viewScope() !== firstScope) clearFirstView();
    if (changes.studioCloudAuth && !changes.studioCloudAuth.newValue?.accessToken) {
      closeEarly();
      chrome.storage.session.remove("botHome").catch(() => {});
      chrome.storage.local.remove("botVerifiedHome").catch(() => {});
      if (local[LAST_VIEW]) chrome.storage.local.remove(LAST_VIEW).catch(() => {});
      if (local.lizardBotBots) chrome.storage.local.remove("lizardBotBots").catch(() => {});
    }
  });

  // ---- Studio's scripts, in the order panel.html of the Mac app has them --------------------
  // /pwa/config.js tells the host it is a phone (no Mac tools): not in the Mac app.
  const scripts = ["/bot/config.js", ...(mac ? [] : ["/pwa/config.js"]), "../cloud.js", "../prefs-sync.js", "../session-runtime.js", "/bot/worker.js", "/bot/cloud-browser.js", "/pwa/phone.js", "/pwa/desk-lists.js", "/pwa/search.js", "startup.js"];
  for (const src of scripts) {
    await window.__botRun(src);
    // Signed in inside an app (__botSignIn started the page again) and about to be asked for a
    // computer: the account may have one, from another device. Take it, as the way back from the
    // sign-in page below does. cloud.js's own api, which renews an old sign-in.
    // Also one that is saved and never connected (no key): it may be the wrong one, as when
    // sandbox.js took any of the project's.
    const saved = local.studioCloud;
    if (src === "../cloud.js" && !back && local.studioCloudAuth?.accessToken && (app && !saved?.size || saved?.sandboxId && !saved.bridgeKey)) {
      const look = () => Promise.race([window.__botSandbox.find(StudioCloud._test.api), new Promise((_, no) => setTimeout(no, 10000, new Error("no answer")))]);
      const pick = await look().catch(look).catch((e) => { console.warn("[Lizard Crew] looking for the computer", e); });
      if (pick && pick.sb.id !== saved?.sandboxId) { await adopt(pick); return; }
    }
    if (!mac && back && src === "../cloud.js") try {
      const flow = session.studioCloudSignIn;
      if (!flow?.state || flow.state !== params.get("state") || flow.redirect !== REDIRECT) {
        throw new Error("This sign-in link expired. Sign in again.");
      }
      try {
        document.getElementById("panel-startup-message").textContent = "Signing in…";
        await StudioCloud.finishRedirect(back, flow);
      } finally {
        try {
          if (JSON.parse(localStorage.getItem(RESCUE))?.flow?.state === flow.state) localStorage.removeItem(RESCUE);
        } catch (_) {}
      }
      const { studioCloud: state, studioCloudAuth: signed } = await chrome.storage.local.get(["studioCloud", "studioCloudAuth"]);
      const pick = state.sandboxId ? null : await window.__botSandbox.find(bearer(signed.accessToken)).catch(() => null);
      if (pick) await adopt(pick);
      else { await writeLocal({}, []); location.replace(PAGE); }
      return;
    } catch (e) {
      // The first run says why, over the buttons to sign in again.
      sessionStorage.setItem("lizardBot.signInError", /cancelled/i.test(e?.message) ? "" : e?.message || String(e));
      location.replace(PAGE);
      return;
    }
  }

  window.__botSandbox.guard(async () => { await writeLocal({}, []); location.replace(PAGE); });

  if (openChat) window.__botPhone?.openChat(openChat);
  if (!mac) navigator.serviceWorker?.addEventListener("message", (e) => { if (e.data?.type === "openChat") window.__botPhone?.openChat(e.data.chat); });

  // ---- the service worker: the app's files offline, and the pushes --------------------------
  const worker = !app && window.isSecureContext && navigator.serviceWorker;
  const kept = !worker?.controller; // the browser's cache gave the page, not a service worker
  if (worker) {
    // The first time, it waits for the panel's own downloads to end.
    setTimeout(() => worker.register("/sw.js", { scope: "/" }).catch((e) => console.warn("[Lizard Crew] service worker", e)), kept ? 1500 : 0);
    // iOS keeps a Home Screen app's page alive for hours: each time it comes back on screen it
    // asks for a newer build. Reload in the background once the user is idle.
    let fresh = kept;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) worker.getRegistration("/").then((r) => r?.update()).catch(() => {});
    });
    worker.addEventListener("controllerchange", () => {
      if (fresh) { fresh = false; return; }
      // Never under the user's eyes: the new build loads when the app goes to the background.
      if (document.hidden && !busy()) { reloadQuietly(); return; }
      document.addEventListener("visibilitychange", () => { if (document.hidden && !busy()) reloadQuietly(); });
    });
  }

  // ---- no service worker (the Mac app's window): a new build of the site ---------------------
  // The browser keeps the page for days and its files for good (Caddyfile), so the app starts
  // without asking the server, on the build it had. Then, and every 5 minutes, it asks for the
  // build's name; a new one goes into the browser's cache for the next start, the page last, so
  // that a kept page never misses a file. It shows when the window is off screen, or after 10
  // minutes without a key or a click while no turn runs; never with words in the composer. A page
  // that can't reach the cloud does not wait for that: the new build may be the cure.
  if (kept) {
    const get = (url, cache) => fetch(url, { cache }).then((r) => (r.ok && !r.headers.has("X-Bot-Gone") ? r.text() : "")).catch(() => "");
    const buildNow = async () => (await get("/pwa/build.txt", "no-store")).trim();
    const nameOf = (page) => /data-build="(\w+)"/.exec(page)?.[1];
    const running = document.documentElement.dataset.build;
    let ready = "", lastInput = Date.now(); // ready: the build the next start opens on
    const fetchBuild = async () => {
      const now = await buildNow();
      if (!now || now === ready) return;
      // A reload brings a new build under this page's address, not under the one the app starts at.
      if (nameOf(await get(PAGE, "default")) !== now) {
        const page = await get(PAGE, "no-store"), name = nameOf(page);
        if (!page || (name && name !== now)) return; // half way through a release: the next time
        const files = await Promise.all((page.match(/\/b\/\w+\/[\w./-]+/g) || []).map((f) => get(f, "default")));
        if (!files.every(Boolean) || !await get(PAGE, "reload")) return;
      }
      ready = now;
    };
    for (const ev of ["keydown", "pointerdown", "wheel"]) addEventListener(ev, () => { lastInput = Date.now(); }, true);
    const quiet = () => !busy()
      && (hidden() || (Date.now() - lastInput > 10 * 60 * 1000 && !(globalThis.__botRunning > 0)));
    const CURED = "lizardBot.cured"; // the build an error already brought: never twice
    const cure = async () => {
      await fetchBuild();
      const { studioCloudStatus: now } = await chrome.storage.session.get("studioCloudStatus");
      if (now?.phase !== "error" || !ready || ready === running || busy() || sessionStorage.getItem(CURED) === ready) return;
      sessionStorage.setItem(CURED, ready);
      history.replaceState(null, "", PAGE);
      reloadQuietly();
    };
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "session" && changes.studioCloudStatus?.newValue?.phase === "error") cure();
    });
    setTimeout(cure, 5000);
    // iOS stops the page's timers once the app leaves the screen: look when it comes back, and
    // load a build that is ready as the app goes (the app keeps running for some seconds).
    if (ios) document.addEventListener("visibilitychange", () => {
      if (!document.hidden) { fetchBuild(); return; }
      if (!ready || ready === running || busy(true)) return; // the cursor in an empty composer may go
      history.replaceState(null, "", PAGE);
      reloadQuietly();
    });
    setInterval(async () => {
      await fetchBuild();
      if (!ready || ready === running || !quiet() || await buildNow() !== ready || !quiet()) return;
      // The address the app starts at, without this page's ?mode=tab.
      history.replaceState(null, "", PAGE);
      reloadQuietly();
    }, 5 * 60 * 1000);
  }
})().catch((e) => {
  console.error("[Lizard Crew]", e);
  if (window.__botFirstRunFailed) window.__botFirstRunFailed(e); else document.body.classList.remove("fr-open");
  // Not the same page the next time, if the server has a better one.
  fetch("/src/panel/panel.html", { cache: "reload" }).catch(() => {});
  const msg = document.getElementById("panel-startup-message");
  if (msg) msg.textContent = "Lizard Crew could not start: " + (e?.message || e);
  const retry = document.getElementById("panel-startup-retry");
  if (retry) { retry.hidden = false; retry.onclick = () => location.reload(); }
});

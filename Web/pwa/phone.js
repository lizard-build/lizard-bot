"use strict";
// Lizard Bot on a phone: what phone.css can't do alone.
//   - The keyboard: iOS keeps the page's height and slides it up under the keyboard. The page's
//     bottom edge moves up by the keyboard's height instead (--kb), so the header stays put and
//     the composer sits on the keyboard, as in the ChatGPT app.
//   - ChatGPT's controls: a two-line menu button, a pencil for a new chat, and at the foot of
//     the chat list a white "New chat" pill and a round settings button. Push notifications
//     (app.js's push) are a switch in Settings → General.
//   - Safari, before the app is on the Home Screen: how to put it there.
//   - window.__botPhone.openChat(id): a notification's chat.
(function () {
  // On a computer (app.js: lizard-desk) the panel keeps the Mac app's layout: no keyboard to fit,
  // no glass header or ⋯ sheet, no waiting pill. The rest (chat order, a sent message at the
  // top, arrivals, a chat's right-click menu) is the same.
  const desk = document.body.classList.contains("lizard-desk");
  const root = document.documentElement;
  const vv = window.visualViewport;
  // The keyboard is what the visible height lost while a field has focus, against the height it
  // had without one (per orientation): innerHeight is no measure, as iOS 26 Home Screen apps can
  // report it apart from the visible height with no keyboard at all.
  const full = { portrait: 0, landscape: 0 };
  const typing = () => { const e = document.activeElement; return !!e && (/^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName) || e.isContentEditable); };
  function fit() {
    if (desk) return;
    if (scrollY || vv?.offsetTop) scrollTo(0, 0);
    const side = innerWidth > innerHeight ? "landscape" : "portrait";
    const h = vv ? vv.height : innerHeight;
    if (!typing() || h > full[side]) full[side] = h;
    const kb = typing() ? Math.max(0, Math.round(full[side] - h)) : 0;
    root.style.setProperty("--kb", (kb > 80 ? kb : 0) + "px");
    document.body.classList.toggle("keyboard-open", kb > 80);
  }
  // With the keyboard up, iOS lets a drag move the whole page (the part behind the keyboard is
  // still page): past the end of the chat, on the header or the composer. fit() then puts the page
  // back at once, and the screen jerks. So such a drag is stopped: a scroller that can still
  // scroll that way takes it, anything else does not move. A long press in the composer (picking
  // text) is left alone.
  const SCROLLERS = ".chat-messages, .chat-menu-list, .phone-sheet, .phone-viewer-body, .phone-search-list, .phone-viewer-text, .slash-menu, .model-menu, .effort-menu, .usage-menu, .mode-menu, textarea";
  let drag = null;
  document.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    drag = t && e.touches.length === 1 ? { x: t.clientX, y: t.clientY, at: Date.now(), target: e.target } : null;
  }, { passive: true, capture: true });
  document.addEventListener("touchmove", (e) => {
    if (!drag || !document.body.classList.contains("keyboard-open") || !e.cancelable) return;
    const t = e.touches[0];
    if (!t) return;
    const dy = t.clientY - drag.y;
    // Sideways (a wide code block) is not the page's.
    if (Math.abs(t.clientX - drag.x) > Math.abs(dy)) return;
    let el = drag.target.closest?.(SCROLLERS);
    if (el?.tagName === "TEXTAREA" && Date.now() - drag.at > 400) return;
    // The nearest scroller that can move this way; none means the page would.
    while (el) {
      const room = dy > 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      if (room && getComputedStyle(el).overflowY !== "hidden") return;
      el = el.parentElement?.closest(SCROLLERS);
    }
    e.preventDefault();
  }, { passive: false, capture: true });
  addEventListener("focusin", () => setTimeout(fit, 50));
  addEventListener("focusout", () => setTimeout(fit, 50));
  vv?.addEventListener("resize", fit);
  vv?.addEventListener("scroll", fit);
  addEventListener("resize", fit);
  fit();

  const ICON = {
    menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 9h16"/><path d="M4 15h10"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    compose: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6"/><path d="M17.6 3.4a2 2 0 0 1 2.9 2.9L12 14.8l-3.8.9.9-3.8z"/></svg>',
    bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="18" height="18" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10.3 20a2 2 0 0 0 3.4 0"/></svg>',
  };

  let toastTimer = null;
  function toast(text) {
    document.querySelector(".phone-toast")?.remove();
    const el = document.createElement("div");
    el.className = "phone-toast";
    el.setAttribute("role", "status");
    el.textContent = text;
    document.body.appendChild(el);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.remove(), 4500);
  }

  // The header's buttons read as ChatGPT's: two lines for the chat list, a pencil for a new chat.
  function headerIcons() {
    for (const [id, icon, label] of [["menu-btn", ICON.menu, "Chats"], ["new-chat-btn", ICON.compose, "New chat"], ["attach-file-btn", ICON.plus, "Add a file"]]) {
      const btn = document.getElementById(id);
      if (btn && !btn.dataset.phone) { btn.dataset.phone = "1"; btn.innerHTML = icon; btn.setAttribute("aria-label", label); }
    }
  }

  function closeMenu() {
    if (!desk && document.getElementById("chat-menu")?.getAttribute("aria-hidden") === "false") document.getElementById("menu-btn")?.click();
  }

  function newChatRow() {
    const foot = document.querySelector(".chat-menu-foot");
    if (!foot || document.querySelector(".phone-new-chat")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "phone-new-chat";
    btn.innerHTML = ICON.compose + "<span>New chat</span>";
    btn.addEventListener("click", () => { closeMenu(); setTimeout(() => document.getElementById("new-chat-btn")?.click(), 50); });
    foot.prepend(btn);
  }

  // Push notifications live in Settings → General, under Notifications, a switch like the
  // panel's Completion sound (app.js's push). The panel draws that tab again on each visit.
  function pushRow() {
    const push = window.__botPush;
    const body = document.getElementById("settings-body");
    if (!push || !body) return;
    const section = [...body.querySelectorAll(".settings-section")]
      .find((x) => x.querySelector(".settings-section-title")?.textContent === "Notifications");
    const list = section?.querySelector(".settings-toggle-list");
    if (!list || list.querySelector(".phone-push-row")) return;
    const row = document.createElement("div");
    row.className = "settings-toggle-row phone-push-row";
    row.innerHTML = '<div class="settings-toggle-info"><div class="settings-toggle-name">Push notifications</div><div class="settings-toggle-sub"></div></div>' +
      '<button type="button" class="settings-switch" role="switch" aria-label="Push notifications"><span class="settings-switch-knob"></span></button>';
    const sw = row.querySelector("button"), sub = row.querySelector(".settings-toggle-sub");
    const render = () => {
      const on = !!push.state.endpoint && push.state.subscribed;
      sw.classList.toggle("on", on);
      sw.setAttribute("aria-checked", String(on));
      sub.textContent = push.supported()
        ? "On this phone when Claude finishes or needs your OK while the app is closed."
        : "Only in the app opened from the Home Screen.";
    };
    sw.addEventListener("click", async () => {
      try {
        if (sw.classList.contains("on")) await push.disable();
        else await push.enable();
      } catch (e) { toast(e?.message || String(e)); }
      render();
    });
    push.onChange(render);
    render();
    list.prepend(row);
  }
  new MutationObserver(pushRow).observe(document.body, { childList: true, subtree: true });


  // Safari on an iPhone, not from the Home Screen: the app works, but notifications need the
  // installed app, and it opens full screen there.
  function installHint() {
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
    let dismissed = false;
    try { dismissed = localStorage.getItem("lizardBot.installHint") === "closed"; } catch (_) {}
    if (!ios || navigator.standalone || matchMedia("(display-mode: standalone)").matches || dismissed) return;
    const el = document.createElement("div");
    el.className = "phone-install";
    el.innerHTML = '<img src="/pwa/icons/apple-touch-icon.png" alt=""><div><b>Put Lizard Bot on your Home Screen</b>' +
      "<span>Tap Share, then Add to Home Screen. It opens full screen there and can notify you.</span></div>" +
      '<button type="button" aria-label="Close">×</button>';
    el.querySelector("button").addEventListener("click", () => {
      el.remove();
      try { localStorage.setItem("lizardBot.installHint", "closed"); } catch (_) {}
    });
    document.body.appendChild(el);
  }

  function openChat(id) {
    if (!id) return;
    const until = Date.now() + 15000;
    const tryOpen = () => {
      const item = [...document.querySelectorAll(".chat-menu-item[data-chat-id]")].find((e) => e.dataset.chatId === id);
      if (item) { item.click(); closeMenu(); return; }
      if (Date.now() < until) setTimeout(tryOpen, 300);
    };
    tryOpen();
  }
  window.__botPhone = { openChat, toast };

  // While Claude works the arrow turns into stop. Once there is something to send (a letter, a
  // picture, a file) it is the arrow again and sends, as the panel's Enter would (the message
  // waits its turn); with nothing typed it stops the turn.
  function draft() {
    const input = document.getElementById("composer-input");
    const thumbs = document.getElementById("attach-thumbs");
    return !!(input?.value.trim() || (thumbs && !thumbs.classList.contains("hidden") && thumbs.children.length));
  }
  function markDraft() {
    const send = document.getElementById("send-btn");
    if (!send) return;
    const has = draft();
    if (send.classList.contains("phone-draft") !== has) send.classList.toggle("phone-draft", has);
  }
  for (const type of ["input", "keyup", "compositionend", "change"]) {
    document.addEventListener(type, (e) => { if (e.target?.id === "composer-input") markDraft(); }, true);
  }

  // The chat ends above the composer however tall it grows (lines of text, the git flap, the
  // setup chips): --composer-h is its height, the messages' bottom padding follows it.
  const sized = new WeakSet();
  function watchComposer() {
    const c = document.querySelector(".composer");
    if (!c || sized.has(c)) return;
    sized.add(c);
    new ResizeObserver(() => {
      const h = Math.ceil(c.getBoundingClientRect().height);
      if (root.style.getPropertyValue("--composer-h") !== h + "px") root.style.setProperty("--composer-h", h + "px");
    }).observe(c);
  }
  new MutationObserver(watchComposer).observe(document.body, { childList: true, subtree: true });
  watchComposer();

  // One tap on the chat (or anywhere off the composer) puts the keyboard away, as in the ChatGPT
  // app; iOS keeps it up for a tap on text that is not a field. A tap, not a scroll: the finger
  // comes up where it went down (under 10 px), so the chat scrolls with the keyboard up.
  let touch = null;
  document.addEventListener("touchstart", (e) => {
    const input = document.activeElement;
    const t = e.touches[0];
    touch = null;
    if (!t || e.touches.length > 1 || !input || !/^(TEXTAREA|INPUT)$/.test(input.tagName)) return;
    if (e.target.closest?.(".composer, .phone-sheet, .phone-search-bar, input, textarea, select, [contenteditable]")) return;
    touch = { x: t.clientX, y: t.clientY, input };
  }, { passive: true, capture: true });
  document.addEventListener("touchmove", (e) => {
    const t = e.touches[0];
    if (touch && t && Math.hypot(t.clientX - touch.x, t.clientY - touch.y) > 10) touch = null;
  }, { passive: true, capture: true });
  document.addEventListener("touchend", () => {
    if (touch && document.activeElement === touch.input) touch.input.blur();
    touch = null;
  }, { passive: true, capture: true });
  document.addEventListener("touchcancel", () => { touch = null; }, { passive: true, capture: true });
  new MutationObserver(markDraft).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["class"], childList: true });
  let sending = false;
  document.addEventListener("click", (e) => {
    const send = e.target?.closest?.("#send-btn");
    if (!send || sending || !send.classList.contains("busy") || !draft()) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    sending = true;
    send.classList.remove("busy");
    try { send.click(); } finally { send.classList.add("busy"); sending = false; }
    setTimeout(markDraft, 0);
  }, true);

  // A sent message goes to the top of the screen, under the header, and Claude's answer starts
  // right below it, as in the ChatGPT app. Until the answer fills the screen, room under it
  // (--phone-tail on the spacer) keeps the message there; the room shrinks as the answer grows,
  // so the panel's "follow the bottom" leaves the view where it is.
  let sentAt = 0;
  let pin = null; // { box, row }
  function headerBottom(box) {
    const bar = [...document.querySelectorAll(".chat-subbar")].find((b) => b.offsetParent);
    const top = box.getBoundingClientRect().top;
    return Math.max(0, (bar ? bar.getBoundingClientRect().bottom : top) - top) + 16;
  }
  function fitTail() {
    if (!pin) return;
    const { box, row } = pin;
    if (!row.isConnected || !box.isConnected || box.classList.contains("hidden")) {
      box.style.removeProperty("--phone-tail");
      pin = null;
      return;
    }
    const old = parseFloat(box.style.getPropertyValue("--phone-tail")) || 0;
    const want = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - headerBottom(box);
    const tail = Math.max(0, Math.ceil(want - (box.scrollHeight - old - box.clientHeight)));
    if (tail !== old) box.style.setProperty("--phone-tail", tail + "px");
    return want;
  }
  function pinMessage(box, row) {
    if (pin && pin.box !== box) pin.box.style.removeProperty("--phone-tail");
    pin = { box, row, stay: true };
    const want = fitTail();
    box.scrollTop = want;
    requestAnimationFrame(() => { if (pin?.row === row) box.scrollTop = fitTail(); });
  }
  // Which user message to pin: one that went in at the end of the chat on its own, not a page
  // of history (that arrives as many nodes at once, above what is there). It is the user's when
  // they pressed send (a cloud that wakes up may take a while to take it) or when the chat had
  // messages already: a queued message that goes out, an edit, a message sent from the Mac.
  const LIVE = ".msg-user:not(.queued), .msg-assistant";
  function toPin(record, n) {
    if (n.nodeType !== 1 || !n.matches(".msg.msg-user:not(.queued)") || n.hidden) return false;
    if (record.addedNodes.length !== 1) return false;
    const box = n.parentElement;
    if (!box?.classList.contains("chat-messages") || box.classList.contains("hidden")) return false;
    for (let x = n.nextElementSibling; x; x = x.nextElementSibling) if (x.matches(LIVE)) return false;
    const before = [...box.querySelectorAll(LIVE)].some((m) => m !== n);
    return before || Date.now() - sentAt < 120000;
  }
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (!toPin(r, n)) continue;
        sentAt = 0;
        pinMessage(n.parentElement, n);
        return;
      }
    }
    // Now, before the frame is drawn: the panel may already have scrolled to the new bottom,
    // and a shorter tail pulls the view back to the message.
    if (pin) fitTail();
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
  // The keyboard going down (or up) changes the chat's height: keep the message where it is
  // until the reader scrolls the chat themselves.
  addEventListener("resize", () => {
    const want = fitTail();
    if (pin?.stay && want != null) pin.box.scrollTop = want;
  });
  visualViewport?.addEventListener("resize", () => {
    const want = fitTail();
    if (pin?.stay && want != null) pin.box.scrollTop = want;
  });
  // New things at the end of an open chat come in rather than appear: a sent message rises from
  // the composer, Claude's answer, a tool card or a permission card fades up a few pixels. Only
  // one or two at a time: a page of history, a chat being drawn again or a reconnect's replay
  // arrives as many nodes at once and stays still, and so does the turn's status line, which
  // the panel moves to the end again and again.
  const ENTER = ".msg, .tool-group, .perm-card, .sys-note, .session-failure";
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let burst = 0, burstAt = 0;
  new MutationObserver((records) => {
    if (still.matches) return;
    const fresh = [];
    for (const r of records) for (const n of r.addedNodes) {
      if (n.nodeType !== 1 || !n.matches(ENTER) || n.hidden) continue;
      const box = n.parentElement;
      if (!box?.classList.contains("chat-messages") || box.classList.contains("hidden") || box.classList.contains("pane-in")) continue;
      fresh.push(n);
    }
    if (!fresh.length) return;
    const now = performance.now();
    if (now - burstAt > 300) burst = 0;
    burstAt = now;
    burst += fresh.length;
    if (fresh.length > 2 || burst > 4) return;
    for (const n of fresh) {
      let later = false;
      for (let x = n.nextElementSibling; x && !later; x = x.nextElementSibling) later = x.matches(ENTER) && !fresh.includes(x);
      if (later) continue;
      const cls = n.matches(".msg-user") ? "phone-in-user" : "phone-in";
      n.classList.add(cls);
      n.addEventListener("animationend", function done(e) {
        if (e.target !== n) return;
        n.classList.remove(cls);
        n.removeEventListener("animationend", done);
      });
    }
  }).observe(document.body, { childList: true, subtree: true });
  // A picture in the chat fades in when it has loaded instead of popping in.
  document.addEventListener("load", (e) => {
    const img = e.target;
    if (img?.tagName !== "IMG" || still.matches || !img.closest(".chat-messages, .phone-viewer")) return;
    img.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
  }, true);

  document.addEventListener("touchmove", (e) => { if (pin && pin.box.contains(e.target)) pin.stay = false; }, { passive: true, capture: true });
  document.addEventListener("click", (e) => {
    if (e.target?.closest?.("#send-btn") && draft()) sentAt = Date.now();
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !matchMedia("(pointer: coarse)").matches && e.target?.id === "composer-input" && draft()) sentAt = Date.now();
  }, true);

  // A picture that loads after its message went in (a sent or queued photo) makes the chat
  // taller under the reader. The panel follows the bottom only when something is added, so a
  // reader at the bottom was left a picture's height short of it, the last lines under the
  // composer. Follow it here.
  const atEnd = new WeakMap();
  const isEnd = (box) => box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  document.addEventListener("scroll", (e) => {
    const box = e.target;
    if (box?.classList?.contains("chat-messages")) atEnd.set(box, isEnd(box));
  }, { passive: true, capture: true });
  document.addEventListener("load", (e) => {
    if (e.target?.tagName !== "IMG") return;
    const box = e.target.closest(".chat-messages");
    if (!box || box.classList.contains("hidden")) return;
    // With a pinned message, the room under the answer shrinks first; while it lasts, the end is
    // where the pinned message stands at the top.
    if (pin && pin.box === box) fitTail();
    if (atEnd.get(box) !== false) box.scrollTop = box.scrollHeight;
  }, true);

  // On a touch screen Enter starts a new line, as in the ChatGPT app; the arrow sends. The panel
  // sends on Enter: its handler never sees this one (capture, before it). The slash menu keeps
  // Enter to pick a command.
  if (matchMedia("(pointer: coarse)").matches) {
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.target?.id !== "composer-input") return;
      if (!document.getElementById("slash-menu")?.classList.contains("hidden")) return;
      e.stopImmediatePropagation();
    }, true);
  }

  // The cloud's waiting screens (waking, setting up, connecting) stay off the chat on a phone
  // (phone.css); this pill says what is going on until the chat's cloud is up.
  const status = document.createElement("div");
  status.className = "phone-status";
  status.hidden = true;
  status.setAttribute("role", "status");
  let statusTimer = 0;
  window.addEventListener("bot-socket", watchCloud);
  function watchCloud() {
    if (!status.isConnected) document.body.appendChild(status);
    const gate = [...document.querySelectorAll(".chat-shell .cloud-gate, #chat-onboarding.cloud-mode")].find((g) => !g.classList.contains("hidden") && g.querySelector(".cloud-ob"));
    const connecting = gate && !gate.querySelector(".cloud-ob-actions .cloud-btn");
    // Then the open chat's history, still on its way.
    const loading = !connecting && [...document.querySelectorAll(".chat-messages:not(.hidden) .history-more")].some((b) => b.disabled && !b.hidden);
    const waiting = connecting || loading;
    const title = connecting ? gate.querySelector("h2")?.textContent || "" : "";
    const text = loading ? "Loading" : /wak/i.test(title) ? "Waking up" : /set/i.test(title) ? "Starting"
      : globalThis.__botConnected?.() ? "Syncing" : "Connecting";
    // Only real changes: this runs from a MutationObserver, which its own writes would wake.
    if (waiting && status.textContent !== text) status.textContent = text;
    if (!waiting) {
      clearTimeout(statusTimer);
      statusTimer = 0;
      if (!status.hidden) status.hidden = true;
    } else if (!statusTimer && status.hidden) {
      statusTimer = setTimeout(() => { statusTimer = 0; status.hidden = false; }, 800);
    }
    if (document.body.classList.contains("phone-connecting") !== !!connecting) document.body.classList.toggle("phone-connecting", !!connecting);
  }
  new MutationObserver(watchCloud).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });

  // A connection that does not come back by itself. Chrome slows or freezes a tab left in the
  // background, and the app could come back to "Connecting…" for good, until a reload. On screen,
  // still connecting after 20 s: connect again; after 75 s: start the page again, as the user
  // would (once in 5 minutes at most). Back on screen and not connected: connect again at once.
  let waitedMs = 0, nudged = false, lastTick = Date.now();
  const RELOAD_KEY = "lizardBot.stuckReloadAt";
  setInterval(() => {
    const now = Date.now(), step = Math.min(now - lastTick, 5000);
    lastTick = now;
    // Only plain connecting: waking a paused sandbox or setting one up may rightly take minutes.
    if (document.hidden || !document.body.classList.contains("phone-connecting") || status.textContent !== "Connecting") { waitedMs = 0; nudged = false; return; }
    waitedMs += step;
    if (waitedMs >= 20000 && !nudged) { nudged = true; globalThis.StudioCloud?.reconnectCloud?.(); return; }
    if (waitedMs < 75000 || globalThis.__botBusy?.()) return;
    let last = 0;
    try { last = Number(sessionStorage.getItem(RELOAD_KEY)) || 0; } catch (_) {}
    if (now - last < 5 * 60000) return;
    try { sessionStorage.setItem(RELOAD_KEY, String(now)); } catch (_) {}
    location.reload();
  }, 1000);
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt > 30000 && !globalThis.__botConnected?.() && document.body.classList.contains("phone-connecting")) globalThis.StudioCloud?.reconnectCloud?.();
    hiddenAt = 0;
  });

  // The header's right side, as ChatGPT's: one glass pill with new chat and ⋯. ⋯ opens the chat's
  // settings: the panel's own permission mode, model, effort and usage controls, moved there
  // from the composer (moving keeps chat.js's hold on them), each on a labelled row.
  const MORE = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></svg>';
  function settingsSheet() {
    const newChat = document.getElementById("new-chat-btn");
    const mode = document.getElementById("mode-btn");
    const model = document.querySelector(".composer-toolbar > .model-picker:not(.effort-picker)");
    const effort = document.getElementById("effort-picker");
    const usage = document.querySelector(".usage-picker");
    if (!newChat || !mode || !model || !effort || !usage || document.querySelector(".phone-sheet")) return;
    const more = document.createElement("button");
    more.type = "button";
    more.className = "phone-more";
    more.innerHTML = MORE;
    more.setAttribute("aria-label", "Chat settings");
    const pill = document.createElement("div");
    pill.className = "phone-pill";
    newChat.replaceWith(pill);
    pill.append(newChat, more);

    const sheet = document.createElement("div");
    sheet.className = "phone-sheet";
    sheet.hidden = true;
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", "Chat settings");
    const row = (label, ...nodes) => {
      const r = document.createElement("div");
      r.className = "phone-sheet-row";
      const l = document.createElement("span");
      l.className = "phone-sheet-label";
      l.textContent = label;
      r.append(l, ...nodes);
      sheet.appendChild(r);
    };
    row("Permissions", mode, document.getElementById("mode-menu") || "");
    row("Model", model);
    row("Effort", effort);
    row("Usage", usage);
    document.body.appendChild(sheet);
    const close = () => { sheet.hidden = true; };
    more.addEventListener("click", (e) => { e.stopPropagation(); sheet.hidden = !sheet.hidden; });
    document.addEventListener("pointerdown", (e) => {
      if (!sheet.hidden && !sheet.contains(e.target) && !more.contains(e.target)) close();
    }, true);
    addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  }

  // What this phone does with the page's size, measured twice per launch and sent to /pwa/diag
  // (the server keeps those requests in a file only DIAG_TOKEN reads, Web/pwa/Caddyfile): iOS
  // changes how Home Screen apps are sized, and nobody here holds the phone. Sizes, the status
  // bar setting and the iOS version only.
  async function diag(at) {
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;left:0;top:0;width:1px;visibility:hidden;pointer-events:none;" +
      "height:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)";
    document.body.appendChild(probe);
    const h = (css) => { probe.style.height = css; return Math.round(probe.getBoundingClientRect().height); };
    const safeTop = h("env(safe-area-inset-top)"), safeBottom = Math.round(parseFloat(getComputedStyle(probe).paddingBottom) || 0);
    const info = {
      at, build: (await caches?.keys?.().catch(() => []) || []).join(","),
      bar: document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.content || "",
      standalone: matchMedia("(display-mode: standalone)").matches || !!navigator.standalone,
      os: (/OS (\d+[_\d]*)/.exec(navigator.userAgent) || [])[1] || "",
      screen: [screen.width, screen.height], inner: [innerWidth, innerHeight], dpr: devicePixelRatio,
      vv: vv ? [Math.round(vv.width), Math.round(vv.height), Math.round(vv.offsetTop)] : null,
      root: document.documentElement.clientHeight, safe: [safeTop, safeBottom],
      vh: h("100vh"), dvh: h("100dvh"), lvh: h("100lvh"), svh: h("100svh"),
      body: Math.round(document.body.getBoundingClientRect().bottom),
      composer: Math.round(document.querySelector(".composer")?.getBoundingClientRect().bottom || 0),
      kb: getComputedStyle(root).getPropertyValue("--kb").trim(),
    };
    probe.remove();
    fetch("/pwa/diag?d=" + encodeURIComponent(JSON.stringify(info)), { cache: "no-store" }).catch(() => {});
  }
  function measure() {
    setTimeout(() => diag("0.4s"), 400);
    setTimeout(() => diag("2s"), 2000);
  }
  if (!desk) { if (document.readyState === "complete") measure(); else addEventListener("load", measure, { once: true }); }

  // The chat list: newest activity first, open and past chats together (build.sh's hook in
  // chat.js). A stable sort, so chats with the same time keep the panel's order.
  // One row per Claude session: a past chat whose session is open in a tab, or listed twice (the
  // host's list of chats can add one before the open tab has saved its session), shows once.
  // An open tab still called "New chat" (another app's chat, open here before its name came)
  // takes the name of the past chat it hides.
  window.__botChatOrder = (rows) => {
    const seen = new Set(rows.filter((r) => r.open && r.chat?.sessionId).map((r) => r.chat.sessionId));
    const names = new Map(rows.filter((r) => !r.open && r.item?.sessionId && r.item.title).map((r) => [r.item.sessionId, r.item.title]));
    for (const r of rows) {
      const name = r.open && !r.chat?.titleEdited && (!r.chat?.title || r.chat.title === "New chat") && names.get(r.chat?.sessionId);
      // The chat itself too: the panel names an unnamed chat after the next prompt sent from here.
      if (name) { r.title = name; r.chat.title = name; }
    }
    // Two open chats on one conversation (until __botApplyChatBook makes them one): the one on
    // screen is listed.
    const openRow = new Map();
    for (const r of rows) {
      const sid = r.open && r.chat?.sessionId;
      if (sid && (!openRow.has(sid) || r.chat.messagesEl?.classList.contains("hidden") === false)) openRow.set(sid, r);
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
    const times = globalThis.__botChatTimes;
    const when = (r) => {
      const sid = r.open ? r.chat?.sessionId : r.item?.sessionId;
      return (sid && times?.get(sid)) || r.ts || 0;
    };
    return out.sort((a, b) => when(b) - when(a));
  };
  // Claude Code calls its default model "Default (recommended)": the button and menu say Default.
  function plainModel() {
    for (const root of document.querySelectorAll("#model-btn, #model-menu")) {
      if (!/\(recommended\)/i.test(root.textContent)) continue;
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let t = walk.nextNode(); t; t = walk.nextNode()) if (/\s*\(recommended\)/i.test(t.nodeValue)) t.nodeValue = t.nodeValue.replace(/\s*\(recommended\)/gi, "");
    }
  }
  new MutationObserver(plainModel).observe(document.body, { subtree: true, childList: true, characterData: true });

  // A long press on a chat in the list opens its menu, as in the ChatGPT app: the row lifts over
  // a blurred list, Rename and Delete under it. The row's own buttons (rename, close, delete)
  // and its time don't show on a phone (phone.css); the menu clicks those hidden buttons.
  const ROW_ICONS = {
    rename: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z"/></svg>',
    del: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4h6v3"/></svg>',
  };
  let rowMenu = null;
  function closeRowMenu() {
    if (!rowMenu) return;
    rowMenu.remove();
    rowMenu = null;
  }
  function deleteRow(row) {
    // The conversation as a whole (Web/pwa/chat-sync.inc.js): an open chat by its id, a past one
    // by its bookmark's.
    const id = row.dataset.chatId || row.querySelector("[data-bookmark-for]")?.dataset.bookmarkFor;
    if (id && globalThis.__botDeleteChat?.(id)) return;
    const list = row.parentElement;
    if (!list) return;
    const past = () => [...list.querySelectorAll(".chat-menu-item:not(.is-open)")];
    const titleOf = (r) => r.querySelector(".chat-menu-row-title")?.textContent;
    const title = titleOf(row);
    const open = row.classList.contains("is-open");
    const before = past().map(titleOf);
    row.querySelector(".chat-menu-del")?.click();
    if (!open) return;
    // An open chat's button only closes it: it comes back as a past chat, and that row's button
    // forgets it. The past chats are the same list plus that one row; find where it went in.
    const after = past();
    let i = 0;
    while (i < before.length && titleOf(after[i]) === before[i]) i++;
    if (after.length === before.length + 1 && titleOf(after[i]) === title) after[i].querySelector(".chat-menu-del")?.click();
  }
  // at: the pointer of a right click (a computer): the menu opens there, the page untouched.
  function openRowMenu(row, at) {
    closeRowMenu();
    const r = row.getBoundingClientRect();
    const box = document.createElement("div");
    box.className = "phone-row-menu";
    box.innerHTML = '<div class="phone-row-menu-card"></div><div class="phone-row-menu-list" role="menu"></div>';
    const card = box.firstChild;
    card.textContent = row.querySelector(".chat-menu-row-title")?.textContent || "";
    const list = box.lastChild;
    const item = (name, label, run, cls) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "phone-row-menu-item" + (cls ? " " + cls : "");
      b.setAttribute("role", "menuitem");
      b.innerHTML = ROW_ICONS[name] + "<span></span>";
      b.lastChild.textContent = label;
      b.addEventListener("click", (e) => { e.stopPropagation(); closeRowMenu(); run(); });
      list.appendChild(b);
    };
    // The list may have been drawn again since the menu opened (the chat under the pointer
    // opened, another app moved a chat): act on the row that shows that chat now.
    const id = row.dataset.chatId || row.querySelector("[data-bookmark-for]")?.dataset.bookmarkFor;
    const live = () => (id && [...document.querySelectorAll(".chat-menu-item")].find((r) =>
      r.dataset.chatId === id || r.querySelector("[data-bookmark-for]")?.dataset.bookmarkFor === id)) || row;
    item("rename", "Rename", () => live().querySelector(".chat-menu-rename")?.click());
    item("del", "Delete", () => deleteRow(live()), "danger");
    box.addEventListener("click", (e) => { if (e.target === box) closeRowMenu(); });
    box.addEventListener("touchmove", (e) => e.preventDefault(), { passive: false });
    document.body.appendChild(box);
    // The card where the row was, the menu under it; both move up when the menu would run off
    // the bottom.
    if (at) {
      const m = list.getBoundingClientRect();
      list.style.cssText = `top:${Math.max(4, Math.min(at.y, innerHeight - m.height - 4))}px;left:${Math.max(4, Math.min(at.x, innerWidth - m.width - 4))}px`;
      // Any other click, right click, Escape, scroll or leaving the window closes it.
      box.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); closeRowMenu(); });
      rowMenu = box;
      return;
    }
    const menuH = list.getBoundingClientRect().height;
    const bottom = innerHeight - 50;
    const top = Math.max(r.top, 0) - Math.max(0, r.top + r.height + 8 + menuH - bottom);
    card.style.cssText = `top:${top}px;left:${r.left}px;width:${r.width}px;min-height:${r.height}px`;
    list.style.cssText = `top:${top + r.height + 8}px;left:${r.left}px`;
    rowMenu = box;
  }
  let press = null;
  let held = false; // the finger that held a row is still down
  let swallowUntil = 0;
  document.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    const row = e.target.closest?.(".chat-menu-item");
    clearTimeout(press?.timer);
    press = null;
    if (!t || e.touches.length > 1 || !row || row.classList.contains("editing")) return;
    press = { x: t.clientX, y: t.clientY, row, timer: setTimeout(() => { held = true; press = null; openRowMenu(row); }, 450) };
  }, { passive: true, capture: true });
  document.addEventListener("touchmove", (e) => {
    const t = e.touches[0];
    if (press && t && Math.hypot(t.clientX - press.x, t.clientY - press.y) > 10) { clearTimeout(press.timer); press = null; }
  }, { passive: true, capture: true });
  for (const type of ["touchend", "touchcancel"]) {
    document.addEventListener(type, (e) => {
      if (press) { clearTimeout(press.timer); press = null; }
      if (!held) return;
      // The finger lifting after a long press is not a tap on the row.
      held = false;
      swallowUntil = Date.now() + 500;
      if (e.cancelable) e.preventDefault();
    }, { passive: false, capture: true });
  }
  document.addEventListener("click", (e) => {
    // Only the finger's own click: the menu's actions click the row's hidden buttons in code.
    if (!e.isTrusted || Date.now() > swallowUntil || e.target.closest?.(".phone-row-menu")) return;
    swallowUntil = 0;
    e.stopImmediatePropagation();
    e.preventDefault();
  }, true);
  // A Mac's right click can be a Ctrl-click (and WebKit may still send its click): neither, nor a
  // click while a chat's menu is open or just after it opened, opens the chat under it.
  let menuAt = 0;
  for (const type of ["click", "pointerdown", "mousedown"]) {
    document.addEventListener(type, (e) => {
      if (!e.isTrusted || !e.target.closest?.(".chat-menu-item") || e.target.closest?.(".phone-row-menu")) return;
      if (!(e.ctrlKey || e.button === 2 || rowMenu || Date.now() - menuAt < 700)) return;
      e.stopImmediatePropagation();
      if (type !== "pointerdown") e.preventDefault();
    }, true);
  }
  // A mouse (and the tests): the right button.
  document.addEventListener("contextmenu", (e) => {
    const row = e.target.closest?.(".chat-menu-item");
    if (!row) return;
    menuAt = Date.now();
    e.preventDefault();
    if (row.classList.contains("editing")) return;
    openRowMenu(row, desk ? { x: e.clientX, y: e.clientY } : null);
  }, true);
  if (desk) {
    addEventListener("keydown", (e) => { if (e.key === "Escape" && rowMenu) { e.preventDefault(); closeRowMenu(); } }, true);
    addEventListener("blur", closeRowMenu);
    document.addEventListener("scroll", closeRowMenu, true);
  }

  // chat.js builds the panel after load: dress it once its parts are there.
  const watch = new MutationObserver(() => dress());
  // On a computer the list's top reads as ChatGPT's: the name with search (search.js's window)
  // and close on its right, then the workspace's routines and apps (desk-lists.js), "New chat"
  // as a row (the panel's +), then the chats.
  const SEARCH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';
  function deskNav() {
    const head = document.querySelector(".chat-menu-head");
    if (!head) return false;
    const title = head.querySelector(".chat-menu-title");
    if (title && title.textContent !== "Lizard Bot") title.textContent = "Lizard Bot";
    if (document.querySelector(".desk-nav")) return true;
    const nav = document.createElement("div");
    nav.className = "desk-nav";
    const item = (icon, label, run) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "desk-nav-item";
      b.innerHTML = icon + "<span>" + label + "</span>";
      b.addEventListener("click", run);
      nav.appendChild(b);
    };
    item(ICON.compose, "New chat", () => document.getElementById("new-chat-btn")?.click());
    head.after(nav);
    // Close the list (the button on its top right, or Ctrl/⌘ ⇧ S, as ChatGPT); the chat's top
    // bar then has open and new chat on its left. Remembered in this browser.
    const side = (cls) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "desk-side-btn " + cls;
      const [title, label, icon, run] = {
        "desk-new": ["New chat", "New chat", ICON.compose, () => document.getElementById("new-chat-btn")?.click()],
        "desk-search": ["Search chats and files", "Search chats and files", SEARCH, () => window.__botSearch?.open()],
      }[cls] || ["Toggle the chat list (Ctrl ⇧ S)", "Toggle the chat list", SIDE, () => collapse(!document.body.classList.contains("desk-collapsed"))];
      b.title = title;
      b.setAttribute("aria-label", label);
      b.innerHTML = icon;
      b.addEventListener("click", run);
      return b;
    };
    head.append(side("desk-search"), side("desk-close"));
    const bar = document.querySelector(".chat-subbar");
    if (bar) bar.prepend(side("desk-open"), side("desk-new"));
    return true;
  }
  const SIDE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M9.5 4.5v15"/></svg>';
  function collapse(on) {
    document.body.classList.toggle("desk-collapsed", on);
    try { localStorage.setItem("lizardBot.deskCollapsed", on ? "1" : ""); } catch (_) {}
  }
  if (desk) {
    try { if (localStorage.getItem("lizardBot.deskCollapsed")) document.body.classList.add("desk-collapsed"); } catch (_) {}
    addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === "KeyS") { e.preventDefault(); collapse(!document.body.classList.contains("desk-collapsed")); }
    }, true);
  }
  function dress() {
    if (desk) { if (deskNav()) watch.disconnect(); return; }
    headerIcons(); newChatRow(); settingsSheet();
    if (document.querySelector(".phone-new-chat") && document.getElementById("new-chat-btn")?.dataset.phone && document.getElementById("attach-file-btn")?.dataset.phone && document.querySelector(".phone-sheet")) watch.disconnect();
  }
  watch.observe(document.body, { childList: true, subtree: true });
  addEventListener("load", () => { dress(); installHint(); });
  if (document.readyState === "complete") { dress(); installHint(); }
})();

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
  const root = document.documentElement;
  const vv = window.visualViewport;
  // The keyboard is what the visible height lost while a field has focus, against the height it
  // had without one (per orientation): innerHeight is no measure, as iOS 26 Home Screen apps can
  // report it apart from the visible height with no keyboard at all.
  const full = { portrait: 0, landscape: 0 };
  const typing = () => { const e = document.activeElement; return !!e && (/^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName) || e.isContentEditable); };
  function fit() {
    if (scrollY || vv?.offsetTop) scrollTo(0, 0);
    const side = innerWidth > innerHeight ? "landscape" : "portrait";
    const h = vv ? vv.height : innerHeight;
    if (!typing() || h > full[side]) full[side] = h;
    const kb = typing() ? Math.max(0, Math.round(full[side] - h)) : 0;
    root.style.setProperty("--kb", (kb > 80 ? kb : 0) + "px");
    document.body.classList.toggle("keyboard-open", kb > 80);
  }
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
    if (document.getElementById("chat-menu")?.getAttribute("aria-hidden") === "false") document.getElementById("menu-btn")?.click();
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
    pin = { box, row };
    const want = fitTail();
    box.scrollTop = want;
    requestAnimationFrame(() => { if (pin?.row === row) box.scrollTop = fitTail(); });
  }
  new MutationObserver((records) => {
    if (sentAt && Date.now() - sentAt < 5000) {
      for (const r of records) {
        for (const n of r.addedNodes) {
          if (n.nodeType !== 1 || !n.matches(".msg.msg-user:not(.queued)") || n.hidden) continue;
          const box = n.parentElement;
          if (!box?.classList.contains("chat-messages") || box.classList.contains("hidden")) continue;
          sentAt = 0;
          pinMessage(box, n);
          return;
        }
      }
    }
    // Now, before the frame is drawn: the panel may already have scrolled to the new bottom,
    // and a shorter tail pulls the view back to the message.
    if (pin) fitTail();
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
  addEventListener("resize", () => fitTail());
  document.addEventListener("click", (e) => {
    if (e.target?.closest?.("#send-btn") && draft()) sentAt = Date.now();
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !matchMedia("(pointer: coarse)").matches && e.target?.id === "composer-input" && draft()) sentAt = Date.now();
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
  function watchCloud() {
    if (!status.isConnected) document.body.appendChild(status);
    const gate = [...document.querySelectorAll(".chat-shell .cloud-gate, #chat-onboarding.cloud-mode")].find((g) => !g.classList.contains("hidden") && g.querySelector(".cloud-ob"));
    const connecting = gate && !gate.querySelector(".cloud-ob-actions .cloud-btn");
    // Then the open chat's history, still on its way.
    const loading = !connecting && [...document.querySelectorAll(".chat-messages:not(.hidden) .history-more")].some((b) => b.disabled && !b.hidden);
    const waiting = connecting || loading;
    const title = connecting ? gate.querySelector("h2")?.textContent || "" : "";
    const text = loading ? "Loading" : /wak/i.test(title) ? "Waking up" : /set/i.test(title) ? "Starting" : "Connecting";
    // Only real changes: this runs from a MutationObserver, which its own writes would wake.
    if (waiting && status.textContent !== text) status.textContent = text;
    if (status.hidden === !!waiting) status.hidden = !waiting;
    if (document.body.classList.contains("phone-connecting") !== !!connecting) document.body.classList.toggle("phone-connecting", !!connecting);
  }
  new MutationObserver(watchCloud).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });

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
  if (document.readyState === "complete") measure(); else addEventListener("load", measure, { once: true });

  // chat.js builds the panel after load: dress it once its parts are there.
  const watch = new MutationObserver(() => dress());
  function dress() {
    headerIcons(); newChatRow(); settingsSheet();
    if (document.querySelector(".phone-new-chat") && document.getElementById("new-chat-btn")?.dataset.phone && document.getElementById("attach-file-btn")?.dataset.phone && document.querySelector(".phone-sheet")) watch.disconnect();
  }
  watch.observe(document.body, { childList: true, subtree: true });
  addEventListener("load", () => { dress(); installHint(); });
  if (document.readyState === "complete") { dress(); installHint(); }
})();

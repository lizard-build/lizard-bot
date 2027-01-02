"use strict";
// Lizard Crew on a phone: what phone.css can't do alone.
//   - The keyboard: iOS keeps the page's height and slides it up under the keyboard. The page's
//     bottom edge moves up by the keyboard's height instead (--kb), so the header stays put and
//     the composer and the chat ride on the keyboard, up and down, as in Telegram.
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
  const sideOf = () => (innerWidth > innerHeight ? "landscape" : "portrait");
  // iOS tells the page of the keyboard late: the composer stood still behind it on its way up, and
  // dropped to the foot of the screen before it on its way down. So the move starts with the tap,
  // to the height the keyboard had last time, and with the field's blur. The iPhone app knows more:
  // it says where the keyboard goes in the moment it starts (Panel.swift, __botKeyboard).
  const told = !!window.__botIOS?.keyboard;
  const KEPT = "lizardBot.keyboard";
  let kept = {}; // orientation -> the keyboard's height
  try { kept = JSON.parse(localStorage.getItem(KEPT)) || {}; } catch {}
  function keep(side, h) {
    if (kept[side] === h) return;
    if (h) kept[side] = h; else delete kept[side];
    try { localStorage.setItem(KEPT, JSON.stringify(kept)); } catch {}
  }
  let guess = 0; // the timer of a move that iOS has not confirmed yet
  let left = 0; // when the last field lost the focus
  function fit() {
    if (desk) return;
    if (scrollY || vv?.offsetTop) scrollTo(0, 0);
    const side = sideOf(), h = vv ? vv.height : innerHeight;
    // Just after a blur the keyboard is still there: that height is not the full one.
    if (h > full[side] || !typing() && Date.now() - left > 600) full[side] = h;
    if (told) return;
    const kb = typing() ? Math.max(0, Math.round(full[side] - h)) : 0;
    if (kb > 80) {
      clearTimeout(guess);
      guess = 0;
      keep(side, kb);
      keyboardTo(kb);
    } else if (!guess) keyboardTo(0);
  }
  function expectKeyboard() {
    const side = sideOf();
    if (told || !kept[side] || goal) return;
    clearTimeout(guess);
    // None came (a keyboard on Bluetooth): back down, and no guess the next time.
    guess = setTimeout(() => { guess = 0; keep(side, 0); fit(); }, 900);
    keyboardTo(kept[side]);
  }
  window.__botKeyboard = (h, at) => {
    if (desk) return;
    // As tall as the screen is no keyboard: an app from before 2027-01-02 says so when iOS gives the
    // keyboard an empty frame (a photo was picked), and the page shrank to nothing, all dark.
    const go = () => keyboardTo(typing() && h > 80 && h < innerHeight * 0.8 ? Math.round(h) : 0, at);
    clearTimeout(pressed?.timer);
    if (pressed) Object.assign(pressed, { go, timer: setTimeout(clicked, 80) }); else go();
  };
  // A tap's click comes after its touchend, at the same place on the screen. With the message box
  // gone from there it lands on what is under it, and that takes the focus and the keyboard away: so
  // the move waits for the click.
  let pressed = null; // { go, timer }: a tap on a field whose click is not here yet
  function clicked() {
    const { go, timer } = pressed || {};
    clearTimeout(timer);
    pressed = null;
    go?.();
  }
  document.addEventListener("click", (e) => { if (pressed && e.target?.matches?.(BOX)) setTimeout(clicked); }, true);

  // The keyboard's own curve, measured on a film of Telegram on an iPhone: within 1% on every frame.
  const UP = { duration: 400, easing: "cubic-bezier(0.266, 0.99, 0.316, 0.994)" };
  const DOWN = { duration: 350, easing: "cubic-bezier(0.256, 0.61, 0.181, 1.027)" };
  // What rides on it: [what moves, what of it is measured].
  const RIDERS = [
    ["#chat-stack > .chat-messages:not(.hidden)"], [".chat-shell .composer", ".composer-box"], [".phone-end.on"], [".bot-inc-empty"],
    [".bot-room-list"], [".bot-room-foot", ".bot-room-box"], [".phone-search-bar"], [".bot-dialog[open]"],
  ];
  const LISTS = ".chat-messages, .bot-room-list";
  let goal = 0; // the keyboard's height at the end of the move
  let laid = 0; // the one the page is laid out for
  let ride = null; // { moves, timer }: a move on its way
  // Where a rider is drawn now; of a list, where its words are.
  function placeOf([el, part]) {
    const r = part.getBoundingClientRect();
    return el.matches(LISTS) ? r.top - el.scrollTop : r.bottom;
  }
  function lay(kb) {
    if (kb === laid) return;
    const list = openBox(), room = document.querySelector(".bot-room-list");
    // Its place from before the new height (place() reads it).
    if (list && (seen.get(list)?.height ?? list.clientHeight) === list.clientHeight) note(list);
    const end = room?.clientHeight && gapOf(room) < 4, was = laid;
    laid = kb;
    root.style.setProperty("--kb", kb + "px");
    document.body.classList.toggle("keyboard-open", kb > 0);
    sizeComposer();
    if (list) place(list);
    if (end) room.scrollTop = room.scrollHeight;
    // A window or a form got shorter: the field being typed in stays in sight.
    if (kb && !was) inSight(document.activeElement);
  }
  // The page is laid out once, and what moves is only drawn elsewhere on the way, by the
  // compositor: no layout in any frame. On the way it has the taller layout of the two (up: the one
  // from before, down: the new one), so nothing is missing at an edge.
  function keyboardTo(kb, at = Date.now()) {
    if (kb === goal) return;
    const { duration, easing } = kb > goal ? UP : DOWN;
    const up = kb > laid;
    goal = kb;
    const riders = RIDERS.map(([what, part]) => {
      const el = [...document.querySelectorAll(what)].find((e) => e.getClientRects().length);
      return el && [el, part && el.querySelector(part) || el];
    }).filter(Boolean);
    const from = riders.map(placeOf);
    stopRide();
    const low = Math.min(laid, kb), list = openBox(), top = list?.scrollTop;
    let to;
    if (up) {
      lay(kb);
      to = riders.map(placeOf);
      lay(low);
      if (list && list.scrollTop !== top) { list.scrollTop = top; note(list); }
    } else lay(kb);
    const base = riders.map(placeOf);
    to ||= base;
    document.body.classList.add("keyboard-moves");
    // The app's word took a moment to get here: the keyboard is already on its way. One time for all:
    // a millisecond between the chat and the composer is 2 px.
    const late = Math.min(100, Math.max(0, Date.now() - at));
    const moves = [];
    riders.forEach(([el], i) => {
      const a = from[i] - base[i], b = to[i] - base[i];
      if (Math.abs(a - b) < 0.5) return;
      const move = el.animate([{ transform: `translateY(${a}px)` }, { transform: `translateY(${b}px)` }], { duration, easing, fill: "both" });
      move.currentTime = late;
      moves.push(move);
    });
    const me = ride = { moves, timer: 0 };
    const land = () => { if (ride !== me) return; stopRide(); lay(goal); };
    if (moves.length) moves[0].onfinish = land;
    me.timer = setTimeout(land, duration + (moves.length ? 150 : 0)); // a page in the background draws no frames
  }
  function stopRide() {
    if (!ride) return;
    clearTimeout(ride.timer);
    for (const m of ride.moves) m.cancel();
    ride = null;
    document.body.classList.remove("keyboard-moves");
  }
  function inSight(field) { if (field.closest?.(".bot-dialog-body, .bot-side-body")) field.scrollIntoView({ block: "nearest" }); }
  // With the keyboard up, iOS lets a drag move the whole page (the part behind the keyboard is
  // still page): past the end of the chat, on the header or the composer. fit() then puts the page
  // back at once, and the screen jerks. So such a drag is stopped: a scroller that can still
  // scroll that way takes it, anything else does not move. A long press in the composer (picking
  // text) is left alone.
  const SCROLLERS = ".chat-messages, .chat-menu-list, .bot-roster, .bot-room-list, .bot-side-body, .bot-dialog-body, .bot-col-list, .bot-task-text, .phone-sheet, .phone-viewer-body, .phone-search-list, .phone-viewer-text, .phone-toast span, .slash-menu, .model-menu, .effort-menu, .usage-menu, .mode-menu, textarea";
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
  // iOS moves the page up to show a field the keyboard would cover. fit() puts it back, and with
  // that the header and the chat dropped by half a screen and rose again each time the keyboard
  // came. A focus with preventScroll moves nothing, so a tap on the message box gives it one just
  // before the browser would; the caret's place and the click stay the browser's. A focus from
  // code (the panel's, when a chat opens) brings no keyboard: the tap then starts from none.
  // A chat's box and a group's, and the fields of the bots' windows and pages.
  const BOX = "#composer-input, .bot-room-field, .bot-task-text, :is(.bot-dialog-body, .bot-side-body) :is(textarea, input:not([type]), input[type=text], input[type=password], input[type=url])";
  let tapped = false; // the message box has the focus of a tap
  document.addEventListener("focusout", (e) => { if (e.target?.matches?.(BOX)) tapped = false; }, true);
  document.addEventListener("touchend", (e) => {
    const box = e.target, t = e.changedTouches[0];
    if (desk || !box?.matches?.(BOX) || !drag || !t) return;
    // A drag scrolls the text, a long press picks some of it.
    if (Date.now() - drag.at > 450 || Math.hypot(t.clientX - drag.x, t.clientY - drag.y) > 10) return;
    if (document.activeElement === box) {
      if (tapped || document.body.classList.contains("keyboard-open")) return;
      box.blur();
    }
    box.focus({ preventScroll: true });
    tapped = true;
    clearTimeout(pressed?.timer);
    // No click within that time (iOS took the tap for something else): the page hears of the
    // keyboard as it always did.
    pressed = { go: expectKeyboard, timer: setTimeout(() => { pressed = null; }, 400) };
    if (document.body.classList.contains("keyboard-open")) inSight(box);
  }, { passive: true, capture: true });
  // A focus from code brings no keyboard until something else asks for one. The menu of "Add a file"
  // did: in the iPhone app the keyboard then moved the menu, the menu called the keyboard, without
  // end, and iOS closed the app. So that focus goes as the finger comes down.
  document.addEventListener("pointerdown", (e) => {
    if (desk || !e.target.closest?.("#attach-file-btn") || document.body.classList.contains("keyboard-open")) return;
    if (typing()) document.activeElement.blur();
  }, { passive: true, capture: true });
  // The message box swells under the finger (phone.css, box-pressed): 8 px at each side, and by less
  // than one at the top and the foot. A quick tap plays it to its full size too.
  let swollen = null; // { holder, since }
  document.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    const box = !desk && e.touches.length === 1 && e.target.closest?.(".composer-box, .bot-room-box");
    if (!box || e.target.closest("button") || e.target !== box && !e.target.closest(".composer-input-wrap, .bot-room-field")) return;
    const holder = box.parentElement, r = box.getBoundingClientRect(), w = box.offsetWidth, h = box.offsetHeight;
    if (swollen) clearTimeout(swollen.timer);
    for (const [name, value] of [["--swell-x", (w + 16) / w], ["--swell-y", (h + 1.7) / h], ["--touch-x", t.clientX - r.left + "px"], ["--touch-y", t.clientY - r.top + "px"]]) holder.style.setProperty(name, value);
    holder.classList.add("box-pressed");
    swollen = { holder, since: performance.now(), timer: 0 };
  }, { passive: true, capture: true });
  for (const kind of ["touchend", "touchcancel"]) addEventListener(kind, (e) => {
    const me = swollen;
    if (!me || e.touches.length) return;
    clearTimeout(me.timer);
    me.timer = setTimeout(() => { me.holder.classList.remove("box-pressed"); if (swollen === me) swollen = null; }, Math.max(0, 130 - (performance.now() - me.since)));
  }, { passive: true, capture: true });
  addEventListener("focusin", () => setTimeout(fit, 50));
  // In a task of its own: from one field to another the focus is nowhere for a moment.
  addEventListener("focusout", () => {
    left = Date.now();
    if (pressed) { clearTimeout(pressed.timer); pressed = null; }
    setTimeout(() => { if (!typing()) { clearTimeout(guess); guess = 0; } fit(); });
    setTimeout(fit, 700);
  });
  vv?.addEventListener("resize", fit);
  vv?.addEventListener("scroll", fit);
  addEventListener("resize", fit);
  fit();

  // Safari before 26.2 has no `scrollend`, and the panel takes the list as closed only when it hears
  // one: the first tap on the chat then went to the list's cover. Said here once the list stands
  // still with no finger on it.
  if (!desk && !("onscrollend" in window)) {
    let timer = 0, fingers = 0;
    const count = (e) => { fingers = e.touches.length; };
    for (const kind of ["touchstart", "touchend", "touchcancel"]) addEventListener(kind, count, { passive: true, capture: true });
    const still = (el, x) => { timer = setTimeout(() => { if (fingers || el.scrollLeft !== x) return still(el, el.scrollLeft); el.dispatchEvent(new Event("scrollend")); }, 90); };
    addEventListener("scroll", (e) => { if (!e.target.matches?.(".chat-menu-viewport")) return; clearTimeout(timer); still(e.target, e.target.scrollLeft); }, { passive: true, capture: true });
  }

  // The panel's parts arrive together, in one task after load. What watches them starts then and
  // watches only them: these used to watch the whole page, so every streamed word and every row
  // of the list ran them all.
  const parts = [];
  function whenPanel(fn) { if (document.getElementById("settings-body")) fn(); else parts.push(fn); }
  const panelParts = new MutationObserver(() => {
    if (!document.getElementById("settings-body")) return;
    panelParts.disconnect();
    for (const fn of parts.splice(0)) fn();
  });
  panelParts.observe(document.body, { childList: true, subtree: true });

  const ICON = {
    menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 9h16"/><path d="M4 15h10"/></svg>',
    group: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="22" height="22" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    compose: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6"/><path d="M17.6 3.4a2 2 0 0 1 2.9 2.9L12 14.8l-3.8.9.9-3.8z"/></svg>',
    bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="18" height="18" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10.3 20a2 2 0 0 0 3.4 0"/></svg>',
  };

  const still = matchMedia("(prefers-reduced-motion: reduce)");
  // A window that closes goes the way it came, instead of being gone at once. To the code it is
  // closed already (hidden, or out of its variable); only its picture leaves, and takes no touches.
  // It starts from where a finger left it. `then` runs once it is out of sight.
  const LEAVE = {
    aside: [{ transform: "translateX(100%)" }, 260, "cubic-bezier(0.3, 0.6, 0.2, 1)"],
    fade: [{ opacity: 0 }, 160, "ease-out"],
    shrink: [{ opacity: 0, transform: "scale(0.92)" }, 150, "ease-out"],
  };
  const leaving = new WeakMap(); // an element -> what ends its leaving now
  function leave(el, way, then, ms) {
    leaving.get(el)?.();
    const [to, time, easing] = LEAVE[way];
    const end = () => {
      if (leaving.get(el) !== end) return;
      leaving.delete(el);
      clearTimeout(timer);
      el.classList.remove("phone-leaving");
      el.style.transform = "";
      move?.cancel();
      then?.();
    };
    leaving.set(el, end);
    let move = null, timer = 0;
    if (desk || still.matches || document.hidden) return end();
    el.classList.add("phone-leaving");
    move = el.animate(to, { duration: ms || time, easing, fill: "forwards" });
    move.onfinish = end;
    timer = setTimeout(end, (ms || time) + 200); // a page in the background draws no frames
  }
  // It opens again before it was gone.
  const stay = (el) => leaving.get(el)?.();
  // Settings are the panel's own: it only sets a class. This runs before a frame without them.
  if (!desk) whenPanel(() => {
    const own = document.getElementById("settings-overlay");
    let shut = own.classList.contains("hidden");
    new MutationObserver(() => {
      const now = own.classList.contains("hidden");
      if (now === shut) return;
      shut = now;
      if (now) leave(own, "fade"); else stay(own);
    }).observe(own, { attributes: true, attributeFilter: ["class"] });
  });
  const toastMarks = {
    success: '<circle cx="12" cy="12" r="9.5"/><path d="m8 12 2.7 2.7 5.5-5.5"/>',
    error: '<path d="M8 2h8l6 6v8l-6 6H8l-6-6V8zM12 8v5m0 3h.01"/>',
    info: '<circle cx="12" cy="12" r="9.5"/><path d="M12 11v5m0-9h.01"/>',
    loading: '<path d="M21 12a9 9 0 1 1-9-9"/>',
  };
  let removeToast;
  // act: { action, run, ms }: a button with that name, and how long there is to press it.
  function toast(text, type = "info", act = null) {
    removeToast?.();
    const el = document.createElement("div");
    el.className = "phone-toast";
    el.dataset.type = type;
    el.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${toastMarks[type] || toastMarks.info}</svg>
      <span role="status"></span>
      <button type="button" aria-label="Close notification"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button>`;
    const button = el.querySelector("button");
    let timer;
    if (act) {
      const undo = document.createElement("button");
      undo.type = "button";
      undo.className = "phone-toast-action";
      undo.textContent = act.action;
      undo.onmousedown = e => e.preventDefault();
      undo.onclick = () => { if (!el.inert) { remove(); act.run(); } };
      button.before(undo);
    }
    const remove = () => {
      clearTimeout(timer);
      el.remove();
      if (removeToast === remove) removeToast = null;
    };
    const dismiss = () => {
      if (!el.isConnected || el.inert) return;
      clearTimeout(timer);
      if (still.matches) return remove();
      el.inert = true;
      el.animate({ opacity: [1, 0], transform: ["none", "translateY(-8px)"] }, 150).onfinish = remove;
    };
    const schedule = () => {
      clearTimeout(timer);
      if (act) { timer = setTimeout(dismiss, Math.max(0, until - Date.now())); return; } // after it there is nothing to undo
      if (type === "loading" || el.inert || document.activeElement === button) return;
      if (matchMedia("(hover: hover)").matches && el.matches(":hover")) return;
      timer = setTimeout(dismiss, type === "success" ? 3000 : 5000);
    };
    const until = act && Date.now() + act.ms;
    removeToast = remove;
    button.onmousedown = e => e.preventDefault();
    button.onclick = dismiss;
    button.onkeydown = e => { if (e.key === "Escape") dismiss(); };
    el.onpointerenter = el.onpointerleave = button.onfocus = button.onblur = schedule;
    document.body.appendChild(el);
    el.querySelector("span").textContent = text;
    schedule();
    return dismiss;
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

  // The list's name: the section it belongs to; on a phone it opens the sections (app.js).
  const headName = window.__botSectionsHead;
  function newChatRow() {
    const foot = document.querySelector(".chat-menu-foot");
    if (!foot || document.querySelector(".phone-new-chat")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "phone-new-chat in-chats";
    btn.innerHTML = ICON.compose + "<span>New chat</span>";
    btn.addEventListener("click", () => { closeMenu(); setTimeout(() => document.getElementById("new-chat-btn")?.click(), 50); });
    const hat = document.createElement("button");
    hat.type = "button";
    hat.className = "phone-new-hat in-chats";
    hat.setAttribute("aria-label", "New incognito chat");
    hat.innerHTML = window.__botIncognito.HAT;
    hat.addEventListener("click", () => { closeMenu(); setTimeout(() => globalThis.__botIncognitoChat?.make(), 50); });
    const bot = document.createElement("button");
    bot.type = "button";
    bot.className = "phone-new-chat phone-new-bot in-bots";
    bot.innerHTML = ICON.plus + "<span>New bot</span>";
    bot.addEventListener("click", () => globalThis.__botBots?.create());
    const group = document.createElement("button");
    group.type = "button";
    group.className = "phone-new-hat bot-new-group in-bots";
    group.hidden = true;
    group.setAttribute("aria-label", "New group");
    group.innerHTML = ICON.group;
    group.addEventListener("click", () => globalThis.__botBots?.group());
    foot.prepend(btn, hat, bot, group);
    headName(document.querySelector(".chat-menu-title"));
  }

  // The hat on an empty chat makes it an incognito one, and back (incognito.inc.js): in the
  // header's pill on a phone, in the place of New chat, and at the end of the top bar on a computer.
  function hatButton(cls) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "bot-hat " + cls;
    btn.title = "Incognito chat";
    btn.setAttribute("aria-label", "Incognito chat");
    btn.setAttribute("aria-pressed", String(document.body.classList.contains("bot-incognito")));
    btn.innerHTML = window.__botIncognito.HAT;
    btn.addEventListener("mousedown", (e) => e.preventDefault()); // the keyboard stays up
    btn.addEventListener("click", () => globalThis.__botIncognitoChat?.toggle());
    return btn;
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
    row.className = "bot-set-row phone-push-row";
    row.innerHTML = '<span class="bot-set-main"><span class="bot-set-name">Push notifications</span><span class="bot-set-sub"></span></span>' +
      '<button type="button" class="settings-switch" role="switch" aria-label="Push notifications"><span class="settings-switch-knob"></span></button>';
    const sw = row.querySelector("button"), sub = row.querySelector(".bot-set-sub");
    const render = () => {
      const on = !!push.state.endpoint && push.state.subscribed;
      sw.classList.toggle("on", on);
      sw.setAttribute("aria-checked", String(on));
      sub.textContent = !push.supported() && window.__botIOS ? "Not in this version of the app yet." : push.supported()
        ? `On this ${desk ? "computer" : "phone"} when a chat finishes or needs you and the app is closed.`
        : desk ? "Not in this window. Turn them on in the app on your phone." : "Only in the app opened from the Home Screen.";
    };
    sw.addEventListener("click", async () => {
      try {
        if (sw.classList.contains("on")) await push.disable();
        else await push.enable();
      } catch (e) { toast(e?.message || String(e), "error"); }
      render();
    });
    push.onChange(render);
    render();
    list.prepend(row);
  }
  whenPanel(() => new MutationObserver(pushRow).observe(document.getElementById("settings-body"), { childList: true, subtree: true }));


  // Safari on an iPhone, not from the Home Screen: the app works, but notifications need the
  // installed app, and it opens full screen there.
  function installHint() {
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
    let dismissed = false;
    try { dismissed = localStorage.getItem("lizardBot.installHint") === "closed"; } catch (_) {}
    if (!ios || window.__botIOS || navigator.standalone || matchMedia("(display-mode: standalone)").matches || dismissed) return;
    const el = document.createElement("div");
    el.className = "phone-install";
    el.innerHTML = '<img src="/pwa/icons/apple-touch-icon.png" alt=""><div><b>Put Lizard Crew on your Home Screen</b>' +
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
    // Its section opens with it (sections.inc.js), once the panel is there.
    const until = Date.now() + 15000;
    const tryOpen = () => {
      if (window.__botSections) window.__botSections.open(id);
      else if (Date.now() < until) setTimeout(tryOpen, 300);
    };
    tryOpen();
  }
  window.__botPhone = { leave, stay, openChat, toast, holds: (box) => holds(box), tail: (box) => tailOf(box), touched: () => finger };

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

  // The chat ends above the composer however tall it grows (lines of text, the changes and tasks,
  // the setup chips): --composer-h is its height, the messages' bottom padding follows it. A chat
  // read to its end stays there: else its last lines went under what came.
  let composer = null;
  function sizeComposer() {
    if (!composer) return;
    const h = Math.ceil(composer.getBoundingClientRect().height);
    if (root.style.getPropertyValue("--composer-h") !== h + "px") root.style.setProperty("--composer-h", h + "px");
  }
  whenPanel(() => {
    const c = composer = document.querySelector(".composer");
    new ResizeObserver(() => {
      const h = Math.ceil(c.getBoundingClientRect().height);
      if (root.style.getPropertyValue("--composer-h") === h + "px") return;
      const box = !desk && document.querySelector(".chat-messages:not(.hidden)");
      const end = box && box.scrollHeight - box.clientHeight - box.scrollTop < 4;
      root.style.setProperty("--composer-h", h + "px");
      if (end) {
        fitTail(box);
        if (!glide) box.scrollTop = box.scrollHeight;
      }
      // Where the words are now, unless the list has a new height too: the keyboard's observer
      // needs their place from before it.
      if (box && seen.get(box)?.height === box.clientHeight) note(box);
    }).observe(c, { box: "border-box" }); // the keyboard takes the padding for the home bar away
    new MutationObserver(markDraft).observe(c, { subtree: true, attributes: true, attributeFilter: ["class"], childList: true });
  });
  window.addEventListener("rk-chat-view", markDraft); // another chat, with its own draft

  // The menus of the chips over the composer, the agent's and the branch's, open over their own chip
  // (phone.css reads --chip-x and --chip-up).
  document.addEventListener("click", (e) => {
    const chip = e.target.closest?.(".chat-setup > button");
    if (!chip) return;
    const row = chip.parentElement;
    row.style.setProperty("--chip-x", chip.offsetLeft + "px");
    row.style.setProperty("--chip-up", row.clientHeight - chip.offsetTop + "px");
  }, true);

  // How much of the chat's width its scrollbar takes (phone.css, --chat-bar). It can change while
  // the page is open: a Mac shows bars that take room once a mouse is plugged in.
  if (desk) {
    const bar = () => {
      const probe = document.createElement("div");
      probe.className = "chat-messages"; // the same bar as the chat's
      probe.style.cssText = "position:fixed;visibility:hidden;inset:0 auto auto 0;width:60px;height:60px;padding:0;overflow-y:scroll";
      document.body.append(probe);
      const w = probe.offsetWidth - probe.clientWidth + "px";
      probe.remove();
      if (root.style.getPropertyValue("--chat-bar") !== w) root.style.setProperty("--chat-bar", w);
    };
    bar();
    for (const type of ["resize", "focus"]) window.addEventListener(type, bar);
  }

  // One tap on the chat (or anywhere off the composer) puts the keyboard away, as in the ChatGPT
  // app; iOS keeps it up for a tap on text that is not a field. A tap, not a scroll: the finger
  // comes up where it went down (under 10 px), so the chat scrolls with the keyboard up.
  // Not a button that stands over the keyboard: it would move away before its click.
  let touch = null;
  document.addEventListener("touchstart", (e) => {
    const input = document.activeElement;
    const t = e.touches[0];
    touch = null;
    if (!t || e.touches.length > 1 || !input || !/^(TEXTAREA|INPUT)$/.test(input.tagName)) return;
    if (e.target.closest?.(".composer, .bot-task, .bot-room-foot, .bot-dialog button, .bot-side button, .phone-end, .phone-sheet, .phone-search-bar, .phone-toast, input, textarea, select, [contenteditable]")) return;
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
  // A finger takes the keyboard down, as in Telegram: from the chat over the composer's upper edge,
  // or from the composer itself. In search any drag of the results does.
  let pull = null; // { x, y, at, edge, box }
  document.addEventListener("touchstart", (e) => {
    pull = null;
    const t = e.touches[0], field = document.activeElement;
    if (desk || !goal || e.touches.length > 1 || !field?.matches("textarea, input")) return;
    const results = e.target.closest?.(".phone-search-list"), foot = e.target.closest?.(".composer, .bot-room-foot");
    if (!results && !foot && !e.target.closest?.(".chat-messages, .bot-room-list")) return;
    const box = !results && [...document.querySelectorAll(".composer-box, .bot-room-box")].find((b) => b.getClientRects().length);
    if (!results && !box) return;
    // The text of a long draft scrolls first.
    if (foot && field.contains(e.target) && field.scrollTop > 0) return;
    pull = { x: t.clientX, y: t.clientY, at: Date.now(), field, edge: results ? null : foot ? t.clientY + 36 : Math.max(box.getBoundingClientRect().top, t.clientY + 24), foot };
  }, { passive: true, capture: true });
  document.addEventListener("touchmove", (e) => {
    const t = e.touches[0];
    if (!pull || !t) return;
    const dx = Math.abs(t.clientX - pull.x), dy = t.clientY - pull.y;
    if (e.touches.length > 1 || pull.foot && Date.now() - pull.at > 450) { pull = null; return; } // slow, on the text: picking some of it
    if (dx > Math.abs(dy) || (pull.edge == null ? Math.abs(dy) < 12 : t.clientY < pull.edge)) return;
    if (document.activeElement === pull.field) pull.field.blur();
    pull = null;
  }, { passive: true, capture: true });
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

  // Scrolling, as in the ChatGPT app. A sent message glides to the top of the screen, under the
  // header, and Claude's answer starts right below it. Until the answer fills the screen, room
  // under it (.phone-room) keeps the message there. A longer answer grows out of
  // sight and does not pull the chat along; a round arrow over the composer goes to the end, and
  // a reader at the end follows the answer until a finger moves the chat up.
  // A chat's mode: "pinned" (the sent message at the top), "free" (the reader moved it), "follow"
  // (the end). None: opened and not touched, the panel keeps it at its end.
  let sentAt = 0;
  const modes = new WeakMap(); // a chat's list -> its mode
  const seen = new WeakMap(); // a chat's list -> { top, height, room, width, gap } when it last scrolled
  const pins = new Set(); // { box, row, text, delta, room, tail }: the last message sent in each chat
  let glide = null; // { box, to: "row" | "end", frame }: a scroll of ours on its way
  let finger = false, moved = false; // on the glass now; the last scroll was the reader's
  let bars = [];
  whenPanel(() => { bars = [...document.querySelectorAll(".chat-subbar")]; });
  const openBox = () => document.querySelector("#chat-stack > .chat-messages:not(.hidden)");
  const gapOf = (box) => box.scrollHeight - box.clientHeight - box.scrollTop;
  const wordsOf = (row) => (row.querySelector(".bubble") || row).textContent.replace(/\s+/g, " ").trim();
  function headerBottom(box) {
    const bar = bars.find((b) => b.offsetParent);
    const top = box.getBoundingClientRect().top;
    return Math.max(0, (bar ? bar.getBoundingClientRect().bottom : top) - top) + 16;
  }
  // The chat's pin. A reconnect in the middle of an answer draws the chat again, with new rows and
  // often a new list: the pin moves to the same message there. It used to be lost, and the message
  // fell to the bottom of the screen.
  function pinOf(box) {
    for (const p of pins) if (p.box === box && p.row.isConnected) return p;
    if (!pins.size || !box) return null;
    const row = [...box.querySelectorAll(":scope > .msg-user:not(.queued)")].pop();
    const words = row && wordsOf(row);
    for (const p of pins) {
      if (p.row.isConnected || p.box !== box && p.box.isConnected || p.text !== words) continue;
      const mode = modes.get(p.box);
      p.room?.remove();
      Object.assign(p, { box, row });
      if (mode) modes.set(box, mode);
      const back = () => {
        const want = fitTail(box);
        if (want == null || p.row !== row || box.querySelector(":scope > .perm-card")) return;
        if (mode === "pinned") box.scrollTop = want;
        else if (mode === "free" && p.delta != null && row.offsetTop >= p.delta) box.scrollTop = row.offsetTop - p.delta;
      };
      back();
      requestAnimationFrame(back); // the panel goes to the end once more, a frame after a replay
      return p;
    }
    return null;
  }
  function tailOf(box) {
    for (const p of pins) if (p.box === box && p.room?.parentNode === box) return p.tail;
    return 0;
  }
  // Sets the room under the answer; gives the scroll position that has the message at the top.
  function fitTail(box = openBox()) {
    const p = box?.clientHeight && pinOf(box);
    if (!p) return;
    const old = tailOf(box);
    // offsetTop, not the drawn place: the row may still be rising (phone-in-user).
    const want = Math.max(0, p.row.offsetTop - headerBottom(box));
    const tail = Math.max(0, Math.ceil(want - (box.scrollHeight - old - box.clientHeight)));
    if (desk || tail === old) return want;
    // An element of its own, drawn last (phone.css, order) but kept before the message, where no
    // code of the panel looks. A variable read by the list's ::after did not work: once it was not
    // inherited, Safari never gave ::after its new value; inherited, each change works out the
    // style of every message again.
    if (!p.room) {
      p.room = document.createElement("div");
      p.room.className = "phone-room";
      p.room.setAttribute("aria-hidden", "true");
    }
    p.tail = tail;
    p.room.style.height = tail + "px";
    if (!tail) p.room.remove();
    else if (p.room.nextSibling !== p.row) p.row.before(p.room);
    return want;
  }
  // Our own steps, not scrollTo({ behavior: "smooth" }): Safari jumps when the list has just grown,
  // and the end of a chat moves on while an answer is written.
  function glideTo(box, to) {
    moved = false;
    if (glide) cancelAnimationFrame(glide.frame);
    const target = () => (to === "end" ? box.scrollHeight - box.clientHeight : fitTail(box));
    const land = () => {
      glide = null;
      const at = target();
      if (at != null) box.scrollTop = at;
      showArrow();
    };
    if (still.matches) { land(); return; }
    const end = target(), far = 1.5 * box.clientHeight;
    // From far away, only the last screens of the way.
    const from = Math.max(box.scrollTop, end - far);
    let start = 0;
    const me = glide = { box, to, frame: 0 };
    const next = (now) => {
      if (glide !== me) return;
      start ||= now;
      const t = Math.min(1, (now - start) / 420), at = target();
      if (t === 1 || at == null || !box.clientHeight) { land(); return; }
      box.scrollTop = from + (at - from) * (1 - (1 - t) ** 3);
      me.frame = requestAnimationFrame(next);
    };
    me.frame = requestAnimationFrame(next);
  }
  function pinMessage(box, row) {
    for (const p of pins) if (p.box === box || !p.box.isConnected) { p.room?.remove(); pins.delete(p); }
    pins.add({ box, row, text: wordsOf(row) });
    modes.set(box, "pinned");
    const want = fitTail(box);
    if (desk) {
      box.scrollTop = want;
      requestAnimationFrame(() => { if (modes.get(box) === "pinned" && row.isConnected) box.scrollTop = fitTail(box); });
      return;
    }
    // Sent from further up the chat: the glide starts with the message over the composer.
    const low = row.offsetTop + row.offsetHeight + 32 - roomOf(box);
    if (box.scrollTop < low) box.scrollTop = Math.min(low, want);
    glideTo(box, "row");
  }
  // After anything in the open chat changed, before the frame is drawn.
  function keepPlace() {
    const box = openBox();
    if (!box) return;
    const want = fitTail(box);
    // While there is room under the answer the message's place is the end of the chat: a line that
    // went away (the status, at the end of a turn) let the browser pull the chat down with it.
    if (!desk && want != null && modes.get(box) === "pinned" && !finger && !glide && tailOf(box) > 0 && Math.abs(box.scrollTop - want) > 0.5) box.scrollTop = want;
    if (!desk && modes.get(box) === "follow" && !finger && !glide && gapOf(box) > 0) box.scrollTop = box.scrollHeight;
    showArrow();
  }
  // The panel asks before it follows an answer (build.sh).
  const holds = (box) => !desk && (modes.has(box) || finger);

  // The round arrow over the composer.
  let arrow = null, arrowDue = false;
  // What came below the reader since: replies and questions that start under the screen are counted
  // on the arrow until they were seen; an answer that only grew longer gives it a dot.
  const news = new WeakMap(); // a chat's list -> { rows, more }
  const newsOf = (box) => { let n = news.get(box); if (!n) news.set(box, n = { rows: new Set(), more: false }); return n; };
  const NEWS = ".msg-assistant, .perm-card";
  function noteNews(records) {
    const box = openBox();
    if (!box || gapOf(box) <= 80) return;
    const n = newsOf(box);
    for (const r of records) {
      // One at a time and last: not a page of history, nor a chat that is drawn again.
      const row = r.target === box && r.addedNodes.length === 1 && r.addedNodes[0];
      if (row && row.nodeType === 1 && row.matches(NEWS) && row.previousElementSibling && row.isConnected) {
        let next = row.nextElementSibling;
        while (next && !next.matches(".msg:not(.queued), .perm-card")) next = next.nextElementSibling;
        if (!next) n.rows.add(row);
      }
    }
    if (!n.more && box.querySelector(":scope > .turn-status.running")) n.more = true;
  }
  function showArrow() {
    if (!arrow || arrowDue) return;
    arrowDue = true;
    requestAnimationFrame(() => {
      arrowDue = false;
      const box = openBox();
      const on = !!box && !glide && modes.get(box) !== "follow" && gapOf(box) > 80;
      const n = box && newsOf(box);
      if (n) {
        const seenTo = box.scrollTop + roomOf(box);
        if (gapOf(box) <= 80) { n.rows.clear(); n.more = false; }
        for (const row of n.rows) if (!row.isConnected || row.offsetTop < seenTo) n.rows.delete(row);
      }
      // On its way out it keeps its number.
      if (on) {
        const count = n.rows.size, text = count ? String(Math.min(count, 99)) : "";
        const badge = arrow.lastElementChild;
        if (badge.textContent !== text) badge.textContent = text;
        badge.classList.toggle("on", !!count || n.more);
        arrow.setAttribute("aria-label", "Scroll to the end" + (count ? ", " + count + " new" : ""));
      }
      if (arrow.classList.contains("on") === on) return;
      arrow.classList.toggle("on", on);
      arrow.tabIndex = on ? 0 : -1;
      arrow.setAttribute("aria-hidden", String(!on));
    });
  }
  if (!desk) whenPanel(() => {
    const stack = document.getElementById("chat-stack");
    arrow = document.createElement("button");
    arrow.type = "button";
    arrow.className = "phone-end";
    arrow.tabIndex = -1;
    arrow.setAttribute("aria-hidden", "true");
    arrow.setAttribute("aria-label", "Scroll to the end");
    arrow.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6"/></svg><span class="phone-end-new"></span>';
    arrow.addEventListener("pointerdown", (e) => e.preventDefault()); // the keyboard stays as it is
    arrow.addEventListener("click", () => {
      const box = openBox();
      if (!box) return;
      modes.set(box, "follow");
      glideTo(box, "end");
      showArrow();
    });
    stack.after(arrow);
    // The keyboard, up or down: the words over the composer stay over it. A sent message at the top
    // stays at the top.
    new ResizeObserver(() => place(openBox())).observe(stack);
  });
  function place(box) {
    const was = box && seen.get(box);
    if (!was || !box.clientHeight || was.height === box.clientHeight) return;
    const want = fitTail(box);
    if (glide?.box === box) { /* its next step goes to the new place */ }
    else if (modes.get(box) === "pinned" && want != null && Math.abs(was.top - want) < 40) box.scrollTop = want;
    else if (was.width !== box.clientWidth) { if (was.gap < 4) box.scrollTop = box.scrollHeight; }
    else box.scrollTop = was.gap < 4 ? box.scrollHeight : was.top + was.room - roomOf(box);
    note(box);
    showArrow();
  }
  // What of the list is not under the composer.
  const composerH = () => parseFloat(root.style.getPropertyValue("--composer-h")) || 120;
  const roomOf = (box) => box.clientHeight - composerH();
  function note(box) {
    const now = { top: box.scrollTop, height: box.clientHeight, room: roomOf(box), width: box.clientWidth, gap: gapOf(box) };
    seen.set(box, now);
    return now;
  }
  document.addEventListener("scroll", (e) => {
    const box = e.target;
    if (desk || !box?.classList?.contains("chat-messages") || box.classList.contains("hidden")) return;
    const was = seen.get(box);
    // The list has a new height (the keyboard): the observer above needs the place from before it.
    if (was && was.height !== box.clientHeight) return;
    const now = note(box), mode = modes.get(box);
    if (moved && !glide && (!was || Math.abs(now.top - was.top) > 0.5)) {
      const tail = tailOf(box);
      if (now.gap < 4) modes.set(box, tail ? "pinned" : "follow");
      // Following, only a move up is the reader's: the answer may have grown since the last scroll.
      else if (mode !== "follow" || was && now.top < was.top) modes.set(box, "free");
    }
    for (const p of pins) if (p.box === box && p.row.isConnected) p.delta = p.row.offsetTop - now.top;
    showArrow();
  }, { passive: true, capture: true });
  const inChat = (e) => e.target?.closest?.(".chat-messages");
  document.addEventListener("wheel", (e) => { if (inChat(e)) moved = true; }, { passive: true, capture: true });
  document.addEventListener("touchstart", (e) => {
    if (!inChat(e)) return;
    finger = true;
    glide = null; // a touch stops it where it is
    // On the touched node itself: a paragraph that is still being written is drawn again under the
    // finger, and the touches of a node that left the page do not reach the document.
    const node = e.target;
    const move = () => { moved = true; };
    const up = (e) => {
      if (e.touches.length) return;
      node.removeEventListener("touchmove", move);
      for (const type of ["touchend", "touchcancel"]) node.removeEventListener(type, up);
      finger = false;
      keepPlace();
    };
    node.addEventListener("touchmove", move, { passive: true });
    for (const type of ["touchend", "touchcancel"]) node.addEventListener(type, up, { passive: true });
  }, { passive: true, capture: true });
  window.addEventListener("rk-chat-view", keepPlace);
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
  const inChats = (observer, what) => whenPanel(() => observer.observe(document.getElementById("chat-stack"), what));
  inChats(new MutationObserver((records) => {
    if (!desk) noteNews(records);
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
    keepPlace();
  }), { childList: true, subtree: true, characterData: true });
  // A computer's window that changes its height: the message stays at the top.
  if (desk) addEventListener("resize", () => {
    const box = openBox(), want = fitTail(box);
    if (want != null && modes.get(box) === "pinned") box.scrollTop = want;
  });
  // A reply's buttons do not show while its turn runs (phone.css): the replies after the last sent
  // message, while the status line spins, are marked here. The rule was a pair of :has(), which made
  // the browser style every message's buttons again on each streamed word.
  const running = new WeakMap(); // a chat's list -> the replies marked in it
  function markRunning(box) {
    const now = new Set();
    if ([...box.getElementsByClassName("turn-status")].some((x) => x.parentElement === box && x.classList.contains("running"))) {
      for (let x = box.lastElementChild; x && !x.matches(".msg-user:not(.queued)"); x = x.previousElementSibling) if (x.matches(".msg-assistant")) now.add(x);
    }
    for (const x of running.get(box) || []) if (!now.has(x)) x.classList.remove("phone-running");
    for (const x of now) x.classList.add("phone-running");
    running.set(box, now);
  }
  inChats(new MutationObserver((records) => {
    const boxes = new Set();
    for (const { target } of records) {
      if (target.classList.contains("chat-messages")) boxes.add(target);
      else if (target.matches(".turn-status, .queued") && target.parentElement) boxes.add(target.parentElement);
    }
    boxes.forEach(markRunning);
    // A reply's buttons that come with the end of its turn take their height off the room under
    // it: without this the sent message sat that much too high until the next touch, which
    // moved the chat from under the finger.
    if (boxes.has(openBox())) keepPlace();
  }), { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  // New things at the end of an open chat come in rather than appear: a sent message rises from
  // the composer, Claude's answer, a tool card or a permission card fades up a few pixels. Only
  // one or two at a time: a page of history, a chat being drawn again or a reconnect's replay
  // arrives as many nodes at once and stays still, and so does the turn's status line, which
  // the panel moves to the end again and again.
  const ENTER = ".msg, .tool-group, .perm-card, .sys-note, .session-failure";
  let burst = 0, burstAt = 0;
  inChats(new MutationObserver((records) => {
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
  }), { childList: true, subtree: true });
  // A picture in the chat fades in when it has loaded instead of popping in.
  document.addEventListener("load", (e) => {
    const img = e.target;
    if (img?.tagName !== "IMG" || still.matches || !img.closest(".chat-messages, .phone-viewer")) return;
    img.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
  }, true);

  if (desk) for (const type of ["touchmove", "wheel"]) document.addEventListener(type, (e) => { const box = inChat(e); if (box) modes.delete(box); }, { passive: true, capture: true });
  // The panel empties the composer in code, which sends no input event: look again after it.
  document.addEventListener("click", (e) => {
    if (e.target?.closest?.("#send-btn") && draft()) { sentAt = Date.now(); setTimeout(markDraft, 0); }
  }, true);
  // Opening a menu puts the focus on its current row, and WebKit draws the keyboard's ring there
  // after a click too. phone.css shows it only while keys are in use.
  document.addEventListener("keydown", () => document.body.classList.add("bot-keys"), true);
  document.addEventListener("pointerdown", () => document.body.classList.remove("bot-keys"), true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !matchMedia("(pointer: coarse)").matches && e.target?.id === "composer-input" && draft()) { sentAt = Date.now(); setTimeout(markDraft, 0); }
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
    fitTail(box);
    if (!holds(box) && atEnd.get(box) !== false) box.scrollTop = box.scrollHeight;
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

  // Keep connection recovery independent of the message placeholders. Only
  // watch the two cloud screens, never the stream of tokens in the chat.
  let plainConnecting = false;
  function watchCloud() {
    const gate = [...document.querySelectorAll(".chat-shell .cloud-gate, #chat-onboarding.cloud-mode")].find(g =>
      !g.classList.contains("hidden") && g.querySelector(".cloud-ob"));
    const connecting = !!gate && !gate.querySelector(".cloud-ob-actions .cloud-btn");
    plainConnecting = connecting && !globalThis.__botConnected?.() && !/wak|set/i.test(gate.querySelector("h2")?.textContent || "");
    document.body.classList.toggle("phone-connecting", connecting);
    // Its buttons take the screen (phone.css): a class, because .chat-shell:has(...) made the
    // browser match that rule again over the open chat for every node a reply adds.
    const choices = document.querySelector(".chat-shell .cloud-gate");
    choices?.closest(".chat-shell").classList.toggle("phone-gate-choices", !choices.classList.contains("hidden") && !!choices.querySelector(".cloud-ob-actions .cloud-btn"));
  }
  const cloudWatch = new MutationObserver(watchCloud);
  function watchGates() {
    const gate = document.querySelector(".chat-shell .cloud-gate");
    const onboarding = document.getElementById("chat-onboarding");
    if (!gate || !onboarding) return;
    mounting.disconnect();
    for (const node of [gate, onboarding]) {
      cloudWatch.observe(node, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    }
    watchCloud();
  }
  const mounting = new MutationObserver(watchGates);
  mounting.observe(document.body, { childList: true, subtree: true });
  watchGates();
  window.addEventListener("bot-socket", watchCloud);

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
    if (document.hidden || !plainConnecting) { waitedMs = 0; nudged = false; return; }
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
  // settings: the panel's own plan switch, model, effort and usage controls, moved there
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
    pill.append(hatButton("phone-hat"), newChat, more);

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
    row("Plan first", mode);
    row("Model", model);
    row("Effort", effort);
    row("Usage", usage);
    document.body.appendChild(sheet);
    const close = () => { if (sheet.hidden) return; sheet.hidden = true; leave(sheet, "shrink"); };
    more.addEventListener("click", (e) => { e.stopPropagation(); if (!sheet.hidden) return close(); stay(sheet); sheet.hidden = false; });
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

  // Claude Code calls its default model "Default (recommended)": the button and menu say Default.
  function plainModel(models) {
    for (const root of models) {
      if (!/\(recommended\)/i.test(root.textContent)) continue;
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let t = walk.nextNode(); t; t = walk.nextNode()) if (/\s*\(recommended\)/i.test(t.nodeValue)) t.nodeValue = t.nodeValue.replace(/\s*\(recommended\)/gi, "");
    }
  }
  whenPanel(() => {
    const models = ["model-btn", "model-menu"].map((id) => document.getElementById(id));
    const observer = new MutationObserver(() => plainModel(models));
    for (const node of models) observer.observe(node, { subtree: true, childList: true, characterData: true });
    plainModel(models);
  });

  // A long press on a chat in the list opens its menu, as in the ChatGPT app: the row lifts over
  // a blurred list, Rename and Delete under it. The row's own buttons (rename, close, delete)
  // and its time don't show on a phone (phone.css); the menu clicks those hidden buttons.
  const ROW_ICONS = {
    rename: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z"/></svg>',
    save: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19.5h14"/></svg>',
    end: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>',
    del: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4h6v3"/></svg>',
  };
  let rowMenu = null;
  function closeRowMenu() {
    const box = rowMenu;
    if (!box) return;
    rowMenu = null;
    leave(box, "fade", () => box.remove());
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
    if (row.classList.contains("bot-inc")) {
      item("save", "Save to chats", () => globalThis.__botIncognitoChat.save(id));
      item("end", "End chat", () => globalThis.__botIncognitoChat.end(id));
    } else {
      item("rename", "Rename", () => live().querySelector(".chat-menu-rename")?.click());
      item("del", "Delete", () => deleteRow(live()), "danger");
    }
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
  // On a computer the list's top has the section's name with search (search.js's window) and
  // close on its right. desk-lists.js moves the shortcuts here from the first frame.
  const SEARCH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';
  function deskNav() {
    const head = document.querySelector(".chat-menu-head");
    if (!head) return false;
    headName(head.querySelector(".chat-menu-title"));
    if (document.querySelector(".desk-nav")) return true;
    const nav = document.createElement("div");
    nav.className = "desk-nav in-chats";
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
    if (bar) { bar.prepend(side("desk-open"), side("desk-new")); bar.append(hatButton("desk-side-btn desk-hat")); }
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

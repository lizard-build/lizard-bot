"use strict";
// Lizard Bot on a phone: what phone.css can't do alone.
//   - The keyboard: iOS keeps the page's height and slides it up under the keyboard. The page's
//     bottom edge moves up by the keyboard's height instead (--kb), so the header stays put and
//     the composer sits on the keyboard, as in the ChatGPT app.
//   - ChatGPT's controls: a two-line menu button, a pencil for a new chat, and at the foot of
//     the chat list a white "New chat" pill with round notifications (app.js's push) and
//     settings buttons.
//   - Safari, before the app is on the Home Screen: how to put it there.
//   - window.__botPhone.openChat(id): a notification's chat.
(function () {
  const root = document.documentElement;
  const vv = window.visualViewport;
  // innerHeight and the visual viewport share iOS's idea of the page's height (both leave out
  // the status bar on some iOS versions): their difference is the keyboard either way.
  function fit() {
    if (scrollY || vv?.offsetTop) scrollTo(0, 0);
    const kb = vv ? Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop)) : 0;
    root.style.setProperty("--kb", kb + "px");
    document.body.classList.toggle("keyboard-open", kb > 120);
  }
  vv?.addEventListener("resize", fit);
  vv?.addEventListener("scroll", fit);
  addEventListener("resize", fit);
  fit();

  const ICON = {
    menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 9h16"/><path d="M4 15h10"/></svg>',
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
    for (const [id, icon, label] of [["menu-btn", ICON.menu, "Chats"], ["new-chat-btn", ICON.compose, "New chat"]]) {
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

  function notifyRow() {
    const foot = document.querySelector(".chat-menu-foot");
    const push = window.__botPush;
    if (!foot || !push || foot.querySelector(".phone-notify")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chat-menu-foot-btn phone-notify";
    btn.innerHTML = `<span class="chat-menu-foot-ic">${ICON.bell}</span><span>Notifications</span>`;
    const render = () => {
      const on = !!push.state.endpoint && push.state.subscribed;
      btn.classList.toggle("on", on);
      const state = !push.supported() ? "only in the Home Screen app" : on ? "on" : "off";
      btn.title = "Notifications: " + state;
      btn.setAttribute("aria-label", btn.title);
    };
    btn.addEventListener("click", async () => {
      try {
        if (btn.classList.contains("on")) { await push.disable(); toast("Notifications are off."); }
        else { await push.enable(); toast("Lizard Bot will tell you when Claude finishes or needs your OK."); }
      } catch (e) { toast(e?.message || String(e)); }
      render();
    });
    push.onChange(render);
    render();
    const settings = document.getElementById("settings-btn");
    if (settings?.parentElement === foot) { foot.insertBefore(btn, settings); settings.setAttribute("aria-label", "Settings"); }
    else foot.append(btn);
  }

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

  // What this phone does with the page's size, measured twice per launch and written to the
  // user's own sandbox (/workspace/.lizard-bot/state/phone-sizes.log, through Lizard's exec API
  // with the app's sign-in): iOS changes how Home Screen apps are sized, and nobody here holds
  // the phone. Sizes and the iOS version only.
  const sizes = [];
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
    sizes.push(info);
  }
  async function report(tries) {
    const d = await new Promise((r) => chrome.storage.local.get(["studioCloud", "studioCloudAuth"], r)).catch(() => null);
    const id = d?.studioCloud?.sandboxId, token = d?.studioCloudAuth?.accessToken;
    const line = JSON.stringify({ t: new Date().toISOString(), sizes });
    const ok = id && token && await fetch(`https://lizard.build/api/sandboxes/${encodeURIComponent(id)}/exec`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ cmd: ["bash", "-c", 'mkdir -p /workspace/.lizard-bot/state && printf "%s\\n" "$1" >> /workspace/.lizard-bot/state/phone-sizes.log', "sizes", line], timeoutMs: 10000 }),
    }).then((r) => r.ok, () => false);
    if (!ok && tries > 0) setTimeout(() => report(tries - 1), 30000);
  }
  function measure() {
    setTimeout(() => diag("0.4s"), 400);
    setTimeout(() => diag("2s"), 2000);
    // Sent once the sandbox is likely awake and connected.
    setTimeout(() => report(2), 12000);
  }
  if (document.readyState === "complete") measure(); else addEventListener("load", measure, { once: true });

  // chat.js builds the panel after load: dress it once its parts are there.
  const watch = new MutationObserver(() => dress());
  function dress() {
    headerIcons(); newChatRow(); notifyRow();
    if (document.querySelector(".phone-new-chat") && document.querySelector(".phone-notify") && document.getElementById("new-chat-btn")?.dataset.phone) watch.disconnect();
  }
  watch.observe(document.body, { childList: true, subtree: true });
  addEventListener("load", () => { dress(); installHint(); });
  if (document.readyState === "complete") { dress(); installHint(); }
})();

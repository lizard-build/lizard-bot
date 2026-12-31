  // ---- Bots -----------------------------------------------------------------------------------
  // build.sh puts this into Studio's chat.js, inside its scope, after sections.inc.js. The column
  // with the bots (window.__botHub, docs/bots.md) and their chats: a bot's chat is an ordinary chat
  // of the host with the id bot-<id>, which only this section shows.
  let botRoster = null, botNone = null, botShowHidden = false;
  const botOf = (chatId) => botHub.bots().find((b) => b.id === String(chatId).slice(4, 12));

  function botNewButton(cls) {
    const b = el("button", cls);
    b.type = "button";
    b.innerHTML = '<svg viewBox="0 0 18 18" aria-hidden="true"><rect width="18" height="18" rx="5" fill="#fff"/><path d="M9 4.5v9M4.5 9h9" stroke="#181818" stroke-width="1.5" stroke-linecap="round"/></svg><span>New bot</span>';
    b.addEventListener("click", () => botEdit());
    return b;
  }
  // Called once by botSectionsStart, with the chat list on screen.
  function botRosterMount() {
    botRoster = el("nav", "bot-roster in-bots");
    botRoster.setAttribute("aria-label", "Bots");
    els.chatMenuList.classList.add("in-chats");
    els.chatMenuList.after(botRoster);
    if (document.body.classList.contains("lizard-desk")) {
      const top = el("div", "desk-nav in-bots bot-new-row");
      top.append(botNewButton("desk-nav-item bot-new"), botGroupButton());
      botRoster.before(top);
    }
    const { page } = botPageMake("bots", "Bots");
    botNone = el("div", "bot-none");
    botNone.append(botNewButton("bot-none-new"));
    page.append(botNone);
    botSideMount();
    botRoomMount();
    botRosterMenus();
    botHub.on("bots", botBotsTold);
    // The times in the rows, and what a bot does now.
    setInterval(() => { if (botRoster && !document.hidden && document.body.dataset.list === "bots") botRosterPaint(); }, 5000);
    botBotsTold();
  }
  const botGroupButton = () => {
    const b = botIconButton("bot-new-group", "New group", botIcon("group"), () => botRoomEdit());
    b.hidden = botHub.bots().length < 2;
    return b;
  };
  // Pinned ones first, then as they were made; the groups after the pinned bots. Hidden ones stay
  // out until the last row shows them.
  function botRosterPaint() {
    const bots = botHub.bots(), by = (a, b) => !!b.pinned - !!a.pinned || (a.order || 0) - (b.order || 0), shown = bots.filter((b) => !b.hidden).sort(by), hidden = bots.filter((b) => b.hidden).sort(by);
    const rows = [...shown.filter((b) => b.pinned).map(botRosterBot), ...botHub.rooms().map(botRosterRoom), ...shown.filter((b) => !b.pinned).map(botRosterBot)];
    if (hidden.length) {
      const more = el("button", "bot-row-more", botShowHidden ? "Hide" : hidden.length + " hidden");
      more.type = "button";
      more.addEventListener("click", () => { botShowHidden = !botShowHidden; botRosterPaint(); });
      rows.push(more, ...(botShowHidden ? hidden.map(botRosterBot) : []));
    }
    // Only what changed: the row under the mouse or the finger stays in place.
    let at = botRoster.firstChild;
    for (const row of rows) {
      const key = row.dataset.key, old = key && [...botRoster.children].find((r) => r.dataset.key === key), node = old && old.dataset.stamp === row.dataset.stamp ? old : row;
      if (old && node !== old) { if (at === old) at = old.nextSibling; old.remove(); }
      if (node === at) at = at.nextSibling; else botRoster.insertBefore(node, at);
    }
    while (at) { const next = at.nextSibling; at.remove(); at = next; }
    for (const b of document.querySelectorAll(".bot-new-group")) b.hidden = bots.length < 2;
    botRosterDots();
  }
  function botRosterBot(bot) {
    const chat = chats.get(bot.chat), now = botStateOf(bot.chat, bot.sid) === "run" && chat?.turnRunning && chat.botShown ? botStep(chat) : "";
    const row = globalThis.__botRosterRow(now ? { ...bot, last: { ...bot.last, text: now } } : bot);
    row.dataset.key = bot.chat;
    row.dataset.stamp = JSON.stringify([bot.name, bot.look, bot.pinned, bot.muted, now || bot.last?.text, globalThis.__botAgo(bot.last?.at)]);
    row.classList.toggle("now", !!now);
    row.addEventListener("click", () => { botOpenBot(bot.chat); closeChatMenu(); });
    return row;
  }
  function botRosterRoom(room) {
    const from = room.last && room.last.from !== "you" && botHub.bots().find((b) => b.id === room.last.from)?.name;
    const row = globalThis.__botRosterRow({ id: "", name: room.name, last: room.last && { at: room.last.at, text: (from ? from + ": " : "") + room.last.text } });
    row.dataset.room = room.id;
    row.dataset.key = "room-" + room.id;
    const tile = row.querySelector(".bot-tile"), group = el("span", "bot-tiles");
    for (const id of room.bots.slice(0, 4)) group.append(globalThis.__botTile(botHub.bots().find((b) => b.id === id)));
    group.dataset.n = Math.min(room.bots.length, 4);
    tile.replaceWith(group);
    row.dataset.stamp = JSON.stringify([room.name, room.bots.map((id) => botHub.bots().find((b) => b.id === id)?.look), room.last, globalThis.__botAgo(room.last?.at)]);
    row.addEventListener("click", () => { botRoomOpen(room.id); closeChatMenu(); });
    return row;
  }
  // What a bot's lizard does (bots.css): "run" and "wait" move until the state changes. With `id`,
  // the end of its work is one jump. The others only blink now and then, one at a time, so a list
  // at rest draws nothing.
  const botFaceWas = new Map(), botFaceDone = new Map();
  function botFacePlay(tile, name, ms) {
    tile.classList.add(name);
    setTimeout(() => tile.classList.remove(name), ms);
  }
  function botFaceState(tile, state, id) {
    if (!tile) return;
    const now = state === "run" || state === "wait" ? state : "";
    if ((tile.dataset.state || "") !== now) if (now) tile.dataset.state = now; else delete tile.dataset.state;
    if (!id) return;
    if (botFaceWas.get(id) === "run" && !now) botFaceDone.set(id, performance.now());
    botFaceWas.set(id, now);
    // The last words come with the end and draw the row again: its new tile goes on with the jump.
    const since = performance.now() - (botFaceDone.get(id) ?? -Infinity);
    if (now || since > 1000 || tile.classList.contains("done")) return;
    tile.style.setProperty("--d", `${-(since / 1000).toFixed(2)}s`);
    botFacePlay(tile, "done", 1100 - since);
  }
  setInterval(() => {
    if (document.hidden) return;
    const still = [...document.querySelectorAll(".bot-tile.face:not([data-state], .live, .done)")].filter((t) => t.checkVisibility?.() !== false), tile = still[Math.floor(Math.random() * still.length)];
    if (tile) Math.random() < 0.65 ? botFacePlay(tile, "blink", 240) : botFacePlay(tile, "glance", 1500);
  }, 1800);
  // The dots and the open bot, on the rows there are.
  function botRosterDots() {
    const open = botRoomShown() ? "room-" + botRoomId : activeId;
    for (const row of botRoster?.children || []) {
      const id = row.dataset.key;
      if (!id) continue;
      const room = row.dataset.room && botRoomOf(row.dataset.room), state = room ? room.busy.length ? "run" : room.unread ? "unseen" : "" : botStateOf(id, botOf(id)?.sid);
      for (const s of ["run", "wait", "unseen"]) row.classList.toggle(s, s === state);
      if (room) row.querySelectorAll(".bot-tile").forEach((t, i) => botFaceState(t, room.busy.includes(room.bots[i]) ? "run" : ""));
      else botFaceState(row.querySelector(".bot-tile"), state, id);
      if (id === open || !row.dataset.room && !botRoomShown() && String(activeId).startsWith(id + "-")) row.setAttribute("aria-current", "true"); else row.removeAttribute("aria-current");
    }
    botSideHead();
  }

  // ---- a row's menu: the right button, or a long press on a phone --------------------------------
  // The same look as a chat's menu (phone.js), which knows only the rows of chats.
  let botMenu = null;
  const botMenuClose = () => { const box = botMenu; botMenu = null; if (box) globalThis.__botPhone.leave(box, "fade", () => box.remove()); };
  function botMenuItems(row) {
    const room = row.dataset.room && botRoomOf(row.dataset.room);
    if (room) return [
      ["edit", "Edit", () => botRoomEdit(room)],
      ["trash", "Delete", async () => { if (await botSure(`Delete ${room.name}?`, "Its messages go. The bots stay.", "Delete")) botDo({ type: "roomRemove", roomId: room.id }); }, "danger"],
    ];
    const bot = botOf(row.dataset.key);
    if (!bot) return [];
    const set = (change) => () => botDo({ type: "botSave", bot: { id: bot.id, ...change } });
    return [
      ["edit", "Edit", () => botEdit(bot)],
      bot.pinned ? ["unpin", "Unpin", set({ pinned: false })] : ["pin", "Pin", set({ pinned: true })],
      bot.muted ? ["bell", "Unmute", set({ muted: false })] : ["mute", "Mute", set({ muted: true })],
      bot.hidden ? ["show", "Show", set({ hidden: false })] : ["hide", "Hide", set({ hidden: true })],
      ["fresh", "Start fresh", () => botFresh(bot)],
      ["trash", "Delete", () => botDelete(bot), "danger"],
    ];
  }
  function botMenuOpen(row, at) {
    botMenuClose();
    const r = row.getBoundingClientRect(), box = el("div", "phone-row-menu"), card = el("div", "phone-row-menu-card", row.querySelector(".bot-row-name").textContent), list = el("div", "phone-row-menu-list");
    list.setAttribute("role", "menu");
    for (const [icon, label, run, cls] of botMenuItems(row)) {
      const b = el("button", "phone-row-menu-item" + (cls ? " " + cls : ""));
      b.type = "button";
      b.setAttribute("role", "menuitem");
      b.innerHTML = botIcon(icon) + "<span></span>";
      b.lastChild.textContent = label;
      b.addEventListener("click", (e) => { e.stopPropagation(); botMenuClose(); run(); });
      list.append(b);
    }
    box.append(card, list);
    box.addEventListener("click", (e) => { if (e.target === box) botMenuClose(); });
    box.addEventListener("contextmenu", (e) => { e.preventDefault(); botMenuClose(); });
    box.addEventListener("touchmove", (e) => e.preventDefault(), { passive: false });
    document.body.append(box);
    botMenu = box;
    const m = list.getBoundingClientRect();
    if (at) { list.style.cssText = `top:${Math.max(4, Math.min(at.y, innerHeight - m.height - 4))}px;left:${Math.max(4, Math.min(at.x, innerWidth - m.width - 4))}px`; return; }
    const top = Math.max(r.top, 0) - Math.max(0, r.top + r.height + 8 + m.height - (innerHeight - 50));
    card.style.cssText = `top:${top}px;left:${r.left}px;width:${r.width}px;min-height:${r.height}px`;
    list.style.cssText = `top:${top + r.height + 8}px;left:${r.left}px`;
  }
  function botRosterMenus() {
    let press = null, held = 0;
    const drop = () => { clearTimeout(press?.timer); press = null; };
    const rowOf = (e) => e.target.closest?.(".bot-row[data-key]");
    botRoster.addEventListener("contextmenu", (e) => {
      const row = rowOf(e);
      if (!row) return;
      e.preventDefault();
      if (!botMenu) botMenuOpen(row, document.body.classList.contains("lizard-desk") ? { x: e.clientX, y: e.clientY } : null);
    });
    botRoster.addEventListener("touchstart", (e) => {
      drop();
      const row = rowOf(e), t = e.touches[0];
      if (row && e.touches.length === 1) press = { x: t.clientX, y: t.clientY, timer: setTimeout(() => { press = null; held = Date.now(); botMenuOpen(row); }, 450) };
    }, { passive: true });
    botRoster.addEventListener("touchmove", (e) => { const t = e.touches[0]; if (press && Math.hypot(t.clientX - press.x, t.clientY - press.y) > 10) drop(); }, { passive: true });
    for (const type of ["touchend", "touchcancel"]) botRoster.addEventListener(type, (e) => { drop(); if (held && e.cancelable) e.preventDefault(); held = 0; }, { passive: false });
    addEventListener("keydown", (e) => { if (e.key === "Escape" && botMenu) { e.preventDefault(); e.stopPropagation(); botMenuClose(); } }, true);
    addEventListener("blur", botMenuClose);
  }

  // A bot's chat, by "bot-<id>": the open tab, or a new one on the conversation the host has for
  // it. It becomes the active chat, unless { activate: false }. Null for a bot nobody knows.
  function botOpenBot(id, { activate = true } = {}) {
    const bot = botOf(id), open = chats.get(id);
    if (open) { if (activate && activeId !== id) setActive(id); else if (activate) botSawActive(id); return open; }
    if (!bot) return null;
    const past = botPastOf(bot, id), agent = past?.agent || bot.agent, mine = agent === bot.agent;
    return createChat({ id, title: bot.name, titleEdited: true, where: "cloud", cwd: bot.folder, harness: agent === "pi" ? "claude" : agent,
      model: mine && bot.model || undefined, effort: mine && bot.effort || undefined, sessionId: id === bot.chat ? bot.sid : past?.sid || null, lastActivityAt: past?.at || bot.last?.at }, { activate });
  }
  const botPlaceholder = (chat) => { const bot = chat && botIsBot(chat.id) && botOf(chat.id); return bot ? "Message " + bot.name : ""; };
  // A conversation from before "Start fresh" (bot-<id>-s<the end of its session's id>), or a run of a
  // routine that has a chat for each: { sid, agent, title, at }.
  const botShort = (sid) => String(sid).replace(/[^a-z0-9]/gi, "").slice(-12);
  function botPastOf(bot, id) {
    const [, kind, key] = /^bot-\w{8}-([sr])(.+)$/.exec(id) || [];
    if (!kind) return null;
    const runs = (bot.routines || []).flatMap((r) => (r.runs || []).filter((run) => run.sid).map((run) => ({ sid: run.sid, at: run.at, title: r.name, routine: r.id })));
    return kind === "r" ? runs.find((r) => r.routine === key) : (bot.chats || []).find((c) => botShort(c.sid) === key) || runs.find((r) => botShort(r.sid) === key);
  }
  function botKeepLast(kind, id) {
    const last = globalThis.__botLastChats();
    if (last[kind] !== id) try { localStorage.setItem("lizardBot.sectionChats", JSON.stringify({ ...last, [kind]: id })); } catch (_) {}
  }
  // The section opens on the bot it was left on, else on the first; with no bots, on its own page.
  function botOpenLastBot(last) {
    const bots = botHub.bots();
    if (/^room-/.test(last || "") && botRoomOpen(last.slice(5))) return;
    const chat = botIsBot(last) && botOpenBot(last) || bots.length && botOpenBot((bots.find((b) => b.primary) || bots.find((b) => !b.hidden) || bots[0]).chat);
    if (!chat) botPage("bots");
  }

  // The host's word on the bots: their names, agents and conversations go to the open chats.
  function botBotsTold() {
    if (!mounted) return;
    botRosterPaint();
    const live = botHub.live();
    botInPlace(() => {
      for (const chat of [...chats.values()]) {
        if (!botIsBot(chat.id)) continue;
        const bot = botOf(chat.id);
        if (!bot) { if (live) botDropTab(chat); continue; }
        if (chat.title !== bot.name) { chat.title = bot.name; chat.titleEdited = true; renderTabs(); }
        if (!live || chat.id !== bot.chat || chat.turnRunning || chat.queue.length) continue;
        const harness = bot.agent === "pi" ? "claude" : bot.agent;
        // Another agent, or "Start fresh": the chat opens again on what the host has now.
        if (chat.harness !== harness || (bot.sid || null) !== (chat.sessionId || null) && (chat.sessionId || chat.empty)) {
          const here = activeId === chat.id, draft = here ? els.input.value : chat.draft;
          botDropTab(chat);
          const fresh = botOpenBot(bot.chat, { activate: here });
          if (draft && fresh) { fresh.draft = draft; if (here) { els.input.value = draft; autosize(); } }
        } else botTakeChoice(chat, bot);
      }
    });
    if (botSection() === "bots" && document.body.dataset.page === "bots" && botHub.bots().length) botOpenLast("bots");
  }

  // The model and the effort are the bot's: picked under its chat, they go to the host, which gives
  // them to the next turn (scheduleSessionRestart's hook, build.sh); changed elsewhere, they come here.
  function botTakeChoice(chat, bot) {
    const model = bot.model || defaultModelFor(chat.harness), effort = bot.effort || defaultEffortFor(chat);
    if (chat.model === model && (!effort || chat.effort === effort)) return;
    chat.model = model;
    if (effort) chat.effort = effort;
    if (chat.id === activeId) syncComposer();
  }
  function botKeepChoice(chat) {
    const bot = botIsBot(chat.id) && botOf(chat.id);
    if (!bot || chat.id !== bot.chat) return false;
    const model = chat.model === defaultModelFor(chat.harness) && !bot.model ? null : chat.model, effort = chat.effort === defaultEffortFor(chat) && !bot.effort ? null : chat.effort;
    if (model !== (bot.model || null) || effort !== (bot.effort || null)) botDo({ type: "botSave", bot: { id: bot.id, model, effort } });
    return true;
  }

  globalThis.__botBots = { open: botOpenBot, create: () => botEdit(), group: () => botRoomEdit(), edit: (id) => botEdit(botHub.bots().find((b) => b.id === id)), details: botSideToggle, room: botRoomOpen };

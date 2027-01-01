  // ---- the sections: Bots, Chats, Kanban, Files (docs/bots.md) --------------------------------
  // build.sh puts this into Studio's chat.js, inside its scope. The buttons (#rail) are in
  // panel.html and app.js puts the last section on the body before anything runs; from here on:
  //   data-section   the section the user is in
  //   data-list      the list in the column: bots or chats
  //   data-page      a page over the chat: kanban, files, or one of the Bots section
  // One chat is open in the panel at a time. Each section remembers its own, and comes back to it.
  // For the code outside chat.js: window.__botSections = { current(), go(section), onChange(fn),
  // open(chatId), page(name) }.
  const botHub = globalThis.__botHub, botIsBot = globalThis.__botIsBot;
  const botRail = document.getElementById("rail"), botSectionFns = new Set();
  const botSection = () => document.body.dataset.section;
  const botKind = (id) => botIsBot(id) ? "bots" : "chats";
  const botHasList = (section) => section === "bots" || section === "chats";
  let botSectionsUp = false, botPlaced = 0;

  function botSectionTold() {
    globalThis.__botSearch?.page(botSection() === "files");
    if (botSection() === "kanban") botBoardPaint();
    botRailSoon();
    for (const fn of [...botSectionFns]) { try { fn(botSection()); } catch (e) { console.warn("[Lizard Crew] section", e); } }
  }
  // chat: false when the caller opens a chat of the section itself.
  function botGo(section, { chat = true } = {}) {
    if (!["bots", "chats", "kanban", "files"].includes(section)) return;
    if (botSection() === section) return;
    globalThis.__botSetSection(section);
    if (chat && botHasList(section)) botOpenLast(section);
    botSectionTold();
  }
  // Bots has a page of its own while there is no bot (bots.inc.js botOpenLastBot).
  function botOpenLast(section) {
    const id = globalThis.__botLastChats()[section];
    if (section === "bots") return botOpenLastBot(id);
    if (chats.has(id)) { if (id !== activeId) setActive(id); return; }
    const item = history.find((h) => h.id === id);
    if (item) reopenFromHistory(item); else botNewChat();
  }
  // A page over the chat, by its element's data-page: `<div class="bot-page" data-page="room">` in
  // #chat-shell. Without a name the chat shows again.
  function botPage(name) {
    if (name) document.body.dataset.page = name; else delete document.body.dataset.page;
    botShowPage();
  }
  // At once, so what opens a page can measure and focus what is on it.
  function botShowPage() {
    for (const node of document.querySelectorAll(".bot-page")) node.hidden = node.dataset.page !== document.body.dataset.page;
  }
  new MutationObserver(() => {
    const page = document.body.dataset.page;
    botShowPage();
    // What came in the chat meanwhile is on screen now.
    const chat = !page && mounted && chats.get(activeId);
    if (chat) { chat.unseen = false; updateTabDots(); }
    botRailSoon();
  }).observe(document.body, { attributes: true, attributeFilter: ["data-page"] });

  // setActive's hook (build.sh). A chat opened from anywhere, a notification or a setting, brings
  // its section with it. Not one the panel changes by itself (botInPlace): that chat is replaced
  // where it is, under a page too.
  function botSawActive(id) {
    const kind = botKind(id), last = globalThis.__botLastChats();
    document.body.classList.toggle("bot-own-chat", kind === "bots");
    // A group the user left Bots on stays the last one while the app starts and while a chat is put
    // in place of another under it.
    const group = /^room-/.test(last[kind] || "") && (!botSectionsUp || botPlaced && document.body.dataset.page === "room");
    if (last[kind] !== id && !group) try { localStorage.setItem("lizardBot.sectionChats", JSON.stringify({ ...last, [kind]: id })); } catch (_) {}
    if (!botSectionsUp || botPlaced) return;
    if (botSection() !== kind) { globalThis.__botSetSection(kind); queueMicrotask(botSectionTold); }
    else if (document.body.dataset.page) botPage(null);
  }
  function botInPlace(fn) {
    botPlaced++;
    try { return fn(); }
    finally {
      if (!--botPlaced && botSectionsUp && !document.body.dataset.page && activeId && botKind(activeId) !== botSection()) {
        botPlaced++;
        try { botOpenLast(botSection()); } finally { botPlaced--; }
      }
    }
  }
  // closeChat's hook: the next chat is one of the same section, if it has one.
  function botNextChat(gone) {
    const kind = botKind(gone.id), next = order.filter((id) => botKind(id) === kind && !chats.get(id).incognito?.over).at(-1);
    if (next) setActive(next);
    else if (kind === "chats") botNewChat();
    else setActive(order.at(-1));
  }

  // A chat by its id, from outside: a notification, search, a card on the board. It may not be
  // here yet when the app has just started.
  function botOpenChat(id) {
    const until = Date.now() + 15000;
    const open = () => {
      if (/^room-/.test(id)) { if (botRoomOpen(id.slice(5))) return closeChatMenu(); }
      else if (botIsBot(id)) { if (botOpenBot(id)) return closeChatMenu(); }
      else {
        const row = chatMenuEntries().find((r) => (r.chat || r.item).id === id);
        const chat = chats.get(id) || row?.chat;
        if (chat || row) {
          botGo("chats", { chat: false });
          if (chat) setActive(chat.id); else reopenFromHistory(row.item);
          return closeChatMenu();
        }
      }
      if (Date.now() < until) setTimeout(open, 300);
    };
    if (id) open();
  }

  globalThis.__botSections = {
    current: botSection, go: (section) => botGo(section), open: botOpenChat, page: botPage,
    onChange(fn) { botSectionFns.add(fn); return () => botSectionFns.delete(fn); },
  };

  // ---- the rail -------------------------------------------------------------------------------
  function botSectionsStart() {
    botSectionsUp = true;
    const phone = document.body.classList.contains("lizard-phone");
    botRail.onclick = ({ target }) => {
      const to = target.closest("button")?.dataset.go;
      if (!to) return;
      if (to === "settings") { document.getElementById("settings-btn").click(); return; }
      botGo(to);
      // On a phone Bots and Chats are lists, right under this menu.
      if (phone && !botHasList(to)) closeChatMenu();
    };
    // The menu goes with the list, however that was closed.
    if (phone) new MutationObserver(() => {
      const on = document.body.classList;
      if (on.contains("sections-open") && !on.contains("chat-menu-open")) globalThis.__botSectionsMenu(false);
    }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    addEventListener("keydown", (e) => {
      const n = /^Digit([1-4])$/.exec(e.code)?.[1];
      if (!n || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.repeat) return;
      if (document.querySelector("#settings-overlay:not(.hidden), dialog[open]")) return;
      e.preventDefault();
      botGo(["bots", "chats", "kanban", "files"][n - 1]);
    }, true);
    // Before the row's own click: under a page the chat would open unseen.
    els.chatMenuList.addEventListener("click", (e) => {
      if (e.target.closest(".chat-menu-item") && !e.target.closest("button, input")) botGo("chats", { chat: false });
    }, true);
    els.newChat.addEventListener("click", () => botGo("chats", { chat: false }), true);
    botBoardMount();
    botRosterMount();
    botHub.on("bots", botRailSoon);
    // The panel says so after each change of a dot or of the chat on screen.
    addEventListener("rk-chat-view", botRailSoon);
    if (botHasList(botSection()) && !document.body.dataset.page && botKind(activeId) !== botSection()) botInPlace(() => {});
    if (botSection() === "bots" && ["bots", "room"].includes(document.body.dataset.page)) botOpenLast("bots");
    for (const node of document.querySelectorAll(".bot-page")) node.hidden = node.dataset.page !== document.body.dataset.page;
    botSectionTold();
  }

  // The dot on Bots or Chats, for the section the user is not in: a chat that waits for them
  // first, then a new result, then one that runs. The chats list and the board show the same.
  let botRailFrame = 0;
  function botRailSoon() {
    if (!botSectionsUp || botRailFrame) return;
    botRailFrame = requestAnimationFrame(() => {
      botRailFrame = 0;
      botRailPaint();
      botRosterDots();
      if (botSection() === "kanban") botBoardPaint();
    });
  }
  const botDotOf = (c) => botDotWaiting(c) ? "wait" : botDotRunning(c) ? "run" : botDotUnseen(c) ? "unseen" : "";
  // A chat as the host or this panel knows it. A routine's own chat counts while it runs or asks;
  // its result is news of the bot's chat.
  function botStateOf(id, sessionId) {
    const state = botDotOf(chats.get(id) || { id, sessionId });
    return state === "unseen" && botIsBot(id) && id.length > 12 ? "" : state;
  }
  function botRailPaint() {
    const has = { bots: new Set(), chats: new Set() };
    const muted = new Set(botHub.bots().filter((b) => b.muted).map((b) => b.id)), known = new Set(botHub.bots().map((b) => b.id));
    const past = new Set();
    for (const h of history) { past.add(h.id); if (h.sessionId) past.add(h.sessionId); }
    const see = (id, sessionId) => {
      if (!botIsBot(id)) { if (chats.has(id) || past.has(id) || past.has(sessionId)) has.chats.add(botStateOf(id, sessionId)); return; }
      const bot = id.slice(4, 12), state = botStateOf(id, sessionId);
      if (known.has(bot) && !id.includes("-g") && (!muted.has(bot) || state === "wait")) has.bots.add(state);
    };
    for (const s of globalThis.__botStates?.all() || []) see(s.id, s.sessionId);
    for (const c of chats.values()) if (!c.incognito?.over) see(c.id, c.sessionId);
    if (botHub.rooms().some((r) => r.unread)) has.bots.add("unseen");
    for (const kind of ["bots", "chats"]) {
      const dot = botRail.querySelector(`[data-go="${kind}"] i`), state = ["wait", "unseen", "run"].find((s) => has[kind].has(s));
      if (state) dot.dataset.dot = state; else delete dot.dataset.dot;
    }
  }

  // ---- Kanban ---------------------------------------------------------------------------------
  // "To do" is the host's board: tasks nobody has started. The other columns are the chats
  // themselves, by the same states as their dots, so a card moves by itself.
  const BOT_COLUMNS = [["todo", "To do"], ["run", "Working"], ["wait", "Needs you"], ["done", "Done"]];
  const BOT_DONE_STEP = 40;
  const BOT_SIGN = {
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 9h16"/><path d="M4 15h10"/></svg>',
    start: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.6v12.8a.8.8 0 0 0 1.2.7l10-6.4a.8.8 0 0 0 0-1.4l-10-6.4a.8.8 0 0 0-1.2.7z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5"/></svg>',
    tick: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
    down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>',
  };
  // The sign of the work (working-line.inc.js) in the yellow of Working.
  const BOT_BOARD_COLORS = [[251, 191, 36], [254, 240, 190]];
  let botBoard = null, botDoneShown = BOT_DONE_STEP, botDraft = null;
  const botStarting = new Set();

  // The header of a page: the list's button on a phone, the name, and what the page adds.
  function botPageMake(name, title) {
    const page = el("section", "bot-page"), head = el("header", "bot-page-head"), menu = el("button", "bot-page-menu");
    page.dataset.page = name;
    page.hidden = true;
    page.setAttribute("aria-label", title);
    menu.type = "button";
    menu.setAttribute("aria-label", "Chats");
    menu.innerHTML = BOT_SIGN.menu;
    menu.addEventListener("click", () => openChatMenu({ focusSearch: false }));
    head.append(menu, el("h1", "", title));
    page.append(head);
    els.chatShell.append(page);
    return { page, head };
  }
  function botIconButton(cls, label, icon, act) {
    const b = el("button", cls);
    b.type = "button";
    b.title = label;
    b.setAttribute("aria-label", label);
    b.innerHTML = icon;
    b.addEventListener("click", (e) => { e.stopPropagation(); act(e); });
    return b;
  }
  function botBoardMount() {
    const { page, head } = botPageMake("kanban", "Kanban");
    // A phone shows a column at a time: there the button is in the header, in reach from each of them.
    // A computer has it on top of "To do".
    const phone = document.body.classList.contains("lizard-phone"), add = phone ? botIconButton("desk-side-btn bot-board-new", "New task", BOT_SIGN.plus, () => botTaskEdit()) : el("button", "bot-board-new");
    if (phone) head.append(add);
    else {
      add.type = "button";
      add.innerHTML = BOT_SIGN.plus;
      add.append("New task");
      add.addEventListener("click", () => botTaskEdit());
    }
    const board = el("div", "bot-board");
    botBoard = { page, board, add, phone, columns: {}, cards: new Map(), days: new Map() };
    for (const [key, name] of BOT_COLUMNS) {
      const column = el("section", "bot-col"), top = el("h2", "bot-col-head"), count = el("span", "bot-col-count"), list = el("div", "bot-col-list");
      column.dataset.col = key;
      column.setAttribute("aria-label", name);
      top.append(el("i"), name, count);
      column.append(top, list);
      board.append(column);
      botBoard.columns[key] = { column, count, list };
    }
    page.append(board);
    const { run, done } = botBoard.columns;
    done.list.addEventListener("scroll", () => {
      if (done.list.scrollHeight - done.list.scrollTop - done.list.clientHeight < 200 && done.total > botDoneShown) { botDoneShown += BOT_DONE_STEP; botBoardPaint(); }
    });
    // A task dropped on Working starts.
    const carries = (e) => e.dataTransfer.types.includes("application/x-lizard-task");
    run.column.addEventListener("dragover", (e) => { if (carries(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; run.column.classList.add("over"); } });
    run.column.addEventListener("dragleave", (e) => { if (!run.column.contains(e.relatedTarget)) run.column.classList.remove("over"); });
    run.column.addEventListener("drop", (e) => {
      run.column.classList.remove("over");
      const task = botHub.board().find((t) => t.id === e.dataTransfer.getData("application/x-lizard-task"));
      if (task) { e.preventDefault(); botTaskStart(task); }
    });
    botHub.on("board", () => { if (botSection() === "kanban") botBoardPaint(); });
    botHub.on("bots", () => { if (botSection() === "kanban") botBoardPaint(); });
    // The times, and what a chat does now.
    setInterval(() => { if (botSection() === "kanban" && !document.hidden) botBoardPaint(); }, 3000);
  }

  function botBoardCards() {
    const bots = new Map(botHub.bots().map((b) => [b.id, b])), cards = { todo: [], run: [], wait: [], done: [] };
    for (const task of botHub.board()) {
      const bot = bots.get(task.bot);
      cards.todo.push({ key: "task-" + task.id, task, bot, title: task.text, agent: bot ? "" : task.agent || DEFAULT_HARNESS, by: bot?.name || "", at: task.createdAt, state: "" });
    }
    let done = 0;
    for (const { chat, item, title, ts } of chatMenuEntries()) {
      const c = chat || item;
      if (c.incognito) continue;
      const state = botDotOf(c), column = state === "wait" || state === "run" ? state : "done";
      if (column === "done" && (!c.sessionId || ++done > botDoneShown)) continue;
      cards[column].push({ key: "chat-" + c.id, id: c.id, title, ...botCardNow(chat, state), agent: botFace(c), at: state === "run" && chat?.turnStartedAt || ts, state });
    }
    cards.done.sort((a, b) => b.at - a.at);
    botBoard.columns.done.total = done;
    // A bot's chat never ends, so it is here only while it works or asks.
    const open = [...chats.values()].filter((c) => botIsBot(c.id)), seen = new Set();
    for (const { id, sessionId } of [...open, ...(globalThis.__botStates?.all() || []).filter((s) => botIsBot(s.id))]) {
      const bot = bots.get(id.slice(4, 12)), state = botStateOf(id, sessionId);
      if (!bot || seen.has(id) || id.includes("-g") || state !== "wait" && state !== "run") continue;
      seen.add(id);
      const routine = id.startsWith(bot.chat + "-r") && bot.routines?.find((r) => r.id === id.slice(bot.chat.length + 2));
      const chat = chats.get(id);
      cards[state].unshift({ key: "chat-" + id, id, bot, title: routine?.name || bot.name, ...botCardNow(chat, state), agent: routine ? "" : bot.agent, by: routine ? bot.name : "", at: chat?.turnStartedAt || bot.last?.at, state });
    }
    return cards;
  }
  // What it does or asks, when this panel knows: the step with its sign, or the question with the
  // answers it takes.
  function botCardNow(chat, state) {
    if (state === "run") return chat?.turnRunning && chat.botShown ? { note: botStep(chat), sign: chat.botShown.sign } : {};
    if (!chat || state !== "wait") return {};
    const ask = [...chat.permCards?.values() || []][0] || pendingAsyncQuestion(chat);
    return { note: (ask?.card?.querySelector(".ask-question") || ask?.card?.querySelector(".perm-title"))?.textContent.trim() || "", picks: !ask?.sending && ask?.botPicks || [] };
  }

  function botBoardPaint() {
    if (!botBoard || botBoard.dragging) return;
    const cards = botBoardCards(), kept = new Set();
    // Another app started or deleted the task that is open here.
    if (botDraft?.id && !cards.todo.some((c) => c.task.id === botDraft.id)) botDraft = null;
    for (const [key] of BOT_COLUMNS) {
      const { list, count, column } = botBoard.columns[key], nodes = [];
      if (key === "todo") { if (botDraft && !botDraft.id) nodes.push(botDraft.node); else if (!botBoard.phone) nodes.push(botBoard.add); }
      let day = "";
      for (const card of cards[key]) {
        kept.add(card.key);
        if (key === "done" && card.at && day !== botDay(card.at)) nodes.push(botDayNode(day = botDay(card.at)));
        nodes.push(card.task && botDraft?.id === card.task.id ? botDraft.node : botCardNode(card));
      }
      // Only what moved: the card under the mouse or the finger stays in place.
      let at = list.firstChild;
      for (const node of nodes) { if (node === at) at = at.nextSibling; else list.insertBefore(node, at); }
      while (at) { const next = at.nextSibling; at.remove(); at = next; }
      const n = key === "done" ? botBoard.columns.done.total : cards[key].length;
      count.textContent = n || "";
      column.setAttribute("aria-label", BOT_COLUMNS.find(([k]) => k === key)[1] + ", " + n);
    }
    for (const key of botBoard.cards.keys()) if (!kept.has(key)) botBoard.cards.delete(key);
  }
  function botDayNode(day) {
    if (!botBoard.days.has(day)) botBoard.days.set(day, el("h3", "bot-board-day", day));
    return botBoard.days.get(day);
  }
  function botCardNode(card) {
    const starting = !!card.task && botStarting.has(card.task.id);
    const stamp = JSON.stringify([card.title, card.note, card.sign, card.picks?.map((p) => p.label), card.agent, card.by, card.bot?.look, globalThis.__botAgo(card.at), card.state, starting]);
    const old = botBoard.cards.get(card.key);
    if (old?.stamp === stamp) { old.node.botCard = card; return old.node; }
    // A new face on the same element keeps its focus and its place under the mouse.
    const node = old?.node || el("div", "bot-card"), had = node.contains(document.activeElement) && document.activeElement;
    node.botCard = card;
    if (!old) {
      node.tabIndex = 0;
      node.setAttribute("role", "button");
      const act = () => { const { task, id } = node.botCard; if (task) botTaskEdit(task); else botOpenChat(id); };
      node.addEventListener("click", act);
      node.addEventListener("keydown", (e) => { if (e.target === node && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); act(); } });
      if (card.task) {
        node.draggable = document.body.classList.contains("lizard-desk");
        node.addEventListener("dragstart", (e) => {
          e.dataTransfer.setData("application/x-lizard-task", node.botCard.task.id);
          e.dataTransfer.effectAllowed = "move";
          botBoard.dragging = true;
          node.classList.add("dragging");
        });
        node.addEventListener("dragend", () => { botBoard.dragging = false; node.classList.remove("dragging"); botBoard.columns.run.column.classList.remove("over"); botBoardPaint(); });
      }
    }
    node.classList.toggle("starting", starting);
    node.dataset.state = card.state;
    const title = el("div", "bot-card-title"), meta = el("div", "bot-card-meta"), { state } = card;
    if (card.bot) { title.append(globalThis.__botTile(card.bot)); botFaceState(title.firstChild, state, "card" + card.key, chats.get(card.id)); }
    title.append(el("span", "", card.title));
    // Who does it: an agent by its mark, a bot by its name.
    const who = card.agent ? el("span", "bot-card-agent") : el("span", "bot-card-by", card.by);
    if (card.agent) {
      who.innerHTML = HARNESS_ICON(card.agent, 14);
      who.title = harnessLabel(card.agent);
      who.setAttribute("role", "img");
      who.setAttribute("aria-label", who.title);
    }
    const when = el("span", "bot-card-side", globalThis.__botAgo(card.at));
    if (card.task) {
      const go = botIconButton("bot-card-start", "Start", BOT_SIGN.start, () => botTaskStart(node.botCard.task));
      go.disabled = starting;
      meta.append(who, go);
      node.replaceChildren(title, meta);
      if (had && had !== node) go.focus({ preventScroll: true });
    } else if (state === "run") {
      const mark = node.botMark ||= botWork.make({ size: botBoard.phone ? 20 : 18, colors: BOT_BOARD_COLORS }), step = el("span", "bot-card-step");
      step.append(mark.canvas, el("span", "bot-card-note", card.note || ""));
      meta.append(step, who, when);
      node.replaceChildren(title, meta);
      botWork.show(mark, card.sign || "think");
    } else if (state === "wait") {
      meta.append(who, when);
      const top = el("div", "bot-card-top"), asks = card.note ? [el("div", "bot-card-note", card.note)] : [];
      top.append(title, meta);
      if (card.picks?.length) {
        const list = el("div", "bot-card-picks");
        card.picks.forEach((p, i) => list.append(botPickButton(p, () => botCardAnswer(node, i))));
        asks.push(list);
      }
      node.replaceChildren(top, ...asks);
      if (had && had !== node) node.focus({ preventScroll: true });
    } else {
      meta.append(when);
      if (state === "unseen") meta.append(el("i", "bot-card-new"));
      title.title = card.title; // two lines of it are on screen
      node.replaceChildren(who, title, meta);
    }
    botBoard.cards.set(card.key, { node, stamp });
    return node;
  }

  function botPickButton({ label, says }, act) {
    const best = /\s*\((recommended)\)\s*$/i.exec(label), b = el("button", "bot-card-pick", best ? label.slice(0, best.index) : label);
    b.type = "button";
    if (says) b.title = says;
    if (best) b.append(el("span", "bot-best", "Recommended"));
    b.addEventListener("click", (e) => { e.stopPropagation(); act(); });
    return b;
  }
  // The same as an answer picked and sent in the chat. Of several questions the next one comes up here.
  function botCardAnswer(node, i) {
    if (!connected || !hostReady) return globalThis.__botPhone.toast("No connection to your computer. Try again in a moment.", "error");
    node.botCard.picks[i]?.pick();
    botBoardPaint();
  }

  // ---- a task: a new one on top of "To do", or one of its cards opened in place ----------------
  function botTaskEdit(task) {
    if (task && (botStarting.has(task.id) || botDraft?.id === task.id)) return;
    if (botDraft && (!task && !botDraft.id || botDraft.field.value.trim() !== botDraft.was)) { botDraft.field.focus(); return; }
    const last = lastHarness === "claude" && botOnPi(lastBy.claude.model) ? "pi" : lastHarness || DEFAULT_HARNESS;
    const at = { who: task?.bot ? "bot:" + task.bot : task?.agent || last, model: task ? task.model || "" : null };
    const node = el("form", "bot-card bot-task"), field = el("textarea", "bot-task-text"), bar = el("div", "bot-task-bar");
    const who = botPick("Agent"), model = botPick("Model"), save = el("button", "bot-task-save", task ? "Save" : "Add");
    field.rows = 2;
    field.placeholder = "New task";
    field.setAttribute("aria-label", "Task");
    field.value = task?.text || "";
    save.type = "submit";
    const agentsNow = () => {
      const bots = botHub.bots();
      const agents = botMenuHarnesses().filter((h) => h.id !== "pi" || botSideModels("pi").length).map((h) => ({ id: h.id, label: h.label, icon: HARNESS_ICON(h.id, 14), group: bots.length ? "Agents" : "" }));
      at.who = who.fill([...agents, ...bots.map((b) => ({ id: "bot:" + b.id, label: b.name, icon: globalThis.__botTile(b), group: "Bots" }))], at.who);
      // A bot has its own model.
      const bot = bots.some((b) => "bot:" + b.id === at.who);
      model.box.hidden = bot;
      if (bot) return void model.fill([], null);
      const models = botRealModels(at.who), kept = at.model || !task && at.who === last && lastFor(at.who === "pi" ? "claude" : at.who).model;
      model.fill(models, models.some((m) => m.id === kept) ? kept : botRealModel(at.who));
      model.box.hidden = !models.length;
    };
    who.onpick = (id) => { at.who = id; at.model = null; agentsNow(); };
    model.onpick = (id) => { at.model = id; agentsNow(); };
    const grow = () => { field.style.height = "auto"; field.style.height = Math.min(field.scrollHeight, 260) + "px"; save.disabled = !field.value.trim(); };
    field.addEventListener("input", grow);
    const close = () => { if (botDraft?.node === node) botDraft = null; botBoardPaint(); };
    const send = async () => {
      const text = field.value.trim();
      if (!text || node.inert) return;
      node.inert = true;
      const bot = at.who.startsWith("bot:") ? at.who.slice(4) : null;
      const done = await botHub.send({ type: "boardSave", task: { ...(task ? { id: task.id } : {}), text, bot, agent: bot ? null : at.who, model: bot ? null : model.value || null, effort: null } });
      node.inert = false;
      if (done.ok) return close();
      globalThis.__botPhone.toast(done.error || "Could not save the task.", "error");
      field.focus();
    };
    node.addEventListener("submit", (e) => { e.preventDefault(); send(); });
    node.addEventListener("click", (e) => e.stopPropagation());
    node.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); (task ? botBoard.cards.get("task-" + task.id)?.node : botBoard.add)?.focus({ preventScroll: true }); }
      // A new line on a phone; there the button adds it.
      else if (e.key === "Enter" && e.target === field && !e.isComposing && (e.metaKey || e.ctrlKey || !e.shiftKey && document.body.classList.contains("lizard-desk"))) { e.preventDefault(); send(); }
    });
    // The agent and its model on one line, and the buttons after them, or under them on the right.
    const picks = el("div", "bot-task-picks"), acts = el("div", "bot-task-acts");
    picks.append(who.box, model.box);
    if (task) acts.append(botIconButton("bot-task-remove", "Delete", BOT_SIGN.trash, async () => {
      node.inert = true;
      const done = await botHub.send({ type: "boardRemove", taskId: task.id });
      node.inert = false;
      if (done.ok) close(); else globalThis.__botPhone.toast(done.error || "Could not delete the task.", "error");
    }));
    else acts.append(botIconButton("bot-task-remove", "Cancel", ICON("x", 16), close));
    acts.append(save);
    bar.append(picks, acts);
    node.append(field, bar);
    botDraft = { id: task?.id, node, field, was: task?.text || "" };
    agentsNow();
    botBoardPaint();
    grow();
    const { column, list } = botBoard.columns.todo;
    if (!task) list.scrollTop = 0;
    column.scrollIntoView({ inline: "center", block: "nearest" });
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
  }
  // A pill and its menu. fill(rows, value): rows are { id, label, icon, group }, icon a node or an
  // SVG, and `off` is a row that can't be picked. onpick(id) after a choice. The menu lies in the window the pill is in: over it nothing shows.
  let botPickMenu = null;
  const botPickClose = (back) => { const m = botPickMenu; if (!m) return; botPickMenu = null; m.node.remove(); m.box.setAttribute("aria-expanded", "false"); if (back) m.box.focus({ preventScroll: true }); };
  function botPick(label) {
    const box = el("button", "bot-choice"), icon = el("span", "bot-choice-icon"), name = el("span", "bot-choice-name"), arrow = el("span", "bot-choice-arrow");
    const face = (from) => from?.nodeType ? from.cloneNode(true) : null;
    const put = (to, from) => { if (face(from)) to.replaceChildren(face(from)); else to.innerHTML = from || ""; };
    arrow.innerHTML = BOT_SIGN.down;
    box.type = "button";
    box.setAttribute("aria-haspopup", "listbox");
    box.setAttribute("aria-expanded", "false");
    box.append(icon, name, arrow);
    const pick = {
      box, rows: [], value: null, onpick: () => {},
      fill(rows, value) {
        const now = rows.find((r) => r.id === value) || rows[0];
        pick.rows = rows;
        pick.value = now?.id ?? null;
        put(icon, now?.icon);
        name.textContent = now?.label || "";
        box.dataset.value = pick.value ?? "";
        box.setAttribute("aria-label", label + ": " + name.textContent);
        return pick.value;
      },
    };
    const open = (byKey) => {
      const node = el("div", "bot-choice-menu"), items = [];
      node.setAttribute("role", "listbox");
      node.setAttribute("aria-label", label);
      let group = null;
      for (const r of pick.rows) {
        if (r.group && r.group !== group) node.append(el("div", "bot-choice-group", group = r.group));
        const item = el("button", "bot-choice-item"), pic = el("span", "bot-choice-icon"), tick = el("span", "bot-choice-tick");
        item.type = "button";
        item.dataset.value = r.id;
        item.disabled = !!r.off;
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", String(r.id === pick.value));
        put(pic, r.icon);
        tick.innerHTML = BOT_SIGN.tick;
        item.append(pic, el("span", "bot-choice-name", r.label), tick);
        item.addEventListener("click", (e) => { e.stopPropagation(); botPickClose(true); if (r.id !== pick.value) pick.onpick(r.id); });
        items.push(item);
        node.append(item);
      }
      node.addEventListener("click", (e) => e.stopPropagation());
      node.addEventListener("keydown", (e) => {
        const on = items.filter((i) => !i.disabled), at = on.indexOf(document.activeElement), to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: on.length - 1 }[e.key];
        if (e.key === "Tab") return botPickClose(true);
        if (e.key !== "Escape" && to === undefined) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") botPickClose(true); else on[(to + on.length) % on.length]?.focus();
      });
      (box.closest("dialog") || document.body).append(node);
      if (box.botSelect) node.style.minWidth = Math.min(box.offsetWidth, innerWidth - 16) + "px";
      box.setAttribute("aria-expanded", "true");
      // Under the pill, or over it where there is more room. It goes with the pill when the window
      // scrolls or a phone's keyboard leaves.
      const place = () => {
        const r = box.getBoundingClientRect(), pane = box.closest(".bot-dialog-body")?.getBoundingClientRect();
        if (!r.width || pane && (r.bottom < pane.top || r.top > pane.bottom)) return botPickClose();
        const high = visualViewport?.height || innerHeight, under = high - r.bottom - 14, over = r.top - 14;
        const up = under < Math.min(node.scrollHeight, 320) && over > under;
        node.style.maxHeight = Math.min(380, up ? over : under) + "px";
        node.style.left = Math.max(8, Math.min(r.left, innerWidth - node.offsetWidth - 8)) + "px";
        node.style.top = (up ? r.top - 6 - node.offsetHeight : r.bottom + 6) + "px";
        node.classList.toggle("up", up);
      };
      botPickMenu = { node, box, place };
      place();
      const now = items.find((i) => i.dataset.value === String(pick.value)) || items[0];
      now?.scrollIntoView({ block: "nearest" });
      if (byKey) now?.focus({ preventScroll: true });
    };
    box.addEventListener("click", (e) => {
      const mine = botPickMenu?.box === box;
      botPickClose();
      if (!mine) open(e.detail === 0);
    });
    box.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && botPickMenu) { e.preventDefault(); e.stopPropagation(); botPickClose(); }
      else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (botPickMenu) (botPickMenu.node.querySelector('[aria-selected="true"]') || botPickMenu.node.querySelector("button"))?.focus(); else open(true); }
    });
    return pick;
  }
  // The same menu for a <select> that is in the page: the pill stands before it with its classes, the
  // select is hidden and still holds the options, the value and the "change" event.
  function botSelect(select) {
    const pick = botPick(select.getAttribute("aria-label") || select.closest("label")?.firstElementChild?.textContent || ""), { box } = pick;
    const fill = () => { pick.fill([...select.options].map((o) => ({ id: o.value, label: o.textContent, off: o.disabled })), select.value); box.disabled = select.disabled; box.removeAttribute("aria-invalid"); };
    box.classList.add("bot-select", ...select.classList);
    box.botSelect = select;
    select.hidden = true;
    select.focus = (how) => box.focus(how);
    select.before(box);
    pick.onpick = (id) => { select.value = id; select.dispatchEvent(new Event("change", { bubbles: true })); fill(); };
    select.addEventListener("change", fill);
    // A form that needs an answer: the browser can't point at a hidden field, so the pill says it.
    select.addEventListener("invalid", (e) => { e.preventDefault(); box.setAttribute("aria-invalid", "true"); box.focus(); });
    new MutationObserver(fill).observe(select, { attributes: true, attributeFilter: ["disabled"], childList: true });
    fill();
    return select;
  }
  // The key a drawn-again page finds the focus by: a pill goes by its select's.
  const botFocusKey = (e) => (e?.botSelect || e)?.dataset.key;
  document.addEventListener("pointerdown", (e) => { if (botPickMenu && !botPickMenu.node.contains(e.target) && !botPickMenu.box.contains(e.target)) botPickClose(); }, true);
  document.addEventListener("scroll", (e) => { if (botPickMenu && !botPickMenu.node.contains(e.target)) botPickMenu.place(); }, true);
  for (const on of [window, visualViewport]) on?.addEventListener("resize", () => botPickMenu?.place());

  // Start: the card goes from the board first, so two apps never start it twice, then its text
  // is the first prompt of a new chat, or the next one of the bot's chat. The board stays open.
  async function botTaskStart(task) {
    if (botStarting.has(task.id)) return;
    const say = (error) => globalThis.__botPhone.toast(error, "error");
    if (task.bot && !botHub.bots().some((b) => b.id === task.bot)) return say("This bot is gone. Pick another one for the task.");
    botStarting.add(task.id);
    botBoardPaint();
    const done = await botHub.send({ type: "boardRemove", taskId: task.id });
    botStarting.delete(task.id);
    if (!done.ok) { say(done.error || "Could not start the task."); return botBoardPaint(); }
    const chat = task.bot ? botInPlace(() => botOpenBot("bot-" + task.bot))
      : createChat({ where: "cloud", cwd: defaultCwd("cloud"), harness: task.agent === "pi" ? "claude" : task.agent || undefined, model: task.model || undefined, effort: task.effort || undefined }, { activate: false });
    if (chat) botSay(chat, task.text);
    botBoardPaint();
  }
  // A prompt that was not typed in the composer: the draft and the files there stay.
  function botSay(chat, text) {
    claimSession(chat);
    const entry = { text, contexts: [], attachments: [] };
    chat.empty = false;
    if (!chat.turnRunning && !chat.queue.length && !chat.sessionFailure && connected && hostReady && !botHold(chat)) return deliverPrompt(chat, text, { entry });
    chat.queue.push(entry);
    entry.el = renderQueuedBubble(chat, entry);
    updateTabDots();
    savePrefs();
  }


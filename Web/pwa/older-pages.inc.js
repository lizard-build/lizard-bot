  // ---- Lizard Crew: a chat reads back from this device (Web/pwa/older-pages.inc.js) -----------
  // build.sh puts this into Studio's chat.js, inside its scope. Every page of a chat before its
  // newest one is kept as it is read (app.js, botPages.older) and read from here the next time:
  // after a restart, without a connection, and when it left the screen's memory (below).
  // A page is known by the event right below it and the cursor it was asked with. A transcript
  // only grows, or is cut back and grows anew, so the same event at the same cursor has the same
  // words above it. chat.botTop is that event: the first one of the topmost page on screen.
  const botOlderPages = botPages.older;
  function botHash(ev) {
    const s = JSON.stringify(ev);
    let a = 0xdeadbeef, b = 0x41c6ce57;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      a = Math.imul(a ^ c, 2654435761);
      b = Math.imul(b ^ c, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return s.length.toString(36) + (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
  }
  const botTopHash = (chat) => chat.botTop ? botHash(chat.botTop) : null;

  // requestHistoryPage's question for a page before the ones on screen: this device first.
  function botAskOlder(chat, request, frame) {
    const sid = chat.sessionId;
    botOlderPages.find(viewKey(chat), frame.cursor, botTopHash(chat)).then((page) => {
      if (chat.historyRequest !== request || chats.get(chat.id) !== chat || chat.sessionId !== sid) return;
      if (page && botDrawOlder(chat, page, request)) return;
      if (chat.historyRequest === request && !post(frame)) historyFailed(chat, request);
    });
    return true;
  }
  function botDrawOlder(chat, page, request) {
    try { receiveHistoryPage(chat, { ...page, id: chat.id, sessionId: chat.sessionId, requestId: request.id, botHere: true }); return true; }
    catch (e) {
      // A page this panel can't draw must not stand between the chat and what came before it.
      console.warn("[Lizard Crew] older page", e);
      botOlderPages.drop((p) => p.key === viewKey(chat));
      return false;
    }
  }
  // The chat shows the page kept here and no host has answered yet (kept-pages.inc.js): the pages
  // before it go in above it, and share its fate when the answer comes (botKeptRows).
  function botReadBack(chat) {
    const kept = chat.botKept, cursor = chat.historyCursor;
    if (!cursor || kept.reading === cursor) return;
    kept.reading = cursor; // stays so when there is none here: the host is asked once it has answered
    botOlderPages.find(viewKey(chat), cursor, botTopHash(chat)).then((page) => {
      const since = performance.now();
      const draw = () => {
        if (chat.botKept !== kept || chats.get(chat.id) !== chat || chat.historyCursor !== cursor) return;
        if (chat.id !== activeId) { kept.reading = null; return; }
        if (botMustWait(chat, since)) { setTimeout(draw, 30); return; }
        const asked = chat.historyRequest, request = chat.historyRequest = { id: newId(), sessionId: chat.sessionId, initial: false, parts: [], timer: null, above: true };
        botDrawOlder(chat, page, request);
        chat.historyRequest = asked;
        if (asked) historyNav(chat);
      };
      if (page) draw();
    });
  }

  // From receiveHistoryPage, for a page that goes in now, before it is drawn.
  function botPageIn(chat, msg) {
    const request = chat.historyRequest, cursor = chat.historyCursor, top = chat.botTop;
    if (!request.initial && !msg.botHere && msg.events.length) {
      msg = botJoinKnown(chat, msg);
      const below = chat.messagesEl.querySelector(":scope > .bot-continues");
      if (cursor && top) botOlderPages.put({ key: viewKey(chat), scope: viewScope(), sessionId: chat.sessionId, cursor, next: botHash(top), mid: !!below }, msg);
    }
    const hidden = chat.backgroundTurnIds;
    if (msg.botHere && hidden?.size) msg = { ...msg, events: msg.events.filter((ev) => !hidden.has(ev.historyTurnId)) };
    request.page = { cursor, top, ids: msg.events.map((ev) => ev.historyItemId).filter((id) => id && !chat.historySeen.has(id)) };
    if (msg.events.length) chat.botTop = msg.events[0];
    return msg;
  }
  // A page from the host that runs into one kept here ends where that one starts. The chat grew
  // since, so its pages no longer begin where they did, and every one of them would be read again.
  function botJoinKnown(chat, msg) {
    const known = new Map(botOlderPages.of(viewKey(chat)).map((p) => [p.next, p]));
    if (!known.size) return msg;
    for (let i = msg.events.length - 1; i > 0; i--) {
      const p = known.get(botHash(msg.events[i]));
      if (!p || p.cursor?.kind === "claude" && p.cursor.end !== (msg.nextCursor?.end || 0) + i) continue;
      return { ...msg, events: msg.events.slice(i), nextCursor: p.cursor, continues: p.mid };
    }
    return msg;
  }

  // A new newest page takes the kept one's place (every botPages.put goes through here): what it no
  // longer holds becomes the page before it, so nothing between the two has to be read again. Many
  // small ones, from a chat that moves all day, grow into one.
  const BOT_OLDER_JOIN = 150000;
  function botPutPage(key, scope, sid, msg, time) {
    const old = key && msg.nextCursor && botPages.get(key), first = old && msg.events.length ? JSON.stringify(msg.events[0]) : "";
    const at = first ? old.events.findIndex((ev) => JSON.stringify(ev) === first) : 0;
    botPages.put(key, scope, sid, msg, time);
    if (at < 1) return;
    const page = { events: old.events.slice(0, at), nextCursor: old.nextCursor, continues: old.continues };
    const place = { key, scope, sessionId: sid, cursor: msg.nextCursor, next: botHash(msg.events[0]), mid: msg.continues };
    const top = botHash(old.events[0]), above = old.nextCursor && botOlderPages.of(key).find((p) => p.next === top && JSON.stringify(p.cursor) === JSON.stringify(old.nextCursor));
    if (!above || above.size + JSON.stringify(page).length > BOT_OLDER_JOIN) { botOlderPages.put(place, page); return; }
    botOlderPages.find(key, above.cursor, above.next).then((before) => {
      if (!before) return botOlderPages.put(place, page);
      botOlderPages.put(place, { ...before, events: before.events.concat(page.events) });
      botOlderPages.drop((p) => p === above);
    });
  }

  // ---- what is far from the screen leaves the memory -------------------------------------------
  // Telegram's apps hold the rows near the screen and nothing else. Here a page read back leaves
  // when the reader is BOT_FAR screens below it again, and a chat not on screen gives up its rows
  // once BOT_DRAWN others were shown after it. Both come back from this device as they were read.
  const BOT_FAR = document.body.classList.contains("lizard-phone") ? 16 : 6, BOT_FAR_MS = 1500; // twice what is read ahead (BOT_AHEAD)
  // What a page brought in, so the chat can be put back to how it was without it.
  function botNoteAbove(chat, fragment, request, page) {
    const below = [...chat.messagesEl.children].find((n) => n.classList.contains("msg") && !chat.botPrevious?.has(n));
    (chat.botPagesAbove ||= []).push({ ...request.page, below, joined: !!below?.classList.contains("bot-continues"), nodes: [...fragment.childNodes], bash: page.bashHistory.map((entry) => entry.id) });
  }
  let botFarTimer = 0;
  function botFarSoon() {
    clearTimeout(botFarTimer);
    botFarTimer = setTimeout(() => (window.requestIdleCallback || setTimeout)(() => botDropFar(chats.get(activeId))), BOT_FAR_MS);
  }
  function botDropFar(chat) {
    const box = chat?.messagesEl, pages = chat?.botPagesAbove;
    if (!pages?.length || !box.clientHeight || chat.historyRequest || chat.botKept || chat.botPrevious) return;
    if (botScrolling() || botHandMoves() || box.querySelector(".msg-edit") || botSelects(box)) { botFarSoon(); return; }
    // An edit cut the chat above the page's end: its cursor is past that, so it stays.
    if (pages.some((p) => p.below?.parentNode !== box)) { chat.botPagesAbove = null; return; }
    const top = box.getBoundingClientRect().top, line = top - box.clientHeight * BOT_FAR;
    let from = pages.length;
    while (from && pages[from - 1].below.getBoundingClientRect().top < line) from--;
    if (from === pages.length) return;
    const atEnd = botGapBelow(box) < 4, anchor = [...box.children].find((n) => n.classList.contains("msg") && n.getBoundingClientRect().bottom > top);
    if (!anchor) return;
    const was = anchor.getBoundingClientRect().top, gone = pages.splice(from);
    for (const p of gone.reverse()) {
      for (const node of p.nodes) node.remove();
      for (const id of p.ids) chat.historySeen.delete(id);
      for (const id of p.bash) chat.historyBashSeen.delete(id);
      if (p.joined) { p.below.classList.add("bot-continues"); p.below.classList.remove("bot-joined"); }
      chat.historyCursor = p.cursor;
      chat.botTop = p.top;
    }
    const nodes = new Set(gone.flatMap((p) => p.nodes));
    for (const [id, q] of chat.asyncQuestions || []) if (nodes.has(q.card)) chat.asyncQuestions.delete(id);
    for (const answer of chat.asyncAnswerBubbles || []) if (nodes.has(answer.row)) chat.asyncAnswerBubbles.delete(answer);
    chat.historyError = false;
    historyNav(chat);
    if (atEnd) scrollToBottom(chat); else box.scrollTop += anchor.getBoundingClientRect().top - was;
    chat.scrollTop = chat.lastScrollTop = box.scrollTop;
  }
  const botGapBelow = (box) => box.scrollHeight - box.scrollTop - box.clientHeight;
  function botSelects(box) {
    const sel = window.getSelection();
    return !!sel && !sel.isCollapsed && (box.contains(sel.anchorNode) || box.contains(sel.focusNode));
  }

  // A chat's rows as if it had never been read: what is drawn in it starts from nothing.
  // Background work stays (tasks.inc.js): the page adds what is new, the host says what runs.
  function botForgetRows(chat) {
    chat.botPagesAbove = chat.botTop = null;
    chat.historyCursor = null;
    chat.historyLoaded = false;
    chat.historySeen.clear();
    chat.historyBashSeen.clear();
    chat.historyError = false;
    chat.sessionFailure = null;
    chat.lastHostError = null;
    chat.statusEl = null;
    // A replay builds new question records. Old ids would skip them and send the restored answers
    // into nodes that botFinishRefresh removes.
    chat.asyncQuestions?.clear();
    chat.asyncAnswerBubbles?.clear();
    chat.toolCards.clear();
    chat.toolGroup = null;
    chat.emittedToolIds.clear();
    chat.currentAssistantId = null;
    chat.currentAssistantBody = null;
    chat.botLate = null;
    chat.turnStatusText = "";
    chat.streamBlocks.clear();
    chat.streamedMsgIds.clear();
    chat.streamedText.clear();
    chat.streamMsgId = null;
    chat.turnIndexCounter = 0;
    chat._bashIdx = 0;
    chat.empty = false;
    chat.replayed = false;
  }

  const BOT_DRAWN = document.body.classList.contains("lizard-phone") ? 6 : 12; // how many chats keep their rows
  const BOT_BIG = 2500, BOT_BIG_MS = 60000; // a chat this long only for a minute after it was left: showing it costs more than drawing its end anew
  let botShownN = 0, botShownId = null;
  // Nothing in the chat but what its transcript says, and its newest page is here to open with.
  function botCanRest(chat) {
    const box = chat.messagesEl, page = botPages.info(viewKey(chat));
    return !!page && page.time >= botListTime(chat.sessionId)
      && chat.id !== activeId && chat.replayed && chat.historyLoaded && chat.stick !== false && !botBusy(chat) && !chat.botKept && !chat.botPrevious && !chat.botStayed
      && !chat.backgroundDeferred && !chat.sessionObserver && !chat.sessionFailure && !chat.rewindPending && !chat.restartPending && !chat.botEdit && !chat.bashHistory.length
      && !botUnacked.has(chat.id) && !botLost.has(chat.id) && !pendingAsyncQuestion(chat)
      && ![chat.agents, chat.bgTasks, chat.previews].some((m) => [...m.values()].some((t) => t.status === "running"))
      && [...box.children].every((n) => n === chat.historyNav || n.matches(".msg:not(.queued), .turn-status:not(.running), .phone-room")) && !box.querySelector(".msg-edit");
  }
  function botRest() {
    const drawn = [...chats.values()].filter((chat) => chat.messagesEl.querySelector(":scope > .msg")).sort((a, b) => (b.botShownN || 0) - (a.botShownN || 0));
    const now = Date.now(), big = (chat) => now - (chat.botLeftAt || 0) > BOT_BIG_MS && chat.messagesEl.getElementsByTagName("*").length > BOT_BIG;
    const chat = drawn.find((chat, i) => (i >= BOT_DRAWN || big(chat)) && botCanRest(chat));
    if (!chat) return;
    botForgetRows(chat);
    chat.historyNav = null;
    chat.stick = true;
    chat.messagesEl.replaceChildren();
    setTimeout(botRest, 50); // one at a time: a click never waits for all of them
  }
  setInterval(() => { if (mounted && !document.hidden) (window.requestIdleCallback || setTimeout)(botRest); }, 10000);
  window.addEventListener("rk-chat-view", () => {
    const chat = chats.get(activeId), left = botShownId !== activeId && chats.get(botShownId);
    if (left) left.botLeftAt = Date.now();
    botShownId = activeId;
    if (chat) chat.botShownN = ++botShownN;
  });

  // ---- Lizard Crew: a chat moved on in another app (Web/pwa/chat-sync.inc.js) -----------------
  // build.sh puts this into Studio's chat.js, inside its scope. A tab reads its conversation from
  // the host once (chat.replayed); turns another app on the same host ran after that never came
  // here, so the Mac app and a phone showed the same chat with different turns. Web/bot/worker.js
  // calls this when the host says the conversation moved (cloudSessions): an idle tab with that
  // session drops what it shows and reads the transcript again, now if on screen, else when shown.
  // tab: the chat that moved it (the host sends that chat's events to every app, so a tab with its
  // id already shows them). A busy tab is left alone.
  function botFinishRefresh(chat, fragment, msg, request, page) {
    botNotePage(chat, fragment, msg, request, page);
    if (request.initial) chat.botRevision = msg.revision || null;
    if (!chat.botPrevious) return;
    // A live notification can beat the transcript write. On older hosts,
    // or if we caught an incomplete write, retry within the same 1.5s.
    if (chat.botCheckWrite) {
      chat.botCheckWrite = false;
      const last = Array.from(chat.botPrevious).reverse().find(n => n.matches?.(".msg"));
      const latest = Array.from(fragment.children).reverse().find(n => n.matches(".msg"));
      const attempt = chat.botWriteAttempt || 0;
      const delay = [120, 350, 1030][attempt];
      const waited = request.afterRevision && request.afterRevision === msg.revision;
      if ((!latest || last?.textContent === latest.textContent) && !waited && delay != null) {
        const sid = chat.sessionId;
        chat.botWriteTimer = setTimeout(() => {
          if (chats.get(chat.id) === chat && chat.sessionId === sid && !chat.historyRequest) {
            globalThis.__botReloadChat(sid, null, true, attempt + 1);
          }
        }, delay);
        // An empty first read can be transient. Leave the old messages in
        // place for the retry, which will take its own snapshot of them.
        if (!fragment.childNodes.length && last) {
          chat.botPrevious = null;
          return;
        }
      }
    }
    // Live events can arrive while the host reads the file. Keep those nodes.
    for (const node of chat.botPrevious || []) node.remove();
    chat.botPrevious = null;
  }
  globalThis.__botReloadChat = (sessionId, tab, checkWrite = !!tab, attempt = 0) => {
    botWarm.delete(sessionId);
    let retry = false;
    for (const chat of chats.values()) {
      if (!sessionId || chat.sessionId !== sessionId || chat.id === tab || !chat.replayed) continue;
      if (chat.historyRequest) { retry = true; continue; }
      if (chat.turnRunning || chat.backgroundDeferred || chat.loginCard) continue;
      if (chat.permCards.size || pendingAsyncQuestion(chat) || chat.queue.length || chat.bashRuns.size) continue;
      clearTimeout(chat.botWriteTimer);
      chat.botWriteAttempt = attempt;
      chat.botCheckWrite = checkWrite && chat.id === activeId;
      chat.botPrevious = new Set([...chat.messagesEl.childNodes].filter((n) => n !== chat.historyNav));
      botForgetRows(chat); // from memory: they stay on screen until the page is here
      // receiveHistoryPage syncs the composer once the new page is ready.
      if (chat.id === activeId) maybeReplay(chat);
    }
    return retry;
  };

  // Fetch only the first page, without activating a tab, updating read
  // receipts or rendering a hidden transcript. Never retain it across a
  // connection or account change. Clicks can join an in-flight read.
  const botWarm = new Map();
  let botHoverTimer;
  function botClearWarm() {
    clearTimeout(botHoverTimer);
    botWarm.clear();
  }
  window.addEventListener("bot-socket", botClearWarm);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.studioCloudAuth || changes.studioCloud?.oldValue?.sandboxId !== changes.studioCloud?.newValue?.sandboxId)) botClearWarm();
  });
  function botWarmPage(target) {
    const key = viewKey(target);
    if (!key || !target.id || !globalThis.__botConnected() || target.replayed || target.turnRunning ||
        target.backgroundDeferred || target.historyRequest || target.bashHistory?.length || savedFor(target)?.offset != null) return;
    const sid = target.sessionId;
    if (botWarm.has(sid)) return;
    if (botWarm.size >= 2) botWarm.delete(botWarm.keys().next().value);
    const page = { key, data: botReadPage(target, 1800) };
    botWarm.set(sid, page);
    setTimeout(() => { if (botWarm.get(sid) === page) botWarm.delete(sid); }, 5000);
  }
  globalThis.__botWarmActive = () => { botWarmPage(chats.get(activeId)); botFillSoon(1500); };
  // The page app.js asked for with the first connection, which may open before or after this runs.
  globalThis.__botTakeEarly = () => {
    const { sid, ...page } = globalThis.__botEarlyPage || {};
    delete globalThis.__botEarlyPage;
    if (!sid) return;
    botWarm.set(sid, page);
    setTimeout(() => { if (botWarm.get(sid) === page) botWarm.delete(sid); }, 10000);
  };
  globalThis.__botTakeEarly();
  // History comes newest first in pages the host cuts by size (host/src/transcript.rs
  // pageBytes): the first about a screen, so the latest messages show at once however long the
  // chat, and a page that leaves the screen short is followed by the one before at once
  // (botFillScreen). A long turn may run across two pages (the newer one `continues`): its rows
  // read as one reply (botJoinPage).
  const BOT_FIRST_PAGE_BYTES = 48000, BOT_PAGE_BYTES = 200000;
  function botJoinPage(chat, nodes, msg) {
    const rows = nodes.filter((node) => node.nodeType === Node.ELEMENT_NODE);
    if (msg.continues && rows[0]?.classList.contains("msg-assistant")) rows[0].classList.add("bot-continues");
    // The page lands above the "Load earlier messages" button, which moves back up after it.
    const last = rows.at(-1);
    let next = last?.nextElementSibling;
    while (next && next === chat.historyNav) next = next.nextElementSibling;
    if (!next?.classList.contains("bot-continues")) return;
    next.classList.remove("bot-continues");
    if (!last.classList.contains("msg-assistant")) return;
    next.classList.add("bot-joined");
    // The copy footer belongs under the whole reply, not where the page broke.
    const body = last.querySelector(":scope > .assistant-body");
    body?.querySelector(":scope > .msg-footer")?.remove();
    if (body) delete body.dataset.footered;
  }
  // A turn joined halfway. An app that connects or opens a chat while a reply is being written has
  // its start from the history and the rest live, in whichever order they come. Drawn apart they
  // read as two replies ("Used a skill, ran 2 commands", a wide gap, "Ran 4 commands"), and a
  // command in the history whose result came live ran for ever. So until the host's page is in,
  // live steps stay out of the rows it replaces (botLiveBody) and it leaves out what they show
  // (botNotLive); then the two become one reply (botJoinLive). ChatGPT's page has no live turn.
  const botPageDue = (chat) => !chat.historyPage && chat.harness !== "codex" && (!chat.replayed || !!chat.botKept || !!chat.historyRequest?.initial);
  const botGoing = (chat, row) => !!row && (!!chat.botKept?.nodes.includes(row) || !!chat.botPrevious?.has(row));
  function botLiveBody(chat, body) {
    return body && chat.harness !== "codex" && botGoing(chat, body.parentElement) ? null : body;
  }
  // A live row that comes on screen. After a prompt sent meanwhile it is a turn of its own.
  function botLiveShown(chat, row) {
    if (!row.botLive) return;
    const before = row.previousElementSibling;
    if (before?.classList.contains("msg-user") && !botGoing(chat, before)) row.botLive = false;
    else if (!botPageDue(chat)) botJoinLive(chat);
    else if (before?.classList.contains("msg-assistant")) row.classList.add("bot-joined");
  }
  const botLiveRows = (chat) => [...chat.messagesEl.children].filter((n) => n.botLive && !chat.botPrevious?.has(n));
  function botNotLive(chat, events) {
    const rows = botLiveRows(chat);
    // Its first words may still wait for a frame to be shown.
    if (!rows.length && !chat.currentAssistantBody?.parentElement?.botLive) return events;
    const calls = new Set(), words = new Set();
    for (const row of rows) {
      for (const n of row.querySelectorAll("[data-call]")) calls.add(n.dataset.call);
      for (const n of row.firstElementChild.children) if (n.botWords) words.add(n.botWords);
    }
    return events.map((ev) => {
      const m = ev?.type === "assistant" && ev.message;
      if (!Array.isArray(m?.content)) return ev;
      const content = m.content.filter((b) => b?.type === "tool_use" ? !calls.has(b.id)
        : b?.type !== "text" || !chat.streamedMsgIds.has(m.id) && !words.has(m.id + "\n" + b.text));
      return content.length === m.content.length ? ev : { ...ev, message: { ...m, content } };
    });
  }
  // A result for a call that only the page on its way has.
  function botLateResult(chat, id, content, isError) {
    if (id && botPageDue(chat)) (chat.botLate ||= new Map()).set(id, [content, isError]);
  }
  function botJoinLive(chat, page) {
    if (chat.harness === "codex" || botPageDue(chat)) return;
    const box = chat.messagesEl, rows = botLiveRows(chat), row = rows[0], late = chat.botLate;
    for (const n of rows) n.botLive = false;
    chat.botLate = null;
    const old = row ? row.previousElementSibling : transcriptTail(chat);
    const start = old?.classList.contains("msg-assistant") ? old.querySelector(":scope > .assistant-body") : null;
    if (page) for (const id of page.emittedToolIds) chat.emittedToolIds.add(id);
    if (page && start) for (const [id, entry] of page.toolCards) {
      if (chat.toolCards.has(id) || !start.contains(entry.card) || !chat.turnRunning && !late?.has(id)) continue;
      chat.toolCards.set(id, entry);
      if (late?.has(id)) fillToolResult(chat, id, ...late.get(id));
    }
    if (!start) return;
    if (!row) {
      // The next step goes on in the line the history ended with.
      const group = page?.toolGroup;
      if (chat.turnRunning && !chat.toolGroup && group && !group.closed && group.host === start) chat.toolGroup = group;
      return;
    }
    // The live row stays: the reply being written holds on to it.
    const body = row.firstElementChild, first = body.firstElementChild;
    const follow = atBottom(chat) && !botHolds(chat);
    const above = !follow && first && old.getBoundingClientRect().top < box.getBoundingClientRect().top ? first.getBoundingClientRect().top : null;
    start.querySelector(":scope > .msg-footer")?.remove();
    const had = start.lastElementChild?.botGroup, now = first?.botGroup;
    if (had && now) {
      now.listEl.prepend(...had.listEl.children);
      now.names.unshift(...had.names);
      if (had.el.classList.contains("err")) now.el.classList.add("err");
      if (!had.el.classList.contains("collapsed")) now.el.classList.remove("collapsed");
      had.el.remove();
      updateToolGroupSummary(now);
    }
    body.prepend(...start.children);
    for (const name of ["bot-joined", "bot-continues"]) row.classList.toggle(name, old.classList.contains(name));
    old.remove();
    if (first) botRowWaits(first);
    finalizeAssistant(chat, body, Date.now());
    if (chat.id !== activeId) return;
    if (follow) scrollToBottom(chat);
    else if (above != null) box.scrollTop += first.getBoundingClientRect().top - above;
  }
  // The page before is asked for while the reader is still BOT_AHEAD screens from it, so a scroll up
  // does not end at a wall and wait for the network (Telegram's clients: 1.5 to 4 screens). On a
  // phone nothing goes in while a finger moves the chat (botHandMoves), so more is there before.
  const BOT_AHEAD = document.body.classList.contains("lizard-phone") ? 8 : 3, BOT_AHEAD_MS = 350;
  let botAheadTimer = 0, botScrolledAt = 0;
  // The room under a message that stands at the top (phone.js) is not words.
  const botAbove = (box) => box.scrollTop - (globalThis.__botPhone?.tail?.(box) || 0);
  const botNearTop = (box) => botAbove(box) < Math.max(160, navigator.connection?.saveData ? 0 : box.clientHeight * BOT_AHEAD);
  function botFillScreen(chat, settled) {
    if (!chat || chat.id !== activeId || !chat.historyLoaded || !chat.historyCursor || chat.historyRequest && !chat.botKept) return;
    const box = chat.messagesEl;
    if (!box.clientHeight || !botNearTop(box)) return;
    // A short screen fills at once. The rest waits a moment: a chat only passed by asks for nothing more.
    if (settled || botAbove(box) < 160 || botScrolling()) { if (chat.botKept) botReadBack(chat); else requestHistoryPage(chat); return; }
    clearTimeout(botAheadTimer);
    botAheadTimer = setTimeout(() => botFillScreen(chats.get(activeId), true), BOT_AHEAD_MS);
  }
  function botEarlier(chat) {
    if (chat.botKept) botReadBack(chat);
    requestHistoryPage(chat); // a kept page's question to the host, when it is still due
  }
  const botScrolling = () => performance.now() - botScrolledAt < 120;
  document.addEventListener("scroll", (e) => { if (e.target === chats.get(activeId)?.messagesEl) { botScrolledAt = performance.now(); botFarSoon(); } }, { capture: true, passive: true });
  // A page that came while the chat scrolls goes in when it pauses, or a screen before the reader
  // needs it: drawing it costs frames, and on an iPhone moving the scroll ends the flick. A reply
  // that streams scrolls the chat for minutes, so BOT_HOLD_MS at most.
  // A finger on the chat, or the way it rolls on after, is another matter: Safari on an iPhone moves
  // the chat by itself then, and a place set from here ends the roll or is lost, so the words jump
  // by all that went in above them. It waits for the chat to stand still, however long that takes.
  const BOT_HOLD_MS = 4000, BOT_STILL_MS = 160, BOT_ROLL_MS = 8000;
  let botHandAt = 0;
  for (const type of ["touchend", "touchcancel"]) document.addEventListener(type, (e) => { if (e.target?.closest?.(".chat-messages")) botHandAt = performance.now(); }, { capture: true, passive: true });
  function botHandMoves() {
    if (globalThis.__botPhone?.touched?.()) { botHandAt = performance.now(); return true; }
    if (!botHandAt) return false;
    const now = performance.now();
    // A reply that streams scrolls the chat too: no roll takes longer than BOT_ROLL_MS.
    if (now - Math.max(botHandAt, botScrolledAt) < BOT_STILL_MS && now - botHandAt < BOT_ROLL_MS) return true;
    botHandAt = 0;
    return false;
  }
  const botMustWait = (chat, since) => botHandMoves() || botScrolling() && botAbove(chat.messagesEl) >= chat.messagesEl.clientHeight * 1.25 && performance.now() - since < BOT_HOLD_MS;
  function botHoldPage(chat, msg) {
    const request = chat.historyRequest;
    if (!request || request.above || msg.error) return false;
    if (request.initial) {
      // The host's answer for a chat that is already read: it may put other rows in place of these.
      if (chat.id !== activeId || !botHandMoves() || !chat.messagesEl.querySelector(":scope > .msg")) return false;
      clearTimeout(request.timer);
      request.timer = setTimeout(() => { if (chat.historyRequest === request) receiveHistoryPage(chat, msg); }, 30);
      return true;
    }
    // The reader left the chat: without a layout its place would be lost. Asked for again when it shows.
    if (chat.id !== activeId) {
      clearTimeout(request.timer);
      chat.historyRequest = null;
      historyNav(chat);
      return true;
    }
    if (!botMustWait(chat, request.heldAt ??= performance.now())) return false;
    clearTimeout(request.timer);
    request.timer = setTimeout(() => { if (chat.historyRequest === request) receiveHistoryPage(chat, msg); }, 30);
    return true;
  }
  window.addEventListener("rk-chat-view", () => setTimeout(() => botFillScreen(chats.get(activeId)), 0));
  function botRequestHistory(chat, request, frame) {
    if (frame.recent) frame.pageBytes = BOT_FIRST_PAGE_BYTES;
    else if (frame.cursor) frame.pageBytes = BOT_PAGE_BYTES;
    if (request.initial) {
      request.listTime = botListTime(chat.sessionId);
      if (chat.botKept?.msg.revision) frame.ifRevision = chat.botKept.msg.revision;
    }
    if (request.initial && chat.botCheckWrite && !chat.botWriteAttempt && chat.botRevision) {
      request.afterRevision = frame.afterRevision = chat.botRevision;
    }
    if (!request.initial && frame.cursor) return botAskOlder(chat, request, frame);
    const sid = chat.sessionId, page = botWarm.get(sid);
    const canUse = () => page && botWarm.get(sid) === page && page.key === viewKey(chat) &&
      !chat.botPrevious && !chat.turnRunning && !chat.backgroundDeferred && !chat.backgroundTurnIds?.size;
    if (!frame.recent || !canUse()) { botWarm.delete(sid); return post(frame); }
    page.data.then(msg => {
      if (chat.historyRequest !== request || chats.get(chat.id) !== chat || chat.sessionId !== sid) return;
      const ok = canUse() && msg?.sessionId === sid && msg.type === "transcript" &&
        (msg.unchanged ? msg.revision === chat.botKept?.msg.revision : msg.events?.length);
      if (botWarm.get(sid) === page) botWarm.delete(sid);
      if (ok) receiveHistoryPage(chat, { ...msg, id: chat.id, requestId: request.id });
      else if (!post(frame)) historyFailed(chat, request);
    });
    return true;
  }

  // Claude's sign-in on the project's Agents page (Web/bot/worker.js): nothing opens a tab or
  // finishes it by itself, so the card says to open the page and shows the field for the code.
  globalThis.__botPasteLogin = (chat) => {
    const card = chat.loginCard;
    if (!card) return;
    card._status.textContent = chat.harness === "codex"
      ? "Open the sign-in page and sign in. It ends on a page that won't load (localhost:1455): copy that page's address from the address bar and paste it here."
      : "Open the sign-in page, click Authorize, then paste the code it shows here. The project's sandboxes keep this login.";
    card.querySelector(".login-fallback")?.classList.add("hidden");
    card.querySelector(".login-row")?.classList.remove("hidden");
    const input = card.querySelector(".login-input");
    if (input && chat.harness === "codex") input.placeholder = "http://localhost:1455/auth/callback?code=…";
  };


  // ---- Lizard Crew: one chat list in every app (Web/pwa/chat-sync.inc.js) ---------------------
  // The host keeps the list (host/src/chat_book.rs): each conversation, its name, when it last
  // moved, the chats the user removed, and `tab`, the chat that holds the conversation on the
  // host now. Web/bot/worker.js keeps the latest in __botChatBook and calls __botApplyChatBook;
  // this makes the panel's own tabs and history match it:
  //   - a conversation is open under the host's chat id, so every app shows one chat with the
  //     same events (a copy opened here from the list is swapped for it; two copies here become one);
  //   - a chat removed in another app goes here too, and every chat on the host is listed here;
  //   - names come from the host; a name given here goes to the host (__botRenamed).
  // A chat in the middle of something (a turn, a queue, a question, a sign-in) is left alone.
  const botBusy = (chat) => !!(chat.turnRunning || chat.queue?.length || chat.permCards?.size || chat.bashRuns?.size
    || chat.loginCard || chat.historyRequest || chat.moving);
  // A sync often changes just one row. Keep the buttons and their event
  // handlers only while the exact chat or history object still owns them.
  const botRows = new WeakMap();
  function botPaintRows(list, entries) {
    const rows = entries.map((entry) => {
      const target = entry.chat || entry.item;
      const stamp = JSON.stringify([entry.open, target.id, entry.title, entry.cwd, target.where, target.moving,
        target.bookmarkColor, entry.ts && relTime(entry.ts), target.incognito && ["incognito", botIncLeft(target)]]);
      const cached = botRows.get(target);
      let row = cached?.row;
      if (!row || row.parentNode !== list || cached.stamp !== stamp || row.classList.contains("editing")) {
        row = chatMenuRow(entry);
        if (target.incognito) botIncRow(row, target);
        row.addEventListener("pointerenter", e => {
          clearTimeout(botHoverTimer);
          if (e.pointerType !== "mouse" || target.id === activeId || navigator.connection?.saveData) return;
          botHoverTimer = setTimeout(() => { if (row.isConnected) botWarmPage(target); }, 110);
        });
        row.addEventListener("pointerleave", () => clearTimeout(botHoverTimer));
        // A finger has no hover: a chat this device has no page of is asked for as it comes down.
        row.addEventListener("pointerdown", e => {
          if (e.pointerType === "touch" && target.id !== activeId && !botPages.info(viewKey(target)) && !navigator.connection?.saveData) botWarmPage(target);
        });
        botRows.set(target, { stamp, row });
      } else if (entry.chat) {
        row.classList.toggle("active", target.id === activeId);
      }
      row.botPast = entry.chat ? null : target;
      paintTabDot(row, target);
      return row;
    });
    // The rows that go, first: one left in the middle made every row after it move past it.
    const keep = new Set(rows);
    for (const node of [...list.childNodes]) if (!keep.has(node)) node.remove();
    let next = list.firstChild;
    for (const row of rows) {
      if (row !== next) list.insertBefore(row, next);
      else next = next.nextSibling;
    }
  }
  // A save of the chats comes back as fresh copies (applySharedPrefs): the entries that did not
  // change stay the same objects, so their rows stay too.
  function botSameItems(items) {
    const old = new Map(history.map((h) => [h.id, h]));
    return items.map((item) => {
      const was = old.get(item.id);
      return was && JSON.stringify(was) === JSON.stringify(item) ? was : item;
    });
  }
  function botOpenFor(sid) {
    if (!sid) return null;
    for (const c of chats.values()) if (c.sessionId === sid) return c;
    return null;
  }
  // The host's chat for a conversation reopened from the list (build.sh's reopenFromHistory hook).
  function botTabFor(sid) {
    const tab = sid && globalThis.__botChatBook?.chats.get(sid)?.tab;
    return tab && !chats.has(tab) ? tab : undefined;
  }
  // Closes a chat here without it landing in the history (its conversation stays listed under
  // the chat that replaces it, or goes, when it was removed). Here only: the host is not told,
  // because the chat may be the one running a turn there for another app.
  function botDropTab(chat) {
    chat.started = false;
    closeChat(chat.id);
    history = history.filter((h) => h.id !== chat.id);
  }
  function botSwap(chat, tab, spec) {
    if (composerChatId === chat.id && els.input) chat.draft = els.input.value;
    const place = botPlaceOf(chat);
    const fresh = createChat({ id: tab, title: chat.title, titleEdited: chat.titleEdited, where: chat.where, cwd: chat.cwd,
      harness: chat.harness, model: spec?.model || chat.model, effort: spec?.effort || chat.effort, mode: spec?.permissionMode || chat.mode, sessionId: chat.sessionId,
      lastActivityAt: chat.lastActivityAt, bookmarkColor: chat.bookmarkColor, draft: chat.draft }, { activate: activeId === chat.id });
    botPutPlace(fresh, place);
    order = order.filter((x) => x !== fresh.id);
    order.splice(Math.max(0, order.indexOf(chat.id)), 0, fresh.id);
    botDropTab(chat);
  }
  // New chat (build.sh's hook on the button): the empty chat there is, if any, else a new one.
  // An empty chat is not listed (app.js __botBlankChat), so each press used to leave one more
  // unseen "New chat" tab behind, and every other app listed them all. Another app's chat open
  // here is left to that app.
  function botNewChat() {
    const blank = [...chats.values()].filter((c) => globalThis.__botBlankChat?.(c) && !c.incognito && !c.sessionObserver && !c.backgroundDeferred && !botIsBot(c.id));
    const keep = blank.find((c) => c.id === activeId) || blank.at(-1);
    for (const c of blank) if (c !== keep && c.id !== activeId) botDropTab(c);
    if (!keep) return createChat({ where: defaultWhere(), cwd: defaultCwd() });
    if (!keep.started && keep.where === "cloud") keep.cwd = defaultCwd("cloud");
    if (keep.id !== activeId) setActive(keep.id);
    renderTabs();
    savePrefs();
    return keep;
  }
  function botTitle(target, e) {
    if (!e?.title || target.title === e.title && !!target.titleEdited === !!e.titleEdited) return false;
    if (target.titleEdited && !e.titleEdited) { globalThis.__botRenamed?.(target); return false; }
    target.title = e.title;
    target.titleEdited = !!e.titleEdited;
    return true;
  }
  globalThis.__botApplyChatBook = () => botInPlace(botApplyChatBook);
  function botApplyChatBook() {
    const book = globalThis.__botChatBook;
    if (!book || !mounted) return;
    if (book.removed.size || book.moved.size) forgetViews(v => book.removed.has(v.sessionId) || book.moved.has(v.sessionId));
    let changed = false;
    // A conversation a chat left for a new one (an edit of its first prompt): the chat or past
    // entry here that holds the old one holds the new one now. Followed to the end of the chain.
    const follow = (sid) => { for (let i = 0; i < 20 && book.moved?.has(sid); i++) sid = book.moved.get(sid); return sid; };
    for (const chat of chats.values()) {
      const to = chat.sessionId && follow(chat.sessionId);
      // Running too: the host says it runs the new one (else its id went to the history as a second chat).
      if (to && to !== chat.sessionId) {
        // What waits for the old conversation's file would never get an answer that fits.
        const waits = !!chat.botKept || !!chat.historyRequest;
        if (waits) botUnpaint(chat);
        chat.sessionId = to;
        changed = true;
        if (waits) maybeReplay(chat);
      }
    }
    for (const h of history) {
      const to = h.sessionId && follow(h.sessionId);
      if (to && to !== h.sessionId) { h.sessionId = to; if (String(h.id).startsWith("cloud-")) h.id = "cloud-" + to; changed = true; }
    }
    // A new chat of another app, open here since before its first prompt: without its conversation
    // it stayed a "New chat" next to a second row for that conversation.
    for (const [sid, e] of book.chats) {
      const chat = e.tab && chats.get(e.tab);
      if (!chat || chat.sessionId || chat.turnRunning && !chat.sessionObserver && !chat.backgroundDeferred) continue;
      chat.sessionId = sid;
      changed = true;
    }
    for (const chat of [...chats.values()]) {
      const sid = chat.sessionId;
      if (!sid || !chats.has(chat.id) || botBusy(chat)) continue;
      if (book.removed.has(sid)) { botDropTab(chat); changed = true; continue; }
      const tab = book.chats.get(sid)?.tab;
      if (!tab || tab === chat.id) continue;
      // Its page is being edited, or it was read back further than the other would show: it changes
      // place once that is done (the next change to the list).
      if (chat.botEdit || chat.botKept && (chat.botKept.above || chat.messagesEl.querySelector(".msg-edit"))) continue;
      if (chats.has(tab)) {
        const place = botPlaceOf(chat);
        if (activeId === chat.id) { setActive(tab); botPutPlace(chats.get(tab), place); }
        botDropTab(chat);
      }
      else botSwap(chat, tab, book.chats.get(sid)?.spec);
      changed = true;
    }
    // Two chats here on one conversation: the host's stays, else one running a turn, else the
    // one on screen. Also before the host sends its list (an older host sends none).
    const kept = new Map();
    const rank = (c) => (book.chats.get(c.sessionId)?.tab === c.id ? 4 : 0) + (botBusy(c) ? 2 : 0) + (c.id === activeId ? 1 : 0);
    for (const id of [...order]) {
      const c = chats.get(id);
      if (!c?.sessionId) continue;
      const k = kept.get(c.sessionId);
      if (!k) { kept.set(c.sessionId, c); continue; }
      const [stay, go] = rank(c) > rank(k) ? [c, k] : [k, c];
      kept.set(c.sessionId, stay);
      if (botBusy(go)) continue;
      if (activeId === go.id) setActive(stay.id);
      botDropTab(go);
      changed = true;
    }
    for (const c of chats.values()) if (c.sessionId && !botIsBot(c.id) && botTitle(c, book.chats.get(c.sessionId))) changed = true;
    // The settings the host runs the chat with (another app may have switched them).
    for (const c of chats.values()) {
      const e = c.sessionId && book.chats.get(c.sessionId);
      if (!e?.spec || e.tab !== c.id || botBusy(c)) continue;
      const next = { model: e.spec.model || c.model, effort: e.spec.effort || c.effort, mode: e.spec.permissionMode || c.mode };
      if (next.model === c.model && next.effort === c.effort && next.mode === c.mode) continue;
      Object.assign(c, next);
      changed = true;
      if (c.id === activeId) syncComposer();
    }
    // The history: every conversation on the host that is not open here, once; none removed.
    // Open here also when the host says a chat here holds it (`tab`): a new chat's conversation is
    // in the host's list before claude's first words tell the chat its id (session-runtime.js's
    // live entries follow the same rule, build.sh), and a past row for it listed the chat twice.
    const open = new Set([...chats.values()].map((c) => c.sessionId).filter(Boolean));
    for (const [sid, e] of book.chats) {
      const holder = e.tab && chats.get(e.tab);
      if (holder && (!holder.sessionId || holder.sessionId === sid)) open.add(sid);
    }
    const listed = new Set();
    const before = history.length;
    history = history.filter((h) => {
      const sid = h.sessionId;
      if (!sid) return true;
      if (book.removed.has(sid) || open.has(sid) || listed.has(sid)) return false;
      listed.add(sid);
      return true;
    });
    if (history.length !== before) changed = true;
    for (const h of history) {
      const e = h.sessionId && book.chats.get(h.sessionId);
      if (!e) continue;
      if (botTitle(h, e)) changed = true;
      if (e.updatedAt > 0 && e.updatedAt !== h.ts) { h.ts = e.updatedAt; changed = true; }
    }
    for (const [sid, e] of book.chats) {
      if (open.has(sid) || listed.has(sid)) continue;
      history.push({ id: "cloud-" + sid, title: String(e.title || ""), titleEdited: !!e.titleEdited, where: "cloud", cwd: e.cwd || null,
        harness: e.agent || "claude", sessionId: sid, ts: e.updatedAt || Date.now() });
      changed = true;
    }
    if (!changed) return;
    renderTabs();
    savePrefs();
  }

  // A prompt another app sent in a chat open here (the host's promptElsewhere, through
  // Web/bot/worker.js): shown as Studio shows a prompt from another panel (sharedPrompt), so the
  // reply that streams in next gets its own turn under it.
  // Files the agent names in its reply (render.js's inlineMarkdown calls this first, build.sh):
  // ChatGPT writes ChatGPT's own links, sandbox:/mnt/data/..., which nothing here opens, and
  // pictures as ![alt](path), which the renderer showed as text. A sandbox: link becomes the
  // path it names, and a picture of a file in the sandbox
  // shows in the chat, read through the host (cloudReadFile).
  globalThis.__botDownload = (path) => {
    const chat = chats.get(activeId);
    if (!chat) return globalThis.__botPhone?.toast("Open a chat to download this file.");
    globalThis.StudioCloudPanel.download(path, chat.cwd, chat);
  };
  const botPictures = new Set();
  const BOT_PICTURE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
  globalThis.__botInlineText = (text) => {
    if (!/sandbox:|!\[/.test(text)) return text;
    return text
      .replace(/(^|[\s(`<\[])sandbox:(?=\/)/g, "$1")
      .replace(/(^|[^\\])!\[([^\]\n]*)\]\((<[^>\n]+>|[^()\s]+)\)/g, (all, before, alt, dest) => {
        const path = dest.replace(/^<([\s\S]*)>$/, "$1");
        if (!/^(\/|~\/)/.test(path) || !BOT_PICTURE.test(path)) return all;
        botPictures.add(path);
        return `${before}[${alt || path.split("/").pop()}](${dest})`;
      });
  };
  const botFiles = new Map(); // path -> Promise of an object URL
  const botReads = new Map(); // reqId -> { parts, done, fail }
  function botReadFile(path, limit = 25 * 1024 * 1024) {
    if (botFiles.has(path)) return botFiles.get(path);
    const read = new Promise((done, fail) => {
      const cloud = globalThis.StudioCloudPanel;
      if (cloud && !cloud.__botReads) {
        const take = cloud.onHostMessage;
        cloud.onHostMessage = (msg) => {
          const r = msg?.type === "cloudFile" && botReads.get(msg.reqId);
          if (!r) return take(msg);
          if (msg.error) { botReads.delete(msg.reqId); r.fail(new Error(msg.error)); return true; }
          if (msg.size > r.limit) { botReads.delete(msg.reqId); r.fail(new Error("too large to show")); return true; }
          if (msg.data) r.parts.push(msg.data);
          if (msg.done) {
            botReads.delete(msg.reqId);
            const bytes = r.parts.map(globalThis.__botSearch.bytes);
            r.done(URL.createObjectURL(new Blob(bytes, { type: r.type })));
          }
          return true;
        };
        cloud.__botReads = true;
      }
      const reqId = "botimg-" + newId();
      const type = /\.svg$/i.test(path) ? "image/svg+xml" : /\.zip$/i.test(path) ? "application/zip" : "";
      botReads.set(reqId, { parts: [], done, fail, type, limit });
      if (!post({ type: "cloudReadFile", reqId, path, where: "cloud" })) { botReads.delete(reqId); fail(new Error("not connected")); }
    });
    botFiles.set(path, read);
    read.catch(() => setTimeout(() => botFiles.delete(path), 15000));
    return read;
  }
  // Finish reading the temporary ZIP before Files releases it in the sandbox.
  globalThis.__botDownloadArchive = async (path, name) => {
    const url = await botReadFile(path, 256 * 1024 * 1024);
    botFiles.delete(path);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  };
  function botShowPictures(root) {
    for (const link of root.querySelectorAll?.("a.path[data-path]:not([data-bot-picture])") || []) {
      const path = link.dataset.path;
      if (!botPictures.has(path)) continue;
      link.dataset.botPicture = "1";
      botReadFile(path).then(function show(url) {
        if (link.querySelector("img")) return;
        // Above the reader it would push the words down under the finger.
        if (botHandMoves() && botIsAbove(link)) { setTimeout(show, 60, url); return; }
        const img = document.createElement("img");
        img.className = "bot-file-picture";
        img.alt = link.textContent;
        img.src = url;
        link.appendChild(img);
      }, () => {});
    }
  }
  // A picture has no height until it loads. Above the reader that moves the words, and a browser
  // without overflow-anchor (Safari on iOS 18) leaves them moved: the scroll takes the difference.
  const BOT_LATE = ".bot-file-picture, .bubble-thumbs", botHeights = new WeakMap();
  const botIsAbove = (node) => { const box = node.closest(".chat-messages"); return !!box?.clientHeight && node.getBoundingClientRect().top < box.getBoundingClientRect().top; };
  const botLateSizes = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const box = target.closest(".chat-messages");
      if (!box?.clientHeight) continue;
      const rect = target.getBoundingClientRect(), was = botHeights.get(target);
      botHeights.set(target, rect.height);
      const by = rect.height - (was ?? rect.height);
      if (!by || getComputedStyle(box).overflowAnchor === "auto" || botHandMoves() || botGapBelow(box) < 4) continue;
      if (rect.bottom - by <= box.getBoundingClientRect().top) box.scrollTop += by;
    }
  });
  new MutationObserver((records) => {
    for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1 && n.closest(".chat-messages")) {
      for (const late of n.matches(BOT_LATE) ? [n] : n.querySelectorAll(BOT_LATE)) { botHeights.set(late, late.getBoundingClientRect().height); botLateSizes.observe(late); }
    }
    if (!botPictures.size) return;
    for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1) botShowPictures(n.matches?.("a.path") ? n.parentElement || n : n);
  }).observe(document.documentElement, { childList: true, subtree: true });

  globalThis.__botPromptElsewhere = (msg) => {
    const chat = chats.get(msg?.id);
    if (!chat || !mounted || botPromptMine(msg)) return;
    // An edit made in another app: cut this copy back to the edited turn, as that app did, and
    // put the new words there. Without the turn here, the edit just runs on below.
    const turn = Number(msg.turnIndex) || 0;
    const row = turn && [...chat.messagesEl.children].find((r) => r.dataset?.turnIndex === String(turn));
    if (row) {
      const images = (Array.isArray(msg.images) ? msg.images : []).map((im) => ({ mediaType: im.mediaType, dataUrl: `data:${im.mediaType};base64,${im.data}` }));
      chat.turnIndexCounter = turn - 1;
      resendEdited(chat, turn, String(msg.text || ""), images, { row, edit: {} });
      return;
    }
    // questionReplyId: an answer to a ChatGPT question card, which closes the card here too.
    onHostMessage({ type: "sharedPrompt", message: { type: "backgroundPrompt", id: msg.id, text: String(msg.text || ""), images: Array.isArray(msg.images) ? msg.images : [],
      ...(msg.questionReplyId ? { questionReplyId: msg.questionReplyId } : {}) } });
  };

  // Delete in a chat's menu (Web/pwa/phone.js): the whole conversation goes, whatever copies of
  // it this app holds (an open chat, past entries) and in every app (the host's chat list). It
  // used to close the open chat, then look for the one new past row to forget; with the same
  // conversation saved as both, no new row showed and the chat stayed.
  globalThis.__botDeleteChat = (id) => {
    const chat = chats.get(id);
    const item = chat ? null : history.find((h) => h.id === id);
    if (!chat && !item) return false;
    const sid = chat ? resumableSessionId(chat) || chat.sessionId : item.sessionId;
    const same = (x) => x.id === id || (sid && x.sessionId === sid);
    for (const c of [...chats.values()]) if (same(c)) closeChat(c.id);
    history = history.filter((h) => !same(h));
    if (sid) forgetViews(v => v.sessionId === sid);
    if (sid) globalThis.__botForget?.({ sessionId: sid });
    renderTabs();
    savePrefs();
    renderChatMenuList();
    return true;
  };

  // Images and text live in the composer already. A binary file needs a
  // path from the host. Keep the File in memory until this chat reconnects.
  const pendingFiles = new Map();
  function finishPendingFile(reqId) {
    const entry = pendingFiles.get(reqId);
    if (!entry) return false;
    clearTimeout(entry.timeout);
    entry.chip.remove();
    pendingFiles.delete(reqId);
    return entry.valid();
  }
  function waitForFileHost(chat, file) {
    const scope = viewScope(), sid = chat.sessionId;
    if (!scope || chat.where !== "cloud" || file.size > MAX_STASH_BYTES) {
      globalThis.__botPhone.toast(file.size > MAX_STASH_BYTES ? "This file is too large." : "Connect before attaching this file.");
      return;
    }
    const reqId = "pending:" + newId();
    const valid = () => activeId === chat.id && viewScope() === scope &&
      chats.get(chat.id)?.where === "cloud" && chats.get(chat.id)?.sessionId === sid;
    const chip = el("button", "ctx-chip bot-pending-file");
    chip.type = "button";
    chip.title = "Cancel attachment";
    chip.append(el("span", "ctx-chip-label", file.name + " · Waiting for connection"), " ×");
    els.contextChips.before(chip);
    chip.onclick = () => finishPendingFile(reqId);
    const failed = () => {
      if (finishPendingFile(reqId)) globalThis.__botPhone.toast("Couldn’t attach the file. Try again.");
    };
    pendingFiles.set(reqId, { valid, chip, timeout: setTimeout(failed, 60000) });
    const upload = async () => {
      if (!pendingFiles.has(reqId)) return;
      if (!valid()) { finishPendingFile(reqId); return; }
      if (!connected || !hostReady || backgroundRestoring || !globalThis.__botConnected()) {
        setTimeout(upload, 150);
        return;
      }
      if (hostVersion < 23) { failed(); return; }
      chip.firstChild.textContent = file.name + " · Uploading";
      try {
        const data = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
        if (!pendingFiles.has(reqId)) return;
        if (!valid() || !connected || !hostReady || backgroundRestoring ||
            !post({ type: "stashFile", id: chat.id, reqId, name: file.name, data })) failed();
      } catch (_) { failed(); }
    };
    upload();
  }
  window.addEventListener("rk-chat-view", () => {
    for (const [id, entry] of pendingFiles) if (!entry.valid()) finishPendingFile(id);
  });

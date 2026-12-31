  // ---- Lizard Crew: a chat opens with the page kept on this device (Web/pwa/kept-pages.inc.js) --
  // build.sh puts this into Studio's chat.js, inside its scope. app.js (__botPages) keeps the
  // newest page of the chats at the top of the list, as the host sent it. Opening a chat draws
  // that page through the panel's own replay at once, connected or not (botPaintKept), then asks
  // the host for the newest one with ifRevision. Until the answer, chat.botKept holds what was
  // drawn: { key, msg, page, nodes }. The answer (botSettle) is "unchanged", or a page that goes
  // on from the kept one, whose new turns are added below it, or another page altogether, which
  // takes its place. An older host sends the page each time: the same events mean unchanged.
  const botPages = globalThis.__botPages;
  let botSocketAt = 0;
  const botListTime = (sid) => globalThis.__botChatTimes?.get(sid) || 0;
  const botTurnOf = (ev) => ev.historyTurnIndex || ev.historyTurnId || null;

  function botPaintKept(chat) {
    // Painted in a chat that was put away before the host answered: ask when it shows again.
    if (chat?.botKept && !chat.historyRequest) chat.replayed = false;
    if (!chat || chat.id !== activeId || chat.replayed || chat.historyLoaded || chat.historyRequest || chat.botPrevious ||
        chat.loginCard || chat.bashHistory.length || !resumableSessionId(chat)) return;
    // The place read to last is restored on a full page, over the saved view (last-view.inc.js).
    if (savedFor(chat) && savedFor(chat).offset != null) return;
    // A live turn drawn here already is on the host's page too; Codex leaves its live turns out.
    const codex = chat.harness === "codex";
    if (!codex && chat.messagesEl.querySelector(":scope > .msg:not(.queued)")) return;
    const key = viewKey(chat), msg = botPages.get(key);
    if (!msg) return;
    // An open question takes an answer: only the host knows if it still does.
    if (msg.events.some((ev) => ev.type === "async_question" && !ev.readOnly)) return;
    if (chat.backgroundTurnIds?.size) msg.events = msg.events.filter((ev) => !chat.backgroundTurnIds.has(ev.historyTurnId));
    if (!msg.events.length) return;
    const request = chat.historyRequest = { id: newId(), sessionId: chat.sessionId, initial: true, parts: [], timer: null, kept: key };
    try {
      receiveHistoryPage(chat, { ...msg, id: chat.id, sessionId: chat.sessionId, requestId: request.id });
    } catch (e) {
      // A page this panel can't draw must not keep the chat from the host's.
      console.warn("[Lizard Crew] kept page", e);
      if (chat.historyRequest === request) chat.historyRequest = null;
      botUnpaint(chat);
      botPages.drop((p) => p.key === key);
      return;
    }
    botPages.touch(key, { used: true });
  }
  // The pages load a moment after the app starts, as a rule before the panel is up.
  botPages.ready.then(() => { if (mounted) botPaintKept(chats.get(activeId)); });

  // From receiveHistoryPage, for each page before it goes in.
  function botNotePage(chat, fragment, msg, request, page) {
    if (request.kept) chat.botKept = { key: request.kept, msg, page, nodes: [...fragment.childNodes] };
    else if (request.above) (chat.botKept.above ||= []).push(...fragment.childNodes);
    if (!request.initial) botNoteAbove(chat, fragment, request, page);
    else if (!request.kept && !request.wide && !chat.backgroundTurnIds?.size && !chat.turnRunning) botKeep(chat, msg, request.listTime);
  }
  function botKeep(target, msg, time) {
    if (Array.isArray(msg.events) && !msg.error && !msg.missing) botPutPage(viewKey(target), viewScope(), target.sessionId, msg, time);
  }

  // The unconfirmed page's rows, and those of the pages read back above it since.
  const botKeptRows = (kept) => (kept.above || []).concat(kept.nodes);
  // Takes the unconfirmed page out again: the chat is as if it had never loaded.
  function botForgetPaint(chat) {
    const { msg } = chat.botKept, nodes = botKeptRows(chat.botKept);
    chat.botKept = chat.botPagesAbove = chat.botTop = null;
    if (Number.isInteger(msg.totalTurns) && chat.harness !== "codex") chat.turnIndexCounter = Math.max(0, chat.turnIndexCounter - msg.totalTurns);
    chat.historySeen.clear();
    chat.historyBashSeen.clear();
    for (const [id, q] of chat.asyncQuestions || []) if (nodes.includes(q.card)) chat.asyncQuestions.delete(id);
    for (const answer of chat.asyncAnswerBubbles || []) if (nodes.includes(answer.row)) chat.asyncAnswerBubbles.delete(answer);
    chat.historyCursor = null;
    chat.historyLoaded = false;
  }
  function botUnpaint(chat) {
    if (chat.historyRequest) clearTimeout(chat.historyRequest.timer);
    chat.historyRequest = null;
    chat.replayed = false;
    if (!chat.botKept) return;
    const nodes = botKeptRows(chat.botKept);
    botForgetPaint(chat);
    for (const node of nodes) node.remove();
    historyNav(chat);
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || (!changes.studioCloud && !changes.studioCloudAuth)) return;
    // Signed out, or another account: what no host confirmed goes with the pages.
    for (const chat of chats.values()) if (chat.botKept && viewKey(chat) !== chat.botKept.key) botUnpaint(chat);
  });

  // requestHistoryPage asks here first. A kept page waits for the connection, and one read
  // from this host a moment ago (a hover) needs no second read.
  function botMayAsk(chat) {
    const kept = chat.botKept;
    if (!kept) return true;
    if (!chat.replayed) return false;
    const now = botPages.info(kept.key);
    if (now?.checked > Math.max(Date.now() - 5000, botSocketAt) && !(botListTime(chat.sessionId) > now.time) && !chat.backgroundTurnIds?.size) {
      const same = now.revision && now.revision === kept.msg.revision;
      botSettle(chat, same ? { ...kept.msg, unchanged: true } : botPages.get(kept.key), {});
      return false;
    }
    return true;
  }
  // The connection closed on the question: no error, the next one asks again.
  function botKeptFailed(chat, request) {
    if (!chat.botKept || chat.historyRequest !== request || connected) return false;
    clearTimeout(request.timer);
    chat.historyRequest = null;
    chat.replayed = false;
    return true;
  }

  // The events that follow the kept ones, [] when none do, null when the page is not a
  // continuation (the chat was cut back, or more came than one page holds).
  function botNewer(known, events) {
    const a = known.map((ev) => JSON.stringify(ev)), b = events.map((ev) => JSON.stringify(ev));
    if (!b.length) return null;
    let i = a.indexOf(b[0]), j = 0;
    if (i < 0) { i = 0; j = b.indexOf(a[0]); }
    if (j < 0 || a.length - i > b.length - j) return null;
    for (let k = i; k < a.length; k++) if (a[k] !== b[j + k - i]) return null;
    return events.slice(j + a.length - i);
  }
  // Scrolled up, selecting or editing: what is on screen must stay where it is.
  function botReading(chat) {
    const box = chat.messagesEl;
    if (chat.id !== activeId || !box.clientHeight) return false;
    return !atBottom(chat) || !!chat.botEdit || !!box.querySelector(".msg-edit") || botSelects(box);
  }

  // The host's answer to a kept page. True when it is dealt with here; false when the page
  // goes in as any first page does (receiveHistoryPage), in place of the kept one.
  function botSettle(chat, msg, request) {
    if (request.above) return false; // from this device (botReadBack)
    const kept = chat.botKept, rows = botKeptRows(kept);
    let fresh = msg.unchanged ? [] : msg.missing ? null : botNewer(kept.msg.events, msg.events);
    if (!fresh && !msg.missing && !request.wide && connected && botReading(chat)) {
      // More came than the small page holds: ask once for the big one, which most likely
      // reaches back to what is being read.
      clearTimeout(request.timer);
      const wide = chat.historyRequest = { id: newId(), sessionId: chat.sessionId, initial: true, parts: [], timer: null, wide: true };
      wide.timer = setTimeout(() => historyFailed(chat, wide), 150000);
      if (post({ type: "loadTranscript", id: chat.id, sessionId: chat.sessionId, cwd: chat.cwd, requestId: wide.id, cursor: null,
        excludeTurnIds: [...(chat.backgroundTurnIds || [])], paged: true })) return true;
      clearTimeout(wide.timer);
      chat.historyRequest = null;
    }
    if (msg.missing) botPages.drop((p) => p.key === kept.key);
    else if (msg.unchanged) botPages.touch(kept.key, { time: request.listTime || 0 });
    // The big page is not one to keep: the next quiet read brings the small one. A page that
    // takes the kept one's place is kept as it goes in (botNotePage).
    else if (fresh && !request.wide && request.id && !chat.backgroundTurnIds?.size) botKeep(chat, msg, request.listTime);
    const box = chat.messagesEl;
    const live = [...box.querySelectorAll(":scope > .msg:not(.queued)")].filter((n) => !rows.includes(n));
    if (!fresh) {
      botRescueEdit(chat);
      botForgetPaint(chat);
      chat.botPrevious = new Set(rows);
      if (request.id) return false;
      // Read a moment ago, by a hover: it goes in through the same door.
      const again = chat.historyRequest = { id: newId(), sessionId: chat.sessionId, initial: true, parts: [], timer: null, listTime: botPages.info(kept.key)?.time };
      receiveHistoryPage(chat, { ...msg, id: chat.id, sessionId: chat.sessionId, requestId: again.id });
      return true;
    }
    clearTimeout(request.timer);
    chat.botKept = null;
    chat.historyRequest = null;
    chat.historyError = false;
    if (msg.revision) chat.botRevision = msg.revision;
    if (live.length && chat.harness !== "codex" && fresh.length) {
      // A prompt sent from here while the host read the file is on its page too.
      const plain = (s) => String(s || "").replace(/[^\p{L}\p{N}]+/gu, "");
      const mine = live.filter((n) => n.classList.contains("msg-user")).map((n) => plain(n.textContent)).filter(Boolean);
      const at = fresh.findIndex((ev) => botTurnOf(ev) && mine.some((t) => plain(JSON.stringify(ev.message?.content)).includes(t)));
      if (at >= 0) fresh = fresh.slice(0, at);
      if (!chat.turnRunning) {
        // Whole turns ran here while the chat was out of sight: read it again in one piece.
        historyNav(chat);
        setTimeout(() => globalThis.__botReloadChat(chat.sessionId, null), 0);
        return true;
      }
    }
    const page = fresh.length ? botAppend(chat, kept, fresh) : kept.page;
    if (Number.isInteger(msg.totalTurns) && chat.harness !== "codex") {
      chat.turnIndexCounter = live.length ? Math.max(chat.turnIndexCounter, msg.totalTurns) : msg.totalTurns;
    }
    // Claude's cursor is a place in the file, which only grew. Codex's belongs to its server;
    // what its older page repeats, historySeen leaves out.
    if (chat.harness === "codex") { chat.historyCursor = msg.nextCursor || null; chat.botTop = msg.events[0]; }
    historyNav(chat);
    botJoinLive(chat, page);
    const edit = chat.botEdit;
    chat.botEdit = null;
    if (edit) resendEdited(chat, ...edit);
    setTimeout(() => { botResendLost(chat); botFillScreen(chat); }, 0);
    if (chat.id === activeId) syncComposer();
    window.dispatchEvent(new Event("rk-chat-view"));
    return true;
  }

  // Adds what came after the kept page below it. The rows above stay the same nodes, so the
  // scroll, a selection and an open edit stay too.
  function botAppend(chat, kept, fresh) {
    const box = chat.messagesEl, all = kept.msg.events, follow = !botReading(chat), top = box.scrollTop;
    const here = kept.nodes.filter((n) => n.parentNode === box);
    const end = here.length ? here.at(-1).nextSibling : chat.historyNav?.parentNode === box ? chat.historyNav.nextSibling : box.firstChild;
    const lastTurn = botTurnOf(all.findLast((ev) => botTurnOf(ev)) || {});
    let page = kept.page, events = fresh, whole = false;
    if (!botTurnOf(fresh[0]) || botTurnOf(fresh[0]) === lastTurn) {
      // The kept page ended inside a turn: draw that turn again as one, under its own prompt.
      const from = all.findIndex((ev) => lastTurn && botTurnOf(ev) === lastTurn);
      const row = here.findLast((n) => n.dataset?.turnIndex === String(lastTurn) || n.codexEdit?.turnId === lastTurn);
      whole = from < 0 || !row;
      events = (whole ? all : all.slice(from)).concat(fresh);
      for (const node of whole ? here : here.slice(here.indexOf(row) + 1)) node.remove();
      page = makeChat({ id: "history-" + chat.id, where: chat.where, harness: chat.harness, model: chat.model, cwd: chat.cwd });
      page.historyPage = true;
      page.historyOwner = chat;
      replayTranscript(page, botNotLive(chat, events));
      if (!whole) page.messagesEl.querySelector(":scope > .msg-user")?.remove();
    } else replayTranscript(page, botNotLive(chat, events));
    trayFinishedTurns(page, chat.turnRunning);
    if (page.ctxTokens && chat.harness !== "codex") { chat.ctxBase = page.ctxBase; chat.ctxTokens = page.ctxTokens; }
    for (const ev of fresh) if (ev.historyItemId) chat.historySeen.add(ev.historyItemId);
    const first = page.messagesEl.firstElementChild;
    if (whole && kept.msg.continues && first?.classList.contains("msg-assistant")) first.classList.add(kept.above ? "bot-joined" : "bot-continues");
    const fragment = document.createDocumentFragment();
    fragment.append(...page.messagesEl.childNodes);
    box.insertBefore(fragment, end);
    if (chat.id !== activeId) return page;
    if (follow) scrollToBottom(chat); else if (box.scrollTop !== top) box.scrollTop = top;
    rememberScroll(chat);
    return page;
  }

  // An edit sent on a page no host confirmed: its turn number may be an old one, and a rewind to
  // the wrong turn would cut the chat. It goes once the page is confirmed.
  function botHoldEdit(chat, turnIndex, text, attachments) {
    chat.botEdit = [turnIndex, text, attachments];
    const input = [...chat.messagesEl.children].find((row) => row.dataset.turnIndex === String(turnIndex))?.querySelector(".msg-edit");
    if (input) { input.disabled = true; input.closest(".bubble").classList.add("editing"); }
  }
  // The page an edit was typed on goes away: its words go to the message box.
  function botRescueEdit(chat) {
    const text = (chat.botEdit?.[1] ?? chat.messagesEl.querySelector(".msg-edit")?.value ?? "").trim();
    chat.botEdit = null;
    if (!text) return;
    if (composerChatId === chat.id && els.input) {
      els.input.value = [els.input.value, text].filter(Boolean).join("\n\n");
      autosize();
    } else chat.draft = [chat.draft, text].filter(Boolean).join("\n\n");
    savePrefsSoon();
    globalThis.__botPhone?.toast("This chat changed. Your edit is in the message box.");
  }

  // The host's snapshot draws each of its chats afresh (backgroundRestoreStart). A chat that shows
  // only its kept page keeps it: the page waits for the same answer either way.
  function botHeld(old, state) {
    const kept = old?.botKept;
    if (!kept || state.agent !== old.harness || state.turnIds?.length || old.turnRunning || old.permCards.size ||
        (state.sessionId && state.sessionId !== old.sessionId)) return null;
    for (const entry of old.queue || []) entry.el?.remove();
    const own = new Set([...botKeptRows(kept), old.historyNav]);
    if ([...old.messagesEl.children].some((n) => !own.has(n))) return null;
    if (old.historyRequest) clearTimeout(old.historyRequest.timer);
    old.historyRequest = null;
    old.cwd = state.spec.cwd || old.cwd;
    old.model = state.spec.model || old.model;
    return old;
  }
  // One chat takes another's place on the same conversation (botSwap): the same page, so the
  // same place in it.
  function botPlaceOf(chat) {
    const box = chat?.messagesEl;
    return chat?.botKept && chat.id === activeId && !atBottom(chat) ? { key: chat.botKept.key, top: box.scrollTop, height: box.scrollHeight } : null;
  }
  function botPutPlace(chat, place) {
    if (!place || chat?.botKept?.key !== place.key || chat.messagesEl.scrollHeight !== place.height) return;
    chat.messagesEl.scrollTop = place.top;
    rememberScroll(chat);
  }

  // ---- filling, out of the way ---------------------------------------------------------------
  // One chat's newest page, without opening its tab: for a hover, and for the quiet fill.
  function botReadPage(target, timeout) {
    const key = viewKey(target), scope = viewScope(), sid = target.sessionId, time = botListTime(sid);
    return globalThis.__botRead({
      type: "loadTranscript", id: target.id, agent: target.harness || "claude", sessionId: sid,
      cwd: target.cwd, paged: true, recent: true, pageBytes: BOT_FIRST_PAGE_BYTES, ifRevision: botPages.info(key)?.revision,
    }, null, timeout).then((msg) => {
      if (msg?.type !== "transcript" || msg.sessionId !== sid || viewKey(target) !== key) return msg;
      if (msg.unchanged) botPages.touch(key, { time });
      else if (msg.missing) botPages.drop((p) => p.key === key);
      else botPutPage(key, scope, sid, msg, time);
      return msg;
    });
  }
  // The chats at the top of the list that this device has no page of, or that moved since: a few
  // at a time, while the page is idle and nothing the user asked for is on its way.
  const BOT_FILL = 40, BOT_FILL_AT_ONCE = 2, BOT_SEEN_AT_ONCE = 5;
  const botAsked = new Map(); // viewKey -> the list's time it was last read at, on this connection
  let botFillTimer = 0, botFillAt = 0, botFilling = 0, botInputAt = 0, botListAt = 0;
  for (const type of ["pointerdown", "keydown", "wheel"]) window.addEventListener(type, () => { botInputAt = Date.now(); }, { capture: true, passive: true });
  // The soonest call wins: chats that keep moving must not put it off for ever.
  function botFillSoon(ms = 3000) {
    const at = Date.now() + ms;
    if (botFillTimer && botFillAt <= at) return;
    clearTimeout(botFillTimer);
    botFillAt = at;
    botFillTimer = setTimeout(() => { botFillTimer = 0; (window.requestIdleCallback || setTimeout)(botFill); }, ms);
  }
  globalThis.__botFillPages = () => botFillSoon();
  function botFill() {
    if (!mounted || !connected || !hostReady || !globalThis.__botConnected()) return; // the next connection starts it again
    // Whoever scrolls the list is about to pick from it: no long wait after that.
    const listing = botListAt > botInputAt - 100;
    if (backgroundRestoring || chats.get(activeId)?.historyRequest || botWarm.size || Date.now() - botInputAt < (listing ? 150 : 700)) { botFillSoon(listing ? 100 : 500); return; }
    const saving = !!navigator.connection?.saveData;
    // The rows on screen first, wherever the list is scrolled to: one of them is clicked next.
    const targets = chatMenuEntries().map((row) => row.chat || row.item), seen = saving ? new Set() : botSeenRows(targets);
    const next = [...targets.filter((target) => seen.has(target)), ...targets.slice(0, saving ? 8 : BOT_FILL)].filter((target, i, all) => {
      if (all.indexOf(target) !== i) return false;
      const key = viewKey(target);
      if (!key || target.turnRunning || target.bashHistory?.length || target.harness === "codex" && !harnessReady.codex) return false;
      const time = botListTime(target.sessionId), page = botPages.info(key);
      return !(botAsked.get(key) >= time) && !(page && time && page.time >= time);
    });
    const most = saving ? 1 : seen.has(next[0]) ? BOT_SEEN_AT_ONCE : BOT_FILL_AT_ONCE;
    for (const target of next.slice(0, Math.max(0, most - botFilling))) {
      const key = viewKey(target);
      botAsked.set(key, botListTime(target.sessionId));
      botFilling++;
      botReadPage(target, 20000).then(() => { if (seen.has(target)) botPages.touch(key, { used: true }); }).finally(() => { botFilling--; botFillSoon(saving ? 1000 : 60); });
    }
  }
  function botSeenRows(targets) {
    const list = els.chatMenuList, seen = new Set(), at = list?.getBoundingClientRect();
    if (!at?.height) return seen;
    for (const target of targets) {
      const row = botRows.get(target)?.row?.getBoundingClientRect();
      if (row?.height && row.bottom > at.top && row.top < at.bottom) seen.add(target);
    }
    return seen;
  }
  document.addEventListener("scroll", (e) => { if (e.target === els.chatMenuList) { botListAt = Date.now(); botFillSoon(150); } }, { capture: true, passive: true });
  window.addEventListener("bot-socket", () => { botSocketAt = Date.now(); botAsked.clear(); });


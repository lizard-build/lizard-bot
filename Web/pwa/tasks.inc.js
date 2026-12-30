  // ---- Lizard Crew: the line over the composer (Web/pwa/tasks.inc.js) --------------------------
  // build.sh puts this into Studio's chat.js, inside its scope. Two things live on that line.
  //
  // Background work: agents, and commands that go on after the reply. claude says what starts,
  // moves and ends only in `system` events (botTaskEvent); Studio waited for words about it in
  // the chat, which never came. What an app missed while it was closed the host knows
  // (host/src/jobs.rs, `tasks` in `ready`): botTasksAsk asks what runs and how the rest ended.
  // An entry in chat.agents or chat.bgTasks has Studio's fields and
  //   taskId   claude's id of it: what the host stops and reads by
  //   status   running, done, error, stopped, or "asking": from the history, until the host answers
  //   heard    when an event last spoke of it; what the host says of an earlier moment is older
  //   page     it comes from the history; old: from before the last prompt
  //   partial  some of an agent's steps are missing here: they are read when it is opened
  //   told     what the host last said of a command: what it printed, what it uses (botNewsAsk)
  //
  // Changes: of the repository the chat works in, which may lie beside its folder (botPlace). The
  // line needs the counts; the text of every file comes only while Diffs is open.
  let botTasksHost = null; // whether the host knows chatTasks, taskTranscript and stopTask; null until it has said
  let botNewsHost = false; // and taskNews
  let botTasksSince = 0; // when it said so: the last connection
  let botHostBehind = null; // how much this device's clock is ahead of the host's, whose times the entries have
  let botPlaceN = 0;
  const botTaskTimers = new Map(); // chat id -> timer of botTasksAskSoon
  const botTaskCards = new WeakMap(); // entry -> its card
  const botTaskMine = (chat) => (chat.harness || DEFAULT_HARNESS) === "claude";
  const botTaskAll = (chat) => [...chat.agents.values(), ...chat.bgTasks.values()];
  const botTaskOver = (item) => item.status === "done" || item.status === "error" || item.status === "stopped";
  const botTaskOf = (chat, toolId, taskId) => chat.agents.get(toolId) || chat.bgTasks.get(toolId) || botTaskAll(chat).find((t) => taskId && t.taskId === taskId);

  // ---- what claude says ------------------------------------------------------------------------
  function botTaskMake(chat, job, at) {
    const agent = /agent/.test(job.task_type || ""), id = job.tool_use_id || job.task_id;
    const input = chat.toolCards.get(job.tool_use_id)?.botInput || {};
    const item = { id, kind: agent ? "agent" : "bg", taskId: job.task_id, type: job.task_type, status: "running", startedAt: at, completedAt: 0,
      label: job.description || input.description || (input.command || "").split("\n")[0].slice(0, 120) || "Background task",
      sub: job.subagent_type || "", command: input.command || "", shellId: agent ? null : job.task_id, outputFile: "", isServer: false, url: "", remote: true,
      inTokens: 0, outTokens: 0, toolUses: 0, lastTool: "", msgs: new Map(), results: new Map(), partial: agent };
    chat[agent ? "agents" : "bgTasks"].set(id, item);
    return item;
  }
  function botTaskRuns(item, at) {
    Object.assign(item, { status: "running", startedAt: at || item.startedAt, completedAt: 0, note: "", old: false, toldAll: 0 });
  }
  // status: claude's word for it. The first word that it ended has the time, a later one the reason.
  function botTaskEnds(item, status, at, summary) {
    if (!botTaskOver(item) || item.guess) {
      item.status = status === "completed" ? "done" : status === "failed" ? "error" : "stopped";
      item.completedAt = at || Date.now();
      item.stopping = item.guess = false;
      clearTimeout(item._stopTimer);
    }
    const code = item.status === "error" && /exit code (\d+)/.exec(summary || "");
    if (code) item.note = "exit code " + code[1];
  }
  function botTaskDoes(item, doing, usage) {
    if (doing) item.doing = doing;
    if (usage?.total_tokens) item.tokens = usage.total_tokens;
    if (usage?.tool_uses) item.steps = usage.tool_uses;
  }
  // True for every event about background work: nothing else in the panel reads them.
  function botTaskEvent(chat, d) {
    if (d.type !== "system" || !/^(task_|background_tasks_)/.test(d.subtype || "")) return false;
    // What an agent runs for itself is a step of that agent; upkeep of claude's own is nobody's.
    if (!d.task_id || d.owned_by_subagent || d.skip_transcript) return true;
    // After a reconnect the turn's events come again: their own time tells an old one.
    const at = Date.parse(d.written_at) || Date.now();
    botHostBehind = Math.min(botHostBehind ?? Infinity, Date.now() - at);
    const waits = chat.botWaits ||= new Map();
    let item = botTaskOf(chat, d.tool_use_id, d.task_id);
    if (d.subtype === "task_started") {
      // A command the reply waits for is a step of the reply, until its time limit moves it.
      if (d.is_backgrounded === false && d.task_type === "local_bash") { waits.set(d.task_id, d); return true; }
      if (item && botTaskOver(item) && !item.guess && item.completedAt >= at) return true;
      if (item) botTaskRuns(item, at); else item = botTaskMake(chat, d, at);
    } else if (d.subtype === "task_updated" && d.patch?.is_backgrounded && !item && waits.has(d.task_id)) {
      const start = waits.get(d.task_id);
      item = botTaskMake(chat, start, Date.parse(start.written_at) || at);
    }
    const end = d.subtype === "task_notification" ? d.status : /^(completed|failed|killed)$/.test(d.patch?.status) && d.patch.status;
    if (end) waits.delete(d.task_id);
    if (!item) {
      // It started before this app looked.
      if (!end) { if (!waits.has(d.task_id)) botTasksAskSoon(chat, 400); } else (chat.botTasksGone ||= new Set()).add(d.task_id);
      return true;
    }
    item.taskId = d.task_id;
    item.heard = Date.now();
    if (d.subtype === "task_progress" && !botTaskOver(item)) { botTaskDoes(item, d.description, d.usage); item.tool = d.last_tool_name || item.tool; }
    if (end) { botTaskDoes(item, "", d.usage); botTaskEnds(item, end, d.patch?.end_time || at, d.summary); }
    syncTasks(chat);
    return true;
  }

  // ---- what the chat itself says: tool calls and their results ---------------------------------
  // After Studio's noteToolStart.
  function botTaskTool(chat, block) {
    botPlace(chat, block, false);
    const entry = (block.name === "Bash" || block.name === "Monitor") && chat.toolCards.get(block.id);
    if (entry) entry.botInput = { command: block.input?.command, description: block.input?.description };
  }
  // Before Studio's noteToolResult; true when nothing is left for it.
  function botTaskResult(chat, id, name, text, isError, shellId) {
    let item = chat.agents.get(id) || chat.bgTasks.get(id);
    if (!item) {
      // Events told of these while they ran; a saved chat has only the words.
      const moved = chat.historyPage && !isError && (name === "Bash" && /moved to the background \(ID: ([\w-]+)\)/ || name === "Monitor" && /^Monitor started \(task ([\w-]+)/ || null)?.exec(text || "");
      if (moved) botTaskMake(chat, { task_id: moved[1], tool_use_id: id, task_type: "local_bash" }, taskNow());
      return !!moved || !!chat.bgTasks.get(chat.bgShell.get(shellId))?.heard;
    }
    if (item.kind !== "agent") { item.taskId ||= parseShellId(text); return false; }
    // Every agent's result names it, for a later message. Only "Async agent launched" means it still works.
    const own = /agentId:\s*([\w-]+)/.exec(text || "");
    if (own) item.taskId ||= own[1];
    const count = (name) => +(new RegExp(name + ": (\\d+)").exec(text || "")?.[1] || 0);
    botTaskDoes(item, "", { total_tokens: count("subagent_tokens"), tool_uses: count("tool_uses") });
    if (isError || !/^\s*async agent launched/i.test(text || "")) { if (finishTask(item, isError ? "error" : "done")) syncTasks(chat); }
    else if (!chat.historyPage && !item.heard) syncTasks(chat);
    return true;
  }
  // An agent's message comes in parts, one block each, all under one id. A part has the time it came.
  function botWhole(old, message, at = Date.now() - (botHostBehind || 0)) {
    for (const b of message.content || []) if (b && typeof b === "object") b.botAt ||= at;
    if (!old) return message;
    const has = (b) => (old.content || []).some((o) => o.type === b.type && (b.id ? o.id === b.id : o.text === b.text));
    return { ...message, content: [...(old.content || []), ...(message.content || []).filter((b) => b && !has(b))] };
  }

  // ---- what the host says ----------------------------------------------------------------------
  // A page of the history is a chat of its own (receiveHistoryPage), drawn and thrown away. What
  // it launched goes to the real one.
  function botTasksPage(page) {
    const chat = page.historyOwner;
    if (!page.historyPage || !chat) return;
    chat.botLastPrompt = Math.max(chat.botLastPrompt || 0, page.replayTurnStart || 0);
    const places = new Map([...(page.botPlaces || []), ...(chat.botPlaces || [])].map((p) => [[p.turn, p.rank, p.dir].join(), p]));
    chat.botPlaces = [...places.values()].slice(-80);
    page.botPlaces = [];
    if (botTasksHost !== false && botTaskMine(chat)) for (const map of ["agents", "bgTasks"]) for (const [id, item] of page[map]) {
      const known = chat[map].get(id);
      if (known) { known.taskId ||= item.taskId; known.partial = true; continue; }
      if (item.status === "running") item.status = "asking";
      Object.assign(item, { page: true, partial: true, old: item.startedAt < chat.botLastPrompt });
      chat[map].set(id, item);
    }
    botTasksDrop(chat);
    botTasksAskSoon(chat);
    botDiffSoon(chat);
  }
  function botTasksAskSoon(chat, ms = 60) {
    if (!botTasksHost || !chat.sessionId || !botTaskMine(chat) || botTaskTimers.has(chat.id)) return;
    botTaskTimers.set(chat.id, setTimeout(() => { botTaskTimers.delete(chat.id); if (chats.get(chat.id) === chat) botTasksAsk(chat); }, ms));
  }
  function botTasksAsk(chat) {
    const now = Date.now();
    if (chat.botTasksAsked && now - chat.botTasksAsked.at < 8000) { chat.botTasksAsked.again = true; return; }
    const items = botTaskAll(chat).filter((t) => t.status === "running" || t.status === "asking" || t.guess);
    if (post({ type: "chatTasks", id: chat.id, sessionId: chat.sessionId, ids: [...new Set(items.flatMap((t) => [t.id, t.taskId]))].filter(Boolean) })) {
      chat.botTasksAsked = { at: now, items };
      chat.botTasksSeen = now;
    }
  }
  function botTasksTold(chat, msg) {
    const { at, items, again } = chat.botTasksAsked || { at: Date.now(), items: [] };
    chat.botTasksAsked = null;
    const runs = new Set();
    for (const job of msg.jobs || []) {
      let item = botTaskOf(chat, job.tool_use_id, job.task_id);
      // It ended while the host was answering.
      if (item ? botTaskOver(item) && item.heard >= at : chat.botTasksGone?.has(job.task_id)) continue;
      if (item) botTaskRuns(item, job.start_time); else item = botTaskMake(chat, job, job.start_time);
      Object.assign(item, { taskId: job.task_id, guess: false });
      botTaskDoes(item, job.doing, job.usage);
      runs.add(item);
    }
    for (const item of items) {
      if (runs.has(item) || item.heard >= at || botTaskOver(item) && !item.guess) continue;
      const end = msg.ended?.[item.id] || msg.ended?.[item.taskId];
      if (end) { botTaskDoes(item, "", end.usage); botTaskEnds(item, end.status, end.at, end.summary); }
      // Nobody wrote down how it ended: claude itself was closed under it.
      else if (item.taskId) { const seen = item.completedAt; botTaskEnds(item, "stopped"); Object.assign(item, { guess: true, completedAt: seen || 0 }); }
      // No answer to that call: it waits for a permission, or never ran.
      else if (item.page) chat[item.kind === "agent" ? "agents" : "bgTasks"].delete(item.id);
    }
    for (const item of botTaskAll(chat)) if (item.stopping && item.asked && item.asked < at) {
      item.stopping = false;
      if (item.status === "running") globalThis.__botPhone?.toast("Couldn't stop it. Try again.");
    }
    botTasksDrop(chat);
    syncTasks(chat);
    if (again) botTasksAskSoon(chat);
  }
  // Clear keeps its word after a reload.
  const BOT_CLEARED = "botTasksCleared";
  function botCleared() { try { return JSON.parse(localStorage.getItem(BOT_CLEARED)) || {}; } catch (_) { return {}; } }
  function botTasksClear(chat) {
    if (!chat.sessionId) return;
    const all = Object.entries({ ...botCleared(), [chat.sessionId]: Date.now() }).sort((a, b) => b[1] - a[1]).slice(0, 60);
    try { localStorage.setItem(BOT_CLEARED, JSON.stringify(Object.fromEntries(all))); } catch (_) { }
  }
  function botTasksDrop(chat) {
    const till = botCleared()[chat.sessionId] || 0;
    if (till) for (const map of [chat.agents, chat.bgTasks]) for (const [id, t] of map) if (t.page && botTaskOver(t) && Math.max(t.startedAt, t.completedAt) <= till) map.delete(id);
  }
  // Another chat on screen: what it knows may be from before this connection.
  function botTasksSeen(chat) {
    if (!(chat.botTasksSeen > botTasksSince)) botTasksAskSoon(chat);
  }
  function botTasksReset(chat) {
    Object.assign(chat, { botPlaces: [], botRepo: null, botWaits: null, botTasksGone: null, botTasksAsked: null, botLastPrompt: 0, botTaskOpen: undefined, botFinished: undefined });
  }
  // True for what only this part understands.
  function botTasksHeard(msg) {
    const chat = msg.id && chats.get(msg.id);
    switch (msg.type) {
      case "ready":
        if (msg.where !== "cloud") return false;
        botTasksHost = msg.tasks === true;
        botNewsHost = msg.taskNews === true;
        botNews.waits = 0;
        botTasksSince = Date.now();
        for (const c of chats.values()) {
          c.botTasksAsked = null;
          for (const t of botTaskAll(c)) {
            if (t.status === "running") t.partial = t.kind === "agent";
            if (!botTasksHost && t.page) c[t.kind === "agent" ? "agents" : "bgTasks"].delete(t.id);
          }
          if (c.id === activeId || botTaskAll(c).some((t) => !botTaskOver(t))) botTasksAskSoon(c, 300);
          if (c.id === activeId && c.sessionId) botDiffSoon(c, 300);
        }
        return false;
      case "exit": if (chat) botTasksAskSoon(chat, 300); return false;
      case "chatTasks": if (chat) botTasksTold(chat, msg); return true;
      case "taskTranscript": if (chat) botStepsTold(chat, msg); return true;
      case "taskNews": if (chat) botNewsTold(chat, msg); return true;
      case "taskStopped": {
        const item = chat && !msg.ok && botTaskOf(chat, null, msg.taskId);
        // It had ended, or claude is gone: the host knows which.
        if (item?.stopping) { item.asked = Date.now() - 1; botTasksAskSoon(chat); }
        return true;
      }
    }
    return false;
  }
  // Stop on one card ends that agent or command alone. Studio cut the whole reply off.
  function botTaskStop(chat, item) {
    if (!botTasksHost || !item.taskId || item.kind === "preview") return false;
    if (item.stopping || !post({ type: "stopTask", id: chat.id, sessionId: chat.sessionId, taskId: item.taskId })) return true;
    Object.assign(item, { stopping: true, asked: 0 });
    clearTimeout(item._stopTimer);
    item._stopTimer = setTimeout(() => { if (item.stopping) { item.asked = Date.now() - 1; botTasksAskSoon(chat); } }, 8000);
    syncTasks(chat);
    return true;
  }

  // ---- the list ----------------------------------------------------------------------------------
  // The line shows for work that runs, or that this app or the last prompt began. What ended
  // before that is in the list when something else shows the line.
  const botTasksShow = (chat) => chat.previews.size > 0 || botTaskAll(chat).some((t) => t.status === "running" || botTaskOver(t) && !t.old);
  // Puts the nodes into `box` in this order and moves as few as it can: one that stays put keeps
  // its press, its scroll and what is open in it.
  function botPut(box, want) {
    const keep = new Set(want);
    for (const n of [...box.childNodes]) if (!keep.has(n)) n.remove();
    want.forEach((n, i) => {
      while (box.childNodes[i] && box.childNodes[i] !== n && n.parentNode === box) box.childNodes[i].remove();
      if (box.childNodes[i] !== n) box.insertBefore(n, box.childNodes[i] || null);
    });
  }
  const botText = (node, text) => { if (node.textContent !== text) node.textContent = text; };

  // What commands print and use: asked while the list is on screen, every two seconds for those that
  // run and once for one that ended. The whole end of the output comes only for the row that is open.
  const botNews = { at: 0, waits: 0, of: "", asked: new Map() };
  const botNewsLeft = (item, open) => botTaskOver(item) && (item.toldAll || 0) < (open ? 2 : 1);
  function botNewsAsk(chat, items) {
    const now = Date.now(), all = items.filter((t) => t.kind === "bg" && t.taskId), runs = all.filter((t) => t.status === "running"), open = (t) => chat.botTaskOpen === t.id;
    if (!botNewsHost || !chat.sessionId || document.hidden || now - botNews.waits < 6000) return;
    // The share of the CPU takes two answers: the second one comes sooner.
    const due = runs.some((t) => open(t) && !t.told?.lines) || now - botNews.at >= (botNews.of === chat.id && runs.every((t) => t.told && (t.told.cpu != null || t.told.cpuMs == null)) ? 1900 : 700);
    const ask = [...(due ? runs : []), ...all.filter((t) => botNewsLeft(t, open(t))).slice(0, 30)];
    if (!ask.length || !post({ type: "taskNews", id: chat.id, sessionId: chat.sessionId, tasks: ask.map((t) => ({ taskId: t.taskId, open: open(t), ...(t.status === "running" ? { command: t.command } : {}) })) })) return;
    Object.assign(botNews, { at: due ? now : botNews.at, waits: now, of: chat.id, asked: new Map(ask.map((t) => [t.taskId, botTaskOver(t) ? (open(t) ? 2 : 1) : 0])) });
  }
  function botNewsTold(chat, msg) {
    botNews.waits = 0;
    botHostBehind = Math.min(botHostBehind ?? Infinity, Date.now() - msg.now);
    for (const [taskId, news] of Object.entries(msg.tasks || {})) {
      const item = botTaskOf(chat, null, taskId), was = item?.told;
      if (!item) continue;
      const same = was && was.at === news.at && was.last === (news.last || "");
      const told = item.told = { ...news, now: msg.now, last: news.last || "", lines: news.lines || (same ? was.lines : news.at ? null : []), more: news.lines ? news.more : !!same && was.more };
      if (told.cpuMs != null && was?.cpuMs != null && msg.now > was.now) told.cpu = Math.max(0, told.cpuMs - was.cpuMs) / (msg.now - was.now) / (msg.cores || 1) * 100;
      item.toldAll = Math.max(item.toldAll || 0, botNews.asked.get(taskId) || 0);
    }
    if (chat.id === activeId && chat.tasksDrawerOpen && chat.tasksView !== "transcript") renderTasksDrawer(chat);
  }
  const botAgo = (at) => { const s = Math.max(0, (Date.now() - (botHostBehind || 0) - at) / 1000); return s < 5 ? "now" : s < 60 ? Math.floor(s) + "s ago" : s < 3600 ? Math.floor(s / 60) + "m ago" : s < 86400 ? Math.floor(s / 3600) + "h ago" : Math.floor(s / 86400) + "d ago"; };
  function botClock(at) {
    const when = new Date(at), time = when.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    return when.toDateString() === new Date().toDateString() ? time : when.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + ", " + time;
  }
  const botBytes = (n) => n < 1024 ** 2 ? Math.max(1, Math.round(n / 1024)) + " KB" : n < 1024 ** 3 ? Math.round(n / 1024 ** 2) + " MB" : (n / 1024 ** 3).toFixed(1) + " GB";

  // A row: a moving sign while it works, the name, its newest line. Pressed, it opens in place.
  function botTaskCard(chat, item) {
    let c = botTaskCards.get(item);
    if (!c) {
      const span = (cls) => el("span", cls), node = el("div", "task-card"), top = el("div", "task-card-top"), text = span("task-card-text"), first = span("task-card-line"), meta = span("task-card-meta");
      c = { node, hit: el("button", "task-card-hit"), mark: span("task-card-mark"), title: span("task-card-title"), kind: span("task-card-kind"), status: span(), time: span("task-card-time"), second: span("task-card-line task-card-news"),
        doing: span("bot-task-doing"), stat: span("task-card-stat"), stop: el("button", "task-card-stop"), more: null };
      c.stop.innerHTML = ICON("stop", 14);
      c.stop.title = "Stop";
      c.stop.type = c.hit.type = "button";
      c.stop.addEventListener("click", () => stopTask(chat, item));
      c.hit.addEventListener("click", () => {
        chat.botTaskOpen = chat.botTaskOpen === item.id ? "" : item.id;
        c.pressed = Date.now();
        renderTasksDrawer(chat);
        node.scrollIntoView({ block: "nearest" });
      });
      meta.append(c.kind, c.status, c.time);
      first.append(c.title, meta);
      c.second.append(c.doing, c.stat);
      text.append(first, c.second);
      c.hit.append(c.mark, text);
      top.append(c.hit, c.stop);
      node.append(top);
      botTaskCards.set(item, c);
    }
    const running = item.status === "running", agent = item.kind === "agent", stopping = running && item.stopping, open = chat.botTaskOpen === item.id, told = item.told;
    c.node.className = `task-card ${item.status}${open ? " opened" : ""}`;
    c.hit.setAttribute("aria-expanded", String(open));
    botText(c.title, item.label);
    c.stop.classList.toggle("hidden", !running);
    c.stop.disabled = !!stopping;
    c.stop.setAttribute("aria-label", "Stop " + item.label);
    botText(c.kind, agent ? "Agent" : item.kind === "preview" || item.isServer ? "Preview" : item.type && item.type !== "local_bash" ? "Task" : "Bash");
    c.status.className = "task-card-status " + (stopping ? "stopping" : item.status);
    botText(c.status, stopping ? "Stopping…" : { running: "Running", error: "Failed", stopped: "Stopped" }[item.status] || "Completed");
    // One that ended unseen has no time to show.
    botText(c.time, running || item.completedAt ? taskElapsed(((running ? Date.now() - (botHostBehind || 0) : item.completedAt) - item.startedAt) / 1000) : "");
    if (running) {
      if (c.icon !== "sign") { c.icon = "sign"; c.mark.replaceChildren((c.sign ||= botWork.make()).canvas); }
      botWork.show(c.sign, agent ? (item.tool ? botSign(item.tool) : "think") : item.kind === "preview" || told?.port ? "web" : "run");
    } else if (c.icon !== item.status) { c.icon = item.status; c.mark.innerHTML = item.status === "stopped" ? ICON("stop", 13) : ICON(item.status === "error" ? "x" : "check", 15); }
    // What an agent does now. Of a command the last line it printed; before that the command itself,
    // since its title says what it is for.
    const uses = Math.max(item.steps || 0, item.toolUses || 0), command = item.command && item.command !== item.label ? item.command.split("\n")[0].slice(0, 200) : "";
    const doing = agent ? running && (item.doing || item.lastTool) || "" : told?.last || command || item.url;
    const side = agent ? [item.tokens && taskTokens(item.tokens) + " tokens", uses && uses + " tool use" + (uses > 1 ? "s" : "")].filter(Boolean).join(" · ") : !running ? item.note : told ? (told.at ? botAgo(told.at) : "no output yet") : "";
    botText(c.doing, doing || "");
    botText(c.stat, side || "");
    c.doing.classList.toggle("bot-task-cmd", !agent);
    c.second.classList.toggle("agent", agent);
    c.second.classList.toggle("hidden", open || !doing && !side);
    if (open) botTaskMore(chat, item, c, uses);
    else if (c.more) { c.more.remove(); c.more = null; }
    return c.node;
  }
  // The open row: what the command printed, or an agent's last steps, and the numbers.
  function botTaskMore(chat, item, c, uses) {
    const agent = item.kind === "agent", running = item.status === "running", told = item.told;
    if (!c.more) {
      c.more = el("div", "task-card-more");
      c.out = el("div", "task-card-out" + (agent ? "" : " bot-task-cmd"));
      c.facts = el("div", "task-card-facts");
      c.link = el("button", "task-card-link", "View transcript");
      c.link.type = "button";
      c.link.addEventListener("click", () => {
        chat.tasksView = "transcript";
        chat.transcriptAgentId = item.id;
        els.tasksDrawerBody.replaceChildren();
        renderTasksDrawer(chat);
        els.tasksDrawerBody.scrollTop = els.tasksDrawerBody.scrollHeight;
      });
      Object.assign(c, { command: el("div", "task-out-cmd"), cut: el("div", "task-out-cut", "Earlier output is not shown."), before: el("span"), last: el("span"), text: el("div", "task-out-text"), fact: new Map(), step: new Map() });
      c.text.append(c.before, c.last);
      c.more.append(c.out, c.facts);
      c.node.append(c.more);
    }
    const was = c.out.offsetHeight, follow = c.out.scrollHeight - c.out.scrollTop - c.out.clientHeight < 30;
    if (agent) {
      botStepsAsk(chat, item);
      const steps = [...item.msgs.values()].flatMap((m) => (m.content || []).filter((b) => b?.type === "tool_use")).slice(-5), last = running && steps[steps.length - 1];
      for (const id of c.step.keys()) if (!steps.some((b) => b.id === id)) c.step.delete(id);
      botPut(c.out, steps.length ? steps.map((b) => {
        let row = c.step.get(b.id);
        if (!row) {
          row = el("div", "task-step");
          row.append(el("span", "task-step-name", TOOL_META[b.name]?.label || botToolLabel(b.name)), el("span", "task-step-what", toolSummary(chat, b.name, b.input)), el("span", "task-step-time", b.botAt ? botClock(b.botAt) : ""));
          c.step.set(b.id, row);
        }
        row.classList.toggle("now", b === last && !item.results.has(b.id));
        return row;
      }) : [c.none ||= el("div", "task-out-cut")]);
      if (!steps.length) botText(c.none, botStepsNone(item));
    } else {
      const lines = told?.lines || [];
      botText(c.command, item.command ? "$ " + item.command : item.url || "");
      botText(c.before, lines.slice(0, -1).map((l) => l + "\n").join(""));
      botText(c.last, lines[lines.length - 1] || "");
      c.last.className = running ? "now" : "";
      botPut(c.out, [...(c.command.textContent ? [c.command] : []), ...(told?.more ? [c.cut] : []), ...(lines.length ? [c.text] : [])]);
    }
    c.out.classList.toggle("hidden", !c.out.childNodes.length);
    const cpu = told?.cpu, facts = [["Started", botClock(item.startedAt)], ...(running ? [] : item.completedAt ? [["Ended", botClock(item.completedAt)]] : []),
      ...(agent ? [["Tokens", item.tokens && taskTokens(item.tokens)], ["Tool uses", uses && String(uses)]]
        : running ? [["Last output", told && (told.at ? botAgo(told.at) : "none yet")], ["Port", told?.port && String(told.port)], ["CPU", cpu != null && (cpu > 0 && cpu < 1 ? "<1%" : Math.round(cpu) + "%")], ["Memory", cpu != null && told.memory && botBytes(told.memory)]]
          : [["Exit code", /^exit code (\d+)$/.exec(item.note || "")?.[1]]])].filter(([, v]) => v);
    botPut(c.facts, [...facts.map(([name, value]) => {
      let f = c.fact.get(name);
      if (!f) { f = el("span", "task-fact"); f.append(name + " ", el("b")); c.fact.set(name, f); }
      botText(f.lastChild, value);
      return f;
    }), ...(agent && (item.msgs.size || item.taskId && botTasksHost) ? [c.link] : [])]);
    if (follow || !was) c.out.scrollTop = c.out.scrollHeight;
    // The output came a moment after the press: the row grew past the edge.
    if (c.out.offsetHeight > was && Date.now() - c.pressed < 1500) requestAnimationFrame(() => c.node.scrollIntoView({ block: "nearest" }));
  }
  let botTaskHeads = null;
  function botTasksHeads() {
    if (botTaskHeads) return botTaskHeads;
    const now = () => chats.get(activeId), running = el("div", "task-section", "Running "), runs = el("span", "finished-count");
    const head = el("div", "task-section finished-head"), toggle = el("button", "finished-toggle"), count = el("span", "finished-count"), failed = el("span", "finished-failed"), caret = el("span", "task-section-caret"), clear = el("button", "finished-clear", "Clear");
    caret.innerHTML = ICON("caret-down", 12);
    toggle.type = clear.type = "button";
    running.append(runs);
    toggle.append(el("span", "finished-label", "Finished"), count, failed, caret);
    toggle.addEventListener("click", () => {
      const chat = now();
      chat.botFinished = toggle.getAttribute("aria-expanded") !== "true";
      // Closed, it hides the open one in it too.
      if (!chat.botFinished && botTaskAll(chat).some((t) => t.id === chat.botTaskOpen && botTaskOver(t))) chat.botTaskOpen = "";
      renderTasksDrawer(chat);
    });
    clear.addEventListener("click", (e) => { e.stopPropagation(); clearFinishedTasks(now()); });
    head.append(toggle, clear);
    return botTaskHeads = { running, runs, finished: head, toggle, count, failed, empty: el("div", "task-empty", "No tasks yet.") };
  }
  function botTasksDraw(chat) {
    const body = els.tasksDrawerBody, steps = chat.tasksView === "transcript", agent = steps && chat.agents.get(chat.transcriptAgentId);
    if (steps && !agent) { chat.tasksView = "list"; chat.transcriptAgentId = null; }
    els.tasksDrawerBack.classList.toggle("hidden", !agent);
    els.tasksDrawer.classList.toggle("in-transcript", !!agent);
    botText(els.tasksDrawerTitle, agent ? agent.label || "Subagent" : "Background tasks");
    if (agent) return botStepsDraw(chat, agent, body);
    const all = [...botTaskAll(chat), ...chat.previews.values()].filter((t) => t.status !== "asking");
    const running = all.filter((t) => t.status === "running").sort((a, b) => a.startedAt - b.startedAt);
    const finished = all.filter((t) => t.status !== "running").sort((a, b) => (b.completedAt || b.startedAt) - (a.completedAt || a.startedAt));
    // A task that is alone is open. What ended makes room for what runs; one that is being read stays.
    if (chat.botTaskOpen === undefined && all.length) chat.botTaskOpen = all.length === 1 ? all[0].id : "";
    const shown = chat.botFinished ?? !running.length, bad = shown ? 0 : finished.filter((t) => t.status === "error").length;
    const heads = botTasksHeads(), card = (t) => botTaskCard(chat, t);
    botText(heads.runs, String(running.length));
    botText(heads.count, String(finished.length));
    botText(heads.failed, bad ? bad + " failed" : "");
    heads.toggle.setAttribute("aria-expanded", String(shown));
    heads.finished.classList.toggle("collapsed", !shown);
    const want = shown ? finished : finished.filter((t) => t.id === chat.botTaskOpen);
    botPut(body, !all.length ? [heads.empty] : [...(running.length ? [heads.running, ...running.map(card)] : []), ...(finished.length ? [heads.finished, ...want.map(card)] : [])]);
    if (chat.tasksDrawerOpen) botNewsAsk(chat, [...running, ...want]);
  }

  // ---- an agent's steps ----------------------------------------------------------------------------
  function botStepsAsk(chat, agent) {
    if (!agent.partial || !agent.taskId || !botTasksHost || agent.loading || !post({ type: "taskTranscript", id: chat.id, sessionId: chat.sessionId, taskId: agent.taskId })) return;
    agent.loading = true;
    setTimeout(() => { agent.loading = false; }, 15000);
  }
  const botStepsNone = (agent) => agent.loading ? "Loading…" : agent.status === "running" ? "Working…" : "No activity captured.";
  function botStepsDraw(chat, agent, body) {
    const follow = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
    botStepsAsk(chat, agent);
    const drawn = agent.botSteps ||= new Map(), want = []; // a block's id -> { node, mark }
    const put = (key, mark, make) => {
      const old = drawn.get(key);
      if (old?.mark === mark) { want.push(old.node); return; }
      const node = make();
      if (old && old.node.classList.contains("tool-card") && !old.node.classList.contains("collapsed")) openCardBody(node);
      drawn.set(key, { node, mark });
      want.push(node);
    };
    if (agent.cut) put("cut", "", () => el("div", "task-empty", "Earlier steps are not shown."));
    for (const m of agent.msgs.values()) for (const [i, block] of (m.content || []).entries()) {
      if (block?.type === "text" && block.text?.trim()) put(m.id + i, block.text, () => { const t = el("div", "agent-tx-text"); t.appendChild(R.markdown(block.text)); return t; });
      else if (block?.type === "tool_use") {
        const result = agent.results.get(block.id);
        put(block.id, result ? `${result.isError} ${result.text?.length}` : "", () => buildAgentToolCard(chat, block, result));
      }
    }
    if (!want.length) {
      const word = botStepsNone(agent);
      put("none", word, () => el("div", "task-empty", word));
    }
    botPut(body, want);
    if (follow) body.scrollTop = body.scrollHeight;
  }
  function botStepsTold(chat, msg) {
    const agent = botTaskOf(chat, null, msg.taskId);
    if (!agent?.msgs) return;
    const live = agent.msgs;
    Object.assign(agent, { loading: false, partial: false, cut: !!msg.cut, msgs: new Map() });
    for (const ev of msg.events || []) {
      if (ev.type === "assistant" && ev.message.id) agent.msgs.set(ev.message.id, botWhole(agent.msgs.get(ev.message.id), ev.message, ev.at || 0));
      else if (Array.isArray(ev.message.content)) for (const b of ev.message.content) {
        if (b?.type === "tool_result") agent.results.set(b.tool_use_id, { text: normalizeResult(b.content), isError: !!b.is_error });
      }
    }
    for (const [id, m] of live) agent.msgs.set(id, botWhole(agent.msgs.get(id), m));
    recomputeAgentStats(agent);
    syncTasks(chat);
  }

  // ---- the repository ------------------------------------------------------------------------------
  // The folders a chat works in, by turn: where it changed files, then where its agents did, then
  // where its commands went.
  function botPlace(chat, block, agents) {
    const input = block.input || {}, dirs = [], path = input.file_path || input.notebook_path;
    const edit = /^(Edit|MultiEdit|Write|NotebookEdit)$/.test(block.name);
    if (edit && typeof path === "string" && path.startsWith("/")) dirs.push(path.replace(/\/[^/]*$/, "") || "/");
    else if (block.name === "Bash" && !agents) {
      for (const m of String(input.command || "").slice(0, 4000).matchAll(/(?:^|[\n;&|(])\s*(?:cd|git\s+-C)\s+("[^"$`]+"|'[^']+'|[^\s;&|()"'$`]+)/g)) {
        const to = m[1].replace(/^["']|["']$/g, "");
        if (to.startsWith("/")) dirs.push(to); else if (chat.cwd && !/^[-~]/.test(to)) dirs.push(chat.cwd + "/" + to);
      }
    }
    if (!dirs.length) return;
    const turn = chat.historyPage ? chat.replayTurnStart || 0 : chat.turnStartedAt || Date.now(), rank = edit ? (agents ? 1 : 0) : 2;
    const list = (chat.botPlaces ||= []).filter((p) => p.turn !== turn || p.rank !== rank || !dirs.includes(p.dir));
    chat.botPlaces = [...list, ...dirs.map((dir) => ({ dir, turn, rank, n: ++botPlaceN }))].slice(-80);
  }
  function botDirs(chat) {
    const list = [...(chat.botPlaces || [])].sort((a, b) => b.turn - a.turn || a.rank - b.rank || b.n - a.n);
    return [...new Set(list.map((p) => p.dir))].slice(0, 16);
  }
  function botDiffAsk(chat, whole = chat?.diffDrawerOpen && chat.id === activeId) {
    if (!chat?.cwd) return;
    if (post({ type: "gitDiff", id: chat.id, cwd: chat.cwd, dirs: botDirs(chat), brief: !whole }) && whole) chat.botDiffAsked = Date.now();
  }
  // A chat that opens shows its changes too. An older host has no short answer: it would send every
  // file whole for each chat that is looked at.
  function botDiffSoon(chat, ms = 60) {
    clearTimeout(chat.botDiffTimer);
    chat.botDiffTimer = setTimeout(() => { if (botTasksHost && connected && chats.get(chat.id) === chat) requestGitDiff(chat); }, ms);
  }
  function botDiffTold(chat, msg) {
    // Only the counts, and Diffs was opened since: the text is on its way.
    if (msg.brief && chat.diffDrawerOpen && chat.id === activeId && chat.botDiffAsked) return;
    chat.botRepo = msg.isRepo && msg.root ? { root: msg.root, branch: (msg.current === "HEAD" ? msg.head : msg.current) || "" } : null;
    if (!msg.root) chat.isRepo = !!msg.isRepo;
    chat.diffFiles = (Array.isArray(msg.files) ? msg.files : []).map((f) => ({ ...f, brief: !!msg.brief }));
    chat.diffInsertions = msg.insertions || 0;
    chat.diffDeletions = msg.deletions || 0;
    if (!msg.brief) chat.botDiffAsked = 0;
    const paths = new Set(chat.diffFiles.map((f) => f.path));
    for (const p of chat.diffCollapsedFiles) if (!paths.has(p)) chat.diffCollapsedFiles.delete(p);
    if (!chat.diffFiles.length) chat.diffDrawerOpen = false;
    if (chat.id === activeId) syncGitBar(chat);
  }
  function botBarName(chat, onBranch) {
    const repo = chat.botRepo, name = repo ? repo.root.split("/").pop() : "", branch = repo ? repo.branch : onBranch ? chat.branch : folderLabel(chat.cwd);
    const box = els.gitBarBranch, mark = name + "\n" + branch;
    if (box.dataset.mark === mark && box.childNodes.length) return;
    box.dataset.mark = mark;
    box.title = repo ? `${repo.root}, ${branch}` : "";
    // A phone has no room for it over the composer and shows it in Diffs (phone.css).
    const head = els.gitDrawerHead?.querySelector(".git-diff-drawer-title"), of = [...new Set([name, branch])].filter(Boolean).join(" · ");
    if (head) of ? head.dataset.of = of : delete head.dataset.of;
    box.replaceChildren(...(name && branch ? [el("span", "bot-bar-repo", name), " · "] : []), branch || name);
  }
  // Pictures and renames change no line: "+0 -0" said nothing changed.
  function botBarStat(chat) {
    const plain = !chat.diffInsertions && !chat.diffDeletions, n = chat.diffFiles.length;
    els.gitStatAdd.classList.toggle("bot-plain", plain);
    els.gitStatDel.classList.toggle("hidden", plain);
    if (plain) els.gitStatAdd.textContent = `${n} file${n === 1 ? "" : "s"}`;
  }

  // Diffs draws again after every turn, and as often as the composer. A file that did not change
  // keeps its node: what is unfolded in it stays, and so does the place being read.
  const botDiffs = { of: "", files: new Map() }; // a file's path -> { file, holder, node }
  function botDiffsDraw(chat) {
    const body = els.gitDrawerBody, of = chat.id + " " + (chat.botRepo?.root || "");
    if (chat.diffFiles.some((f) => f.brief) && !(chat.botDiffAsked > Date.now() - 20000)) botDiffAsk(chat, true);
    if (botDiffs.of !== of) { botDiffs.of = of; botDiffs.files.clear(); body.replaceChildren(); body.scrollTop = 0; }
    const top = body.getBoundingClientRect().top, off = (node) => node.getBoundingClientRect().top - top;
    const read = body.scrollTop > 0 && [...botDiffs.files].find(([, d]) => d.node.getBoundingClientRect().bottom > top + 1);
    const was = read && off(read[1].node), want = [], todo = [];
    diffFillGen++;
    for (const file of chat.diffFiles) {
      let d = botDiffs.files.get(file.path);
      const same = d && ["status", "binary", "insertions", "deletions", "tooBig"].every((k) => d.file[k] === file[k]);
      if (same && (file.brief || d.file.brief || d.file.diff === file.diff)) {
        if (!file.brief) Object.assign(d.file, file);
      } else {
        const built = d?.holder._built, holder = buildFileSection(chat, file);
        botDiffs.files.set(file.path, d = { file, holder, node: holder.parentElement });
        if (built) holder._buildBody();
      }
      want.push(d.node);
      if (!d.holder._built && !d.file.brief) todo.push(d.holder);
    }
    for (const [path, d] of botDiffs.files) if (!want.includes(d.node)) botDiffs.files.delete(path);
    botPut(body, want);
    const now = read && botDiffs.files.get(read[0]);
    if (now) body.scrollTop += off(now.node) - was;
    scheduleBodyFill(todo, diffFillGen);
  }


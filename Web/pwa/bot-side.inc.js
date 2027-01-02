  // ---- a bot's details: its job, routines, memory, skills, files and past (docs/bots.md) --------
  // build.sh puts this into Studio's chat.js, inside its scope. On a computer a column on the
  // chat's right, on a phone the whole screen. A click on the bot's name over the chat opens it.
  const BOT_SIDE_TABS = [["job", "Job"], ["memory", "Memory"], ["skills", "Skills"], ["files", "Files"], ["past", "History"]];
  const BOT_DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  // page: what lies over the tab: { kind: "routine" | "skill" | "server", … }. held: a field is
  // being filled, so the host's next list does not draw over it.
  let botSide = null, botSideAt = { bot: null, tab: "job", page: null, held: false }, botSideDetail = null;

  function botSideMount() {
    const head = el("button", "bot-name"), bar = els.chatShell.querySelector(".chat-subbar");
    head.type = "button";
    head.title = "Details";
    head.addEventListener("click", () => botSideToggle());
    bar.querySelector(".chat-tabs").after(head);
    botSide = el("aside", "bot-side");
    botSide.setAttribute("aria-label", "Bot details");
    botSide.hidden = true;
    botSide.addEventListener("input", () => { botSideAt.held = true; });
    botSide.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (botSideAt.page) botSidePage(null); else botSideToggle(false);
    });
    els.chatShell.append(botSide);
    botHub.on("bots", () => { botSideHead(); if (!botSideAt.held) botSidePaint(); });
  }
  const botHere = () => botIsBot(activeId) ? botOf(activeId) : null;
  // The name over the chat. A conversation from before "Start fresh" says so.
  function botSideHead() {
    const head = els.chatShell.querySelector(".bot-name"), bot = botHere();
    if (!head) return;
    head.hidden = !bot;
    if (!bot) return botSideToggle(false);
    const stamp = JSON.stringify([bot.name, bot.look, activeId]);
    if (head.dataset.stamp !== stamp) {
      head.dataset.stamp = stamp;
      head.replaceChildren(globalThis.__botTile(bot), el("span", "", bot.name));
      const old = activeId !== bot.chat && botPastOf(bot, activeId), past = old ? old.routine ? old.title + ", " + botWhenWas(old.at) : "Earlier conversation" : activeId !== bot.chat && bot.routines?.find((r) => activeId === bot.chat + "-r" + r.id)?.name;
      if (past) head.append(el("small", "", past));
    }
    [head.querySelector(".bot-tile"), botSide?.querySelector(".bot-side-head > .bot-tile")].forEach((tile, i) => botFaceState(tile, botStateOf(bot.chat, bot.sid), "side" + i + bot.id, chats.get(bot.chat)));
    if (botSideAt.bot !== bot.id) {
      Object.assign(botSideAt, { bot: bot.id, page: null, held: false });
      botSideDetail = null;
      if (!botSide.hidden) { botSidePaint(); botSideAsk(); }
    }
  }
  function botSideToggle(open = botSide.hidden) {
    if (!botSide || open && !botHere()) return;
    if (botSide.hidden === !open) return;
    botSide.hidden = !open;
    document.body.classList.toggle("bot-side-open", open);
    if (!open) { botSideAt.page = null; botSideAt.held = false; return; }
    botSideAt.bot = botHere().id;
    botSidePaint();
    botSideAsk();
  }
  // What the frame `bots` does not carry: the texts, the files, the use.
  async function botSideAsk() {
    const id = botSideAt.bot, got = await botHub.send({ type: "botDetail", botId: id });
    if (got.type !== "botDetail" || id !== botSideAt.bot) return;
    botSideDetail = got;
    if (!botSideAt.held) botSidePaint();
  }
  function botSidePage(page) { botSideAt.page = page; botSideAt.held = false; botSidePaint(true); }

  function botSidePaint(top = false) {
    const bot = botHub.bots().find((b) => b.id === botSideAt.bot);
    if (!botSide || botSide.hidden || !bot) return;
    const old = botSide.querySelector(".bot-side-body"), at = top || !old ? 0 : old.scrollTop, body = el("div", "bot-side-body"), page = botSideAt.page;
    const focus = botSide.contains(document.activeElement) && document.activeElement.dataset.key;
    if (page) {
      const head = el("header", "bot-side-head");
      head.append(botIconButton("bot-side-btn", "Back", botIcon("back"), () => botSidePage(null)), el("h2", "", page.title), botIconButton("bot-side-btn", "Close", botIcon("x"), () => botSideToggle(false)));
      botSide.replaceChildren(head, body);
      body.append(...page.draw(bot));
    } else {
      const head = el("header", "bot-side-head"), who = el("div", "bot-side-who"), tabs = el("div", "bot-side-tabs");
      who.append(el("b", "", bot.name), el("span", "", botAgentName(bot.agent) + " · " + botModelName(bot.agent, bot.model)));
      head.append(globalThis.__botTile(bot), who, botIconButton("bot-side-btn", "Edit", botIcon("edit"), () => botEdit(bot)), botIconButton("bot-side-btn", "Close", botIcon("x"), () => botSideToggle(false)));
      tabs.setAttribute("role", "tablist");
      for (const [id, label] of BOT_SIDE_TABS) {
        const b = el("button", "", label);
        b.type = "button";
        b.dataset.key = "tab:" + id;
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(id === botSideAt.tab));
        b.addEventListener("click", () => { Object.assign(botSideAt, { tab: id, held: false }); botSidePaint(true); if (id !== "job") botSideAsk(); });
        tabs.append(b);
      }
      botSide.replaceChildren(head, tabs, body);
      body.append(...{ job: botTabJob, memory: botTabMemory, skills: botTabSkills, files: botTabFiles, past: botTabPast }[botSideAt.tab](bot).filter(Boolean));
    }
    body.scrollTop = at;
    if (focus) botSide.querySelector(`[data-key="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
  }

  // ---- pieces ---------------------------------------------------------------------------------
  function botPart(title, action, ...rows) {
    const part = el("section", "bot-part"), head = el("div", "bot-part-head");
    head.append(el("h3", "", title));
    if (action) head.append(action);
    part.append(head, ...rows.filter(Boolean));
    return part;
  }
  const botListOf = (...rows) => { const list = el("div", "bot-rows"); list.append(...rows.filter(Boolean)); return list; };
  const botNote = (text) => el("p", "bot-side-note", text);
  function botField(label, input) {
    const box = el("label", "bot-side-field");
    box.append(el("span", "", label), input);
    return box;
  }
  function botInput(type, value, placeholder = "") {
    const n = el(type === "area" ? "textarea" : "input", "bot-field");
    if (type !== "area") n.type = type;
    n.value = value ?? "";
    n.placeholder = placeholder;
    return n;
  }
  // A text of the bot's, which opens for writing in place.
  function botWords(bot, which, title, about, empty) {
    const text = botSideDetail?.[which], part = botPart(title, null);
    if (about) part.append(botNote(about));
    const show = el("div", "bot-text" + (text?.trim() ? "" : " empty"));
    show.tabIndex = 0;
    show.setAttribute("role", "button");
    show.setAttribute("aria-label", "Edit: " + title);
    show.dataset.key = "text:" + which;
    if (text == null) show.append(el("span", "bot-text-wait"));
    else if (text.trim()) show.append(R.markdown(text)); else show.textContent = empty;
    const edit = () => {
      if (text == null) return;
      const area = botInput("area", text), acts = el("div", "bot-side-acts");
      const grow = () => { area.style.height = "auto"; area.style.height = Math.min(Math.max(area.scrollHeight + 2, 120), innerHeight * 0.6) + "px"; };
      const over = () => { botSideAt.held = false; botSidePaint(); };
      area.setAttribute("aria-label", title);
      area.addEventListener("input", grow);
      area.addEventListener("keydown", (e) => {
        if (e.key === "Escape") { e.stopPropagation(); over(); }
        else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save.click(); }
      });
      const save = botSetButton("Save", async () => {
        save.disabled = true;
        const done = await botDo({ type: "botText", botId: bot.id, which, text: area.value });
        save.disabled = false;
        if (!done) return;
        if (botSideDetail) botSideDetail[which] = area.value;
        over();
      }, "main");
      acts.append(botSetButton("Cancel", over), save);
      show.replaceWith(area, acts);
      botSideAt.held = true;
      grow();
      area.focus();
    };
    // A link or a selected word is not a click on the text.
    show.addEventListener("click", (e) => { if (!e.target.closest("a, button") && !String(getSelection())) edit(); });
    show.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target === show) { e.preventDefault(); edit(); } });
    part.append(show);
    return part;
  }

  // ---- Job --------------------------------------------------------------------------------------
  function botTabJob(bot) {
    const add = botIconButton("bot-side-btn", "New routine", botIcon("plus"), () => botRoutinePage(bot, null));
    const routines = bot.routines || [];
    return [
      botWords(bot, "job", "Job", "", "Nothing yet. Tell the bot in the chat what it is for, or write it here."),
      botPart("Routines", add, routines.length ? botListOf(...routines.map((r) => botRoutineRow(bot, r))) : botNote("Work it does by itself: on a schedule, when a page changes or when a service calls.")),
      routines.some((r) => r.on && r.nextAt) && botHub.info()?.alarm === "off" ? botNote("While this computer sleeps, nothing can wake it for a routine: " + (botHub.info().alarmWhy || "no alarm is set.")) : null,
      botPart("Settings", null, botListOf(
        botSetSwitch("Notifications", "", !bot.muted, (on) => botDo({ type: "botSave", bot: { id: bot.id, muted: !on } })),
        botHub.bots().length > 1 && botSetSwitch("Main bot", "Hands work to the other bots", !!bot.primary, (on) => botDo({ type: "botSave", bot: { id: bot.id, primary: on } })))),
      botPart("", null, botListOf(
        botSetRow("Start fresh", { icon: botIcon("fresh"), sub: "A new conversation. The memory stays.", open: () => botFresh(bot) }),
        botSetRow("Copy as template", { icon: botIcon("copy"), sub: "Its job, routines and skills, without the memory", open: () => botCopyTemplate(bot) }),
        botSetRow("Delete", { icon: botIcon("trash"), open: () => botDelete(bot) }))),
    ];
  }
  async function botFresh(bot) {
    if (botStateOf(bot.chat, bot.sid) === "run") return botSays(bot.name + " is working. Stop it first.");
    const done = await botDo({ type: "botFresh", botId: bot.id });
    if (done) { if (activeId !== bot.chat) botOpenBot(bot.chat); if (botOnPhone()) botSideToggle(false); els.input.focus(); }
  }
  async function botDelete(bot) {
    if (await botSure(`Delete ${bot.name}?`, "Its chat, memory and routines go. The files it made stay in " + (botHub.info()?.root || "/workspace/bots") + "/.shared/removed.", "Delete")) {
      botSideToggle(false);
      await botDo({ type: "botRemove", botId: bot.id });
    }
  }

  const botSpan = (m) => m % 1440 === 0 ? (m === 1440 ? "day" : m / 1440 + " days") : m % 60 === 0 ? (m === 60 ? "hour" : m / 60 + " hours") : m + " minutes";
  function botWhen(t) {
    if (t.kind === "every") return "Every " + botSpan(t.minutes);
    if (t.kind === "daily") {
      const d = (t.days || []).slice().sort((a, b) => a - b), all = !d.length || d.length === 7, days = all ? "Every day" : d.join() === "1,2,3,4,5" ? "Weekdays" : d.join() === "6,7" ? "Weekends" : d.map((n) => BOT_DAYS[n - 1]).join(", ");
      return days + " at " + t.at;
    }
    if (t.kind === "once") return botDay(t.at) + " at " + botHour(t.at);
    if (t.kind === "webhook") return "When a service calls";
    if (t.kind === "watch") return `When ${t.url ? t.url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "") : "a command's output"} changes`;
    return t.expr || "";
  }
  const botRunSays = { ok: "Done", quiet: "Nothing new", failed: "Failed", missed: "Missed", running: "Running" };
  function botRoutineRow(bot, r) {
    const last = r.runs?.[0], sub = el("span", "bot-set-sub", botWhen(r.trigger));
    if (last?.status === "failed") { sub.classList.add("bad"); sub.textContent = "Failed: " + (last.note || "no reason given"); }
    else if (last?.status === "running") sub.textContent = "Running now";
    const row = botSetSwitch(r.name, sub, r.on, (on) => botDo({ type: "routineSave", botId: bot.id, routine: { ...botRoutinePlain(r), on } }));
    row.classList.add("bot-routine");
    const main = row.querySelector(".bot-set-main");
    main.tabIndex = 0;
    main.setAttribute("role", "button");
    main.dataset.key = "routine:" + r.id;
    main.addEventListener("click", () => botRoutinePage(bot, r.id));
    main.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); botRoutinePage(bot, r.id); } });
    return row;
  }
  // Only what the user sets: the host keeps the rest.
  const botRoutinePlain = ({ id, name, prompt, on, fresh, trigger, tz }) => ({ id, name, prompt, on, fresh, trigger, tz });

  const BOT_ROUTINES = [
    ["Morning brief", "Look at what is new in your area since yesterday and send me the main points, five lines at most.", { kind: "daily", at: "09:00", days: [1, 2, 3, 4, 5] }],
    ["Check in", "See whether anything needs my attention now. Write only if it does.", { kind: "cron", expr: "0 10-18 * * 1-5" }],
    ["Weekly review", "Go over this week: what you did, what you learned, what is left. Put lasting facts in your memory and send me a short summary.", { kind: "daily", at: "17:00", days: [5] }],
    ["Watch a page", "Tell me what changed on the page and why it matters.", { kind: "watch", url: "", minutes: 60 }],
  ];
  const BOT_WHENS = [["daily", "At a time"], ["every", "Every so often"], ["once", "Once"], ["watch", "When a page changes"], ["command", "When a command's output changes"], ["webhook", "When a service calls (webhook)"], ["cron", "Cron"]];

  function botRoutinePage(bot, id) {
    const first = bot.routines?.find((r) => r.id === id);
    let at = first ? botRoutinePlain(first) : { name: "", prompt: "", on: true, fresh: false, trigger: { kind: "daily", at: "09:00", days: [1, 2, 3, 4, 5] } };
    const draw = (bot) => {
      const r = bot.routines?.find((x) => x.id === id);
      if (id && !r) { queueMicrotask(() => botSidePage(null)); return []; }
      if (r && !botSideAt.held) at = botRoutinePlain(r);
      const name = botInput("text", at.name, "Morning brief"), prompt = botInput("area", at.prompt, "What to do each time"), when = el("div", "bot-when");
      name.maxLength = 80;
      prompt.rows = 5;
      name.addEventListener("input", () => { at.name = name.value; ready(); });
      prompt.addEventListener("input", () => { at.prompt = prompt.value; ready(); });
      const save = botSetButton(id ? "Save" : "Create", async () => {
        save.disabled = true;
        const done = await botDo({ type: "routineSave", botId: bot.id, routine: at });
        save.disabled = false;
        if (!done) return;
        botSideAt.held = false;
        // A webhook's address is what the user came for.
        if (!id && at.trigger.kind === "webhook") { await botRoutineKnown(bot.id, done.id); botRoutinePage(botOf(bot.chat), done.id); } else botSidePage(null);
      }, "main");
      const ready = () => {
        const t = at.trigger;
        save.disabled = !at.name.trim() || !at.prompt.trim() || t.kind === "daily" && !t.at || t.kind === "once" && !(t.at > Date.now()) && !(r && r.trigger.at === t.at) || t.kind === "watch" && !(t.url || t.command)?.trim() || t.kind === "cron" && !t.expr?.trim();
      };
      botWhenPick(when, at, ready);
      const fresh = botSetSwitch("A new chat for each run", "Else it runs in the bot's chat", at.fresh, (on, sw) => { at.fresh = on; botSideAt.held = true; sw.classList.toggle("on", on); sw.setAttribute("aria-checked", String(on)); });
      const acts = el("div", "bot-side-acts");
      acts.append(botSetButton("Cancel", () => botSidePage(null)), save);
      ready();
      const out = [];
      if (!id) {
        const samples = el("div", "bot-samples");
        for (const [n, p, trigger] of BOT_ROUTINES) {
          const b = el("button", "bot-sample", n);
          b.type = "button";
          b.addEventListener("click", () => { at = { ...at, name: n, prompt: p, trigger: { ...trigger } }; botSideAt.held = true; botSidePaint(); });
          samples.append(b);
        }
        out.push(samples);
      }
      out.push(botField("Name", name), botField("What to do", prompt), when, botListOf(fresh), acts);
      if (r?.trigger.kind === "webhook") out.splice(id ? 0 : 1, 0, botHookPart(bot, r));
      if (r) out.push(botRunsPart(bot, r), botPart("", null, botListOf(
        botSetRow("Run now", { icon: botIcon("play"), open: () => botDo({ type: "routineRun", botId: bot.id, routineId: r.id }) }),
        botSetRow("Delete", { icon: botIcon("trash"), open: async () => { if (await botSure(`Delete "${r.name}"?`, "It won't run again.", "Delete") && await botDo({ type: "routineRemove", botId: bot.id, routineId: r.id })) botSidePage(null); } }))));
      return out;
    };
    botSidePage({ kind: "routine", title: id ? first?.name || "Routine" : "New routine", draw });
  }
  function botRoutineKnown(botId, id) {
    const find = () => botHub.bots().find((b) => b.id === botId)?.routines?.some((r) => r.id === id);
    return new Promise((done) => {
      if (find()) return done();
      const timer = setTimeout(() => { off(); done(); }, 5000), off = botHub.on("bots", () => { if (find()) { clearTimeout(timer); off(); done(); } });
    });
  }
  // When it runs: the kind, and under it what that kind needs.
  function botWhenPick(box, at, told) {
    const kind = el("select", "bot-field");
    for (const [v, label] of BOT_WHENS) kind.append(new Option(label, v));
    kind.value = at.trigger.kind === "watch" && at.trigger.command != null ? "command" : at.trigger.kind;
    const more = el("div", "bot-when-more");
    const paint = () => {
      const t = at.trigger;
      more.replaceChildren();
      const say = (fn) => (e) => { fn(e.target); told(); };
      const often = () => {
        const line = el("div", "bot-when-line"), n = botInput("number", t.minutes % 60 === 0 ? t.minutes / 60 : t.minutes), unit = el("select", "bot-field");
        unit.append(new Option("minutes", "1"), new Option("hours", "60"));
        unit.value = t.minutes % 60 === 0 ? "60" : "1";
        n.min = "1";
        n.setAttribute("aria-label", "How often");
        unit.setAttribute("aria-label", "Unit");
        const set = () => { t.minutes = Math.max(5, Math.round((+n.value || 1) * +unit.value)); told(); };
        n.addEventListener("input", set);
        unit.addEventListener("change", set);
        line.append(el("span", "", "Every"), n, unit);
        botSelect(unit);
        return line;
      };
      if (t.kind === "every") more.append(often());
      if (t.kind === "daily") {
        const time = botInput("time", t.at), days = el("div", "bot-days");
        time.setAttribute("aria-label", "Time");
        time.addEventListener("input", say((n) => { t.at = n.value; }));
        BOT_DAYS.forEach((label, i) => {
          const b = el("button", "", label);
          b.type = "button";
          const paintDay = () => b.setAttribute("aria-pressed", String(!t.days?.length || t.days.includes(i + 1)));
          b.addEventListener("click", () => {
            const on = new Set(t.days?.length ? t.days : [1, 2, 3, 4, 5, 6, 7]);
            if (on.has(i + 1)) { if (on.size > 1) on.delete(i + 1); } else on.add(i + 1);
            t.days = [...on].sort();
            botSideAt.held = true;
            for (const d of days.children) d.botPaint();
            told();
          });
          b.botPaint = paintDay;
          paintDay();
          days.append(b);
        });
        more.append(time, days);
      }
      if (t.kind === "once") {
        const local = (ms) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16), time = botInput("datetime-local", local(t.at));
        time.setAttribute("aria-label", "When");
        time.addEventListener("input", say((n) => { t.at = new Date(n.value).getTime() || 0; }));
        more.append(time);
      }
      if (t.kind === "watch") {
        const what = botInput(t.command != null ? "text" : "url", t.command ?? t.url, t.command != null ? "gh run list --limit 1" : "https://");
        what.setAttribute("aria-label", t.command != null ? "Command" : "Page");
        if (t.command != null) what.classList.add("mono");
        what.addEventListener("input", say((n) => { t[t.command != null ? "command" : "url"] = n.value; }));
        more.append(what, often());
      }
      if (t.kind === "cron") {
        const expr = botInput("text", t.expr, "0 9 * * 1-5");
        expr.setAttribute("aria-label", "Cron");
        expr.classList.add("mono");
        expr.addEventListener("input", say((n) => { t.expr = n.value; }));
        more.append(expr);
      }
      if (t.kind === "webhook" && !at.id) more.append(botNote("You get an address after you create it. What a service sends there goes to the bot."));
    };
    kind.addEventListener("change", () => {
      const v = kind.value;
      at.trigger = v === "daily" ? { kind: v, at: "09:00", days: [1, 2, 3, 4, 5] } : v === "every" ? { kind: v, minutes: 60 } : v === "once" ? { kind: v, at: Math.ceil(Date.now() / 36e5 + 1) * 36e5 }
        : v === "watch" ? { kind: "watch", url: "", minutes: 60 } : v === "command" ? { kind: "watch", command: "", minutes: 60 } : v === "cron" ? { kind: v, expr: "0 9 * * 1-5" } : { kind: v };
      botSideAt.held = true;
      paint();
      told();
    });
    paint();
    box.append(botField("When", kind), more);
    botSelect(kind);
  }
  function botHookPart(bot, r) {
    if (r.hook) {
      const line = el("div", "bot-hook"), copy = botIconButton("bot-side-btn", "Copy", botIcon("copy"), async () => {
        try { await navigator.clipboard.writeText(r.hook); globalThis.__botPhone.toast("Copied"); } catch (_) { botSays("The browser did not let the page copy."); }
      });
      line.append(el("code", "", r.hook), copy);
      return botPart("Address", null, line, botNote("Send a POST here. Anyone with the address can start this routine."));
    }
    if (r.hookState === "making") { const p = botNote("Making the address. It takes about a minute."); p.classList.add("bot-wait"); return botPart("Address", null, p); }
    const why = botHub.info()?.hookWhy, make = botSetButton("Make the address", async () => { make.disabled = true; await botHookMake(); make.disabled = false; }, "main");
    return botPart("Address", null, botNote(why ? "There is no address yet: " + why : "There is no address yet."), make);
  }
  // The address is a small app in the user's own Lizard project. A computer from before bots has no
  // key for that: the page's own sign-in gives it one first, and keeps the computer's sleep as it was.
  async function botHookMake() {
    if (/no Lizard key/.test(botHub.info()?.hookWhy || "")) {
      const cloud = globalThis.__botCloudKey;
      const error = cloud ? await cloud() : "This app can't give the computer a Lizard key.";
      if (error) return botSays(error);
    }
    await botDo({ type: "hookMake" });
  }
  function botRunsPart(bot, r) {
    if (!r.runs?.length) return botPart("Runs", null, botNote(r.on && r.nextAt ? "Next: " + botDay(r.nextAt) + " at " + botHour(r.nextAt) : "None yet."));
    const rows = r.runs.map((run) => {
      const sub = run.status === "failed" || run.status === "missed" ? run.note : run.status === "ok" ? run.note : "";
      const row = botSetRow(botWhenWas(run.at), { sub: sub || "", side: botRunSays[run.status] || run.status, open: () => { botOpenBot(!r.fresh ? bot.chat : run.sid ? bot.chat + "-s" + botShort(run.sid) : bot.chat + "-r" + r.id); if (botOnPhone()) botSideToggle(false); } });
      row.classList.add("bot-run");
      row.dataset.status = run.status;
      return row;
    });
    return botPart("Runs", null, r.on && r.nextAt ? botNote("Next: " + botDay(r.nextAt) + " at " + botHour(r.nextAt)) : null, botListOf(...rows));
  }

  // ---- Memory ------------------------------------------------------------------------------------
  function botTabMemory(bot) {
    return [
      botWords(bot, "memory", "Memory", "", "Nothing yet. The bot writes here what stays true: people, projects, what you like."),
      botWords(bot, "user", "About you", "Every bot reads this.", "Nothing yet. Your name, your work, how you like answers."),
    ];
  }

  // ---- Skills ------------------------------------------------------------------------------------
  function botTabSkills(bot) {
    const info = botHub.info() || {}, own = botSideDetail?.own || [], shared = info.skills || [], servers = info.servers || [];
    const row = (s) => {
      const r = botSetSwitch(s.name, s.description, (bot.skills || []).includes(s.name), (on) => botDo({ type: "botSkill", botId: bot.id, name: s.name, on }));
      r.classList.add("bot-routine");
      const main = r.querySelector(".bot-set-main");
      main.tabIndex = 0;
      main.setAttribute("role", "button");
      main.addEventListener("click", () => botSkillPage(s.name));
      main.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); botSkillPage(s.name); } });
      return r;
    };
    const uses = (s) => s.bots === "all" || Array.isArray(s.bots) && s.bots.includes(bot.id);
    const server = (s) => {
      const r = botSetSwitch(s.name, s.url || s.command, uses(s), (on) => {
        const all = botHub.bots().map((b) => b.id), now = new Set(s.bots === "all" ? all : s.bots);
        if (on) now.add(bot.id); else now.delete(bot.id);
        botDo({ type: "serverSave", server: { name: s.name, url: s.url, command: s.command, bots: now.size === all.length ? "all" : [...now] } });
      });
      r.classList.add("bot-routine");
      const main = r.querySelector(".bot-set-main");
      main.tabIndex = 0;
      main.setAttribute("role", "button");
      main.addEventListener("click", () => botServerPage(s));
      main.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); botServerPage(s); } });
      return r;
    };
    return [
      botPart("Shared skills", botIconButton("bot-side-btn", "New skill", botIcon("plus"), () => botSkillPage(null)), shared.length ? botListOf(...shared.map(row)) : botNote("A skill is a way of working, written down. Each bot can have the ones you turn on.")),
      own.length ? botPart("Its own", null, botListOf(...own.map((s) => botSetRow(s.name, { sub: s.description, open: () => globalThis.__botSearch.view(`${bot.folder}/skills/${s.name}/SKILL.md`, false, "") })))) : null,
      botPart("MCP servers", botIconButton("bot-side-btn", "New server", botIcon("plus"), () => botServerPage(null)), servers.length ? botListOf(...servers.map(server)) : botNote("Outside tools a bot can use: mail, a calendar, a database.")),
    ];
  }
  async function botSkillPage(name) {
    let got = { name: "", description: "", text: "" };
    if (name) { got = await botDo({ type: "skillGet", name }); if (!got) return; }
    const at = { name: got.name || name || "", description: got.description || "", text: got.text || "" };
    botSidePage({ kind: "skill", title: name || "New skill", draw(bot) {
      const n = botInput("text", at.name, "release-notes"), d = botInput("text", at.description, "When the bot should use it"), t = botInput("area", at.text, "The steps, one by one"), acts = el("div", "bot-side-acts");
      t.rows = 14;
      n.readOnly = !!name;
      const ready = () => { Object.assign(at, { name: n.value, description: d.value, text: t.value }); save.disabled = !at.name.trim() || !at.text.trim(); };
      const save = botSetButton(name ? "Save" : "Create", async () => {
        save.disabled = true;
        const done = await botDo({ type: "skillSave", ...at });
        save.disabled = false;
        if (!done) return;
        if (!name) await botDo({ type: "botSkill", botId: bot.id, name: done.id || at.name.trim(), on: true });
        botSidePage(null);
      }, "main");
      for (const f of [n, d, t]) f.addEventListener("input", ready);
      ready();
      acts.append(botSetButton("Cancel", () => botSidePage(null)), save);
      return [...(name ? [] : [botField("Name", n)]), botField("When to use it", d), botField("What to do", t), acts,
        ...(name ? [botPart("", null, botListOf(botSetRow("Delete", { icon: botIcon("trash"), open: async () => { if (await botSure(`Delete "${name}"?`, "Every bot loses it.", "Delete") && await botDo({ type: "skillRemove", name })) botSidePage(null); } })))] : [])];
    } });
  }
  function botServerPage(s) {
    const at = { name: s?.name || "", what: s?.url || s?.command || "", key: "" };
    botSidePage({ kind: "server", title: s?.name || "New MCP server", draw(bot) {
      const n = botInput("text", at.name, "linear"), w = botInput("text", at.what, "https://… or a command"), k = botInput("password", at.key, s ? "Leave empty to keep the one there" : "If the server needs one"), acts = el("div", "bot-side-acts");
      n.readOnly = !!s;
      w.classList.add("mono");
      k.autocomplete = "off";
      const url = () => /^https?:\/\//.test(w.value.trim());
      const keyField = botField("Key", k);
      const ready = () => { Object.assign(at, { name: n.value, what: w.value, key: k.value }); save.disabled = !at.name.trim() || !at.what.trim(); keyField.hidden = !url(); };
      const save = botSetButton(s ? "Save" : "Add", async () => {
        save.disabled = true;
        const server = { name: at.name.trim(), ...(url() ? { url: at.what.trim() } : { command: at.what.trim() }), bots: s ? s.bots : [bot.id] };
        if (at.key.trim() && url()) server.headers = { Authorization: "Bearer " + at.key.trim().replace(/^Bearer\s+/i, "") };
        const done = await botDo({ type: "serverSave", server });
        save.disabled = false;
        if (done) botSidePage(null);
      }, "main");
      for (const f of [n, w, k]) f.addEventListener("input", ready);
      ready();
      acts.append(botSetButton("Cancel", () => botSidePage(null)), save);
      return [...(s ? [] : [botField("Name", n)]), botField("Address or command", w), keyField, acts,
        ...(s ? [botPart("", null, botListOf(botSetRow("Delete", { icon: botIcon("trash"), open: async () => { if (await botSure(`Delete "${s.name}"?`, "Every bot loses it.", "Delete") && await botDo({ type: "serverRemove", name: s.name })) botSidePage(null); } })))] : [])];
    } });
  }

  // ---- Files, History ------------------------------------------------------------------------------
  const botSize = (n) => n < 1024 ? n + " B" : n < 1048576 ? Math.round(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB";
  function botTabFiles(bot) {
    const files = botSideDetail?.files;
    if (!files) return [el("span", "bot-text-wait")];
    if (!files.length) return [botNote("What the bot makes for you shows here.")];
    return [botListOf(...files.map((f) => botSetRow(f.path.split("/").pop(), { icon: botIcon("file"), sub: [f.path.slice(bot.folder.length + 1).split("/").slice(0, -1).join("/"), botSize(f.size)].filter(Boolean).join(" · "), side: globalThis.__botAgo(f.at), open: () => globalThis.__botSearch.view(f.path, false, "") })))];
  }
  const botMany = (n) => n < 1000 ? String(n) : n < 1e6 ? (n / 1000).toFixed(n < 1e4 ? 1 : 0) + "k" : (n / 1e6).toFixed(1) + "M";
  function botTabPast(bot) {
    const use = botSideDetail?.usage, since = (days) => { const from = new Date(Date.now() - (days - 1) * 864e5).toLocaleDateString("en-CA"); const list = (use || []).filter((u) => u.day >= from); return [list.reduce((n, u) => n + u.turns, 0), list.reduce((n, u) => n + u.tokens, 0)]; };
    const line = (name, days) => { const [turns, tokens] = since(days); return botSetRow(name, { side: `${turns} ${turns === 1 ? "turn" : "turns"} · ${botMany(tokens)} tokens` }); };
    return [
      botPart("Use", null, use ? botListOf(line("Today", 1), line("7 days", 7), line("30 days", 30)) : el("span", "bot-text-wait")),
      botPart("Earlier conversations", null, bot.chats?.length ? botListOf(...bot.chats.map((c) => botSetRow(c.title || "Conversation", { sub: botAgentName(c.agent), side: globalThis.__botAgo(c.at), open: () => { botOpenBot(bot.chat + "-s" + botShort(c.sid)); if (botOnPhone()) botSideToggle(false); } }))) : botNote("\"Start fresh\" puts the conversation here.")),
      activeId !== bot.chat ? botSetButton("Back to the chat", () => { botOpenBot(bot.chat); if (botOnPhone()) botSideToggle(false); }) : null,
    ];
  }

  // ---- a bot is made or changed: its face, name, work and agent (docs/bots.md) -----------------
  // build.sh puts this into Studio's chat.js, inside its scope.
  const BOT_COLORS = [["#10b981", "Green"], ["#3b82f6", "Blue"], ["#22d3ee", "Cyan"], ["#a78bfa", "Violet"], ["#f472b6", "Pink"], ["#f87171", "Red"], ["#fb923c", "Orange"], ["#fbbf24", "Yellow"], ["#cbd5e1", "Gray"]];
  const botMarkNames = () => ["lizard", ...Object.keys(globalThis.__botMarks || {})];
  // What a new bot can start from. The text is its first message: from it the bot writes its own
  // job and makes its routines.
  const BOT_TEMPLATES = [
    ["Assistant", "calendar", "#10b981", "Keep my to-do list. I send you tasks as they come up. Every weekday at 9:00 tell me what is due today, and remind me at the times I name."],
    ["Researcher", "compass", "#3b82f6", "Research what I ask about. Read several sources, compare them, and answer with the conclusion first and links to what you read. Keep your notes in files, so I can open them later."],
    ["News", "news", "#fbbf24", "Every weekday at 9:00 send me the five news items that matter to me, one line each with a link. First ask me which topics to follow."],
    ["Watcher", "eye", "#a78bfa", "Watch web pages for me and write only when something changes: a price, a release, a new job post. First ask me which page to start with."],
    ["Coder", "code", "#22d3ee", "Look after my repository: fix the bugs I send you and open pull requests. Every weekday at 9:00 tell me about failed checks and new issues. First ask me which repository."],
    ["Reviewer", "shield", "#f87171", "Review the pull requests in my repository. For each new one tell me what it changes and what could break. First ask me which repository."],
    ["Writer", "pen", "#f472b6", "Write and edit my texts: posts, emails, docs. First ask me for three texts I like, and keep what you learn about my style in your memory."],
    ["Analyst", "chart", "#fb923c", "Every Monday at 9:00 read my numbers and tell me what changed since last week and why, with one chart. First ask me where the data is."],
  ];

  function botDialog(cls, title) {
    const box = el("dialog", "bot-dialog " + cls), head = el("div", "bot-dialog-head"), body = el("div", "bot-dialog-body");
    box.setAttribute("aria-label", title);
    head.append(el("h2", "", title), botIconButton("bot-dialog-x", "Close", botIcon("x"), () => box.close()));
    box.append(head, body);
    box.addEventListener("click", (e) => { if (e.target === box) box.close(); });
    box.addEventListener("close", () => box.remove());
    document.body.append(box);
    return { box, head, body };
  }
  // On a phone no field takes the focus by itself: it would bring the keyboard up. Nor does ✕, which
  // Safari would draw a ring around.
  function botShow(box, first) {
    box.tabIndex = -1;
    box.showModal();
    (document.body.classList.contains("lizard-desk") ? first : box).focus();
  }
  // A question with a yes, for what can't be taken back.
  function botSure(title, text, yes, danger = true) {
    return new Promise((done) => {
      const { box, body } = botDialog("bot-sure", title), acts = el("div", "bot-dialog-acts");
      let said = false;
      const go = botSetButton(yes, () => { said = true; box.close(); }, danger ? "danger" : "main");
      acts.append(botSetButton("Cancel", () => box.close()), go);
      body.append(el("p", "", text));
      box.append(acts);
      box.addEventListener("close", () => done(said));
      botShow(box, go);
    });
  }
  const botSays = (error) => globalThis.__botPhone.toast(error, "error");
  // Sends it; says why when it did not work. The host's answer, or null.
  async function botDo(frame) {
    const done = await botHub.send(frame);
    if (done.type === "botDone" && !done.ok) { botSays(done.error || "This did not work. Try again."); return null; }
    return done;
  }

  // The agents a bot can have, in the order of the chat's own menu, Pi with them.
  const botAgents = () => { const list = botMenuHarnesses(); return list.some((h) => h.id === "pi") ? list : [...list, { id: "pi", label: "Pi" }]; };
  const botAgentName = (id) => id === "pi" ? "Pi" : harnessLabel(id);
  const botModelsOf = (agent) => agent === "pi" || agent === "claude" ? botSideModels(agent) : modelsFor(agent);
  function botModelName(agent, model) {
    const m = botModelsOf(agent).find((m) => m.id === (model || defaultModelFor(agent)));
    return (m?.label || model || "Default").replace(/ \(recommended\)$/, "");
  }
  function botEffortsOf(agent, model) {
    if (agent === "gemini") return [];
    const chat = { harness: agent === "pi" ? "claude" : agent, model: model || defaultModelFor(agent) };
    return chat.harness === "claude" ? botEfforts(chat) : chat.harness === "codex" ? effortsFor(chat) : [];
  }

  // The three pills: agent, model, effort. at = { agent, model, effort }; told() after each change.
  function botAgentPicks(at, told = () => {}) {
    const row = el("div", "bot-picks"), who = botPick("Agent"), model = botPick("Model"), effort = botPick("Effort");
    const note = el("div", "bot-picks-note");
    const paint = () => {
      who.select.replaceChildren(...botAgents().map((h) => new Option(h.label, h.id)));
      who.select.value = at.agent;
      who.icon.innerHTML = HARNESS_ICON(at.agent, 14);
      who.say();
      const models = botModelsOf(at.agent), std = models.find((m) => m.id === defaultModelFor(at.agent));
      if (at.agent === "pi" && !models.some((m) => m.id === at.model)) at.model = models[0]?.id || null;
      model.select.replaceChildren(...models.map((m) => new Option(m.label, m.id)));
      model.select.value = at.model || std?.id || "";
      if (model.select.selectedIndex < 0 && at.model) { model.select.prepend(new Option(at.model, at.model)); model.select.selectedIndex = 0; }
      model.box.hidden = !model.select.options.length;
      model.say();
      const levels = botEffortsOf(at.agent, at.model);
      if (at.effort && !levels.some((e) => e.id === at.effort)) at.effort = null;
      effort.select.replaceChildren(new Option("Default effort", ""), ...levels.map((e) => new Option(e.label, e.id)));
      effort.select.value = at.effort || "";
      effort.box.hidden = !levels.length;
      effort.say();
      note.replaceChildren();
      if (at.agent === "pi" && !models.length) note.append("Pi runs on your own models. ", botSetButton("Add a model", () => { row.closest("dialog")?.close(); openSettings(); settingsTab = "models"; renderSettings(); }));
      told();
    };
    who.select.addEventListener("change", () => { Object.assign(at, { agent: who.select.value, model: null, effort: null }); paint(); });
    model.select.addEventListener("change", () => { at.model = model.select.value || null; paint(); });
    effort.select.addEventListener("change", () => { at.effort = effort.select.value || null; paint(); });
    row.append(who.box, model.box, effort.box);
    paint();
    const wrap = el("div");
    wrap.append(row, note);
    return wrap;
  }

  // A picture from the device, cut to a square the host takes with every change (24 KB at most).
  async function botPicture(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const side = Math.min(img.naturalWidth, img.naturalHeight) || 1, canvas = document.createElement("canvas");
      canvas.width = canvas.height = 128;
      canvas.getContext("2d").drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 128, 128);
      for (const q of [0.85, 0.6, 0.35]) {
        const data = canvas.toDataURL("image/jpeg", q);
        if (data.length < 20000) return data;
      }
    } catch (_) {} finally { URL.revokeObjectURL(url); }
    return null;
  }

  // The bot's face: the tile, and under it the colors, the marks and a picture of one's own.
  function botLookPick(look, told) {
    const box = el("div", "bot-look"), colors = el("div", "bot-look-colors"), marks = el("div", "bot-look-marks"), file = el("input");
    file.type = "file";
    file.accept = "image/*";
    file.hidden = true;
    const paint = () => {
      for (const b of colors.children) b.setAttribute("aria-pressed", String(b.dataset.v === look.color));
      for (const b of marks.querySelectorAll("[data-v]")) b.setAttribute("aria-pressed", String(!look.image && b.dataset.v === (look.shape || "lizard")));
      marks.style.color = look.color;
      upload.setAttribute("aria-pressed", String(!!look.image));
      told();
    };
    colors.setAttribute("role", "group");
    colors.setAttribute("aria-label", "Color");
    marks.setAttribute("role", "group");
    marks.setAttribute("aria-label", "Picture");
    for (const [v, name] of BOT_COLORS) {
      const b = botIconButton("bot-look-color", name, "", () => { look.color = v; paint(); });
      b.dataset.v = v;
      b.style.setProperty("--c", v);
      colors.append(b);
    }
    for (const v of botMarkNames()) {
      const b = botIconButton("bot-look-mark", v[0].toUpperCase() + v.slice(1), "", () => { look.shape = v; look.image = null; paint(); });
      b.dataset.v = v;
      b.append(globalThis.__botTile({ look: { shape: v } }));
      marks.append(b);
    }
    const upload = botIconButton("bot-look-mark bot-look-upload", "Your own picture", botIcon("upload"), () => file.click());
    file.addEventListener("change", async () => {
      const data = file.files[0] && await botPicture(file.files[0]);
      file.value = "";
      if (data) { look.image = data; paint(); } else botSays("This picture can't be read. Try a PNG or a JPEG.");
    });
    marks.append(upload, file);
    box.append(colors, marks);
    paint();
    return box;
  }

  // A bot as text that another person can paste: "Copy as template" in Details.
  const BOT_TEMPLATE_KIND = "lizard-crew-bot";
  function botTemplateOf(text) {
    try { const t = JSON.parse(text); return t?.kind === BOT_TEMPLATE_KIND && typeof t.name === "string" ? t : null; } catch (_) { return null; }
  }

  // The window: a new bot, or one that is there. `seed`: a template to begin with.
  function botEdit(bot = null) {
    const last = lastHarness === "claude" && botOnPi(lastBy.claude.model) ? "pi" : lastHarness || DEFAULT_HARNESS;
    const free = BOT_COLORS.map(([c]) => c).find((c) => !botHub.bots().some((b) => b.look?.color === c)) || BOT_COLORS[botHub.bots().length % BOT_COLORS.length][0];
    const look = { color: free, shape: "lizard", image: null, ...bot?.look };
    const at = bot ? { agent: bot.agent, model: bot.model, effort: bot.effort } : { agent: last, model: null, effort: null };
    let given = null; // a pasted template
    const { box, body } = botDialog("bot-edit", bot ? "Edit bot" : "New bot");
    const top = el("div", "bot-edit-top"), face = el("div", "bot-edit-face"), name = el("input", "bot-field bot-edit-name"), acts = el("div", "bot-dialog-acts");
    name.type = "text";
    name.maxLength = 40;
    name.placeholder = "Name";
    name.setAttribute("aria-label", "Name");
    name.autocomplete = "off";
    name.value = bot?.name || "";
    const paintFace = () => face.replaceChildren(globalThis.__botTile({ look }));
    let looks = botLookPick(look, paintFace);
    top.append(face, name);
    const save = botSetButton(bot ? "Save" : "Create", () => send(), "main");
    const ready = () => { save.disabled = !name.value.trim() || at.agent === "pi" && !at.model; };
    name.addEventListener("input", ready);

    const job = el("textarea", "bot-field bot-edit-job"), samples = el("div", "bot-samples");
    if (!bot) {
      job.rows = 5;
      job.placeholder = "What should it do? For example: every weekday at 9:00, read my GitHub issues and tell me which ones to answer first.";
      job.setAttribute("aria-label", "What it does");
      const take = (t) => {
        given = t.job != null ? t : null;
        Object.assign(look, { shape: "lizard", image: null }, t.look);
        const next = botLookPick(look, paintFace);
        looks.replaceWith(next);
        looks = next;
        name.value = t.name;
        job.value = given ? t.job : t.text;
        if (t.agent && botAgents().some((h) => h.id === t.agent) && t.agent !== at.agent && t.agent !== "pi") { Object.assign(at, { agent: t.agent, model: null, effort: null }); const p = botAgentPicks(at, ready); picks.replaceWith(p); picks = p; }
        ready();
      };
      for (const [n, shape, color, text] of BOT_TEMPLATES) {
        const b = el("button", "bot-sample");
        b.type = "button";
        b.append(globalThis.__botTile({ look: { shape, color } }), el("span", "", n));
        b.addEventListener("click", () => {
          for (const o of samples.children) o.setAttribute("aria-pressed", String(o === b));
          take({ name: botHub.bots().some((o) => o.name === n) ? n + " 2" : n, look: { shape, color }, text });
        });
        samples.append(b);
      }
      // A template someone copied: pasted into either field, it fills the window.
      const paste = (e) => {
        const t = botTemplateOf(e.clipboardData?.getData("text/plain"));
        if (t) { e.preventDefault(); take({ ...t, job: t.job || "" }); }
      };
      job.addEventListener("paste", paste);
      name.addEventListener("paste", paste);
      job.addEventListener("input", () => { if (given && !job.value.trim()) given = null; });
    }
    let picks = botAgentPicks(at, ready);
    const moved = el("div", "bot-picks-note");
    if (bot) box.addEventListener("change", () => { moved.textContent = at.agent !== bot.agent ? "It keeps its memory and starts a new conversation." : ""; });
    acts.append(botSetButton("Cancel", () => box.close()), save);
    body.append(top, looks, ...(bot ? [] : [el("h3", "", "Start from"), samples, job]), picks, moved);
    box.append(acts);
    ready();

    async function send() {
      if (save.disabled || box.inert) return;
      box.inert = true;
      const text = job.value.trim(), theirs = given;
      const done = await botDo({ type: "botSave", bot: { ...(bot ? { id: bot.id } : {}), name: name.value.trim(), look, ...at, ...(theirs ? { job: text } : {}) } });
      box.inert = false;
      if (!done) return;
      box.close();
      if (bot) return;
      const made = await botKnown(done.id);
      if (theirs) await botTakeTemplate(done.id, theirs);
      const chat = made && botOpenBot("bot-" + done.id);
      closeChatMenu();
      if (chat && text && !theirs) botSay(chat, text);
    }
    name.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); send(); } });
    job.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) { e.preventDefault(); send(); } });
    botShow(box, name);
  }
  // The bot in the host's next list: it comes right after the answer.
  function botKnown(id) {
    const find = () => botHub.bots().find((b) => b.id === id);
    if (find()) return Promise.resolve(find());
    return new Promise((done) => {
      const timer = setTimeout(() => { off(); done(null); }, 5000);
      const off = botHub.on("bots", () => { if (find()) { clearTimeout(timer); off(); done(find()); } });
    });
  }
  async function botTakeTemplate(id, t) {
    const have = new Set((botHub.info()?.skills || []).map((s) => s.name));
    for (const s of t.skills || []) {
      if (!have.has(s.name)) await botDo({ type: "skillSave", name: s.name, description: s.description || "", text: s.text || "" });
      await botDo({ type: "botSkill", botId: id, name: s.name, on: true });
    }
    for (const r of t.routines || []) await botDo({ type: "routineSave", botId: id, routine: { name: r.name, prompt: r.prompt, trigger: r.trigger, fresh: !!r.fresh, on: r.on !== false } });
  }
  async function botCopyTemplate(bot) {
    const [detail, ...skills] = await Promise.all([botDo({ type: "botDetail", botId: bot.id }), ...(bot.skills || []).map((name) => botDo({ type: "skillGet", name }))]);
    if (!detail) return;
    const t = { kind: BOT_TEMPLATE_KIND, name: bot.name, look: bot.look, agent: bot.agent, job: detail.job || "",
      routines: (bot.routines || []).map(({ name, prompt, trigger, fresh, on }) => ({ name, prompt, trigger, fresh, on })),
      skills: skills.filter(Boolean).map(({ name, description, text }) => ({ name, description, text })) };
    try {
      await navigator.clipboard.writeText(JSON.stringify(t, null, 2));
      globalThis.__botPhone.toast("Copied. Paste it in the New bot window. Memory stays here.");
    } catch (_) { botSays("The browser did not let the page copy."); }
  }

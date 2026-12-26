  // ---- Lizard Crew: the usage panel (Web/pwa/usage.inc.js) ------------------------------------
  // build.sh puts this into Studio's chat.js in place of its renderUsageMenu: the context and the
  // plan side by side, the sandbox's CPU and memory over the last minute, and its disk. The panel
  // is built once for what it has to show; after that only what moved is changed. Studio's was
  // built anew on every frame of a streamed reply, so its bars jumped instead of moving.
  const BOT_USE_SPAN = 60000; // the graph's width, ms
  const BOT_USE_TALL = 64;    // its height, px (phone.css)
  const BOT_USE_KEY = '<i class="bot-use-key"></i>';
  // The sandbox's readings, oldest first: { t, cpu, mem }. An older host sends no minute of its
  // own, so it grows here from one answer to the next.
  const botUse = { load: null, points: [], hover: null };

  const botUseTone = (pct) => (pct >= 90 ? "high" : pct >= 75 ? "near" : "");
  const botUsePct = (n) => Math.max(0, Math.min(100, Math.round(n)));
  // "162.5k", "1M", "258.4k", "10": tokens, with no zero after the point.
  const botUseTokens = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") + "k" : String(Math.round(n)));
  const botUseGB = (n, whole = 100) => (n / 2 ** 30).toFixed(n >= whole * 2 ** 30 ? 0 : 1);

  // "5-hour limit" → { name: "5 hours" }, "Weekly · all models" → { name: "Week" }; a limit of one
  // model, "Weekly · Fable", is called by the model: { name: "Fable", span: "week" }.
  function botUseLabel(label) {
    const [head, ...rest] = String(label).split(" · ");
    const span = head.replace(/^(\d+)-(hour|minute) limit$/, (_, n, unit) => n + " " + unit + (n === "1" ? "" : "s"))
      .replace(/^Weekly( limit)?$/, "Week").replace(/^Monthly limit$/, "Month");
    const model = rest.filter((r) => r !== "all models").join(" · ");
    return model ? { name: model, span: span.toLowerCase() } : { name: span };
  }
  // A time for a reset within twelve hours, else the day as people count days.
  function botUseReset(at) {
    const when = new Date(at * 1000), left = when - Date.now();
    if (!Number.isFinite(left)) return "";
    const midnight = (d) => new Date(d).setHours(0, 0, 0, 0);
    const days = Math.round((midnight(when) - midnight(Date.now())) / 86400000);
    if (days < 1 || left < 43200000) return "resets " + when.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    return days === 1 ? "resets tomorrow" : "resets in " + days + " days";
  }

  // What the panel says now: the cells on top and how many stand in a row, then the sandbox (null for a chat on this computer).
  function botUseView(chat) {
    const used = chat ? chat.ctxTokens || 0 : 0, limit = chat ? contextLimit(chat) : DEFAULT_CONTEXT_LIMIT;
    const known = limit && (!chat || botCtxKnown(chat));
    const cells = [{ label: "Context", pct: known ? botUsePct((used / limit) * 100) : null,
      note: known ? botUseTokens(used) + " of " + botUseTokens(limit) : "Awaiting usage" }];
    // The plan is the account's, and which account depends on the agent. A model of the user's own
    // has no account and no limits, and Grok and Gemini do not tell theirs.
    if (!chat || (!customModel(chat.model) && !botAcp(chat.harness))) {
      const codex = !!chat && chat.harness === "codex";
      // A window past its reset no longer means anything.
      const rows = codex ? codexUsage.rows : usageState.rows.filter((row) => !row.resetsAt || row.resetsAt * 1000 > Date.now());
      for (const row of rows) {
        const label = codex ? row.label : normalizeUsageLabel(row.label);
        const { name, span } = botUseLabel(label), resets = row.resetsAt ? botUseReset(row.resetsAt) : row.resets ? "resets " + row.resets : "";
        cells.push({ label: name, span, pct: botUsePct(row.pct), note: [span, resets].filter(Boolean).join(", "),
          title: label + (row.resetsAt ? ", resets " + new Date(row.resetsAt * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "") });
      }
      if (codex && codexUsage.error) cells.push({ label: "Plan", pct: null, note: codexUsage.error, wide: rows.length > 0 });
      else if (!rows.length) cells.push({ label: "Plan", pct: null, note: codex && !codexUsage.at ? "" : "Usage unavailable" });
    }
    // Three in a row, or two where a cell needs the room; an odd one out is the context's whole row.
    const count = cells.filter((c) => !c.wide).length, cols = count === 4 || cells.some((c) => c.span) ? 2 : Math.min(3, count);
    if (cols === 2 && count % 2) cells[0].wide = true;
    const cloud = globalThis.StudioCloudPanel;
    return { cells, cols, box: chat && chat.where === "cloud" && cloud?.sandboxLoad ? cloud.sandboxLoad() : null };
  }

  // Takes an answer's minute, or adds the answer to the ones before it.
  function botUseHear(load) {
    if (botUse.load === load) return;
    botUse.load = load;
    const now = Date.now(), past = load.history;
    if (past?.every > 0 && past.cpu?.length) {
      const last = past.cpu.length - 1;
      botUse.points = past.cpu.map((cpu, i) => ({ t: now - (last - i) * past.every, cpu, mem: past.mem[i] }));
    } else if (load.cpu != null && load.mem) botUse.points.push({ t: now, cpu: load.cpu, mem: load.mem.pct });
    botUse.points = botUse.points.filter((p) => now - p.t <= BOT_USE_SPAN + 500);
  }

  // One text, one style or one attribute, touched only when it is another.
  const botUseText = (node, text) => { if (node.botText !== text) node.textContent = node.botText = text; };
  const botUseAttr = (node, name, value) => { if (node.getAttribute(name) !== value) node.setAttribute(name, value); };
  function botUseBar(name) {
    const bar = el("div", "bot-use-bar");
    bar.setAttribute("role", "meter");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    if (name) bar.setAttribute("aria-label", name);
    bar.appendChild(el("i"));
    return bar;
  }
  function botUseFill(bar, pct) {
    const fill = bar.firstChild, width = (pct || 0) + "%";
    if (fill.style.width !== width) fill.style.width = width;
    botUseAttr(fill, "class", botUseTone(pct || 0));
    botUseAttr(bar, "aria-valuenow", String(pct || 0));
  }

  function botUseBuild(menu, view, shape) {
    const parts = { shape, cells: [] };
    const grid = el("div", "bot-use-cells");
    grid.style.setProperty("--n", view.cols);
    for (const { wide } of view.cells) {
      const cell = el("div", "bot-use-cell" + (wide ? " wide" : "")), head = el("div", "bot-use-head");
      const c = { cell, label: el("span"), val: el("b"), bar: botUseBar(), note: el("div", "bot-use-note") };
      head.append(c.label, c.val);
      cell.append(head, c.bar, c.note);
      grid.appendChild(cell);
      parts.cells.push(c);
    }
    menu.replaceChildren(grid);
    if (view.box?.note) {
      const line = el("div", "bot-use-head bot-use-part");
      parts.note = el("span", "bot-use-dim");
      line.append(el("span", "", "Cloud sandbox"), parts.note);
      menu.appendChild(line);
    } else if (view.box) {
      const part = el("div", "bot-use-part bot-use-live"), keys = el("div", "bot-use-head");
      const key = (cls, label) => {
        const k = el("span", "bot-use-name " + cls), val = el("b"), dim = el("span", "bot-use-dim");
        k.innerHTML = BOT_USE_KEY;
        k.append(el("span", "", label), val, dim);
        keys.appendChild(k);
        return { val, dim };
      };
      parts.cpu = key("cpu", "CPU");
      parts.mem = key("mem", "Memory");
      const plot = parts.plot = el("div", "bot-use-plot");
      plot.setAttribute("role", "img");
      plot.innerHTML = `<svg viewBox="0 0 100 ${BOT_USE_TALL}" preserveAspectRatio="none" aria-hidden="true">`
        + `<path class="grid" d="M0 .5H100M0 ${BOT_USE_TALL / 2}H100M0 ${BOT_USE_TALL - 0.5}H100"/><path class="area"/><path class="mem"/><path class="cpu"/></svg>`
        + '<i class="bot-use-hair"></i><i class="bot-use-dot mem"></i><i class="bot-use-dot cpu"></i>';
      const point = (e) => { const r = plot.getBoundingClientRect(); botUse.hover = r.width ? (e.clientX - r.left) / r.width : null; renderUsageMenu(); };
      const leave = () => { if (botUse.hover != null) { botUse.hover = null; renderUsageMenu(); } };
      plot.addEventListener("pointermove", point);
      plot.addEventListener("pointerdown", point);
      for (const on of ["pointerleave", "pointercancel"]) plot.addEventListener(on, leave);
      const axis = el("div", "bot-use-head bot-use-note");
      parts.when = el("span");
      axis.append(el("span", "", "1 min ago"), parts.when);
      part.append(keys, plot, axis);
      const disk = el("div", "bot-use-part bot-use-disk");
      parts.disk = { row: disk, dim: el("span", "bot-use-dim"), bar: botUseBar("Disk"), val: el("b") };
      disk.append(el("span", "", "Disk"), parts.disk.dim, parts.disk.bar, parts.disk.val);
      menu.append(part, disk);
    }
    menu.botUse = parts;
    return parts;
  }

  function botUseDraw(parts, load) {
    const [hair, memDot, cpuDot] = parts.plot.querySelectorAll("i");
    const points = botUse.points, last = points[points.length - 1];
    const y = (pct) => +(BOT_USE_TALL - 1 - (pct / 100) * (BOT_USE_TALL - 2)).toFixed(1);
    const x = (p) => +Math.max(0, 100 - ((last.t - p.t) / BOT_USE_SPAN) * 100).toFixed(2);
    // The point under the pointer, or the latest one.
    let at = last;
    if (last && botUse.hover != null) at = points.reduce((a, b) => (Math.abs(x(b) - botUse.hover * 100) < Math.abs(x(a) - botUse.hover * 100) ? b : a));
    const path = (key) => points.map((p, i) => (i ? "L" : "M") + x(p) + " " + y(p[key])).join("");
    const cpu = last ? path("cpu") : "";
    const draw = (cls, d) => botUseAttr(parts.plot.querySelector("path." + cls), "d", d);
    draw("cpu", cpu);
    draw("mem", last ? path("mem") : "");
    draw("area", last ? cpu + `L100 ${BOT_USE_TALL}L${x(points[0])} ${BOT_USE_TALL}Z` : "");
    for (const [dot, key] of [[memDot, "mem"], [cpuDot, "cpu"]]) {
      dot.hidden = !last;
      if (last) { dot.style.left = x(at) + "%"; dot.style.top = y(at[key]) + "px"; }
    }
    hair.hidden = !last || botUse.hover == null;
    if (!hair.hidden) hair.style.left = x(at) + "%";
    const say = (key, pct, dim) => {
      botUseText(key.val, pct == null ? "" : pct + "%");
      botUseAttr(key.val, "class", pct == null ? "" : botUseTone(pct));
      botUseText(key.dim, dim);
    };
    const now = !last || at === last;
    const mem = !load?.mem ? null : now ? load.mem.pct : at.mem;
    say(parts.cpu, !load ? null : now ? load.cpu : at.cpu, load?.cores ? load.cores + " vCPU" : "");
    say(parts.mem, mem, mem == null ? "" : botUseGB(now ? load.mem.used : (at.mem / 100) * load.mem.total, 10) + " GB");
    botUseText(parts.when, now ? "now" : Math.round((last.t - at.t) / 1000) + " s ago");
    if (last) {
      const range = (key) => { const all = points.map((p) => p[key]); return Math.min(...all) + " to " + Math.max(...all) + "%"; };
      botUseAttr(parts.plot, "aria-label", `The last minute: CPU ${range("cpu")}, now ${last.cpu}%. Memory ${range("mem")}, now ${last.mem}%.`);
    }
  }

  function renderUsageMenu() {
    const menu = els.usageMenu, view = botUseView(chats.get(activeId));
    const shape = view.cols + view.cells.map((c) => (c.wide ? "w" : "c")).join("") + (view.box ? (view.box.note ? " note" : " load") : "");
    const parts = menu.botUse?.shape === shape && menu.childElementCount ? menu.botUse : botUseBuild(menu, view, shape);
    view.cells.forEach((cell, i) => {
      const c = parts.cells[i];
      botUseText(c.label, cell.label);
      botUseText(c.val, cell.pct == null ? "" : cell.pct + "%");
      botUseText(c.note, cell.note);
      botUseAttr(c.cell, "title", cell.title || "");
      botUseAttr(c.bar, "aria-label", cell.label);
      botUseFill(c.bar, cell.pct);
    });
    if (parts.note) botUseText(parts.note, view.box.note);
    if (!parts.plot) return;
    const load = view.box.load || null;
    if (load) botUseHear(load);
    botUseDraw(parts, load);
    const disk = load?.disk;
    botUseText(parts.disk.dim, disk ? botUseGB(disk.used) + " of " + botUseGB(disk.total) + " GB" : "");
    botUseText(parts.disk.val, disk ? disk.pct + "%" : "");
    botUseAttr(parts.disk.row, "title", disk ? disk.path : "");
    botUseFill(parts.disk.bar, disk ? disk.pct : 0);
  }


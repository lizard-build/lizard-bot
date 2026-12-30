  // ---- groups: a few bots and the user in one conversation (docs/bots.md) ------------------------
  // build.sh puts this into Studio's chat.js, inside its scope. A group is a page over the chat; what
  // each bot thinks and does for it runs in chats of its own, which no list shows.
  let botRoom = null, botRoomId = null, botRoomLog = null, botRoomDrafts = {};
  const botRoomOf = (id) => botHub.rooms().find((r) => r.id === id);

  function botRoomMount() {
    const { page, head } = botPageMake("room", "Group");
    const name = head.querySelector("h1"), who = el("div", "bot-room-who"), list = el("div", "bot-room-list"), foot = el("form", "bot-room-foot"), busy = el("div", "bot-room-busy"), box = el("div", "bot-room-box"), field = el("textarea", "bot-room-field"), names = el("div", "bot-room-names");
    name.before(who);
    head.append(botIconButton("desk-side-btn", "Edit group", botIcon("edit"), () => botRoomEdit(botRoomOf(botRoomId))));
    field.rows = 1;
    field.setAttribute("aria-label", "Message");
    names.hidden = true;
    const send = el("button", "bot-room-send");
    send.type = "submit";
    send.setAttribute("aria-label", "Send");
    send.addEventListener("mousedown", (e) => e.preventDefault()); // the field keeps the focus, a phone its keyboard
    send.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5.500 11.500 12 5l6.500 6.500"/></svg>';
    box.append(field, send);
    foot.append(names, busy, box);
    page.append(list, foot);
    botRoom = { page, name, who, list, busy, field, names, send };
    const grow = () => { field.style.height = "auto"; field.style.height = Math.min(field.scrollHeight, 200) + "px"; send.disabled = !field.value.trim(); };
    field.addEventListener("input", () => { grow(); botRoomNames(); botRoomDrafts[botRoomId] = field.value; });
    field.addEventListener("blur", () => setTimeout(() => { names.hidden = true; }, 150));
    field.addEventListener("keydown", (e) => {
      if (!names.hidden && ["Enter", "Tab"].includes(e.key) && !e.isComposing) { e.preventDefault(); names.firstChild?.click(); return; }
      if (!names.hidden && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); names.hidden = true; return; }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && document.body.classList.contains("lizard-desk")) { e.preventDefault(); foot.requestSubmit(); }
    });
    foot.addEventListener("submit", async (e) => {
      e.preventDefault();
      const text = field.value.trim(), id = botRoomId;
      if (!text) return;
      field.value = "";
      delete botRoomDrafts[id];
      grow();
      if (!await botDo({ type: "roomSend", roomId: id, text }) && botRoomId === id && !field.value) { field.value = text; grow(); }
    });
    botRoom.grow = grow;
    botHub.on("roomMessage", ({ roomId, message }) => {
      if (roomId !== botRoomId || !botRoomLog || botRoomLog.some((m) => m.id === message.id)) return;
      botRoomLog.push(message);
      botRoomAdd(message);
      botRoomRead();
    });
    botHub.on("bots", () => {
      if (!botRoomId) return;
      botRoomPaint();
      if (!botRoomLog && botRoomShown()) botRoomLoad();
    });
    document.addEventListener("visibilitychange", botRoomRead);
  }
  const botRoomShown = () => document.body.dataset.page === "room" && botSection() === "bots";
  function botRoomRead() {
    if (botRoomShown() && !globalThis.__botHidden() && botRoomOf(botRoomId)?.unread) botHub.send({ type: "roomSeen", roomId: botRoomId });
  }

  function botRoomOpen(id) {
    if (!botRoomOf(id)) return false;
    if (botSection() !== "bots") globalThis.__botSetSection("bots");
    botKeepLast("bots", "room-" + id);
    botPage("room");
    if (botRoomId !== id) {
      botRoomId = id;
      botRoomLog = null;
      botRoom.list.replaceChildren();
      botRoom.field.value = botRoomDrafts[id] || "";
    }
    botRoomPaint();
    botRoom.grow();
    botRosterDots();
    botRoomLoad();
    if (document.body.classList.contains("lizard-desk")) botRoom.field.focus();
    return true;
  }
  // The messages, from the host. Without a connection they come with its next word on the bots.
  let botRoomLoading = false;
  async function botRoomLoad() {
    const id = botRoomId;
    if (botRoomLoading || !botHub.live()) return;
    botRoomLoading = true;
    const log = await botHub.send({ type: "roomLog", roomId: id });
    botRoomLoading = false;
    if (botRoomId !== id) return botRoomLoad();
    if (log.type !== "roomLog") return;
    botRoomLog = log.messages || [];
    botRoom.list.replaceChildren();
    for (const m of botRoomLog) botRoomAdd(m, false);
    botRoom.list.scrollTop = botRoom.list.scrollHeight;
    botRoomPaint();
  }
  function botRoomPaint() {
    const room = botRoomOf(botRoomId), bots = new Map(botHub.bots().map((b) => [b.id, b]));
    if (!room) { if (botHub.live()) { botRoomId = null; if (botRoomShown()) botOpenLastBot(null); } return; }
    const members = room.bots.map((id) => bots.get(id)).filter(Boolean);
    botRoom.name.textContent = room.name;
    botRoom.who.replaceChildren(...members.slice(0, 4).map((b) => { const t = globalThis.__botTile(b); t.title = b.name; return t; }));
    botRoom.field.placeholder = members.length ? `Message, or @${members[0].name}` : "Message";
    const busy = room.busy.map((id) => bots.get(id)?.name).filter(Boolean);
    botRoom.busy.replaceChildren();
    botRoom.busy.hidden = !busy.length;
    if (busy.length) {
      const stop = el("button", "", "Stop");
      stop.type = "button";
      stop.addEventListener("click", () => botDo({ type: "roomStop", roomId: room.id }));
      botRoom.busy.append(el("i"), el("span", "", (busy.length > 2 ? busy.length + " bots are" : busy.join(" and ") + (busy.length > 1 ? " are" : " is")) + " working"), stop);
    }
    botRoomRead();
  }
  function botRoomAdd(m, follow = true) {
    const { list } = botRoom, end = list.scrollHeight - list.scrollTop - list.clientHeight < 80, mine = m.from === "you";
    const bot = botHub.bots().find((b) => b.id === m.from), before = list.lastElementChild, row = el("div", "bot-said" + (mine ? " mine" : "") + (m.failed ? " failed" : ""));
    row.dataset.from = m.from;
    const text = el("div", mine ? "bubble" : "bot-said-text");
    text.append(R.markdown(m.text));
    if (mine) row.append(text);
    else {
      const main = el("div", "bot-said-main");
      // The same bot again: its name stands once.
      if (before?.dataset.from === m.from) row.classList.add("more");
      else {
        const top = el("div", "bot-said-top");
        top.append(el("b", "", bot?.name || "A bot that is gone"), el("span", "", botWhenWas(m.at)));
        row.append(globalThis.__botTile(bot));
        main.append(top);
      }
      main.append(text);
      row.append(main);
    }
    list.append(row);
    if (follow && (end || mine)) list.scrollTop = list.scrollHeight;
  }
  // "@" and the letters after it: the bots it can be.
  function botRoomNames() {
    const { field, names } = botRoom, m = /(^|\s)@([^\s@]*)$/.exec(field.value.slice(0, field.selectionStart)), room = botRoomOf(botRoomId);
    const found = m && room ? [...room.bots.map((id) => botHub.bots().find((b) => b.id === id)).filter(Boolean), { name: "everyone" }].filter((b) => b.name.toLowerCase().startsWith(m[2].toLowerCase())) : [];
    names.hidden = !found.length;
    names.replaceChildren(...found.map((b) => {
      const row = el("button", "");
      row.type = "button";
      row.append(b.id ? globalThis.__botTile(b) : el("span", "bot-tile bot-tile-all"), el("span", "", b.name));
      row.addEventListener("pointerdown", (e) => e.preventDefault());
      row.addEventListener("click", () => {
        const at = field.selectionStart, start = at - m[2].length;
        field.setRangeText(b.name + " ", start, at, "end");
        names.hidden = true;
        field.focus();
        botRoom.grow();
      });
      return row;
    }));
  }

  function botRoomEdit(room = null) {
    const { box, body } = botDialog("bot-room-edit", room ? "Edit group" : "New group"), name = el("input", "bot-field"), rows = el("div", "bot-rows"), acts = el("div", "bot-dialog-acts"), picked = new Set(room?.bots || []);
    name.type = "text";
    name.maxLength = 60;
    name.placeholder = "Name";
    name.setAttribute("aria-label", "Name");
    name.value = room?.name || "";
    const ready = () => {
      save.disabled = picked.size < 2 || picked.size > 6;
      for (const r of rows.children) { const on = picked.has(r.dataset.bot); r.setAttribute("aria-pressed", String(on)); r.disabled = !on && picked.size >= 6; }
    };
    for (const b of botHub.bots()) {
      const row = el("button", "bot-pick-row");
      row.type = "button";
      row.dataset.bot = b.id;
      row.append(globalThis.__botTile(b), el("span", "", b.name), el("i"));
      row.lastChild.innerHTML = ICON("check", 13);
      row.addEventListener("click", () => { if (!picked.delete(b.id)) picked.add(b.id); ready(); });
      rows.append(row);
    }
    const save = botSetButton(room ? "Save" : "Create", async () => {
      save.disabled = true;
      const bots = botHub.bots().filter((b) => picked.has(b.id));
      const done = await botDo({ type: "roomSave", room: { ...(room ? { id: room.id } : {}), name: name.value.trim() || bots.map((b) => b.name).join(", ").slice(0, 60), bots: bots.map((b) => b.id) } });
      if (!done) return ready();
      box.close();
      if (room) return;
      for (let i = 0; i < 50 && !botRoomOf(done.id); i++) await new Promise((r) => setTimeout(r, 100));
      botRoomOpen(done.id);
      closeChatMenu();
    }, "main");
    if (room) acts.append(botSetButton("Delete", async () => {
      box.close();
      if (await botSure(`Delete ${room.name}?`, "Its messages go. The bots stay.", "Delete")) await botDo({ type: "roomRemove", roomId: room.id });
    }, "danger"));
    acts.append(botSetButton("Cancel", () => box.close()), save);
    body.append(name, el("h3", "", "Two to six bots"), rows);
    box.append(acts);
    ready();
    botShow(box, name);
  }

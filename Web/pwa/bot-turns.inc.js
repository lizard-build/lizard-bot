  // ---- turns nobody typed (docs/bots.md) -------------------------------------------------------
  // build.sh puts this into Studio's chat.js, inside its scope. A routine's run and a message from
  // another bot are prompts in the bot's chat: one gray line each, which opens on a click. A reply
  // that only says there is nothing to tell is a gray line too.
  const BOT_ICONS = {
    clock: '<circle cx="12" cy="12" r="9.2"/><path d="M12 6.6V12l3.6 2"/>',
    chat: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
    pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
    unpin: '<path d="M12 17v5"/><path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89"/><path d="m2 2 20 20"/><path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"/>',
    bell: '<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>',
    mute: '<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M17 17H4a1 1 0 0 1-.74-1.673C4.59 13.956 6 12.499 6 8a6 6 0 0 1 .258-1.742"/><path d="m2 2 20 20"/><path d="M8.668 3.01A6 6 0 0 1 18 8c0 2.687.77 4.653 1.707 6.05"/>',
    hide: '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/>',
    show: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
    fresh: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    group: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    edit: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
    play: '<path d="M7 4.2v15.6a.6.6 0 0 0 .9.5l12.4-7.8a.6.6 0 0 0 0-1L7.900 3.700a.6.6 0 0 0-.9.5z"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5"/>',
    more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    back: '<path d="m15 5-7 7 7 7"/>',
    next: '<path d="m9 5 7 7-7 7"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/>',
    file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
    side: '<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M14.5 4.5v15"/>',
    screen: '<rect width="20" height="14" x="2" y="3.5" rx="2"/><path d="M8 21h8M12 17.500v3.500"/>',
    hook: '<path d="M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2"/><path d="m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06"/><path d="m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8"/>',
  };
  const botIcon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${BOT_ICONS[name]}</svg>`;

  // { kind, info, body, rest } of a prompt that begins with a block, or null.
  function botBlock(text) {
    const m = /^\s*<(routine|from-bot|group)>(\{[^\n]*\})[ \t]*\n([\s\S]*?)\n?<\/\1>\s*/.exec(text || "");
    if (!m) return null;
    let info = null;
    try { info = JSON.parse(m[2]); } catch (_) { return null; }
    return { kind: m[1], info, body: m[3].trim(), rest: botNoNote(text.slice(m[0].length)) };
  }
  // What the host adds for the bot before the user's words.
  const botNoNote = (text) => String(text || "").replace(/^\s*<bot-note>[\s\S]*?<\/bot-note>\s*/, "");

  // userBubble's hook (build.sh): the row of such a turn, or null for the user's own words. It keeps
  // the class and the number of a user's turn: the panel counts them.
  function botTurnRow(chat, text, opts) {
    const block = botIsBot((chat.historyOwner || chat).id) && botBlock(text);
    if (!block) return null;
    const { kind, info, body } = block, row = el("div", "msg msg-user bot-turn"), line = el("button", "bot-turn-line"), from = kind === "from-bot" && botHub.bots().find((b) => b.id === info.id);
    line.type = "button";
    line.setAttribute("aria-expanded", "false");
    const icon = el("span", "bot-turn-icon");
    if (from) icon.append(globalThis.__botTile(from)); else icon.innerHTML = botIcon(kind === "routine" ? "clock" : kind === "group" ? "group" : "chat");
    line.append(icon, el("span", "bot-turn-name", info.name || (kind === "routine" ? "Routine" : "Bot")));
    if (kind === "from-bot") line.append(el("span", "bot-turn-text", body.replace(/\s+/g, " ")));
    if (info.at) line.append(el("span", "bot-turn-at", botWhenWas(info.at)));
    const full = el("div", "bot-turn-body");
    full.hidden = true;
    line.addEventListener("click", () => {
      full.hidden = !full.hidden;
      line.setAttribute("aria-expanded", String(!full.hidden));
      if (!full.childNodes.length) full.append(R.markdown(body));
    });
    row.append(line, full);
    if (opts?.real && (!chat.historyPage || opts.turnIndex)) row.dataset.turnIndex = String(opts.turnIndex || ++chat.turnIndexCounter);
    if (opts?.real && chat.harness === "codex") row.dataset.messageId = opts.messageId || "";
    append(chat, row);
    return row;
  }

  // A reply of NO_REPLY alone: "Nothing new". The word at the end of a real reply goes.
  const botMarkdown = R.markdown;
  R.markdown = (text, ...more) => {
    if (typeof text !== "string" || !/NO_/.test(text)) return botMarkdown(text, ...more);
    const word = text.trim().replace(/^[^A-Za-z_]+|[^A-Za-z_]+$/g, "");
    if (word === "NO_REPLY") {
      const node = botMarkdown("Nothing new", ...more);
      node.classList?.add("bot-quiet");
      return node;
    }
    // Its first letters, while it is still being written.
    if (word.length > 2 && "NO_REPLY".startsWith(word)) return botMarkdown("", ...more);
    return botMarkdown(text.replace(/\n\s*NO_REPLY[.\s]*$/, ""), ...more);
  };

  // ---- times ----------------------------------------------------------------------------------
  const botClock = (at) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const botDay = (at) => {
    const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(), n = Math.round((day(new Date(at)) - day(new Date())) / 864e5);
    return n === 0 ? "Today" : n === 1 ? "Tomorrow" : n === -1 ? "Yesterday" : new Date(at).toLocaleDateString("en-US", { weekday: n > 0 && n < 7 ? "short" : undefined, month: "short", day: "numeric" });
  };
  const botWhenWas = (at) => (botDay(at) === "Today" ? "" : botDay(at) + ", ") + botClock(at);

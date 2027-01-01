  // ---- Lizard Crew: what an agent asks, what it does and what goes wrong, in plain words ------
  // (Web/pwa/asks.inc.js, styled by asks.css). build.sh puts this into Studio's chat.js, inside its
  // scope. Studio draws the terminal's own dialogs: numbered answers with a caret, tool input as
  // JSON, the API's error as it came. Its logic stays (keys, answers, restores); this dresses the
  // finished nodes, so every agent's asks look the same.

  // Runs fn when a card leaves the chat, whichever way: answered here or in another app, or its turn ended.
  function botWhenGone(card, fn) {
    const was = card.remove;
    card.remove = function () { was.call(card); fn(); };
  }

  // The tool an ask is about has not run yet: its line in the chat ("Ran a command") waits for the
  // answer, and so does the record of a question, which would show the question twice.
  function botAskPending(chat, id) {
    // History is drawn in a chat of its own, then moved over (receiveHistoryPage).
    const owner = chat.historyOwner || (String(chat.id).startsWith("history-") && chats.get(chat.id.slice(8))) || chat;
    return !!id && [...owner.permCards.values()].some((entry) => entry.botTool === id);
  }
  function botToolWaits(card, on) {
    card.classList.toggle("bot-waits", on);
    const group = card.closest(".tool-group")?.botGroup;
    if (group) updateToolGroupSummary(group);
    botRowWaits(card);
  }
  // A reply with nothing else in it yet leaves no gap.
  function botRowWaits(node) {
    const row = node.closest(".msg-assistant");
    if (row) row.classList.toggle("bot-waits", [...node.closest(".assistant-body").children].every((n) => n.classList.contains("bot-waits")));
  }
  // updateToolGroupSummary: the calls to name.
  function botRan(group) {
    group.el.botGroup = group;
    const cards = [...group.listEl.children], ran = cards.filter((card) => !card.classList.contains("bot-waits") && !card.classList.contains("bot-refused"));
    group.el.classList.toggle("bot-waits", cards.length > 0 && cards.every((card) => card.classList.contains("bot-waits")));
    return ran.length === cards.length ? group.names : ran.map((card) => card.dataset.tool);
  }

  // A tool that got a no (from the user, or an edit while they wait for a plan) did not run: "Not
  // allowed to make an edit", not "Made an edit", and its row holds no message written for the
  // agent. The history knows it by that message.
  const BOT_REFUSED = /^\s*(?:The user (?:doesn['’]t want to (?:proceed with|take)|denied) this|User rejected tool use|Command declined\.|Plan mode: no file changes)/;
  const BOT_WANTED = { Bash: "run a command", Edit: "make an edit", NotebookEdit: "make an edit", Write: "write a file", Read: "read a file", WebFetch: "open a page", WebSearch: "search the web", Task: "start an agent", Agent: "start an agent" };
  function botResult(chat, entry, text, isError) {
    if (!isError || !entry.card || entry.name === "ExitPlanMode" || !BOT_REFUSED.test(text)) return;
    entry.card.classList.add("bot-refused");
    entry.resultEl.classList.add("hidden");
    const group = entry.card.closest(".tool-group");
    group?.classList.remove("err");
    if (group?.botGroup) updateToolGroupSummary(group.botGroup);
  }
  // updateToolGroupSummary: the line, with what was refused.
  function botSummary(group, said) {
    const no = [...group.listEl.children].filter((card) => card.classList.contains("bot-refused"));
    if (!no.length) return said;
    const what = no.length > 1 ? `use ${no.length} tools` : BOT_WANTED[no[0].dataset.tool] || "use a tool";
    return (said ? said + ", not" : "Not") + " allowed to " + what;
  }

  // Common to every ask that comes in.
  function botAskCard(chat, msg, entry) {
    entry.card.classList.add("bot-ask");
    entry.botTool = msg.toolUseId;
    // The Changes and Tasks panels lie over the chat, where the ask is.
    if (chat.diffDrawerOpen || chat.tasksDrawerOpen) {
      if (chat.id === activeId) { if (chat.diffDrawerOpen) closeDiffDrawer(); if (chat.tasksDrawerOpen) closeTasksDrawer(); }
      chat.diffDrawerOpen = chat.tasksDrawerOpen = false;
    }
    // By the page, not by chat.toolCards: after a reload the history has let go of its cards.
    const tool = msg.toolUseId && [...chat.messagesEl.querySelectorAll("[data-call]")].reverse().find((n) => n.dataset.call === msg.toolUseId);
    if (tool) botToolWaits(tool, true);
    // A turn that ends takes its cards off before it forgets their asks (clearPermCards).
    botWhenGone(entry.card, () => queueMicrotask(() => {
      for (const card of chat.messagesEl.querySelectorAll(".bot-waits:is(.tool-card, .ask-block)"))
        if (!botAskPending(chat, card.dataset.call)) botToolWaits(card, false);
    }));
    // The pointer passing over an answer does not choose it: Enter gives the one that is lit.
    const list = (e) => e.target.closest?.(".perm-opts");
    entry.card.addEventListener("mouseenter", (e) => { if (e.target !== entry.card && list(e)) e.stopPropagation(); }, true);
    entry.card.addEventListener("focusin", (e) => {
      const i = entry.rows.indexOf(e.target);
      if (i >= 0) { entry.selected = i; paintPerm(entry); }
    });
    entry.card.addEventListener("keydown", (e) => {
      if ((e.key !== "ArrowLeft" && e.key !== "ArrowRight") || e.target.closest("input, textarea, select") || !entry.rows.length) return;
      e.preventDefault();
      entry.selected = (entry.selected + (e.key === "ArrowRight" ? 1 : entry.rows.length - 1)) % entry.rows.length;
      paintPerm(entry);
    });
  }

  // ---- a plan, or a form of a server ------------------------------------------------------------
  // Nothing asks whether a tool may run: the host says yes (host/src/warm.rs). One that has not
  // updated yet still does, and gets the same buttons.
  function botDressPerm(chat, msg, entry) {
    const { card, opts, rows } = entry;
    botAskCard(chat, msg, entry);
    card.querySelector(".perm-question")?.remove();
    if (msg.toolName === "ExitPlanMode") {
      // The plan names itself (harness.inc.js botPlan): its heading is the card's.
      const name = card.querySelector(".bot-plan > .md > :is(h1, h2, h3):first-child");
      card.querySelector(".perm-title").lastElementChild.textContent = name?.textContent.trim() || "Plan";
      name?.remove();
    }
    rows.forEach((row, i) => {
      row.querySelector(".perm-caret")?.remove();
      row.querySelector(".perm-num")?.remove();
      row.classList.add("bot-btn");
      row.classList.toggle("main", i === 0 && opts[i].allow);
      row.classList.toggle("quiet", !opts[i].allow);
      if (!entry.elicitation && !opts[i].allow) row.title = "Stops here, so you can write what to do";
    });
  }

  // ---- which one? -----------------------------------------------------------------------------
  // Studio answers on the first click and hides the free answer behind "Other…". Here an answer is
  // chosen, then sent, and the field is always there. Runs for each question of the ask.
  function botDressQuestion(chat, msg, entry, at) {
    const { card } = entry, { q, multi, textOnly, options, otherWrap, otherInput } = at;
    if (!card.classList.contains("bot-ask")) botAskCard(chat, msg, entry);
    card.classList.add("bot-ask-q");
    const name = card.querySelector(".perm-title > span:nth-child(2)");
    name.dataset.asks ||= name.textContent;
    name.textContent = q.header || name.dataset.asks;
    card.querySelector(".ask-tag")?.remove();
    // For the board (sections.inc.js): the answers of a question that takes one of them.
    entry.botPicks = multi ? [] : options.map((o) => ({ label: o.label, says: o.description || "", pick: () => at.record(q, o.label) }));
    entry.hintText = card.querySelector(":scope > .ask-hint").textContent = "";
    otherWrap.classList.add("bot-other");
    otherWrap.classList.remove("hidden");
    otherInput.placeholder = textOnly ? "Your answer" : multi ? "Add your own" : "Something else";
    otherInput.setAttribute("aria-label", otherInput.placeholder);
    const other = options.length; // the hidden "Other…" row, which the arrow keys reach
    entry.rows.forEach((row, i) => {
      row.querySelector(".perm-caret")?.remove();
      row.querySelector(".perm-num")?.remove();
      row.querySelector(".ask-check")?.remove();
      if (i === other) { row.classList.add("bot-other-row"); row.tabIndex = -1; return; }
      const mark = el("span", "bot-pick" + (multi ? " many" : ""));
      if (multi) mark.innerHTML = ICON("check", 11);
      row.prepend(mark);
      const label = row.querySelector(".ask-opt-title"), best = /\s*\((recommended)\)\s*$/i.exec(label.textContent);
      if (best) { label.textContent = label.textContent.slice(0, best.index); label.appendChild(el("span", "bot-best", "Recommended")); }
    });
    const bar = el("div", "bot-ask-bar"), go = el("button", "bot-btn main", at.last ? "Send" : "Next"), no = el("button", "bot-btn quiet", "Dismiss");
    go.type = no.type = "button";
    no.title = "Stops here, so you can write your own message";
    const ready = () => {
      const own = !!otherInput.value.trim();
      go.disabled = multi ? !own && !at.chosen.size : (textOnly || entry.selected >= other) && !own;
    };
    const list = card.querySelector(".perm-opts");
    list?.addEventListener("click", (e) => {
      const i = entry.rows.indexOf(e.target.closest(".perm-opt"));
      if (i < 0 || entry.sending) return;
      entry.selected = i;
      paintPerm(entry);
      if (multi) setTimeout(ready, 0); else if (i < other) { e.stopPropagation(); ready(); }
    }, true);
    const own = () => { if (!textOnly) { entry.selected = other; paintPerm(entry); } ready(); };
    otherInput.addEventListener("focus", own);
    otherInput.addEventListener("input", own);
    // Escape empties the field and goes back to the answers.
    otherInput.addEventListener("keydown", (e) => { if (e.key === "Escape" && !textOnly) setTimeout(() => { otherWrap.classList.remove("hidden"); entry.selected = 0; paintPerm(entry); ready(); }, 0); });
    go.addEventListener("click", () => {
      if (multi) return at.confirmMulti();
      if (!textOnly && entry.selected < other) return at.record(q, options[entry.selected].label);
      const text = otherInput.value.trim();
      if (text) at.record(q, text);
    });
    no.addEventListener("click", at.dismiss);
    for (const b of [go, no]) b.addEventListener("keydown", (e) => { if (e.key !== "Escape") e.stopPropagation(); });
    bar.append(go, no);
    card.querySelector(":scope > .bot-ask-bar")?.remove();
    card.querySelector(":scope > .ask-body").after(bar);
    card.addEventListener("keyup", ready);
    ready();
  }

  // ---- what the agent did ---------------------------------------------------------------------
  const botServer = (id) => id.replace(/^claude_ai_/, "").replace(/[_-]+/g, " ").trim();
  // "browser_open_page" of the server "browser": "open page".
  const botVerb = (server, tool) => (tool.toLowerCase().startsWith(server.toLowerCase() + "_") ? tool.slice(server.length + 1) : tool).replace(/[_-]+/g, " ").trim();
  function botToolLabel(name) {
    const m = /^mcp__(.+?)__(.+)$/.exec(name || "");
    return m ? botServer(m[1]) + " · " + botVerb(m[1], m[2]) : name;
  }
  const botTodos = (input) => Array.isArray(input?.todos) ? input.todos.filter((t) => t && t.content) : null;

  // The line of a tool Studio has no words for (it printed the input as JSON): the plan's progress, or
  // the one value that says what the call was about.
  const BOT_SAYS = ["description", "title", "query", "q", "url", "file_path", "path", "command", "cmd", "expression", "text", "prompt", "message", "skill", "name", "slug", "ref", "id"];
  function botToolSays(name, input) {
    const todos = name === "TodoWrite" && botTodos(input);
    if (todos) return `${todos.filter((t) => t.status === "completed").length} of ${todos.length} done`;
    if (name === "Skill" && input.skill) return String(input.skill);
    const line = (v) => String(v).replace(/\s+/g, " ").trim().slice(0, 120);
    for (const key of BOT_SAYS) if (typeof input[key] === "string" && input[key].trim()) return line(input[key]);
    return line(Object.entries(input).filter(([, v]) => ["string", "number", "boolean"].includes(typeof v)).map(([k, v]) => `${k}: ${v}`).join(" · "));
  }

  // What such a card holds when opened, and what an ask about it shows: the list, or the input.
  const BOT_SHOWN = ["Read", "Glob", "Grep", "Bash", "Write", "Edit", "WebSearch", "AskUserQuestion", "ExitPlanMode"];
  function botToolDetail(name, input) {
    const wrap = (node) => { const d = el("div", "tool-detail"); d.appendChild(node); return d; };
    const todos = name === "TodoWrite" && botTodos(input);
    if (todos) return wrap(botTodoList(todos));
    if (BOT_SHOWN.includes(name) || !input || !Object.keys(input).length) return null;
    if (typeof input.expression === "string") return wrap(R.codeBlock(input.expression, "js"));
    const rows = botInputRows(input);
    if (rows) return wrap(rows);
    const text = JSON.stringify(input, null, 2);
    return wrap(R.codeBlock(text.length > 4000 ? text.slice(0, 4000) + "\n…" : text, "json"));
  }
  // A short input as "url  https://…", a line each; null for one that only JSON holds.
  function botInputRows(input) {
    const all = Object.entries(input).filter(([, v]) => v !== null && v !== "").map(([k, v]) => [k, typeof v === "object" ? JSON.stringify(v) : String(v)]);
    if (!all.length || all.length > 12 || all.some(([k, v]) => v.length > (typeof input[k] === "object" ? 160 : 600))) return null;
    const list = el("dl", "bot-input");
    for (const [k, v] of all) {
      const row = el("div", "bot-input-row");
      row.append(el("dt", null, k.replace(/_/g, " ")), el("dd", null, v));
      list.appendChild(row);
    }
    return list;
  }
  function botTodoList(todos) {
    const list = el("ul", "bot-todos");
    for (const t of todos) {
      const row = el("li", "bot-todo" + (t.status === "completed" ? " done" : t.status === "in_progress" ? " now" : ""));
      const mark = el("span", "bot-todo-mark");
      if (t.status === "completed") mark.innerHTML = ICON("check", 10);
      row.append(mark, el("span", null, t.status === "in_progress" && t.activeForm ? t.activeForm : t.content));
      list.appendChild(row);
    }
    return list;
  }
  // ---- what it does now -----------------------------------------------------------------------
  // The line under a reply while the agent works (renderTurnStatus): the tool that runs, or that
  // it writes or thinks. Studio links to lizard.build there.
  // Agents say what a command is for in the imperative: "Run the tests" is "Running the tests"
  // here. A word that is a noun too turns at the start, or before "the" and the like.
  const BOT_VERBS = "add|adjust|apply|capture|check|clone|collect|compare|confirm|convert|create|delete|download|draw|extract|fetch|find|finish|gather|generate|get|give|inspect|install|join|keep|kill|list|locate|make|measure|merge|move|open|pack|prepare|print|publish|put|read|rebase|rebuild|redraw|remove|rename|render|repeat|replace|rerun|resolve|restart|restore|retry|rewrite|run|save|search|see|send|show|take|try|verify|wait|write";
  const BOT_NOUNS = "build|clean|close|commit|copy|correct|count|deploy|drop|fix|look|pull|push|query|record|review|set|split|start|stop|switch|test|turn|update|view|watch";
  const BOT_FIRST = new RegExp(`^(?:${BOT_VERBS}|${BOT_NOUNS})\\b`, "i");
  const BOT_NEXT = new RegExp(`(, (?:and |then )?| and | then )((?:${BOT_VERBS})\\b|(?:${BOT_NOUNS})(?= (?:an?|the|all|its?|them|their|my)\\b))`, "g");
  const botIng = (verb) => (/(?:run|get|set|put|split|drop|stop|commit)$/i.test(verb) ? verb + verb.slice(-1) : verb.replace(/([^e])e$/, "$1")) + "ing";
  const botGoes = (text) => (BOT_FIRST.test(text) ? text.replace(BOT_FIRST, botIng).replace(BOT_NEXT, (_, and, verb) => and + botIng(verb)) : text);
  // The line has room for a few words. A longer text ends where its first thought does: "Check the
  // format of the files and show the ones that fail" is "Checking the format of the files".
  const BOT_ROOM = 40;
  function botFits(text) {
    const all = botGoes(text);
    if (all.length <= BOT_ROOM) return all;
    const next = [text.search(BOT_NEXT), text.search(/[.;] | [(–—-]|,? (?:after|before|but|so|then|while) /)].filter((i) => i > 8), part = botGoes(text.slice(0, next.length ? Math.min(...next) : text.length));
    if (part.length <= BOT_ROOM) return part;
    const room = part.slice(0, BOT_ROOM), list = Math.max(room.lastIndexOf(", "), room.lastIndexOf(" and "));
    return room.slice(0, list > 16 ? list : room.search(/\s\S*$/) > 0 ? room.search(/\s\S*$/) : BOT_ROOM - 1).replace(/(?:[\s,;:]+(?:an?|and|as|at|by|for|from|in|its?|of|on|or|the|to|with))*[\s,;:]*$/, "") + "…";
  }
  // A command in a few words: "Running npm test", "Reading notes.md", "Calling api.github.com". Only
  // names are read out of it, never its values, for a key can be among them ("export TOKEN=…; curl …").
  const BOT_WORD = String.raw`(?:"(?:[^"\\]|\\.)*"|'[^']*'|\$\([^)]*\)|\\.|[^\s;&|"'\\])+`;
  // What comes before the command itself: signs, comments, values, small steps, and words like sudo.
  const BOT_BEFORE = new RegExp(String.raw`^(?:[\s;&|(){}!]+|#[^\n]*|(?:export\s+|local\s+)?\w+\+?=(?:${BOT_WORD})?(?=[\s;&|)]|$)` +
    String.raw`|(?:cd|date|echo|export|mkdir|printf|pushd|rm|set|sleep|source|touch|true|unset|\.)(?=\s|$)(?:[ \t]+|${BOT_WORD})*` +
    String.raw`|(?:bunx|command|env|exec|nice|nohup|npx|setsid|stdbuf|sudo|time|timeout|xargs)(?=\s)(?:[ \t]+(?:-\S+|\d+[smh]?)(?=\s))*)`);
  const BOT_WORDS = new RegExp(String.raw`^(?:[ \t]*${BOT_WORD})*`);
  const BOT_PARTS = /^(?:apt|apt-get|beam|brew|bun|cargo|deno|docker|gh|git|go|kubectl|lizard|make|npm|pip3?|pnpm|railway|stripe|systemctl|terraform|uv|yarn)$/;
  function botCommand(command) {
    let rest = String(command || "").slice(0, 4000).replace(/\\\n/g, " "), before;
    while ((before = BOT_BEFORE.exec(rest)?.[0])) rest = rest.slice(before.length);
    const words = BOT_WORDS.exec(rest)[0].match(new RegExp(BOT_WORD, "g")) || [], after = words.slice(1), plain = after.filter((w) => !w.startsWith("-"));
    const name = /^[\w./~+-]+$/.test(words[0] || "") ? words[0].split("/").pop() : "", isFile = (w) => /^[\w./~@+-]*\w\.\w{1,5}$/.test(w || ""), file = (w) => w.split("/").pop();
    if (!/^[a-z][\w.+-]{0,23}$/i.test(name)) return "Running a command";
    if (/^(?:for|while|until|if|case|function)$/.test(name)) return "Running a script";
    const into = after.findIndex((w) => /^>>?$/.test(w));
    if (name === "cat" && into >= 0) return "Writing " + (isFile(after[into + 1]) ? file(after[into + 1]) : "a file");
    if (/^(?:cat|head|less|sed|tail)$/.test(name)) return (name === "sed" && after.some((w) => /^-\w*i/.test(w)) ? "Editing " : "Reading ") + (plain.some(isFile) ? file(plain.find(isFile)) : "a file");
    if (/^(?:ag|egrep|grep|rg)$/.test(name)) return "Searching the files";
    if (/^(?:du|find|ls|tree)$/.test(name)) return "Looking through the files";
    if (/^(?:curl|wget)$/.test(name)) { const to = /https?:\/\/(?:[^\s"'/@]*@)?([a-z\d-]+(?:\.[a-z\d-]+)+)/i.exec(after.join(" ")); return to ? "Calling " + to[1] : "Running " + name; }
    if (/^(?:bash|node|osascript|perl|python[\d.]*|ruby|sh|tsx|zsh)$/.test(name)) return "Running " + (after[0] === "-m" && /^[\w.]+$/.test(after[1] || "") ? after[1] : isFile(plain[0]) ? file(plain[0]) : "a script");
    if (!BOT_PARTS.test(name)) return "Running " + name;
    const parts = [];
    for (let i = 0; i < after.length && parts.length < (/^(?:compose|pr|run|sandbox)$/.test(parts[0]) ? 2 : 1); i++) {
      if (/^(?:-C|-c|--prefix)$/.test(after[i])) i++;
      else if (/^[a-z][a-z:-]{0,19}$/.test(after[i])) parts.push(after[i]);
      else if (!after[i].startsWith("-")) break;
    }
    return ["Running", name, ...parts].join(" ");
  }
  function botDoing(name, input) {
    const text = botSaysDoing(name, input, (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 160));
    return botFits(text);
  }
  function botSaysDoing(name, input, line) {
    const file = line(input.file_path || input.notebook_path).split("/").pop() || "a file";
    switch (name) {
      // A short command goes by its name, a long one, or one with no name to say, by what it is for.
      case "Bash": {
        const runs = botCommand(input.command), long = String(input.command || "").trim().replace(/^(?:cd\s+[^\n;&|]+(?:&&|;|\n)\s*)+/, "").length > 40;
        return input.description && (long || / a (?:command|file|script)$/.test(runs)) ? line(input.description) : runs;
      }
      case "Read": return "Reading " + file;
      case "Write": return "Writing " + file;
      case "Edit":
      case "NotebookEdit": return "Editing " + file;
      case "Glob": return "Looking through the files";
      case "Grep": return /^[\w .:/-]{1,28}$/.test(input.pattern || "") ? "Searching for " + input.pattern : "Searching the files";
      case "WebSearch": return "Searching the web" + (input.query ? " for " + line(input.query) : "");
      case "WebFetch": return "Reading " + (/^https?:\/\/(?:www\.)?([^/?#]+)/.exec(input.url)?.[1] || "a page");
      case "Task":
      case "Agent": return "Running an agent" + (input.description ? ": " + line(input.description) : "");
      case "TodoWrite": return "Updating the plan";
      case "ExitPlanMode": return "Writing a plan";
      case "Skill": return `Using the ${line(input.skill) || "right"} skill`;
      case "ToolSearch": return "Looking for a tool";
    }
    const m = /^mcp__(.+?)__(.+)$/.exec(name || "");
    return "Using " + (m ? botServer(m[1]) + ": " + botVerb(m[1], m[2]) : TOOL_META[name]?.label || name || "a tool");
  }
  // handleStreamEvent: what comes in. A tool's input can take a minute, a whole file say.
  function botStepHeard(chat, ev) {
    if (ev?.type === "message_start" || ev?.type === "content_block_stop") chat.botStep = "";
    if (ev?.type !== "content_block_start") return;
    const { type, name } = ev.content_block || {};
    chat.botStep = type === "text" ? "Writing" : type === "tool_use" && name === "Write" ? "Writing a file" : type === "tool_use" && name === "Edit" ? "Editing a file" : "";
  }
  // The words now, and their sign (chat.botShown). Tools can be done in a blink: each one that starts
  // stays for most of a second, and nothing goes by faster than it can be read.
  function botStep(chat) {
    const at = Date.now(), ours = (step) => (step && step.at >= (chat.turnStartedAt || 0) ? step : null);
    let next = null;
    for (const { card, toggle } of chat.toolCards.values()) if (card.botDoing && toggle?.classList.contains("running")) next = { text: card.botDoing, sign: card.botSign };
    if (!next && chat.streamMsgId && chat.botStep) next = { text: chat.botStep, sign: chat.botStep.startsWith("Editing") ? "edit" : "write" };
    const last = ours(chat.botLast), shown = ours(chat.botShown);
    next ||= last && at - last.at < 900 ? last : { text: "Thinking", sign: "think" };
    if (shown?.text !== next.text && !(shown && at - shown.at < 500)) chat.botShown = { text: next.text, sign: next.sign, at };
    return chat.botShown.text;
  }

  // A new card (noteToolStart). The newest plan of a run is open in it, the ones before it fold.
  function botDressTool(chat, block, card) {
    card.dataset.call = block.id;
    card.botDoing = botDoing(block.name, block.input || {});
    card.botSign = botSign(block.name);
    if (chat.turnRunning && !chat.historyPage && !sharedRendering && !backgroundRestoring) chat.botLast = { text: card.botDoing, sign: card.botSign, at: Date.now() };
    if (block.name === "TodoWrite" && botTodos(block.input)) {
      for (const c of card.parentElement?.querySelectorAll(":scope > .tool-card.bot-plan-open:not(.collapsed)") || []) openCardBody(c);
      card.classList.add("bot-plan-open");
      openCardBody(card);
    }
    if (botAskPending(chat, block.id)) botToolWaits(card, true);
  }
  function botDressAsked(chat, id, card) {
    card.dataset.call = id;
    if (botAskPending(chat, id)) botToolWaits(card, true);
  }

  // ---- what went wrong ------------------------------------------------------------------------
  function botTrouble({ icon, title, text, act, onAct }) {
    const card = el("div", "bot-trouble"), ic = el("span", "bot-trouble-ic"), words = el("div", "bot-trouble-words");
    ic.innerHTML = ICON(icon || "warning", 18);
    words.appendChild(el("div", "bot-trouble-title", title));
    if (text) words.appendChild(el("div", "bot-trouble-text", text));
    card.append(ic, words);
    if (act) {
      const button = el("button", "bot-btn bot-trouble-act", act);
      button.type = "button";
      button.addEventListener("click", onAct);
      card.appendChild(button);
    }
    return card;
  }
  // The API's answers with an error, as the CLI writes them in place of a reply: "API Error: 529
  // {json}", "API Error: 500 Internal server error…", "You've hit your limit · resets 3pm".
  const BOT_API = { 400: "Claude could not take this request", 401: "Claude needs you to sign in again", 403: "Claude refused this request", 404: "Claude could not find this model",
    408: "Claude took too long to answer", 413: "This chat is too long for Claude", 429: "Too many requests at once", 500: "Claude had an error", 502: "Claude can't be reached", 503: "Claude can't be reached", 504: "Claude took too long to answer", 529: "Claude is overloaded right now" };
  function botApiError(text) {
    const all = String(text || "").trim();
    if (all.length > 3000) return null;
    const limit = /^(?:Claude AI usage limit reached\|(\d{9,})|You(?:'|’)ve (?:hit|reached) your ([\w -]*?)\s*limit\b(?:\s*[·∙•,.-]\s*(resets?\b[^\n]*))?)/i.exec(all);
    if (limit) {
      const when = limit[1] ? "It resets " + botResets(Number(limit[1])) : (limit[3] || "").replace(/^resets?/i, "It resets");
      return { icon: "history", title: `You reached your ${limit[2] ? limit[2].trim() + " " : ""}limit`, text: when && when.replace(/\.?$/, ".") };
    }
    const m = /^API Error(?:\s*\([^)]*\))?\s*:?\s*(?:Repeated\s+)?(?:(\d{3})\b)?[\s:·-]*([\s\S]*)$/.exec(all);
    if (!m) return null;
    const code = Number(m[1]) || 0;
    let says = m[2].trim();
    const json = /\{[\s\S]*\}/.exec(says);
    if (json) try { const d = JSON.parse(json[0]); says = d?.error?.message || d?.message || ""; } catch (_) { says = ""; }
    says = says.trim();
    // One word the title says already ("Overloaded") is no news.
    if (/^(overloaded( errors?)?|internal server error|error)\.?$/i.test(says)) says = "";
    const title = BOT_API[code] || (code >= 500 ? BOT_API[500] : /connection|network|fetch failed|timed? ?out/i.test(says) ? BOT_API[503] : "Claude returned an error");
    const wait = code >= 500 || code === 429 || title === BOT_API[503];
    return { title, text: [says && says.replace(/([^.!?])$/, "$1."), !says && wait ? "Try again in a minute." : "", code ? `Error ${code}.` : ""].filter(Boolean).join(" "), again: wait };
  }
  // A picture or a PDF the API could not open. The CLI takes it out and the turn goes on, so it is a
  // grey line, as "Ran 2 commands" is, and not an error card.
  function botLeftOut(text) {
    const m = /^API Error:?\s*(an? [\w ]{1,20}?) in the conversation could not be processed and was removed\b/i.exec(String(text || "").trim());
    return m ? el("div", "bot-left-out", `Skipped ${/^an image$/i.test(m[1]) ? "a picture" : m[1]} that did not open`) : null;
  }
  // addText: the card in place of the text, or null. An old error (history) has nothing to press.
  function botErrorText(chat, text) {
    const out = botLeftOut(text);
    if (out) return out;
    const e = botApiError(text);
    if (!e) return null;
    if (e.icon === "history" && !replayStamp && chat.botLimitCard?.isConnected) return el("span", "bot-said"); // said a line above, with the time
    const who = harnessLabel(botFace(chat)) || "Claude";
    return botTrouble({ ...e, title: e.title.replace("Claude", who), act: e.again && !replayStamp ? "Try again" : "", onAct: () => botTryAgain(chat) });
  }
  function botTryAgain(chat) {
    if (chat.turnRunning || !connected || !hostReady || chat.sessionFailure) return;
    deliverPrompt(chat, "Try again", { entry: { text: "Try again", contexts: [], attachments: [] } });
  }
  // The next prompt makes the button moot (render.inc.js botDrawSent).
  function botPastTrouble(chat) {
    chat.botLimitCard = null;
    for (const b of chat.messagesEl.querySelectorAll(".bot-trouble-act")) b.remove();
  }

  // The plan's limits (rate_limit_event). Studio said "Approaching your usage limit", without which
  // one or when it ends; the event has both.
  const BOT_LIMITS = { five_hour: "5-hour limit", seven_day: "weekly limit", seven_day_opus: "weekly Opus limit", seven_day_sonnet: "weekly Sonnet limit", overage: "extra usage limit" };
  // "at 14:30, in 1 h 30 min", "on 30 Dec, 14:30".
  function botResets(unix) {
    const left = Math.round((unix * 1000 - Date.now()) / 60000), when = describeReset(unix);
    if (!when || left <= 0) return "soon";
    if (/^in /.test(when)) return when;
    const today = new Date(unix * 1000).toDateString() === new Date().toDateString();
    const h = Math.floor(left / 60), min = left % 60;
    return (today ? "at " : "on ") + when + (left < 24 * 60 ? ", in " + [h && h + " h", (min || !h) && min + " min"].filter(Boolean).join(" ") : "");
  }
  // True when it said what there is to say.
  function botLimit(chat, info) {
    const name = BOT_LIMITS[info?.rateLimitType] || (info?.rateLimitType ? "" : "usage limit");
    if (!name || !["allowed_warning", "rejected"].includes(info.status)) return false;
    const resets = Number.isFinite(info.resetsAt) ? `It resets ${botResets(info.resetsAt)}.` : "";
    if (info.status === "allowed_warning") {
      const used = Number.isFinite(info.utilization) ? Math.min(100, Math.round(info.utilization * 100)) : 0;
      systemNote(chat, `${used ? `You've used ${used}% of the ${name}.` : `You're close to the ${name}.`} ${resets}`.trim(), null, { dismissible: true, ttl: 12000 }).classList.add("bot-note");
      return true;
    }
    // One card, not one per try.
    chat.botLimitCard?.remove();
    // Another of Claude's models still answers when the limit is one model's.
    const other = /_(opus|sonnet)$/.test(info.rateLimitType || "");
    chat.botLimitCard = botTrouble({ icon: "history", title: `You reached the ${name}`, text: resets,
      act: other ? "Switch model" : "", onAct: () => { if (chat.id === activeId && !menuIsOpen(els.modelMenu)) toggleModelMenu(); } });
    append(chat, chat.botLimitCard);
    return true;
  }

  // Where Settings keeps what is edited, in one line.
  function botConfigWhere(sec, meta) {
    sec.appendChild(el("div", "settings-note", `Saved in ${meta.user}. New chats use it.`));
  }

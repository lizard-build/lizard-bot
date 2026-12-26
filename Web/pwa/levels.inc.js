  // The effort levels a model really has, and how full its context is. Studio shows Claude's six
  // levels for every model; claude takes one it lacks for the next below and does not say so.

  // chat.effort for a chat on Claude Code or Pi: what the CLI lists for the model (host
  // models_frame), or all of them while nobody said.
  function botEfforts(chat) {
    const own = botOwnRow(chat?.model);
    // Ultracode is Claude Code's own: Pi has no workflows. A server the host set up on Modal takes
    // Max as Extra (host own_models.rs).
    if (own) return EFFORTS.filter((e) => !(e.id === "ultracode" && botFace(chat) === "pi") && !(e.id === "max" && own.provider === "modal"));
    const has = MODELS.find((m) => m.id === chat?.model)?.efforts;
    return has ? EFFORTS.filter((e) => has.includes(e.id === "ultracode" ? "xhigh" : e.id)) : EFFORTS;
  }
  // A chat on a level its model lacks goes to the next below, which is what claude does. A model
  // with none (Haiku 4.5) leaves the chat's level for the model after it.
  function botFitEffort(chat) {
    if (chat?.harness !== "claude" || !chat.effort) return;
    const has = botEfforts(chat).map((e) => e.id);
    if (!has.length || has.includes(chat.effort)) return;
    const steps = ["low", "medium", "high", "xhigh", "max"];
    const from = steps.indexOf(chat.effort === "ultracode" ? "xhigh" : chat.effort);
    chat.effort = steps.slice(0, from + 1).reverse().find((id) => has.includes(id)) || has[0];
  }
  function botEffortTip(chat) {
    const [more, ultra] = CLAUDE_EFFORT_TIP.split(/(?<=\.) /);
    const line = botFace(chat) === "pi" ? more.replace("Claude", "the model") : more;
    return botEfforts(chat).some((e) => e.id === "ultracode") ? line + " " + ultra : line;
  }

  // Grok and Gemini count their context after each answer (host acp.rs): until the first one there
  // is no number to show. An older host passes none on, and their chats keep the ring hidden (phone.css).
  function botAcpCounts(on) { document.body.classList.toggle("bot-acp-counts", on === true); }
  function botCtxKnown(chat) {
    if (botAcp(chat.harness)) return chat.ctxTokens > 0;
    return chat.harness !== "codex" || chat.codexContextKnown;
  }
  // Gemini says the window only with an answer, so a reloaded chat goes by its CLI's own default.
  function botAcpWindow(chat) {
    const told = chat.ctxWindowModel === chat.model ? chat.ctxWindow : null;
    return told || botAcpRow(chat)?.contextWindow || (chat.harness === "gemini" ? 1048576 : null);
  }

  // The host's `ready` comes inside the restore, where post() sends nothing: a list asked for then
  // was "Refreshing…" for 45 s, with no answer on its way. Ask again once the restore is over.
  function botAskModelsAgain() {
    for (const [agent, cat] of Object.entries({ claude: claudeCatalog, codex: codexCatalog, ...acpCatalog })) {
      if (!cat.fetching) continue;
      clearTimeout(cat.timer);
      cat.fetching = false;
      refreshAgentModels(agent);
    }
  }

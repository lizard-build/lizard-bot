# Keep the upstream Studio copy pristine. The host supplies both ACP agents in ready, and in
# ready.acpControls the ones whose model, effort and mode the panel sets (harness.inc.js).
# Only the list of agents: Settings has a tab of files per agent, and these two have none to edit.
/^  const HARNESSES = \[$/,/^  \];$/s/    { id: "codex", label: "ChatGPT" },/    { id: "codex", label: "ChatGPT" },\
    { id: "grok", label: "Grok" },\
    { id: "gemini", label: "Gemini" },/
s/^  const lastBy = {$/  const lastBy = {\
    grok: { model: null, effort: null, mode: "default" },\
    gemini: { model: null, effort: null, mode: "default" },/
# A plan switch in place of the permission modes (harness.inc.js botModes): off in a new chat, never
# taken from the last one, kept as the agent changes, and told by the host when a plan is approved.
s/^    return harness === "codex" ? CODEX_MODES : MODES;$/    return botModes(harness);/
s/^      mode: opts.mode || lastFor(opts.harness || lastHarness).mode,$/      mode: botMode(opts.harness || lastHarness, opts.mode),/
s/^    chat.mode = last.mode || modesFor(id)\[0\].id;$/    chat.mode = botMode(id, chat.mode);/
/^  function applyMode(chat, modeId) {$/,/^  }$/{
  /^    lastFor(chat.harness).mode = m.id;$/d
  s/^    chat.mode = m.id;$/&\
    chat.botModeAt = Date.now();/
}
/^    els.mode.addEventListener("click", (e) => {$/,/^    });$/s/^      toggleModeMenu();$/      cycleMode();/
s/^    els.mode.title = mode.hint;$/&\
    botModeButton(chat);/
s/^          if (d.permissionMode) chat.mode = d.permissionMode;$/          \/\/ d.permissionMode: claude may be in a plan of its own, which the user did not ask for./
s/^          if (msg.permissionMode) chat.mode = msg.permissionMode;$/          if (msg.permissionMode) chat.mode = botModeStarted(chat, msg.permissionMode);/
s/^  function modelsFor(harness) {$/  function modelsFor(harness) {\
    if (botAcp(harness)) return botAcpModels(harness);/
s/^  function defaultModelFor(harness) {$/  function defaultModelFor(harness) {\
    if (botAcp(harness)) return botAcpDefaultModel(harness);/
s/^  function effortsFor(chat) {$/  function effortsFor(chat) {\
    if (botAcp(chat?.harness)) return botAcpEfforts(chat);/
s/^  function defaultEffortFor(chat, opts) {$/  function defaultEffortFor(chat, opts) {\
    if (botAcp(chat?.harness)) return botAcpDefaultEffort(chat);/
s/^  function effortTipFor(chat, effortId) {$/  function effortTipFor(chat, effortId) {\
    if (botAcp(chat?.harness)) return botAcpEffortTip(chat, effortId);/
s/^  function withLocalCommands(list, agent) {$/  function withLocalCommands(list, agent) {\
    if (botAcp(agent)) return ["login", "clear"];/
s/^        agentInstalled.claude = msg.ok === true;$/        agentInstalled.claude = msg.ok === true;\
        botAcpReady(msg.acp, msg.acpControls, msg.acpModes);/
s/if (chat \&\& harnessChecked\[chat.harness\]/if (chat \&\& !botAcp(chat.harness) \&\& harnessChecked[chat.harness]/
s/if (!harnessReady\[h.id\]) row.appendChild(el("span", "branch-item-note", "Install"));/if (!harnessReady[h.id]) row.appendChild(el("span", "branch-item-note", botAcp(h.id) ? "Update" : "Install"));/
s/^        if (!isCur \&\& chat) chooseHarness(chat, h.id);$/        if (botAcp(h.id) \&\& !harnessReady[h.id]) return globalThis.__botUpdateAgents();\
        if (!isCur \&\& chat) chooseHarness(chat, h.id);/
s/if (chat.harness !== "codex") wireEditableBubble/if (chat.harness === "claude") wireEditableBubble/
s/if (state.agent === "codex" \&\& !state.submitted)/if (state.agent !== "claude" \&\& !state.submitted)/g
s/^    const modeList = modesFor(chat.harness);$/    botAcpComposer(chat);\
    chat.mode = botMode(chat.harness, chat.mode);\
    const modeList = modesFor(chat.harness);/
s/^  function cycleMode() {$/  function cycleMode() {\
    if (botAcp(activeHarness()) \&\& !botAcpControls(activeHarness())) return;/
s/^  function toggleModelMenu() {$/  function toggleModelMenu() {\
    if (botAcp(activeHarness()) \&\& !botAcpControls(activeHarness())) return;\
    if (botAcp(activeHarness()) \&\& !menuIsOpen(els.modelMenu) \&\& Date.now() - acpCatalog[activeHarness()].at > 300000) botAcpRefresh(activeHarness());/
# The answers to a plan; the ACP agents' name over a question.
s/^    ] : permOptions(toolName, msg.suggestions);$/    ] : botPermOptions(msg);/
s/chat.harness === "codex" ? "ChatGPT is asking" : "Claude is asking"/botAcp(chat.harness) ? harnessLabel(chat.harness) + " is asking" : &/
s/renderAskBlock(card, "Claude asked", /renderAskBlock(card, botAcp(chat.harness) ? harnessLabel(chat.harness) + " asked" : "Claude asked", /
/^      case "system":$/{
  n
  s/^        if (d.subtype === "init") {$/        botModeHeard(chat, d);\
&/
}
# Any agent's plan in full, in the ask and in its tool card.
s/^      return planDetail(input.plan);$/      return botPlan(input.plan, "perm-detail perm-plan");/
s/^  function toolDetail(name, input) {$/&\
    if (name === "ExitPlanMode" \&\& input?.plan) return botPlan(String(input.plan), "tool-detail");/
/^  function toolSummary(chat, name, input) {$/,/^  }$/s/^    switch (name) {$/&\
      case "ExitPlanMode": return botPlanTitle(input.plan);/
s/^      case "TodoWrite": return "plan";$/&\
      case "ExitPlanMode": return "ready-plan";/
s/^      case "plan": return one ? "updated the plan"/      case "ready-plan": return one ? "wrote a plan" : `wrote ${n} plans`;\
&/
# An ACP agent's words and the tool after them can come at once (Gemini sends both in one piece):
# the typewriter would put the words under the tool, so they go in whole.
s/^        if (blk.type === "text" \&\& blk.shown < blk.buf.length \&\& /&(blk.appended || !botAcp(chat.harness)) \&\& /
# The ACP agents' model lists (host acp::models) in Studio's catalog picker.
s/^        if (msg.agent === "claude") { receiveClaudeModels(msg); break; }$/        if (botAcpCatalog(msg)) break;\
        if (msg.agent === "claude") { receiveClaudeModels(msg); break; }/
s/^    const catalog = agent === "codex" ? codexCatalog : claudeCatalog;$/    const catalog = botAcp(agent) ? acpCatalog[agent] : agent === "codex" ? codexCatalog : claudeCatalog;/
s/refresh.addEventListener("click", () => agent === "codex" ? refreshCodexModels() : refreshClaudeModels());/refresh.addEventListener("click", () => refreshAgentModels(agent));/
s/: agent === "codex" ? HARNESS_ICON("codex", 15) : window.RKClaudeHTML(15);/: agent !== "claude" ? HARNESS_ICON(agent, 15) : window.RKClaudeHTML(15);/
s/if (agent === "codex" \&\& it.id \&\& it.id === CODEX_DEFAULT_MODEL)/if (it.id \&\& it.id === (botAcp(agent) ? acpCatalog[agent].defaultModel : agent === "codex" ? CODEX_DEFAULT_MODEL : null))/
s/agent === "codex" ? "ChatGPT models" : "Model"/agent === "claude" ? "Model" : harnessLabel(agent) + " models"/
s/error: agent === "codex" ? "Connect to ChatGPT to refresh models." : "Connect to Claude Code to refresh models." });/error: "Connect to " + harnessLabel(agent) + " to refresh models." });/
s/^    chat.effort = last.effort || (id === "codex" ? null : DEFAULT_EFFORT);$/    chat.effort = last.effort || (id === "codex" || botAcp(id) ? null : DEFAULT_EFFORT);/
s/^        card._status.textContent = card._auto ? /        card._status.textContent = botAcp(chat.harness) ? message || "Key saved." : card._auto ? /
s/^  function startLogin(chat, opts) {$/  function startLogin(chat, opts) {\
    if (botAcp(chat.harness)) return botAcpLogin(chat, !!opts?.expired);/
s/^        const deadBody = authDead ? chat.currentAssistantBody : null;$/        if (botAcp(chat.harness) \&\& d.is_error \&\& !authDead) systemNote(chat, d.result, "warn");\
        const deadBody = authDead ? chat.currentAssistantBody : null;/
/^    if (rc) {$/,/^    }$/s/if (chat.harness === "codex")/if (chat.harness !== "claude")/
s/^    if (chat.turnRunning || chat.sessionFailure || !connected || !hostReady) {$/    if (botAcp(chat.harness) \&\& hostReady \&\& !harnessReady[chat.harness]) return globalThis.__botUpdateAgents();\
    if (chat.turnRunning || chat.sessionFailure || !connected || !hostReady) {/
/^  function post(obj) {$/,/^  }$/s/^    if (port) {$/    if (botAcp(obj?.agent) \&\& !harnessReady[obj.agent] \&\& ["start", "restartSession", "prompt", "backgroundQueue", "acpKey", "authLogin", "prewarm"].includes(obj.type)) return false;\
    if (port) {/
# Grok's sign-in is a device code, as ChatGPT's: show the code and a way to cancel.
/^  function loginShowUrl(chat, url, code) {$/,/^  }$/{
  s/if (chat.harness === "codex") {/if (chat.harness !== "claude") {/
  s/card._status.textContent = code ? "Open the sign-in page and enter this code:"/card._status.textContent = chat.harness === "grok" ? "Open the sign-in page and check that it shows this code:" : code ? "Open the sign-in page and enter this code:"/
}

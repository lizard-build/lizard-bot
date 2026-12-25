# Keep the upstream Studio copy pristine. The host supplies both ACP agents in ready.
# Only the list of agents: Settings has a tab of files per agent, and these two have none to edit.
/^  const HARNESSES = \[$/,/^  \];$/s/    { id: "codex", label: "ChatGPT" },/    { id: "codex", label: "ChatGPT" },\
    { id: "grok", label: "Grok" },\
    { id: "gemini", label: "Gemini" },/
s/^  const lastBy = {$/  const lastBy = {\
    grok: { model: "default", effort: null, mode: "default" },\
    gemini: { model: "default", effort: null, mode: "default" },/
s/^  function modesFor(harness) {$/  function modesFor(harness) {\
    if (botAcp(harness)) return [{ id: "default", label: "Default", hint: "Agent defaults", cls: "mode-default" }];/
s/^  function modelsFor(harness) {$/  function modelsFor(harness) {\
    if (botAcp(harness)) return [{ id: "default", label: harnessLabel(harness) }];/
s/^  function defaultModelFor(harness) {$/  function defaultModelFor(harness) {\
    if (botAcp(harness)) return "default";/
s/^  function effortsFor(chat) {$/  function effortsFor(chat) {\
    if (botAcp(chat?.harness)) return [];/
s/^  function withLocalCommands(list, agent) {$/  function withLocalCommands(list, agent) {\
    if (botAcp(agent)) return ["login", "clear"];/
s/^        agentInstalled.claude = msg.ok === true;$/        agentInstalled.claude = msg.ok === true;\
        botAcpReady(msg.acp);/
s/if (chat \&\& harnessChecked\[chat.harness\]/if (chat \&\& !botAcp(chat.harness) \&\& harnessChecked[chat.harness]/
s/if (!harnessReady\[h.id\]) row.appendChild(el("span", "branch-item-note", "Install"));/if (!harnessReady[h.id]) row.appendChild(el("span", "branch-item-note", botAcp(h.id) ? "Update" : "Install"));/
s/^        if (!isCur \&\& chat) chooseHarness(chat, h.id);$/        if (botAcp(h.id) \&\& !harnessReady[h.id]) return globalThis.__botUpdateAgents();\
        if (!isCur \&\& chat) chooseHarness(chat, h.id);/
s/if (chat.harness !== "codex") wireEditableBubble/if (chat.harness === "claude") wireEditableBubble/
s/if (state.agent === "codex" \&\& !state.submitted)/if (state.agent !== "claude" \&\& !state.submitted)/g
s/^    const modeList = modesFor(chat.harness);$/    botAcpComposer(chat);\
    const modeList = modesFor(chat.harness);/
s/^  function cycleMode() {$/  function cycleMode() {\
    if (botAcp(activeHarness())) return;/
s/^  function toggleModelMenu() {$/  function toggleModelMenu() {\
    if (botAcp(activeHarness())) return;/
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

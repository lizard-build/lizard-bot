#!/usr/bin/env bash
# Puts the web app's site together in one folder (default: Web/pwa/site):
#   /src/...                Lizard Studio's panel and worker scripts (Web/studio/src)
#   /src/panel/panel.html   the web app's page (Web/pwa/panel.html) in place of Studio's
#   /icons/, /bot/, /pwa/   Studio's icons, Lizard Crew's shim and worker, the web app's own files
#   /sw.js, /manifest.webmanifest
#   /index.html             the product page (Web/pwa/landing); /flow/ is its try-out of the first run
#   /b/<hash>/...           what the app loads, each file at an address of its own content: the
#                           scripts in three files (app.js, panel.js, chat.js), one stylesheet, and
#                           copies of the rest. The addresses above stay for pages of older builds.
# and names the build after its files, so a new build is a new service worker. The Mac app's
# window shows this same site (Sources/LizardBot/Web/WebPanel.swift).
#
#   build.sh [out]
#
# esbuild, when there is one, takes out comments and spaces (names stay, for the errors people
# send) and writes source maps; brotli compresses. Without them the site works the same, bigger.
# RELEASE=1 (the Dockerfile) insists on both.
set -euo pipefail
WEB=$(cd "$(dirname "$0")/.." && pwd)
OUT=${1:-$WEB/pwa/site}
# sed in place, the same with GNU sed (Linux, the Docker image) and BSD sed (macOS, bundle.sh).
sedi() { sed -e "$1" "$2" > "$2.sedi" && mv "$2.sedi" "$2"; }
rm -rf "$OUT"
mkdir -p "$OUT/pwa"
cp -R "$WEB/studio/src" "$OUT/src"
cp -R "$WEB/studio/icons" "$OUT/icons"
cp -R "$WEB/bot" "$OUT/bot"
for f in boot.js heal.js faces.js app.js phone.js desk-lists.js search.js pdf-viewer.js phone.css config.js setup-script.js dictation-worker.js dictation-mic.js; do cp "$WEB/pwa/$f" "$OUT/pwa/"; done
# The viewer loads this module on demand. Send the sandbox program as a
# separate argument to python3, alongside the requested path.
{
  printf 'const fileProgram = String.raw`'
  cat "$WEB/pwa/files.py"
  printf '`;\n'
  cat "$WEB/pwa/files.js"
} > "$OUT/pwa/files.js"
cat "$WEB/pwa/files.css" "$WEB/pwa/asks.css" "$WEB/pwa/sections.css" "$WEB/pwa/bots.css" "$WEB/pwa/dictation.css" >> "$OUT/pwa/phone.css"
cp -R "$WEB/pwa/icons" "$OUT/pwa/icons"
# Mozilla pdfjs-dist 5.7.284, legacy/build/*.min.mjs served as JS modules on older WebKit.
cp -R "$WEB/pwa/pdfjs" "$OUT/pwa/pdfjs"
cp "$WEB/pwa/panel.html" "$OUT/src/panel/panel.html"
# The first run (sign-in, the computer and its price, the AI): in the app, and as a try-out with
# made-up accounts at /flow/ and on the product page.
cp -R "$WEB/pwa/first-run" "$WEB/pwa/fonts" "$WEB/pwa/landing" "$OUT/pwa/"
cp -R "$WEB/pwa/flow" "$OUT/flow"
mv "$OUT/pwa/landing/index.html" "$OUT/index.html"
rm "$OUT/pwa/first-run/welcome.inc.js" # goes into chat.js, below

# The chat list on a phone is one list by last activity, newest first, as in the ChatGPT app; the
# Mac app's lists open tabs first, in tab order. chat.js stays Lizard Studio's: one hook, which
# app.js fills (window.__botChatOrder), and __botRenderChats to list again when the host's
# times change (Web/bot/worker.js). Fail here when a new chat.js no longer has the line.
PANEL_JS="$OUT/src/panel/chat.js"
grep -q '^  function chatMenuEntries() {$' "$PANEL_JS" || { echo "build.sh: chatMenuEntries() not found in chat.js" >&2; exit 1; }
# Before it, at the same scope: __botReloadChat (Web/pwa/chat-sync.inc.js), which reads a chat
# again when another app moved it on, and __botPasteLogin. Fail when a field it resets is gone from chat.js.
for f in historySeen historyBashSeen emittedToolIds streamedMsgIds previewServer transcriptAgentId 'function maybeReplay' 'function renderTurnStatus'; do
  grep -q "$f" "$PANEL_JS" || { echo "build.sh: '$f' not found in chat.js (Web/pwa/chat-sync.inc.js)" >&2; exit 1; }
done
# chat.js holds a NUL byte (labels.join("\0")): macOS awk cut that line and the panel would not
# start. head and tail copy it as it is.
at=$(grep -an '^  function chatMenuEntries() {$' "$PANEL_JS" | cut -d: -f1)
[ "$(printf '%s\n' "$at" | wc -l | tr -d ' ')" = 1 ] || { echo "build.sh: chatMenuEntries() is not in chat.js exactly once" >&2; exit 1; }
{ head -n $((at - 1)) "$PANEL_JS"; cat "$WEB/pwa/harness.inc.js" "$WEB/pwa/kept-pages.inc.js" "$WEB/pwa/older-pages.inc.js" "$WEB/pwa/last-view.inc.js" "$WEB/pwa/chat-sync.inc.js" "$WEB/pwa/dots.inc.js" "$WEB/pwa/sections.inc.js" "$WEB/pwa/bots.inc.js" "$WEB/pwa/bot-turns.inc.js" "$WEB/pwa/bot-make.inc.js" "$WEB/pwa/bot-side.inc.js" "$WEB/pwa/bot-rooms.inc.js" "$WEB/pwa/resend.inc.js" "$WEB/pwa/start.inc.js" "$WEB/pwa/tasks.inc.js" "$WEB/pwa/incognito.inc.js" "$WEB/pwa/own-models.inc.js" "$WEB/pwa/levels.inc.js" "$WEB/pwa/first-run/welcome.inc.js" "$WEB/pwa/settings.inc.js" "$WEB/pwa/asks.inc.js" "$WEB/pwa/working-line.inc.js" "$WEB/pwa/dictation.inc.js"; tail -n +"$at" "$PANEL_JS"; } > "$PANEL_JS.inc" && mv "$PANEL_JS.inc" "$PANEL_JS"
sedi 's/^  function chatMenuEntries() {$/  globalThis.__botRenderChats = () => renderChatMenuList(); function chatMenuEntries() { const rows = chatMenuEntriesInTabOrder(); return globalThis.__botChatOrder ? globalThis.__botChatOrder(rows) : rows; } function chatMenuEntriesInTabOrder() {/' "$PANEL_JS"

# Add the Bot host's ACP agents while leaving the pinned Studio source untouched.
sed -f "$WEB/pwa/harness.sed" "$PANEL_JS" > "$PANEL_JS.acp" && mv "$PANEL_JS.acp" "$PANEL_JS"
for hook in 'id: "grok", label: "Grok"' 'id: "gemini", label: "Gemini"' 'botAcpReady(msg.acp, msg.acpControls, msg.acpModes)' 'botAcpComposer(chat);' 'return botAcpLogin(chat' 'botAcp(obj?.agent)' 'botAcp(h.id) && !harnessReady[h.id]' 'return botAcpDefaultModel(harness)' 'botAcp(chat.harness) ? message || "Key saved."' 'it shows this code:' '"acpKey", "authLogin"' \
  'return botModes(harness);' 'mode: botMode(opts.harness || lastHarness, opts.mode),' 'chat.mode = botMode(id, chat.mode);' '      cycleMode();' '    botModeButton(chat);' 'claude may be in a plan of its own' 'botModeStarted(chat, msg.permissionMode)' 'chat.botModeAt = Date.now();' 'return botAcpModels(harness)' 'return botAcpEfforts(chat)' 'return botAcpDefaultEffort(chat)' 'return botAcpEffortTip(chat, effortId)' \
  'if (botAcpCatalog(msg)) break;' 'botAcp(agent) ? acpCatalog[agent] : agent === "codex"' '() => refreshAgentModels(agent)' 'HARNESS_ICON(agent, 15)' \
  'botAcp(agent) ? acpCatalog[agent].defaultModel' 'harnessLabel(agent) + " models"' '"Connect to " + harnessLabel(agent)' 'id === "codex" || botAcp(id) ? null' 'botAcpRefresh(activeHarness())' \
  '] : botPermOptions(msg);' 'harnessLabel(chat.harness) + " is asking"' 'harnessLabel(chat.harness) + " asked"' '        botModeHeard(chat, d);' 'return botPlan(input.plan, ' 'return botPlan(String(input.plan), ' \
  'return botPlanTitle(input.plan);' 'return "ready-plan";' '`wrote ${n} plans`' '(blk.appended || !botAcp(chat.harness)) && '; do
  grep -qF "$hook" "$PANEL_JS" || { echo "Missing harness hook $hook" >&2; exit 1; }
done
# The user's own models (Web/pwa/own-models.inc.js): the host's frames, Settings → Models, a group of
# their own in the model menu, and the working line while one wakes.
sedi 's/^      case "models":$/      case "ownModels": case "ownModelFiles": case "ownModelSaved": botOwnFrame(msg); break;\
      case "models":/
  /^  function renderSettingsModels() {$/,/^  }$/s/^    const body = els.settingsBody;$/    const body = els.settingsBody;\
    if (botModelsTab(body)) return;/
  s/^    if (agent !== "codex") return \[{ label: "", items }\];$/    if (agent !== "codex") return [{ label: "", items: items.filter((m) => !m.custom) }, { label: "Your models", items: items.filter((m) => m.custom) }].filter((g) => g.items.length);/
  s/^    if (harness !== "codex") return MODELS;$/    if (harness !== "codex") return MODELS.concat(botOwnModels());/
  s/^    return (chat.ctxWindowModel === chat.model/    return botOwnRow(chat.model)?.context || (chat.ctxWindowModel === chat.model/
  s/^        word.textContent = cta;$/        word.textContent = botOwnWaking(chat) || cta;/' "$PANEL_JS"
for hook in 'botOwnFrame(msg); break;' '    if (botModelsTab(body)) return;' 'label: "Your models", items' 'MODELS.concat(botOwnModels())' 'return botOwnRow(chat.model)?.context ||' 'botOwnWaking(chat) || cta'; do
  [ "$(grep -acF "$hook" "$PANEL_JS")" = 1 ] || { echo "Missing own-models hook $hook" >&2; exit 1; }
done
# Pi, which runs them, as an agent of its own: its row in the harness menu, its name and mark, and its
# own models.
sedi 's/^    const h = HARNESSES.find((x) => x.id === id);$/    const h = botMenuHarnesses().find((x) => x.id === id);/
  s/^    const label = harnessLabel(chat.harness || DEFAULT_HARNESS);$/    const label = harnessLabel(botFace(chat));/
  /^  function renderHarnessMenu() {$/,/^  }$/{
    s/const current = activeHarness();/const current = chat ? botFace(chat) : activeHarness();/
    s/for (const h of HARNESSES) {/for (const h of botMenuHarnesses()) {/
    s/if (!harnessReady\[h.id\]) row/if (h.id === "pi") { if (!botSideModels("pi").length) row.appendChild(el("span", "branch-item-note", "Add a model")); }\
      else if (!harnessReady[h.id]) row/
    s/chooseHarness(chat, h.id)/botChooseHarness(chat, h.id)/
  }
  /^  function syncHarness(chat) {$/,/^  }$/{
    s/const id = (chat \&\& chat.harness) || DEFAULT_HARNESS;/const face = botFace(chat), id = chat?.harness || DEFAULT_HARNESS;/
    s/harnessLabel(id)/harnessLabel(face)/
    s/HARNESS_ICON(id, 13)/HARNESS_ICON(face, 13)/
  }
  /^  function renderModelMenu() {$/,/^  }$/s/modelsFor(agent), chat \&\& chat.model, applyModel, agent);/botMenuModels(chat, agent), chat \&\& chat.model, applyModel, agent);\
    botDressModels(chat);/
  s/^    if (chat?.harness === "claude") refreshClaudeModels();$/    if (botFace(chat) === "claude") refreshClaudeModels();/
' "$PANEL_JS"
for hook in 'botMenuHarnesses().find(' 'harnessLabel(botFace(chat));' 'const current = chat ? botFace(chat)' 'of botMenuHarnesses())' 'if (h.id === "pi") {' 'else if (!harnessReady[h.id]) row' 'botChooseHarness(chat, h.id)' 'const face = botFace(chat), id' 'harnessLabel(face);' 'HARNESS_ICON(face, 13)' 'botMenuModels(chat, agent), chat' '    botDressModels(chat);' 'if (botFace(chat) === "claude") refresh'; do
  [ "$(grep -acF "$hook" "$PANEL_JS")" = 1 ] || { echo "Missing Pi hook $hook" >&2; exit 1; }
done
# A list in an agent's form opens the app's menu (botSelect in Web/pwa/sections.inc.js).
sedi 's/^        label\.appendChild(field);$/&\
        if (field.tagName === "SELECT" \&\& !field.multiple) botSelect(field);/' "$PANEL_JS"
grep -qF '!field.multiple) botSelect(field);' "$PANEL_JS" || { echo "build.sh: the form's list patch did not apply" >&2; exit 1; }
# The Settings window (Web/pwa/settings.inc.js): General, Computer, Agents and Models in place of
# Studio's tabs. Studio's file editor stays, without its row of files (each is a screen of its own).
sedi '/^  function renderSettings() {$/,/^  }$/c\
  function renderSettings() { botRenderSettings(); }
' "$PANEL_JS"
sedi '/^  function renderSettingsConnection() {$/,/^  }$/d
  /^  function openSettings() {$/,/^  }$/s/settingsTab = "connection";/settingsTab = botSettingsStart();/
  /^  function renderSettingsConfig(agent) {$/,/^  }$/{
    /^    \/\/ Each file keeps its own draft/,/^    sec.appendChild(files);$/d
    s/"settings-blurb", meta.blurb/"settings-blurb", botFileAbout(agent, cfgKey)/
    s/ + " in the cloud sandbox"//
  }
  s/^        hostVersion = msg.version || 0;$/        hostVersion = msg.version || 0; botHostReady(msg);/
  s/^      case "ownModels": case/      case "agentAccounts": botTakeAccounts(msg); break;\
      case "ownModels": case/' "$PANEL_JS"
for hook in '  function renderSettings() { botRenderSettings(); }' 'settingsTab = botSettingsStart();' 'hostVersion = msg.version || 0; botHostReady(msg);' 'case "agentAccounts": botTakeAccounts(msg); break;'; do
  [ "$(grep -acF "$hook" "$PANEL_JS")" = 1 ] || { echo "Missing settings hook $hook" >&2; exit 1; }
done
[ "$(grep -acF 'botFileAbout(agent, cfgKey)' "$PANEL_JS")" = 2 ] && ! grep -qaE 'settings-filepick"|renderSettingsConnection|in the cloud sandbox"' "$PANEL_JS" || { echo "build.sh: the settings patch did not apply" >&2; exit 1; }
# What the page shows of the cloud, and what its buttons do.
sedi 's/^  window.StudioCloudPanel = { ready,/  window.StudioCloudPanel = { bot: { get state() { return state; }, get status() { return status; }, get signedIn() { return signedIn; }, get error() { return lastError; },\
    watch: (fn) => views.add(fn), refresh, run, sizeInfo, sizeSpec, price, blockedWhy, planLabel, dashboardURL, SIZE_ORDER }, ready,/' "$OUT/src/panel/cloud-panel.js"
grep -qF 'StudioCloudPanel = { bot: {' "$OUT/src/panel/cloud-panel.js" || { echo "Missing settings hook in cloud-panel.js" >&2; exit 1; }
for f in cloud.js session-runtime.js panel/chat.js panel/cloud-panel.js; do sedi 's/Settings → Cloud/Settings → Computer/g' "$OUT/src/$f"; done
# Each model's own effort levels, and Grok's and Gemini's context (Web/pwa/levels.inc.js).
sedi 's/^    if (!chat || chat.harness !== "codex") return EFFORTS;$/    if (!chat || chat.harness !== "codex") return botEfforts(chat);/
  s/^    if (!chat || chat.harness !== "codex") return CLAUDE_EFFORT_TIP;$/    if (!chat || chat.harness !== "codex") return botEffortTip(chat);/
  /^  function clampEffort(chat) {$/,/^  }$/s/^    if (!chat) return;$/    if (!chat) return;\
    botFitEffort(chat);/
  s/^    const efforts = effortsFor(chat);$/    botFitEffort(chat);\
    const efforts = effortsFor(chat);/
  s/^      models.push({ id, label, resolvedModel, /      models.push({ id, label, resolvedModel, efforts: Array.isArray(m.efforts) ? m.efforts : null, /
  s/^    max: "Max", ultra: "Ultra", ultracode: "Ultracode",$/    max: "Max", ultra: "Ultra", ultracode: "Ultracode", persistent: "Persistent",/
  s/^        botAcpReady(msg.acp, msg.acpControls, msg.acpModes);$/&\
        botAcpCounts(msg.acpUsage);/
  s/^      prewarmHarnesses(); finishAgentCheck();$/& botAskModelsAgain();/
  s/^    if (chat.harness === "codex") return (chat.codexContextModel/    if (botAcp(chat.harness)) return botAcpWindow(chat);\
    if (chat.harness === "codex") return (chat.codexContextModel/
  s/(chat.harness !== "codex" || chat.codexContextKnown);$/botCtxKnown(chat);/' "$PANEL_JS"
for hook in 'return botEfforts(chat);' 'return botEffortTip(chat);' 'efforts: Array.isArray(m.efforts) ? m.efforts : null, ' 'persistent: "Persistent",' 'return botAcpWindow(chat);' '&& botCtxKnown(chat);' 'botAcpCounts(msg.acpUsage);' 'finishAgentCheck(); botAskModelsAgain();'; do
  [ "$(grep -acF "$hook" "$PANEL_JS")" = 1 ] || { echo "Missing levels hook $hook" >&2; exit 1; }
done
[ "$(grep -acE '^    botFitEffort\(chat\);$' "$PANEL_JS")" = 2 ] || { echo "Missing botFitEffort" >&2; exit 1; }
# A panel that opens later gets the last list too, as Claude's models.
sedi 's/if (\["ready", "agentReady", "models", "planUsage"\]/if (["ready", "agentReady", "models", "ownModels", "planUsage"]/' "$OUT/src/session-runtime.js"
grep -qF '"models", "ownModels", "planUsage"]' "$OUT/src/session-runtime.js" || { echo "Missing own-models hook in session-runtime.js" >&2; exit 1; }
# Grok's, Gemini's and Pi's marks: Lobe Icons 1.107.0 (lobehub/lobe-icons, MIT), mono, as Studio's Claude and ChatGPT.
sedi 's/^  const HARNESS_MARKS = {$/  const HARNESS_MARKS = {\
    pi: `<path d="M1 1h16.5v11H12v5.5H6.5V23H1V1zm5.5 5.5V12H12V6.5H6.5z"\/><path d="M17.5 12H23v11h-5.5V12z"\/>`,\
    grok: `<path d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"\/>`,\
    gemini: `<path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z"\/>`,/' "$OUT/src/panel/icons.js"
sedi 's/harness: s.agent === "codex" ? "codex" : "claude"/harness: s.agent || "claude"/' "$OUT/src/session-runtime.js"
grep -qF 'harness: s.agent || "claude"' "$OUT/src/session-runtime.js"
# New chat opens the empty chat there is (Web/pwa/chat-sync.inc.js botNewChat).
sedi 's/^      createChat({ where: defaultWhere(), cwd: defaultCwd() });$/      botNewChat();/' "$PANEL_JS"
grep -qF '      botNewChat();' "$PANEL_JS" || { echo "build.sh: the New chat patch did not apply" >&2; exit 1; }
# A live entry for a new conversation names the chat that started it (`tab`): the host sends it
# before that chat hears its id from claude, so the chat's own row is the conversation, and a
# past row for it was a second row for one chat (Web/pwa/chat-sync.inc.js keeps the same rule).
sedi 's/^          if (known.has(s.sessionId) || seen.has(s.sessionId)) continue;$/          if (known.has(s.sessionId) || seen.has(s.sessionId) || (s.tab \&\& (prefs.tabs || []).some((t) => t.id === s.tab))) continue;/' "$OUT/src/session-runtime.js"
grep -qF '(s.tab && (prefs.tabs || []).some((t) => t.id === s.tab))' "$OUT/src/session-runtime.js" || { echo "build.sh: the live entry patch did not apply" >&2; exit 1; }

# Save the latest complete exchange, even when the user never scrolls.
sedi 's/^  function endTurn(chat, result) {$/  function endTurn(chat, result) { if (chat.id === activeId) saveLastViewSoon();/' "$PANEL_JS"
sedi 's/^  function resetChatSession(chat) {$/  function resetChatSession(chat) { forgetViews(v => v.key === viewKey(chat));/' "$PANEL_JS"
sedi 's/^    const fromId = activeId;$/    const fromId = activeId; if (fromId \&\& fromId !== id \&\& saveViewTimer) saveLastView();/' "$PANEL_JS"
grep -qF 'if (chat.id === activeId) saveLastViewSoon();' "$PANEL_JS"
grep -qF 'forgetViews(v => v.key === viewKey(chat))' "$PANEL_JS"
grep -qF 'fromId !== id && saveViewTimer' "$PANEL_JS"

# Both layouts show one heading. The sidebar still renders all chat entries.
sedi '/^  function renderTabs() {$/,/^  }$/s/^    for (const id of order) {$/    for (const id of order) { if (id !== activeId) continue;/' "$PANEL_JS"
grep -qF 'for (const id of order) { if (id !== activeId) continue;' "$PANEL_JS"
sedi '/^  function renderChatMenuList() {$/,/^  }$/ {
  /^    list.innerHTML = "";$/d
  s/^    if (!rows.length) {$/    if (!rows.length) { list.replaceChildren();/
  /^    let bucket = null;$/,/^    list.scrollTop = scrollTop;$/c\
    const visibleCount = rows.filter((entry) => entry.open).length + historyVisibleLimit;\
    botPaintRows(list, rows.slice(0, visibleCount));\
    if (list.scrollTop !== scrollTop) list.scrollTop = scrollTop;
}' "$PANEL_JS"
grep -qF 'botPaintRows(list, rows.slice(0, visibleCount))' "$PANEL_JS"
sedi '/^  function applySharedPrefs(prefs) {$/,/^  }$/s/^      history = prefs.history || \[\];$/      history = botSameItems(prefs.history || []);/' "$PANEL_JS"
grep -qF 'history = botSameItems(prefs.history || []);' "$PANEL_JS" || { echo "build.sh: the shared prefs patch did not apply" >&2; exit 1; }

# Keep actionable history errors and the older-page button. Placeholder
# messages live outside the transcript so replay and scrolling ignore them.
sedi 's/chat.historyRequest ? "Loading messages…"/chat.historyRequest ? ""/
  s/^    chat.messagesEl.prepend(button);$/    button.classList.toggle("bot-older", !!chat.historyCursor); chat.messagesEl.prepend(button); if (chat.id === activeId \&\& !chat.historyLoaded) syncLastView();/
  /if (chat.backgroundDeferred) els.input.placeholder = "Loading messages…";/d
  s/"Loading chats…"/""/g' "$PANEL_JS"
grep -qF 'button.classList.toggle("bot-older"' "$PANEL_JS"
# Fetch the newest three turns first. Keep the usual page when restoring a
# scroll position or interleaving shell history. Older hosts ignore recent.
sedi 's/requestId: request.id, cursor: chat.historyCursor,/requestId: request.id, cursor: chat.historyCursor, recent: request.initial \&\& savedFor(chat)?.offset == null \&\& !chat.bashHistory.length,/' "$PANEL_JS"
grep -qF 'recent: request.initial && savedFor(chat)?.offset == null' "$PANEL_JS"
sedi 's/if (!post({ type: "loadTranscript", id: chat.id, sessionId: chat.sessionId,/if (!botRequestHistory(chat, request, { type: "loadTranscript", id: chat.id, sessionId: chat.sessionId,/' "$PANEL_JS"
grep -qF 'if (!botRequestHistory(chat, request,' "$PANEL_JS"

# History newest first, about a screen at a time (Web/pwa/chat-sync.inc.js): a reply cut between
# two pages reads as one, and a page that leaves the screen short brings the one before it.
for line in '    box.prepend(fragment);' '    chat.scrollTop = box.scrollTop;'; do
  [ "$(grep -acF -- "$line" "$PANEL_JS")" = 1 ] || { echo "build.sh: '$line' is not in chat.js exactly once" >&2; exit 1; }
done
sedi '/^    box.prepend(fragment);$/a\
    botJoinPage(chat, nodes, msg);
' "$PANEL_JS"
sedi '/^    chat.scrollTop = box.scrollTop;$/a\
    setTimeout(() => botFillScreen(chat), 0);
' "$PANEL_JS"
grep -qF '    botJoinPage(chat, nodes, msg);' "$PANEL_JS" && grep -qF '    setTimeout(() => botFillScreen(chat), 0);' "$PANEL_JS" || { echo "build.sh: the history page patch did not apply" >&2; exit 1; }
# The page before comes while the reader is still screens away from it, and goes in when they pause.
sedi 's/^      if (chat.messagesEl.scrollTop < 160 \&\& chat.historyCursor) requestHistoryPage(chat);$/      if (chat.historyCursor \&\& botNearTop(chat.messagesEl)) botEarlier(chat);/
/^  function receiveHistoryPage(chat, msg) {$/,/^  }$/s/^    clearTimeout(request.timer);$/    if (botHoldPage(chat, msg)) return;\
    msg = botPageIn(chat, msg);\
&/' "$PANEL_JS"
# A chat at its end is still at its end after that, also when it is shown again (restoreScroll).
sedi '/^  function receiveHistoryPage(chat, msg) {$/,/^  }$/{
  s/^    const oldTop = box.scrollTop;$/&\
    const botAtEnd = box.clientHeight > 0 \&\& box.scrollHeight - box.scrollTop - box.clientHeight < 4 \&\& !botHolds(chat);/
  s/^      chat.stick = false;$/      if (botAtEnd) scrollToBottom(chat);\
      chat.stick = botAtEnd;/
}' "$PANEL_JS"
for line in 'if (chat.historyCursor && botNearTop(chat.messagesEl)) botEarlier(chat);' '    if (botHoldPage(chat, msg)) return;' '    msg = botPageIn(chat, msg);' '    const botAtEnd = box.clientHeight > 0' '      chat.stick = botAtEnd;'; do
  [ "$(grep -acF -- "$line" "$PANEL_JS")" = 1 ] || { echo "build.sh: the patch '$line' did not apply" >&2; exit 1; }
done

# A turn joined halfway (Web/pwa/chat-sync.inc.js botJoinLive): its start from the history and the
# steps that come live are one reply.
for line in '    const prev = chat.currentAssistantBody || lastTailAssistantBody(chat);' '    const row = el("div", "msg msg-assistant");' '    if (row && !row.parentNode) append(chat, row);' \
    '    return node;' '    replayTranscript(page, events);' '    if (!entry) return;' '    setTimeout(() => botFillScreen(chat), 0);'; do
  [ "$(grep -acF -- "$line" "$PANEL_JS")" -ge 1 ] || { echo "build.sh: '$line' is not in chat.js" >&2; exit 1; }
done
sedi '/^  function ensureAssistantBody(chat, messageId) {$/,/^  }$/{
  s/^    const prev = chat.currentAssistantBody || lastTailAssistantBody(chat);$/    const prev = botLiveBody(chat, chat.currentAssistantBody || lastTailAssistantBody(chat));/
  s/^    const row = el("div", "msg msg-assistant");$/& row.botLive = botPageDue(chat);/
}
/^  function attachAssistantRow(chat, body) {$/,/^  }$/s/^    if (row \&\& !row.parentNode) append(chat, row);$/    if (row \&\& !row.parentNode) { append(chat, row); botLiveShown(chat, row); }/
/^  function addText(chat, body, text) {$/,/^  }$/s/^    return node;$/    node.botWords = chat.currentAssistantId + "\\n" + text;\
&/
/^  function fillToolResult(chat, toolUseId, content, isError) {$/,/^  }$/s/^    if (!entry) return;$/    if (!entry) return botLateResult(chat, toolUseId, content, isError);/
/^  function receiveHistoryPage(chat, msg) {$/,/^  }$/{
  s/^    replayTranscript(page, events);$/    replayTranscript(page, request.initial ? botNotLive(chat, events) : events);/
  s/^    setTimeout(() => botFillScreen(chat), 0);$/    if (request.initial) { botJoinLive(chat, page); chat.scrollTop = box.scrollTop; }\
&/
}' "$PANEL_JS"
for line in 'botLiveBody(chat, chat.currentAssistantBody ||' 'row.botLive = botPageDue(chat);' 'append(chat, row); botLiveShown(chat, row);' 'node.botWords = chat.currentAssistantId + "\n" + text;' \
    'return botLateResult(chat, toolUseId, content, isError);' 'request.initial ? botNotLive(chat, events) : events' 'if (request.initial) { botJoinLive(chat, page);'; do
  [ "$(grep -acF -- "$line" "$PANEL_JS")" = 1 ] || { echo "build.sh: the patch '$line' did not apply" >&2; exit 1; }
done

# On a phone the chat follows an answer only when its reader is at the end by choice, as in the
# ChatGPT app (phone.js, holds): Studio follows whenever the end is within 80 px. What it does on
# its own (an ask, a chat being opened) still goes to the end.
sedi 's/atBottom(chat)) scrollToBottom(chat);/atBottom(chat) \&\& !botHolds(chat)) scrollToBottom(chat);/
s/^    if (stick \&\& chat.id === activeId) scrollToBottom(chat);$/    if (stick \&\& chat.id === activeId \&\& !botHolds(chat)) scrollToBottom(chat);/
s/^    if (stick) scrollToBottom(chat);$/    if (stick \&\& !botHolds(chat)) scrollToBottom(chat);/
/^  function scrollToBottom(chat) {$/i\
  const botHolds = (chat) => !!globalThis.__botPhone?.holds?.(chat.messagesEl);
' "$PANEL_JS"
[ "$(grep -acF '!botHolds(chat)) scrollToBottom(chat);' "$PANEL_JS")" -ge 11 ] && grep -qF 'const botHolds =' "$PANEL_JS" && ! grep -aE '(atBottom\(chat\)|if \(stick)\) scrollToBottom' "$PANEL_JS" || { echo "build.sh: the follow patch did not apply" >&2; exit 1; }

# Let users pick files while connecting and keep the draft until the upload finishes.
sedi 's/^  async function stashFile(chat, file) {$/  async function stashFile(chat, file) { if (!hostReady || !connected || backgroundRestoring) return waitForFileHost(chat, file);/' "$PANEL_JS"
sedi 's/^  async function sendPrompt() {$/  async function sendPrompt() { if (pendingFiles.size) return globalThis.__botPhone.toast("Wait for the attachment or cancel it to send.");/' "$PANEL_JS"
sedi 's/^      case "fileStashed":$/      case "fileStashed": if (String(msg.reqId).startsWith("pending:") \&\& !finishPendingFile(msg.reqId)) break;/' "$PANEL_JS"
for line in 'return waitForFileHost(chat, file)' 'if (pendingFiles.size)' '!finishPendingFile(msg.reqId)'; do
  grep -qF "$line" "$PANEL_JS"
done

# The worker excludes replay, exit and interrupted turns. The panel's own unseen flag
# also gets set by endTurn(null) and by restored background sessions.
sedi 's/return !!chat.unseen || workerUnread.has(chat.id)/return workerUnread.has(chat.id)/' "$PANEL_JS"
sedi 's/return !document.hidden \&\& connected \&\& !backgroundRestoring/return !globalThis.__botHidden() \&\& connected \&\& !backgroundRestoring/' "$PANEL_JS"
grep -qF 'return !globalThis.__botHidden()' "$PANEL_JS"
# Kanban, Files or a page of Bots over the chat (Web/pwa/sections.inc.js): nobody sees the chat.
sedi 's/return !globalThis.__botHidden() \&\& connected/return !globalThis.__botHidden() \&\& !document.body.dataset.page \&\& connected/' "$PANEL_JS"
grep -qF '!document.body.dataset.page && connected' "$PANEL_JS"
grep -qF 'return workerUnread.has(chat.id)' "$PANEL_JS"

# A bot's chat (Web/pwa/bot-turns.inc.js, bots.inc.js): a routine's run or another bot's message is a
# gray line, not the user's words; a model or an effort picked there is the bot's own.
sedi '/^  function userBubble(chat, text, attachments, opts) {$/a\
    const botRow = botTurnRow(chat, text, opts);\
    if (botRow) return botRow;\
    text = botNoNote(text);
' "$PANEL_JS"
sedi 's/^  function scheduleSessionRestart(chat) {$/  function scheduleSessionRestart(chat) {\
    if (botKeepChoice(chat)) return;/' "$PANEL_JS"
sedi 's/"Write a message to queue" : PLACEHOLDER_NORMAL;/"Write a message to queue" : botPlaceholder(chat) || PLACEHOLDER_NORMAL;/' "$PANEL_JS"
grep -qF 'botPlaceholder(chat) || PLACEHOLDER_NORMAL' "$PANEL_JS"
[ "$(grep -acE '^    (const botRow = botTurnRow\(chat, text, opts\);|text = botNoNote\(text\);|if \(botKeepChoice\(chat\)\) return;)$' "$PANEL_JS")" = 3 ] || { echo "build.sh: the bots' patch did not apply" >&2; exit 1; }

# The dots go by the host's word (Web/pwa/dots.inc.js), on past chats' rows too.
for fn in paintTabDot renderTabs; do
  sedi "/^  function $fn(/,/^  }\$/{
    s/ tabDotWaiting(chat)/ botDotWaiting(chat)/
    s/ tabDotRunning(chat)/ botDotRunning(chat)/
    s/ tabDotUnseen(chat)/ botDotUnseen(chat)/
  }" "$PANEL_JS"
done
sedi '/^  function updateTabDots() {$/,/^  }$/s/^    window.dispatchEvent(new Event("rk-chat-view"));$/    botPaintPastDots(); window.dispatchEvent(new Event("rk-chat-view"));/' "$PANEL_JS"
[ "$(grep -acE ' botDot(Waiting|Running|Unseen)\(chat\)' "$PANEL_JS")" = 6 ] && [ "$(grep -acF 'botPaintPastDots(); window' "$PANEL_JS")" = 1 ] || { echo "build.sh: the dots patch did not apply" >&2; exit 1; }
# Keep the previous transcript on screen until its replacement has rendered.
sedi '/^    box.prepend(fragment);$/i\
    botFinishRefresh(chat, fragment, msg, request, page);
' "$PANEL_JS"
grep -qF '    botFinishRefresh(chat, fragment, msg, request, page);' "$PANEL_JS"
sedi 's/const anchor = \[...box.children\].find((node) => node !== chat.historyNav/const anchor = [...box.children].find((node) => !chat.botPrevious?.has(node) \&\& node !== chat.historyNav/' "$PANEL_JS"
grep -qF '!chat.botPrevious?.has(node)' "$PANEL_JS"

# A chat opens with the page kept on this device, then asks the host for a newer one
# (Web/pwa/kept-pages.inc.js): the first request goes again for a kept page, the host's snapshot
# leaves such a page on screen, and a turn is edited or marked read only once the page is confirmed.
one() { [ "$(grep -acF -- "$1" "$PANEL_JS")" = 1 ] || { echo "build.sh: '$1' is not in chat.js exactly once" >&2; exit 1; }; }
for line in '    if (!chat || chat.id !== activeId || chat.replayed) return;' '    if (chat.historyRequest || !chat.sessionId || (chat.historyLoaded && !chat.historyCursor)) return;' \
    'initial: !chat.historyLoaded, parts: [], timer: null };' 'cursor: chat.historyCursor, recent: request.initial' '    if (chat.historyRequest !== request || !chats.has(chat.id)) return;' \
    '    if (msg.error || !Array.isArray(msg.events)) { historyFailed(chat, request); return; }' '    if (chat.harness === "codex" && !confirmed) return;' \
    '!chat.historyRequest && !chat.historyError && chat.messagesEl?.childElementCount' '        const chat = makeChat({ ...old, id: state.id, harness: state.agent,' '        if (old) {' \
    '  function resetChatSession(chat) { forgetViews(v => v.key === viewKey(chat));'; do one "$line"; done
sedi 's/^    if (!chat || chat.id !== activeId || chat.replayed) return;$/    botPaintKept(chat);\
&/
  s/^    if (chat.historyRequest || !chat.sessionId || (chat.historyLoaded \&\& !chat.historyCursor)) return;$/    if (chat.historyRequest || !chat.sessionId || (chat.historyLoaded \&\& !chat.historyCursor \&\& !chat.botKept) || !botMayAsk(chat)) return;/
  s/initial: !chat.historyLoaded, parts: \[\], timer: null };/initial: !chat.historyLoaded || !!chat.botKept, parts: [], timer: null };/
  s/cursor: chat.historyCursor, recent: request.initial/cursor: chat.botKept ? null : chat.historyCursor, recent: request.initial/
  s/^    if (chat.historyRequest !== request || !chats.has(chat.id)) return;$/    if (chat.historyRequest !== request || !chats.has(chat.id) || botKeptFailed(chat, request)) return;/
  s/^    if (msg.error || !Array.isArray(msg.events)) { historyFailed(chat, request); return; }$/&\
    if (chat.botKept \&\& botSettle(chat, msg, request)) return;/
  s/^    if (chat.harness === "codex" \&\& !confirmed) return;$/&\
    if (chat.botKept \&\& !confirmed) return botHoldEdit(chat, turnIndex, newText, attachments);/
  s/!chat.historyRequest \&\& !chat.historyError \&\& chat.messagesEl?.childElementCount/!chat.historyRequest \&\& !chat.botKept \&\& !chat.historyError \&\& chat.messagesEl?.childElementCount/
  s/^        const chat = makeChat({ ...old, id: state.id, harness: state.agent,$/        const chat = botHeld(old, state) || makeChat({ ...old, id: state.id, harness: state.agent,/
  s/^        if (old) {$/        if (old === chat) { \/* its kept page stays *\/ } else if (old) {/
  s/^  function resetChatSession(chat) { forgetViews(v => v.key === viewKey(chat));$/& chat.botKept = chat.botEdit = null;/' "$PANEL_JS"
# The button above a kept page stays as it is while the host is asked.
sedi '/^  function requestHistoryPage(chat) {$/,/^  }$/s/^    historyNav(chat);$/    if (!chat.botKept) historyNav(chat);/' "$PANEL_JS"
for line in '    botPaintKept(chat);' '!chat.botKept) || !botMayAsk(chat)) return;' 'initial: !chat.historyLoaded || !!chat.botKept,' 'cursor: chat.botKept ? null : chat.historyCursor,' 'botKeptFailed(chat, request)) return;' \
    'if (chat.botKept && botSettle(chat, msg, request)) return;' 'if (chat.botKept && !confirmed) return botHoldEdit(' '!chat.historyRequest && !chat.botKept && !chat.historyError' \
    'const chat = botHeld(old, state) || makeChat({' 'if (old === chat) {' 'chat.botKept = chat.botEdit = null;' '    if (!chat.botKept) historyNav(chat);'; do one "$line"; done

# The mouse opens a chat as it presses its row (app.js), and the list goes by time: a row dragged to
# another place went back to its own.
sedi '/^  function makeChatMenuRowReorderable(row, id) {$/,/^  }$/s/ || e.pointerType === "touch" || chatMenuRename/ || globalThis.__botChatOrder || chatMenuRename/' "$PANEL_JS"
one '|| globalThis.__botChatOrder || chatMenuRename'

# A chat opened from the list drew the list and the tabs twice, with a layout each: setActive
# draws them.
sedi '/^  function createChat(opts, { activate = true } = {}) {$/,/^  }$/s/^    renderTabs();$/    if (!activate) renderTabs();/' "$PANEL_JS"
one '    if (!activate) renderTabs();'
# It also saved the whole list of chats three times before the first frame. Once, a moment later
# (savePrefsSoon, as for typing; leaving the page saves what waits).
sedi '/^  function createChat(opts, { activate = true } = {}) {$/,/^  }$/s/^    savePrefs();$/    savePrefsSoon();/
  /^  function setActive(id) {$/,/^  }$/s/^    savePrefs();$/    savePrefsSoon();/
  /^  function reopenFromHistory(item) {/,/^  }$/s/^    savePrefs();$/    savePrefsSoon();/' "$PANEL_JS"
for fn in createChat setActive reopenFromHistory; do
  sed -n "/^  function $fn(/,/^  }\$/p" "$PANEL_JS" | grep -qx '    savePrefsSoon();' || { echo "build.sh: the save patch did not apply to $fn()" >&2; exit 1; }
done

# The message box of a chat that is live on the host is inert for the moment its state takes to
# come over, just when a click on the chat focuses it: give it the focus then.
one '    if (els.composerBox) els.composerBox.inert = !!chat.backgroundDeferred;'
sedi 's/^    if (els.composerBox) els.composerBox.inert = !!chat.backgroundDeferred;$/    const wasInert = els.composerBox?.inert;\
&\
    if (wasInert \&\& !chat.backgroundDeferred \&\& chatMenuIsDocked() \&\& document.activeElement === document.body) els.input.focus({ preventScroll: true });/' "$PANEL_JS"
one '    const wasInert = els.composerBox?.inert;'

# One chat list in every app (Web/pwa/chat-sync.inc.js, host/src/chat_book.rs): a chat reopened
# from the list opens under the host's chat for that conversation (or the one open here already);
# a name given and a chat removed here go to the host (Web/bot/worker.js).
for line in '  function reopenFromHistory(item) {' '    target.titleEdited = true;' '        history = history.filter((h) => h !== entry.item);' '    const chat = createChat({ title: item.title, where: item.where,'; do
  [ "$(grep -acF "$line" "$PANEL_JS")" = 1 ] || { echo "build.sh: '$line' is not in chat.js exactly once" >&2; exit 1; }
done
sedi 's/^  function reopenFromHistory(item) {$/  function reopenFromHistory(item) { const held = botOpenFor(item.sessionId); if (held) { history = history.filter((h) => h !== item); setActive(held.id); savePrefs(); return held; }/' "$PANEL_JS"
sedi 's/^    const chat = createChat({ title: item.title, where: item.where,/    const chat = createChat({ id: botTabFor(item.sessionId), title: item.title, where: item.where,/' "$PANEL_JS"
sedi 's/^    target.titleEdited = true;$/    target.titleEdited = true; globalThis.__botRenamed?.(target);/' "$PANEL_JS"
sedi 's/^        history = history.filter((h) => h !== entry.item);$/        globalThis.__botForget?.(entry.item); history = history.filter((h) => h !== entry.item);/' "$PANEL_JS"
for line in 'const held = botOpenFor(item.sessionId);' 'createChat({ id: botTabFor(item.sessionId),' 'globalThis.__botRenamed?.(target);' 'globalThis.__botForget?.(entry.item);'; do
  grep -qF "$line" "$PANEL_JS" || { echo "build.sh: the chat list patch '$line' did not apply" >&2; exit 1; }
done

# Files an agent names in a reply (Web/pwa/chat-sync.inc.js __botInlineText): ChatGPT's sandbox:
# links and ![alt](path) pictures, before render.js reads the text.
RENDER_JS="$OUT/src/panel/render.js"
[ "$(grep -c '^  function inlineMarkdown(text, links = true) {$' "$RENDER_JS")" = 1 ] || { echo "build.sh: inlineMarkdown() is not in render.js exactly once" >&2; exit 1; }
sedi 's/^  function inlineMarkdown(text, links = true) {$/  function inlineMarkdown(text, links = true) { if (links \&\& globalThis.__botInlineText) text = globalThis.__botInlineText(String(text == null ? "" : text));/' "$RENDER_JS"
grep -qF 'globalThis.__botInlineText(String(' "$RENDER_JS" || { echo "build.sh: the render.js patch did not apply" >&2; exit 1; }

# A cloud chat whose claude ended while no turn ran (the host restarted for an update, the bridge
# dropped, or the same chat opened on another device took it over) is not broken: it starts again
# when the tab shows or on the next prompt. Studio showed "Claude Code couldn't connect" in every
# such chat; keep that card for a claude that ends in the middle of a turn.
EXIT_LINE='          if (chat.suppressExitNote || chat.sessionFailure || msg.quiet) {'
grep -qF "$EXIT_LINE" "$PANEL_JS" || { echo "build.sh: the exit card's condition not found in chat.js" >&2; exit 1; }
sedi 's/^          if (chat.suppressExitNote || chat.sessionFailure || msg.quiet) {$/          if (chat.suppressExitNote || chat.sessionFailure || msg.quiet || (msg.where === "cloud" \&\& !chat.turnRunning)) {/' "$PANEL_JS"
grep -qF '|| msg.quiet || (msg.where === "cloud" && !chat.turnRunning)) {' "$PANEL_JS" || { echo "build.sh: the exit card patch did not apply" >&2; exit 1; }

# A dropped connection is not a chat that stopped: the host's claude goes on with the turn, and
# the panel connects again and takes the chat back from the host's snapshot (its port's
# onDisconnect keeps the chats; backgroundRestoreEnd says "Host disconnected mid-turn." only when
# the host no longer has the chat). cloud.js still ended every cloud chat first, so a chat with a
# turn running showed "Claude Code couldn't connect" over a turn that was fine. Without a helper
# on this computer (always, here) the whole port closes right after: leave the chats to that.
CLOUD_JS="$OUT/src/cloud.js"
[ "$(grep -c '^        endCloudChats();$' "$CLOUD_JS")" = 1 ] || { echo "build.sh: the cloud's onDisconnect endCloudChats() not found in cloud.js" >&2; exit 1; }
sedi 's/^        endCloudChats();$/        if (!localGone) endCloudChats();/' "$CLOUD_JS"
grep -qF '        if (!localGone) endCloudChats();' "$CLOUD_JS" || { echo "build.sh: the endCloudChats patch did not apply" >&2; exit 1; }
# A prompt that went into a connection already dead goes again after the reconnect
# (Web/pwa/resend.inc.js): each cloud prompt carries a promptId, the host acks it (promptAck)
# and lists each chat's last ids in its snapshot, which session-runtime.js passes on.
for line in '    if (!post({ type: "prompt", id: chat.id, text: sentText, images, messageId })) {' '  function onHostMessage(msg) {' \
    '        if (!chat.backgroundDeferred && chat.started && !chat.turnRunning && !state.failed && !chat.permCards.size) dispatchNextQueued(chat);' \
    '    chat.historyLoaded = true;' '      const restoredIds = new Set(backgroundRestoreStates.map((state) => state.id));'; do
  [ "$(grep -acF -- "$line" "$PANEL_JS")" = 1 ] || { echo "build.sh: '$line' is not in chat.js exactly once" >&2; exit 1; }
done
sedi 's/^    if (!post({ type: "prompt", id: chat.id, text: sentText, images, messageId })) {$/    if (!post({ type: "prompt", id: chat.id, text: sentText, images, messageId, promptId: botPromptOut(chat, { text, contexts: contexts.slice(), attachments: attachments.slice(), silent }, prompt.promptId) })) { botUnacked.delete(chat.id);/' "$PANEL_JS"
sedi 's/^  function onHostMessage(msg) {$/  function onHostMessage(msg) { if (botPromptHeard(msg)) return;/' "$PANEL_JS"
sedi 's/^        if (!chat.backgroundDeferred \&\& chat.started \&\& !chat.turnRunning \&\& !state.failed \&\& !chat.permCards.size) dispatchNextQueued(chat);$/        botCheckLost(chat, state);\
&/' "$PANEL_JS"
sedi 's/^    chat.historyLoaded = true;$/    chat.historyLoaded = true; setTimeout(() => botResendLost(chat), 0);/' "$PANEL_JS"
sedi 's/^      const restoredIds = new Set(backgroundRestoreStates.map((state) => state.id));$/& if (!backgroundRestorePartial) botForgetMissing(restoredIds);/' "$PANEL_JS"
for line in 'promptId: botPromptOut(chat, {' 'function onHostMessage(msg) { if (botPromptHeard(msg)) return;' '        botCheckLost(chat, state);' 'chat.historyLoaded = true; setTimeout(() => botResendLost(chat), 0);' 'if (!backgroundRestorePartial) botForgetMissing(restoredIds);'; do
  grep -qF -- "$line" "$PANEL_JS" || { echo "build.sh: the resend patch '$line' did not apply" >&2; exit 1; }
done
# A chat's claude starts when the user is about to write, not for every tab shown, and the chat says
# when a prompt waits for one (Web/pwa/start.inc.js). Older hosts ignore `lazy` and chatWake.
for line in '      type: "start",' '      const compacting = !!chat.compacting;' '        word.textContent = `${chat.statusWord || "Compacting"}…`;'; do
  [ "$(grep -acF -- "$line" "$PANEL_JS")" = 1 ] || { echo "build.sh: '$line' is not in chat.js exactly once" >&2; exit 1; }
done
sedi 's/^      type: "start",$/      type: "start", lazy: true,/' "$PANEL_JS"
sedi 's/^      const compacting = !!chat.compacting;$/      const compacting = !!chat.compacting || !!chat.botStarting;/' "$PANEL_JS"
sedi 's/^        word.textContent = `${chat.statusWord || "Compacting"}…`;$/        word.textContent = chat.botStarting ? `Starting ${botFace(chat) === "pi" ? "Pi" : "Claude"}…` : `${chat.statusWord || "Compacting"}…`;/' "$PANEL_JS"
sedi 's/^  function onHostMessage(msg) { if (botPromptHeard(msg)) return;$/  function onHostMessage(msg) { if (botPromptHeard(msg) || botStartHeard(msg)) return;/' "$PANEL_JS"
for line in 'type: "start", lazy: true,' '|| !!chat.botStarting;' '? `Starting ${botFace(chat) === "pi" ? "Pi" : "Claude"}…` :' '|| botStartHeard(msg)) return;'; do
  grep -qF -- "$line" "$PANEL_JS" || { echo "build.sh: the start patch '$line' did not apply" >&2; exit 1; }
done
RUNTIME="$OUT/src/session-runtime.js"
for line in '        s.turnIds = new Set(state.turnIds || []);' '    fromDaemon: !!s.fromDaemon });'; do
  [ "$(grep -cF -- "$line" "$RUNTIME")" = 1 ] || { echo "build.sh: '$line' is not in session-runtime.js exactly once" >&2; exit 1; }
done
sedi 's/^        s.turnIds = new Set(state.turnIds || \[\]);$/& s.promptIds = state.promptIds;/' "$RUNTIME"
sedi 's/^    fromDaemon: !!s.fromDaemon });$/    fromDaemon: !!s.fromDaemon, promptIds: s.promptIds });/' "$RUNTIME"
grep -qF 's.promptIds = state.promptIds;' "$RUNTIME" && grep -qF 'promptIds: s.promptIds });' "$RUNTIME" || { echo "build.sh: the promptIds patch did not apply" >&2; exit 1; }
# A turn another app started, or claude itself, runs here too: opening the chat shows it going.
sedi 's/^    if (msg.type === "hostPlaces") {$/    if (msg.type === "chatStates") {\
      for (const [id, c] of Object.entries(msg.chats || {})) {\
        const s = r.sessions.get(id);\
        if (!s) continue;\
        if (c.running) startTurn(s, c.turnStartedAt); else s.running = false;\
        if (r.restored) for (const panel of panels()) if (deferredReplays.get(panel)?.has(id)) sendDeferredState(panel, s);\
      }\
      update();\
      return;\
    }\
&/' "$RUNTIME"
[ "$(grep -cF 'if (msg.type === "chatStates") {' "$RUNTIME")" = 1 ] || { echo "build.sh: the chatStates patch did not apply" >&2; exit 1; }
# After 10 s without a host Studio takes the restore as done, for old hosts that never say so. Every
# host here says it, and a slow reconnect does take longer (a sandbox that wakes): the panel then
# gave up the turns that still ran and the prompt that went last, and passed over the real restore.
RESTORE_TIMER='    r.restoreTimer = setTimeout(() => receive(r, { type: "daemonRestoreDone" }), 10000);'
[ "$(grep -cF -- "$RESTORE_TIMER" "$RUNTIME")" = 1 ] || { echo "build.sh: the restore timer not found in session-runtime.js" >&2; exit 1; }
sedi '/^    r.restoreTimer = setTimeout(() => receive(r, { type: "daemonRestoreDone" }), 10000);$/d' "$RUNTIME"
if grep -qF 'r.restoreTimer = setTimeout' "$RUNTIME"; then echo "build.sh: the restore timer is still in session-runtime.js" >&2; exit 1; fi

# Claude's sign-in on the project's Agents page (Web/bot/worker.js) sends authUrl with paste:
# the card shows the code field at once (__botPasteLogin, Web/pwa/chat-sync.inc.js).
AUTH_LINE='        if (chat) loginShowUrl(chat, msg.url, msg.code);'
grep -qF "$AUTH_LINE" "$PANEL_JS" || { echo "build.sh: authUrl's line not found in chat.js" >&2; exit 1; }
sedi 's/^        if (chat) loginShowUrl(chat, msg.url, msg.code);$/        if (chat) { loginShowUrl(chat, msg.url, msg.code); if (msg.paste) globalThis.__botPasteLogin?.(chat); }/' "$PANEL_JS"
grep -qF 'if (msg.paste) globalThis.__botPasteLogin?.(chat); }' "$PANEL_JS" || { echo "build.sh: the authUrl patch did not apply" >&2; exit 1; }

# Connecting (Web/pwa/connect.inc.js, spliced in before the port): the saved address is opened at
# once and checked beside it; ensure() is for the first time and for when that fails.
for line in '  // ---- the port session-runtime.js uses --------------------------------------------' '    let ws = null, closed = false, ping = null;' \
    '      const socket = new WebSocket(url);' '        for (const msg of queue.splice(0)) socket.send(JSON.stringify(msg));' '        socket.send(JSON.stringify({ type: "cloudHello" }));' \
    '        socket.send(JSON.stringify({ type: "cloudConfig", idleMinutes: idleMinutes() }));' '        transientFails = 0;' '        let url = await ensure();' '          await open(url);' \
    '      await runSetup(sb.id);' '    step(steps, HOST_LABEL, state.hostVersion || "", "done");' '    if (!auth?.accessToken) { setStatus({ phase: "signedOut" }); throw new CloudError("Sign in with Lizard to use the cloud.", "SIGNED_OUT"); }' \
    '  function setStatus(next) {' '    if (!composites.size) return false;' '        if (transient && ++transientFails < 4) {' '        if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));' \
    '  function cloudPort() {' '    ports.add(port);' '    const fail = (reason) => {' '    ready, isCloud, storeKey, syncsChats,' '  async function handle(msg) {' '    await ready;' '      if (closed || cloud || !isCloud()) return;'; do
  grep -qF -- "$line" "$CLOUD_JS" || { echo "build.sh: '$line' not found in cloud.js (Web/pwa/connect.inc.js)" >&2; exit 1; }
done
at=$(grep -n '^  // ---- the port session-runtime.js uses -' "$CLOUD_JS" | cut -d: -f1)
{ head -n $((at - 1)) "$CLOUD_JS"; cat "$WEB/pwa/connect.inc.js"; tail -n +"$at" "$CLOUD_JS"; } > "$CLOUD_JS.inc" && mv "$CLOUD_JS.inc" "$CLOUD_JS"
sedi 's/^    let ws = null, closed = false, ping = null;$/    let ws = null, closed = false, ping = null, trying = null, triedAt = 0;/' "$CLOUD_JS"
# app.js opened the first connection already (__botSocket): take it over when the address is the same.
sedi 's/^      const socket = new WebSocket(url);$/      const socket = trying = globalThis.__botSocket?.(url) || new WebSocket(url); triedAt = Date.now();/' "$CLOUD_JS"
sedi 's/^        for (const msg of queue.splice(0)) socket.send(JSON.stringify(msg));$/        for (const msg of queue.splice(0)) botSend(socket, msg);/' "$CLOUD_JS"
sedi 's/^        socket.send(JSON.stringify({ type: "cloudHello" }));$/        botSend(socket, { type: "cloudHello" });/' "$CLOUD_JS"
sedi 's/^        socket.send(JSON.stringify({ type: "cloudConfig", idleMinutes: idleMinutes() }));$/        botSend(socket, botConfig());/' "$CLOUD_JS"
sedi 's/^        transientFails = 0;$/        transientFails = 0; botUpAt = Date.now();\
        port.botTest = botTester(() => pongs ? lastPong : Infinity, () => { try { socket.send('\''{"type":"cloudPing"}'\''); } catch (_) {} }, lost, () => socket.bufferedAmount, () => port.botBigAt || 0);/' "$CLOUD_JS"
# A prompt into a line that died unseen: find out now, so it goes again soon (resend.inc.js).
sedi 's/^        if (ws \&\& ws.readyState === 1) ws.send(JSON.stringify(msg));$/        if (ws \&\& ws.readyState === 1) { const text = JSON.stringify(msg); ws.send(text); if (text.length > BOT_BIG) port.botBigAt = Date.now(); if (msg.type === "prompt" \&\& !msg.images?.length) port.botTest?.(4000); }/' "$CLOUD_JS"
sedi '/^  function cloudPort() {$/,/^    ports.add(port);$/s/^    const fail = (reason) => {$/    port.botHurry = () => { if (trying \&\& Date.now() - triedAt > 3000) try { trying.close(); } catch (_) {} };\
    const giveUp = (reason) => {\
      if (closed) return;\
      try { trying?.close(); } catch (_) {}\
      if (ws) { setStatus({ phase: "reconnecting" }); fail(reason); }\
    };\
    const fail = (reason) => {/' "$CLOUD_JS"
sedi '/^        let url = await ensure();$/,/^        }$/c\
        await botConnect(open, () => closed, giveUp);
' "$CLOUD_JS"
sedi 's/^      await runSetup(sb.id);$/      await botSetup(sb.id);/' "$CLOUD_JS"
sedi 's/^    step(steps, HOST_LABEL, state.hostVersion || "", "done");$/    step(steps, HOST_LABEL, state.hostVersion || "", botSettingUp ? "run" : "done");/' "$CLOUD_JS"
sedi 's/^    if (!auth?.accessToken) { setStatus({ phase: "signedOut" }); throw/    if (auth?.accessToken) await botHome();\
&/' "$CLOUD_JS"
sedi 's/^  function setStatus(next) {$/  function setStatus(next) { if (["setup", "waking", "connecting"].includes(next.phase) \&\& botOpen()) return;/' "$CLOUD_JS"
# Blips come quicker now: an error shows once they last, not after four of them.
sedi 's/^        if (transient \&\& ++transientFails < 4) {$/        if (transient \&\& (++transientFails < 4 || Date.now() - botDownAt < 15000)) {/' "$CLOUD_JS"
# There is no helper on this computer (shim.js connectNative says so in a moment). Studio starts the
# cloud before it knows; app.js's socket may hold the whole restore already, and what came before
# "no helper" was taken for a second host's and dropped, for 10 s.
sedi 's/^      if (closed || cloud || !isCloud()) return;$/      if (closed || cloud || !localGone || !isCloud()) return;/' "$CLOUD_JS"
# Changes the user asks for wait for the workspace check; reading the state does not.
sedi '/^  async function handle(msg) {$/,/^    try {$/s/^    await ready;$/    await ready; if (msg.action !== "state") await botHome();/' "$CLOUD_JS"
# Asleep (connect.inc.js): the host's close, a sandbox found asleep with nobody here, Pause now, and
# what the user asks for.
for line in '        if (ev.code === 4009) {' '    if (sb.status === "paused" || sb.status === "pausing") {' '        else queue.push(msg);' '          if (state.sandboxId) await api("POST", `/api/sandboxes/${state.sandboxId}/pause`, {});' \
    '        if (msg.type === "cloudConnect") { if (!cloud) startCloud(); return; }' '    await ready; if (msg.action !== "state") await botHome();'; do
  [ "$(grep -cF -- "$line" "$CLOUD_JS")" = 1 ] || { echo "build.sh: '$line' is not in cloud.js exactly once (Web/pwa/connect.inc.js)" >&2; exit 1; }
done
sedi 's/^        if (ev.code === 4009) {$/        if (ev.code === 4010) {\
          saveState({ lastSeenAt: Date.now() });\
          if (Date.now() - botActedAt > 20000) botFallAsleep("idle"); else setStatus({ phase: "reconnecting" });\
          fail("Asleep");\
          return;\
        }\
&/
  s/^    if (sb.status === "paused" || sb.status === "pausing") {$/&\
      if (!botAttended()) { botFallAsleep("idle"); throw new CloudError("Asleep.", "ASLEEP"); }/
  s/^        else queue.push(msg);$/        else { queue.push(msg); if (["prompt", "bashExec"].includes(msg?.type)) botWake(); }/
  s/^          if (state.sandboxId) await api("POST", `\/api\/sandboxes\/${state.sandboxId}\/pause`, {});$/          await botPauseNow();/
  s/^        if (msg.type === "cloudConnect") { if (!cloud) startCloud(); return; }$/        if (msg.type === "cloudConnect") { botWake(); if (!cloud) startCloud(); return; }/
  s/^    await ready; if (msg.action !== "state") await botHome();$/    await ready; botAsked(msg.action); if (msg.action !== "state") await botHome();/' "$CLOUD_JS"
for line in 'botFallAsleep("idle"); else setStatus' 'throw new CloudError("Asleep.", "ASLEEP"); }' '.includes(msg?.type)) botWake(); }' '          await botPauseNow();' '{ botWake(); if (!cloud) startCloud(); return; }' 'await ready; botAsked(msg.action);'; do
  [ "$(grep -cF -- "$line" "$CLOUD_JS")" = 1 ] || { echo "build.sh: the sleep patch '$line' did not apply" >&2; exit 1; }
done
# No port because the panel waits for its next try: a retry, a size or a sign-in starts it now.
sedi 's/^    if (!composites.size) return false;$/    if (!composites.size) { botReturned = 0; setTimeout(botReturn, 0); return false; }/' "$CLOUD_JS"
sedi '/^    ready, isCloud, storeKey, syncsChats,/i\
    botReturn, retryDelay, botActed,
' "$CLOUD_JS"
for line in 'trying = null, triedAt = 0;' 'globalThis.__botSocket?.(url) || new WebSocket(url)' 'for (const msg of queue.splice(0)) botSend(socket, msg);' 'botSend(socket, { type: "cloudHello" });' 'botSend(socket, botConfig());' \
    'port.botTest = botTester(' 'port.botTest?.(4000)' 'const giveUp = (reason) => {' 'await botConnect(open, () => closed, giveUp);' 'await botSetup(sb.id);' 'botSettingUp ? "run" : "done"' 'if (auth?.accessToken) await botHome();' \
    '&& botOpen()) return;' 'Date.now() - botDownAt < 15000' 'if (msg.action !== "state") await botHome();' 'cloud || !localGone || !isCloud()' 'setTimeout(botReturn, 0); return false;' '    botReturn, retryDelay, botActed,'; do
  [ "$(grep -cF -- "$line" "$CLOUD_JS")" = 1 ] || { echo "build.sh: the connect patch '$line' did not apply" >&2; exit 1; }
done
if grep -qF 'await open(url)' "$CLOUD_JS"; then echo "build.sh: Studio's connect sequence is still in cloud.js" >&2; exit 1; fi
sedi 's/let sb = known ? await sandboxInfo(state.sandboxId) : null;/let sb = known ? (await globalThis.__botInitialSandbox?.(state.sandboxId) || await sandboxInfo(state.sandboxId)) : null;/' "$CLOUD_JS"
grep -qF 'await globalThis.__botInitialSandbox?.(state.sandboxId)' "$CLOUD_JS"
sedi 's/try { sb = await waitRunning(sb.id); }/try { if (sb.status !== "running") sb = await waitRunning(sb.id); }/' "$CLOUD_JS"
grep -qF 'if (sb.status !== "running") sb = await waitRunning(sb.id)' "$CLOUD_JS"
# The panel's own wait between two connections (1.2 s, always): cloud.js knows better.
for line in '    reconnectTimer = setTimeout(connect, RECONNECT_MS);' '  function scheduleReconnect() {'; do
  [ "$(grep -acF -- "$line" "$PANEL_JS")" = 1 ] || { echo "build.sh: '$line' is not in chat.js exactly once" >&2; exit 1; }
done
sedi 's/^    reconnectTimer = setTimeout(connect, RECONNECT_MS);$/    reconnectTimer = setTimeout(connect, globalThis.StudioCloud?.retryDelay?.() ?? RECONNECT_MS);/' "$PANEL_JS"
sedi 's/^  function scheduleReconnect() {$/  globalThis.__botConnectNow = () => { if (!port \&\& started) connect(); };\
&/' "$PANEL_JS"
grep -qF 'globalThis.StudioCloud?.retryDelay?.() ?? RECONNECT_MS' "$PANEL_JS" && grep -qF 'globalThis.__botConnectNow = () =>' "$PANEL_JS" || { echo "build.sh: the reconnect patch did not apply" >&2; exit 1; }

# A reconnect leaves an idle chat's messages in place, and sends what waited (Web/pwa/resend.inc.js).
for line in '        const chat = botHeld(old, state) || makeChat({ ...old, id: state.id, harness: state.agent,' '  function maybeReplay(chat) {' \
    '    if (!chat.backgroundDeferred && chat.started && !chat.turnRunning) dispatchNextQueued(chat);' \
    '    if (chat.turnRunning || chat.sessionFailure || !connected || !hostReady) {' '    if (!Array.isArray(chat.queue) || !chat.queue.length) return;'; do
  [ "$(grep -acF -- "$line" "$PANEL_JS")" = 1 ] || { echo "build.sh: '$line' is not in chat.js exactly once" >&2; exit 1; }
done
sedi 's/^        const chat = botHeld(old, state) || makeChat({/        const chat = botHeld(old, state) || botStays(old, state) || makeChat({/' "$PANEL_JS"
sedi 's/^  function maybeReplay(chat) {$/  function maybeReplay(chat) { if (botStaysShown(chat)) return;/' "$PANEL_JS"
sedi 's/^    if (!chat.backgroundDeferred \&\& chat.started \&\& !chat.turnRunning) dispatchNextQueued(chat);$/& botSendWaiting();/' "$PANEL_JS"
sedi 's/^  function endTurn(chat, result) {/& chat.botStale = chat.botRevision;/' "$PANEL_JS"
# A chat out of sight whose turn ends sends what waits in its queue: no one else does.
one '      if (state() !== before) updateTabDots();'
sedi 's/^      if (state() !== before) updateTabDots();$/      if (state() !== before) { updateTabDots(); if (!chat.turnRunning \&\& !msg.failed \&\& chat.queue?.length) botSendWaiting(); }/' "$PANEL_JS"
sedi 's/^    if (chat.turnRunning || chat.sessionFailure || !connected || !hostReady) {$/    if (chat.turnRunning || chat.sessionFailure || !connected || !hostReady || botHold(chat)) {/' "$PANEL_JS"
sedi 's/^    if (!Array.isArray(chat.queue) || !chat.queue.length) return;$/& if (botHold(chat)) return;/' "$PANEL_JS"
for line in '!hostReady || botHold(chat)) {' 'return; if (botHold(chat)) return;' 'botHeld(old, state) || botStays(old, state) || makeChat(' 'if (botStaysShown(chat)) return;' 'dispatchNextQueued(chat); botSendWaiting();' '{ chat.botStale = chat.botRevision;' 'chat.queue?.length) botSendWaiting(); }'; do
  grep -qF -- "$line" "$PANEL_JS" || { echo "build.sh: the reconnect patch '$line' did not apply" >&2; exit 1; }
done

# app.js already loaded the shared preferences helper.
STARTUP="$OUT/src/panel/startup.js"
# The document already shows the chat list. Keep it until the panel has
# mounted its own chats, then restore any input before the host connects.
sedi 's/^    shellReady() {$/    shellReady() { if (screen.querySelector("#first-chat")) return;/' "$STARTUP"
grep -qF 'if (screen.querySelector("#first-chat")) return;' "$STARTUP"
sedi 's/^          els.root.inert = false;$/          els.root.inert = false; restoreFirstView(); botSectionsStart();/' "$PANEL_JS"
grep -qF 'els.root.inert = false; restoreFirstView(); botSectionsStart();' "$PANEL_JS"
# The sections (Web/pwa/sections.inc.js): each knows its last open chat, a chat opened from
# elsewhere brings its section, and what the panel closes or swaps by itself does not. The next
# new chat goes by the last one of the user's own, not by a bot's agent.
sedi '/^  function setActive(id) {$/,/^  }$/{
  s/^    activeId = id;$/    activeId = id; botSawActive(id);/
  s/^    if (chat.harness) lastHarness = chat.harness;$/    if (chat.harness \&\& !botIsBot(id)) lastHarness = chat.harness;/
}
s/^  function closeChat(id) {$/  function closeChat(id) { return botInPlace(() => closeChatNow(id)); }\
  function closeChatNow(id) {/
s/^      setActive(order\[order.length - 1\]);$/      botNextChat(chat);/
s/^  function applySharedPrefs(prefs) {$/  function applySharedPrefs(prefs) { return botInPlace(() => applySharedPrefsNow(prefs)); }\
  function applySharedPrefsNow(prefs) {/' "$PANEL_JS"
for line in 'activeId = id; botSawActive(id);' 'if (chat.harness && !botIsBot(id)) lastHarness' 'botInPlace(() => closeChatNow(id))' '      botNextChat(chat);' 'botInPlace(() => applySharedPrefsNow(prefs))'; do
  [ "$(grep -caF -- "$line" "$PANEL_JS")" = 1 ] || { echo "build.sh: the sections patch '$line' did not apply once" >&2; exit 1; }
done
# Of two functions with one name in this scope the later one wins, without a word.
twice=$(grep -aoE '^  (async )?function [A-Za-z0-9_$]+' "$PANEL_JS" | awk '{ print $NF }' | sort | uniq -d)
[ -z "$twice" ] || { echo "build.sh: chat.js has two functions named $twice" >&2; exit 1; }
sedi 's/"activity.js", "..\/prefs-sync.js", "cloud-panel.js"/"activity.js", "cloud-panel.js"/' "$STARTUP"
grep -qF '"activity.js", "cloud-panel.js"' "$STARTUP"

# boot.js has the scripts and the stylesheet already, asked for with the page. Studio waits for the
# window's load event, for Chrome's side panel; here that is every icon and font.
sedi 's/^  function load(tag, path) {$/  function load(tag, path) { return globalThis.__botLoad(tag, path).then(() => { timings[path + ":loaded"] = Math.round(performance.now()); });/' "$STARTUP"
sedi 's/^  if (document.readyState === "complete") afterLoad();$/  if (globalThis.__botFrame) globalThis.__botFrame().then(afterLoad);/' "$STARTUP"
for line in 'return globalThis.__botLoad(tag, path)' 'globalThis.__botFrame().then(afterLoad);'; do
  grep -qF "$line" "$STARTUP" || { echo "build.sh: the startup.js patch '$line' did not apply" >&2; exit 1; }
done

# Incognito chats (Web/pwa/incognito.inc.js): what a chat keeps of itself, what is saved of it on
# this device (never a word), no history when it closes, `start` and `runtimeAttach` naming them to
# the host, and the pocket round the composer.
for line in '          for (const t of p.tabs) {' '      titleEdited: !!opts.titleEdited,' 'closedQuestionIds: c.closedQuestionIds || [], moveNote: c.moveNote || null };' \
    '    if (!chat.empty || resumableSessionId(chat)) {' '      type: "start", lazy: true,' '    if (chat.sessionObserver || applyingSharedPrefs || chat.moving) return;' '    if (!chat || chat.harness === id) return;' \
    '    els.emptyMark.classList.toggle("hidden", !chatHasEmptyView(chats.get(activeId)));' '      <div class="composer-box">' '          <button id="send-btn" class="send-btn" title="Send" aria-label="Send"></button>' '"lastActivityAt", "moveNote"]) {' \
    'botPromptHeard(msg) || botStartHeard(msg)) return;'; do one "$line"; done
sedi 's/^          for (const t of p.tabs) {$/          for (const t of p.tabs.filter((t) => globalThis.__botIncognito.keeps(t, p.activeId))) {/
  s/^\(            const chat = makeChat({ id: t.id,\) /\1 incognito: t.incognito, /
  s/^      titleEdited: !!opts.titleEdited,$/&\
      incognito: opts.incognito,/
  s/closedQuestionIds: c.closedQuestionIds || \[\], moveNote: c.moveNote || null };$/closedQuestionIds: c.closedQuestionIds || [], moveNote: c.moveNote || null, ...botIncSaved(c) };/
  s/"lastActivityAt", "moveNote"\]) {$/"lastActivityAt", "moveNote", "incognito"]) {/
  s/^    if (!chat.empty || resumableSessionId(chat)) {$/    if (!chat.incognito \&\& (!chat.empty || resumableSessionId(chat))) {/
  s/^      type: "start", lazy: true,$/      type: "start", lazy: true, incognito: chat.incognito?.rule,/
  s/^    if (chat.sessionObserver || applyingSharedPrefs || chat.moving) return;$/    if (chat.sessionObserver || applyingSharedPrefs || chat.moving || chat.incognito \&\& (!botIncHost || chat.incognito.over)) return;/
  s/^    if (!chat || chat.harness === id) return;$/    if (!chat || chat.harness === id || botIncRefuses(chat, id)) return;/
  s/^    els.emptyMark.classList.toggle("hidden", !chatHasEmptyView(chats.get(activeId)));$/&\
    botIncPaint();/
  s/botPromptHeard(msg) || botStartHeard(msg)) return;$/botPromptHeard(msg) || botStartHeard(msg) || botIncHeard(msg)) return;/' "$PANEL_JS"
sedi 's/^      <div class="composer-box">$/      <div id="bot-pocket" class="bot-pocket"><div class="composer-box">/
/^          <button id="send-btn" class="send-btn"/{
n
n
s/^      <\/div>$/      <\/div><\/div>/
}' "$PANEL_JS"
for line in 'globalThis.__botIncognito.keeps(t, p.activeId))) {' 'const chat = makeChat({ id: t.id, incognito: t.incognito,' '      incognito: opts.incognito,' '...botIncSaved(c) };' '"moveNote", "incognito"]) {' \
    'if (!chat.incognito && (!chat.empty ||' 'incognito: chat.incognito?.rule,' 'chat.incognito && (!botIncHost || chat.incognito.over)) return;' 'botIncRefuses(chat, id)) return;' '    botIncPaint();' '|| botIncHeard(msg)) return;' \
    '<div id="bot-pocket" class="bot-pocket"><div class="composer-box">' '      </div></div>'; do
  grep -qF -- "$line" "$PANEL_JS" || { echo "build.sh: the incognito patch '$line' did not apply" >&2; exit 1; }
done
# Dictation (Web/pwa/dictation.inc.js): the microphone, left of the send button.
one '          <!-- One button for both jobs: the arrow turns into the stop square'
one '    els.send.addEventListener("click", () => {'
sedi 's/^          <!-- One button for both jobs: the arrow turns into the stop square$/          <button id="mic-btn" class="icon-btn mic-btn" type="button"><\/button>\
&/
s/^    els.send.addEventListener("click", () => {$/    globalThis.__botDictation = botDictation({ box: els.composerBox, input: els.input, wrap: els.input.parentElement, button: root.querySelector("#mic-btn"), send: els.send,\
      key: () => composerChatId, changed: autosize, submit: sendPrompt, ready: botTidyReady, tidy: botTidy, words: botDictWords, langs: botDictLangs, say: (text) => globalThis.__botPhone?.toast(text) });\
&/
s/^  function setActive(id) {$/&\
    if (id !== activeId) globalThis.__botDictation?.leave();/' "$PANEL_JS"
one '<button id="mic-btn" class="icon-btn mic-btn" type="button"></button>'
one '    if (id !== activeId) globalThis.__botDictation?.leave();'
one 'changed: autosize, submit: sendPrompt, ready: botTidyReady, tidy: botTidy,'
# The line over the composer (Web/pwa/tasks.inc.js): background work by claude's own events and the
# host's word, and the changes of the repository the chat works in.
for line in '    chat.lastEventTs = Date.now(); // feeds the sessionLooksStale idle check' '    noteToolStart(chat, block, card);' '        label: (input.command || "").split("\n")[0].slice(0, 120) || "Background command",' \
    '        isServer: server, url: port ? "localhost:" + port : "",' '    if (!entry || entry.url) return false;' '    agent.msgs.set(message.id, message);' '  function noteToolResult(chat, toolUseId, name, text, isError, shellId, stopServerId) {' \
    '  function scanBgNotice(chat, text) {' '  function scanAgentNotice(chat, text) {' '    replayStamp = 0; // back to live time' '    chat.agents.clear();' '|| botIncHeard(msg)) return;' \
    '    const hasChanges = chat.isRepo && chat.diffFiles.length > 0;' '    els.gitBar.classList.toggle("hidden", !hasChanges && totals.total === 0);' '    const showBranch = chat.isRepo && !!chat.branch;' \
    '    if ((hasChanges || totals.total > 0) && chat.isRepo && !chat.branch && !chat.branchRequested) {' '    els.gitBarBranch.textContent = showBranch ? chat.branch : folderLabel(chat.cwd);' '      els.gitStatDel.textContent = `-${chat.diffDeletions}`;' \
    '  function renderTasksDrawer(chat) {' '  function stopTask(chat, item) {' '    return !!chat && [...chat.bgTasks.values()].some((t) => t.status === "running" && t.isServer && !t.url);' '    return !!chat && hostVersion >= 22 && [...chat.bgTasks.values()].some((t) => t.status === "running");' \
    '  function clearFinishedTasks(chat) {' '    else syncTasks(chat);' '  function syncTasksDrawer(chat) {' '  function renderDiffDrawer(chat) {' '    for (const l of String(diffText || "").split("\n")) {' '      if (holder._built) return;' '      else if (!file.diff) holder.appendChild(el("div", "diff-file-binary", "No content changes"));' \
    '      case "gitDiff":' '    if (chat && chat.cwd) post({ type: "gitDiff", id: chat.id, cwd: chat.cwd });'; do one "$line"; done
sedi 's/^    chat.lastEventTs = Date.now(); \/\/ feeds the sessionLooksStale idle check$/&\
    if (botTaskEvent(chat, d)) return;/
  s/^    noteToolStart(chat, block, card);$/&\
    botTaskTool(chat, block);/
  s/^        label: (input.command || "").split("\\n")\[0\].slice(0, 120) || "Background command",$/        label: input.description || (input.command || "").split("\\n")[0].slice(0, 120) || "Background command", remote: chat.where === "cloud",/
  s/^        isServer: server, url: port ? "localhost:" + port : "",$/        isServer: server \&\& chat.where !== "cloud", url: port \&\& chat.where !== "cloud" ? "localhost:" + port : "",/
  s/^    if (!entry || entry.url) return false;$/    if (!entry || entry.url || entry.remote) return false;/
  s/^    agent.msgs.set(message.id, message);$/    agent.msgs.set(message.id, botWhole(agent.msgs.get(message.id), message));\
    for (const b of message.content || []) if (b?.type === "tool_use") botPlace(chat, b, true);/
  s/^  function noteToolResult(chat, toolUseId, name, text, isError, shellId, stopServerId) {$/&\
    if (botTaskResult(chat, toolUseId, name, text, isError, shellId)) return;/
  s/^  function scanBgNotice(chat, text) {$/& if (botTasksHost) return;/
  s/^  function scanAgentNotice(chat, text) {$/& if (botTasksHost) return;/
  s/^    replayStamp = 0; \/\/ back to live time$/&\
    botTasksPage(chat);/
  s/^    chat.agents.clear();$/&\
    botTasksReset(chat);/
  s/|| botIncHeard(msg)) return;$/|| botIncHeard(msg) || botTasksHeard(msg)) return;/' "$PANEL_JS"
sedi 's/^    const hasChanges = chat.isRepo \&\& chat.diffFiles.length > 0;$/    const hasChanges = (chat.isRepo || !!chat.botRepo) \&\& chat.diffFiles.length > 0;/
  s/^    els.gitBar.classList.toggle("hidden", !hasChanges \&\& totals.total === 0);$/    els.gitBar.classList.toggle("hidden", !hasChanges \&\& !botTasksShow(chat));/
  s/^    const showBranch = chat.isRepo \&\& !!chat.branch;$/    const showBranch = !!chat.botRepo || chat.isRepo \&\& !!chat.branch;/
  s/^    if ((hasChanges || totals.total > 0) \&\& chat.isRepo \&\& !chat.branch/    if (!chat.botRepo \&\& (hasChanges || totals.total > 0) \&\& chat.isRepo \&\& !chat.branch/
  s/^    els.gitBarBranch.textContent = showBranch ? chat.branch : folderLabel(chat.cwd);$/    botBarName(chat, showBranch);/
  s/^      els.gitStatDel.textContent = `-${chat.diffDeletions}`;$/&\
      botBarStat(chat);/
  s/^  function renderTasksDrawer(chat) {$/& if (els.tasksDrawerBody) return botTasksDraw(chat);/
  s/^  function stopTask(chat, item) {$/& if (botTaskStop(chat, item)) return;/
  s/^    return !!chat \&\& \[...chat.bgTasks.values()\].some((t) => t.status === "running" \&\& t.isServer/    return !!chat \&\& !botTasksHost \&\& [...chat.bgTasks.values()].some((t) => t.status === "running" \&\& t.isServer/
  s/^    return !!chat \&\& hostVersion >= 22 \&\& \[/    return !!chat \&\& !botTasksHost \&\& hostVersion >= 22 \&\& [/
  s/^  function clearFinishedTasks(chat) {$/& botTasksClear(chat);/
  s/^    else syncTasks(chat);$/    syncTasks(chat);/
  s/^  function syncTasksDrawer(chat) {$/& botTasksSeen(chat);/
  s/^  function renderDiffDrawer(chat) {$/& return botDiffsDraw(chat);/
  s/^    for (const l of String(diffText || "").split("\\n")) {$/    for (const l of String(diffText || "").replace(\/\\n$\/, "").split("\\n").filter((l) => l[0] !== "\\\\")) {/
  s/^      if (holder._built) return;$/      if (holder._built || file.brief) return;/
  s/^      else if (!file.diff) holder.appendChild(el("div", "diff-file-binary", "No content changes"));$/      else if (!file.diff) holder.appendChild(el("div", "diff-file-binary", file.tooBig ? "Too long to show here" : "No content changes"));/
  s/^    if (chat \&\& chat.cwd) post({ type: "gitDiff", id: chat.id, cwd: chat.cwd });$/    botDiffAsk(chat);/' "$PANEL_JS"
sedi '/^      case "gitDiff":$/,/^        break;$/c\
      case "gitDiff":\
        if (chat) botDiffTold(chat, msg);\
        break;
' "$PANEL_JS"
for line in '    if (botTaskEvent(chat, d)) return;' '    botTaskTool(chat, block);' 'label: input.description || (input.command' 'isServer: server && chat.where !== "cloud"' 'entry.url || entry.remote) return false;' 'botPlace(chat, b, true);' \
    'if (botTaskResult(chat, toolUseId, name, text, isError, shellId)) return;' 'function scanBgNotice(chat, text) { if (botTasksHost) return;' 'function scanAgentNotice(chat, text) { if (botTasksHost) return;' '    botTasksPage(chat);' '    botTasksReset(chat);' '|| botTasksHeard(msg)) return;' \
    'const hasChanges = (chat.isRepo ||' '!hasChanges && !botTasksShow(chat));' 'const showBranch = !!chat.botRepo' 'if (!chat.botRepo && (hasChanges' '    botBarName(chat, showBranch);' '      botBarStat(chat);' 'return botTasksDraw(chat);' 'if (botTaskStop(chat, item)) return;' \
    '!botTasksHost && [...chat.bgTasks' '!botTasksHost && hostVersion >= 22' '{ botTasksClear(chat);' '{ botTasksSeen(chat);' 'return botDiffsDraw(chat);' '.replace(/\n$/, "").split("\n").filter((l) => l[0] !== "\\")) {' 'if (holder._built || file.brief) return;' 'file.tooBig ? "Too long' '        if (chat) botDiffTold(chat, msg);' '    botDiffAsk(chat);'; do one "$line"; done
# What an agent asks, what it does and what goes wrong, in plain words (Web/pwa/asks.inc.js): the
# plan and question cards get buttons and wait alone, tool rows say what a call was about
# instead of its JSON, an API error is a card, a limit says when it ends. Settings says its files in one line.
for line in '    for (const n of g.names) {' '    g.summaryEl.textContent = s.charAt(0).toUpperCase() + s.slice(1);' '    noteToolResult(chat, toolUseId, entry.name, text, isError, entry.shellId, entry.stopServerId);' '      hint.textContent = entry.hintText;' '    chat.toolCards.set(block.id, { ask: true, card, slots, name: block.name });' '    botTaskTool(chat, block);' '  function toolDetail(name, input) {' \
    '        const s = JSON.stringify(input);' '    const node = body.appendChild(R.markdown(text));' '          systemNote(chat, label, soft ? null : "warn", {' \
    '    Task: { icon: "robot", label: "Agent" },' '    sec.appendChild(el("div", "settings-path", cfgEdit.scope === "project" ? meta.project' \
    '    sec.appendChild(el("div", "settings-note", "Applies to new or restarted chats."));'; do one "$line"; done
sedi '/^  function showPermission(chat, msg) {$/,/^  }$/s/^    append(chat, card);$/    botDressPerm(chat, msg, entry);\
&/
  s/^      hint.textContent = entry.hintText;$/&\
      botDressQuestion(chat, msg, entry, { q, multi, textOnly, options, otherWrap, otherInput, chosen, confirmMulti, record, dismiss, last: qi + 1 >= questions.length });/
  s/^    for (const n of g.names) {$/    for (const n of botRan(g)) {/
  s/^    chat.toolCards.set(block.id, { ask: true, card, slots, name: block.name });$/&\
    botDressAsked(chat, block.id, card);/
  s/^    botTaskTool(chat, block);$/&\
    botDressTool(chat, block, card);/
  s/^    g.summaryEl.textContent = s.charAt(0).toUpperCase() + s.slice(1);$/    g.summaryEl.textContent = botSummary(g, s.charAt(0).toUpperCase() + s.slice(1));/
  s/^    noteToolResult(chat, toolUseId, entry.name, text, isError, entry.shellId, entry.stopServerId);$/&\
    botResult(chat, entry, text, isError);/
  s/^  function toolDetail(name, input) {$/&\
    const own = botToolDetail(name, input);\
    if (own) return own;/
  s/^        const s = JSON.stringify(input);$/        const s = botToolSays(name, input);/
  s/{ icon: "server", label: block.name }/{ icon: "server", label: botToolLabel(block.name) }/
  s/^    Task: { icon: "robot", label: "Agent" },$/&\
    Agent: { icon: "robot", label: "Agent" },/
  s/^    const node = body.appendChild(R.markdown(text));$/    const node = body.appendChild(botErrorText(chat, text) || R.markdown(text));/
  s/^          systemNote(chat, label, soft ? null : "warn", {$/          if (!botLimit(chat, d.rate_limit_info)) systemNote(chat, label, soft ? null : "warn", {/
  /^    sec.appendChild(el("div", "settings-path", cfgEdit.scope === "project" ? meta.project$/,/^    sec.appendChild(el("div", "settings-note", "Applies to new or restarted chats."));$/c\
    botConfigWhere(sec, meta);
' "$PANEL_JS"
for line in '    botDressPerm(chat, msg, entry);' '    g.summaryEl.textContent = botSummary(g, ' '    botResult(chat, entry, text, isError);' '      botDressQuestion(chat, msg, entry, {' 'for (const n of botRan(g)) {' '    botDressAsked(chat, block.id, card);' '    botDressTool(chat, block, card);' '    const own = botToolDetail(name, input);' 'const s = botToolSays(name, input);' \
    '    Agent: { icon: "robot", label: "Agent" },' 'botErrorText(chat, text) || R.markdown(text)' 'if (!botLimit(chat, d.rate_limit_info)) systemNote(' \
    '    botConfigWhere(sec, meta);'; do one "$line"; done
# The line under a reply says what the agent does now, where Studio has a link to lizard.build, with a
# sign for it (Web/pwa/working-line.inc.js) in place of the lizard, and a check when the turn ends well.
# On a phone it has the time after it, no tokens: they took half the line.
for line in '      const wantTag = compacting ? "SPAN" : "A";' '            : `<a class="ts-word" href="https://lizard.build" target="_blank" rel="noopener"></a>`) +' '        if (!compacting) word.addEventListener("click", (e) => { e.preventDefault(); openExternal("https://lizard.build"); });' \
    '        const cta = chat.statusWord && chat.statusWord !== "Compacting" ? chat.statusWord : "Deploy on Lizard";' '  function handleStreamEvent(chat, ev) {' '      if (tokens > 0) meta.push(`↓ ${tokens.toLocaleString()} tokens`);' \
    '          `<span class="ts-spark">${LIZARD ? LIZARD(15) : ""}</span>` +' '      metaEl.textContent = `(${meta.join(" · ")})`;' '    if (result) chat.turnStatusText = "";'; do one "$line"; done
sedi 's/^      if (tokens > 0) meta.push(`↓ /      if (tokens > 0 \&\& !document.body.classList.contains("lizard-phone")) meta.push(`/
  s/^      const wantTag = compacting ? "SPAN" : "A";$/      const wantTag = "SPAN";/
  s/^            : `<a class="ts-word" href="https:.*<\/a>`) +$/            : `<span class="ts-word"><\/span>`) +/
  /^        if (!compacting) word.addEventListener("click", (e) => { e.preventDefault(); openExternal("https:\/\/lizard.build"); });$/d
  s/^        const cta = chat.statusWord \&\& .*$/        const cta = botStep(chat);/
  s/^          `<span class="ts-spark">${LIZARD .*$/          `<span class="ts-spark"><\/span>` +/
  s/^      metaEl.textContent = `(${meta.join(" · ")})`;$/      botWorkMeta(metaEl, secs, meta[1] ? tokens : 0); botWorkLine(chat, node, word);/
  s/^    if (result) chat.turnStatusText = "";$/&\
    botWorkEnded(chat, result);/
  s/^  function handleStreamEvent(chat, ev) {$/&\
    botStepHeard(chat, ev);/' "$PANEL_JS"
for line in '      const wantTag = "SPAN";' '            : `<span class="ts-word"></span>`) +' '        const cta = botStep(chat);' '    botStepHeard(chat, ev);' '&& !document.body.classList.contains("lizard-phone")) meta.push(`${tokens' \
    '          `<span class="ts-spark"></span>` +' '      botWorkMeta(metaEl, secs, meta[1] ? tokens : 0); botWorkLine(chat, node, word);' '    botWorkEnded(chat, result);'; do one "$line"; done
[ "$(grep -acF 'label: botToolLabel(block.name) }' "$PANEL_JS")" = 2 ] || { echo "build.sh: the tool names patch did not apply" >&2; exit 1; }
# "- [x] done" is a list of tasks.
[ "$(grep -c '^        item.append(...content.childNodes);$' "$RENDER_JS")" = 1 ] || { echo "build.sh: the list item is not in render.js exactly once" >&2; exit 1; }
sedi 's/^        item.append(...content.childNodes);$/&\
        const task = item.firstChild?.nodeType === 3 \&\& \/^\\[([ xX])\\]\\s+\/.exec(item.firstChild.data);\
        if (task) {\
          item.firstChild.data = item.firstChild.data.slice(task[0].length);\
          item.className = "bot-task-item" + (task[1] === " " ? "" : " done");\
          const mark = document.createElement("span");\
          mark.className = "bot-task-mark";\
          mark.setAttribute("role", "img");\
          mark.setAttribute("aria-label", task[1] === " " ? "Not done" : "Done");\
          item.prepend(mark);\
        }/' "$RENDER_JS"
grep -qF 'item.className = "bot-task-item"' "$RENDER_JS" || { echo "build.sh: the task list patch did not apply" >&2; exit 1; }
# No folder to pick: a new chat starts in /workspace, and so does an empty one saved with another
# folder (botNewChat in chat-sync.inc.js sees to those that are open). A chat that has begun keeps its own.
for line in '        <button id="folder-btn" class="folder-btn" title="Choose project folder">' '    if (where === "cloud") return lastCloudCwd || "/workspace";' 'cwd: opts.cwd || (CLOUD_ONLY ? lastCloudCwd || "/workspace" : null),' ' title: t.title, cwd: t.cwd, harness: t.harness,'; do one "$line"; done
sedi 's/^        <button id="folder-btn" class="folder-btn" title="Choose project folder">$/        <button id="folder-btn" class="folder-btn hidden">/
  s/^    if (where === "cloud") return lastCloudCwd || "\/workspace";$/    if (where === "cloud") return "\/workspace";/
  s/cwd: opts.cwd || (CLOUD_ONLY ? lastCloudCwd || "\/workspace" : null),$/cwd: opts.cwd || (CLOUD_ONLY ? "\/workspace" : null),/
  s/ title: t.title, cwd: t.cwd, harness: t.harness,/ title: t.title, cwd: t.sessionId || t.queue?.length ? t.cwd : "\/workspace", harness: t.harness,/' "$PANEL_JS"
for line in 'class="folder-btn hidden">' '    if (where === "cloud") return "/workspace";' '(CLOUD_ONLY ? "/workspace" : null),' 'cwd: t.sessionId || t.queue?.length ? t.cwd : "/workspace",'; do one "$line"; done
# A queue the runtime saves by itself (the connection went) is words too.
QUEUE_LINE='        if (index >= 0) tabs[index] = { ...tabs[index], sessionId: s.sessionId, queue: s.queue.map((entry) => entry.ui) };'
[ "$(grep -cF -- "$QUEUE_LINE" "$RUNTIME")" = 1 ] || { echo "build.sh: remember()'s queue is not in session-runtime.js exactly once" >&2; exit 1; }
sedi 's/^        if (index >= 0) tabs\[index\] = { ...tabs\[index\], sessionId: s.sessionId, queue: s.queue.map((entry) => entry.ui) };$/        if (index >= 0) tabs[index] = { ...tabs[index], sessionId: s.sessionId, queue: tabs[index].incognito ? [] : s.queue.map((entry) => entry.ui) };/' "$RUNTIME"
grep -qF 'queue: tabs[index].incognito ? [] :' "$RUNTIME" || { echo "build.sh: the incognito queue patch did not apply" >&2; exit 1; }

# Let a compatible host skip completed background journals. Older hosts ignore activeId.
sedi 's/function create(windowId) {/function create(windowId, options) {/; s/|| create(windowId);/|| create(windowId, options);/; s/type: "runtimeAttach", windowId }/type: "runtimeAttach", windowId, activeId: options.lazyReplay ? options.activeId : undefined, ...globalThis.__botIncognito?.attach() }/' "$RUNTIME"
for line in 'function create(windowId, options)' '|| create(windowId, options);' 'activeId: options.lazyReplay ? options.activeId : undefined, ...globalThis.__botIncognito?.attach() }'; do
  grep -qF "$line" "$RUNTIME"
done
# A tab in the background runs its timers once a minute (Chrome's intensive throttling), so
# cloud.js's "no answer for 45 s" fired on a connection that was fine and dropped it again and
# again while the tab was away. Count pings that got no answer instead: four in a row is gone.
for line in 'let opened = false, pongs = false, lastPong = 0;' 'if (pongs && Date.now() - lastPong > PING_MS \* 2 + 5000)' '        if (msg.type === "cloudPong") return;'; do
  grep -q "$line" "$CLOUD_JS" || { echo "build.sh: '$line' not found in cloud.js" >&2; exit 1; }
done
sedi 's/let opened = false, pongs = false, lastPong = 0;/let opened = false, pongs = false, lastPong = 0, unanswered = 0;/' "$CLOUD_JS"
sedi 's/if (pongs \&\& Date.now() - lastPong > PING_MS \* 2 + 5000)/if (pongs \&\& ++unanswered > 3)/' "$CLOUD_JS"
sedi 's/^        if (msg.type === "cloudPong") return;$/        unanswered = 0; if (msg.type === "cloudPong") return;/' "$CLOUD_JS"
# cloud.js picks a saved workspace, else one "named Lizard Crew and mine" by ownerId, which the API
# does not give: so it made a new "Lizard Crew" workspace (a new volume, no chats) whenever an app
# started without one saved. Take the account's one (Web/bot/sandbox.js home(), oldest owned).
WS_LINE='      || all.find((w) => w.name === NAME && (!state.user?.id || w.ownerId === state.user.id || w.owner_id === state.user.id));'
grep -qF "$WS_LINE" "$CLOUD_JS" || { echo "build.sh: ensureWorkspace's find not found in cloud.js" >&2; exit 1; }
sedi 's/      || all.find((w) => w.name === NAME \&\& (!state.user?.id || w.ownerId === state.user.id || w.owner_id === state.user.id));/      || globalThis.__botSandbox.home(all);/' "$CLOUD_JS"
grep -qF '|| globalThis.__botSandbox.home(all);' "$CLOUD_JS" || { echo "build.sh: ensureWorkspace patch did not apply" >&2; exit 1; }
# The same for the project in it: accounts from before 2026-12-27 have it as "Lizard Bot". The names
# are kept for the setup script, which tells the host (bot/config.js).
sedi 's/all.find((x) => x.name === NAME \&\& /all.find((x) => globalThis.__botSandbox.ours(x) \&\& /
  s/saveState({ workspaceId: ws.id, /&workspaceName: ws.name || NAME, /
  s/saveState({ projectId: p.id, /&projectName: p.name || NAME, /' "$CLOUD_JS"
for line in 'all.find((x) => globalThis.__botSandbox.ours(x) && ' 'workspaceName: ws.name || NAME, ' 'projectName: p.name || NAME, '; do
  [ "$(grep -cF "$line" "$CLOUD_JS")" = 1 ] || { echo "build.sh: the project patch '$line' did not apply" >&2; exit 1; }
done
# Studio's texts say Lizard Bot, this app's name until then. A host from before still says it too.
sedi 's/\/Lizard Bot\/.test(/\/Lizard (Bot|Crew)\/.test(/' "$CLOUD_JS"
sedi 's/Lizard Bot/Lizard Crew/g' "$OUT/src/panel/cloud-panel.js"
grep -qF '/Lizard (Bot|Crew)/.test(' "$CLOUD_JS" && grep -qF 'Lizard Crew on your Mac took over' "$OUT/src/panel/cloud-panel.js" || { echo "build.sh: the name's patch did not apply" >&2; exit 1; }
# The web redirect starts a fresh page without the original sign-in promise. Finish
# the profile lookup before publishing credentials or starting the chat panel.
grep -qF 'await saveAuth(await tokenRequest({ grant_type: "authorization_code"' "$CLOUD_JS"
sedi 's/await saveAuth(await tokenRequest({ grant_type: "authorization_code", \(.*\) }));/const nextAuth = await tokenRequest({ grant_type: "authorization_code", \1 });/' "$CLOUD_JS"
sedi '/^    const me = await api("GET", "\/api\/auth\/me");$/,/^    return me;$/c\
    const signed = await globalThis.__botSignIn(nextAuth, state);\
    state = signed.state; auth = nextAuth; return signed.me;
' "$CLOUD_JS"
sedi '/^    ready, isCloud, storeKey,/i\
    async finishRedirect(url, flow) { await signInLoaded; await saveSignInFlow(null); return completeSignIn(url, flow); },
' "$CLOUD_JS"
sedi '/^    const res = await fetch(API + "\/oauth\/token", {$/a\
      signal: AbortSignal.timeout(20000),
' "$CLOUD_JS"
for line in 'const nextAuth = await tokenRequest' 'globalThis.__botSignIn(nextAuth' 'async finishRedirect' 'signal: AbortSignal.timeout(20000)'; do
  [ "$(grep -cF "$line" "$CLOUD_JS")" = 1 ] || exit 1
done
sedi 's/mode: "local", user: undefined/mode: "local", lastUserId: state.user?.id, user: undefined/' "$CLOUD_JS"
# The first run (Web/pwa/first-run/real.js): Google's or GitHub's sign-in on the way to Lizard's, the
# size it recommends, what the trial runs (`studioHost` in the limits; an older server does not say),
# and a refusal that means the plan ended, so the page offers Pro and not the error.
for line in '  const DEFAULT_SIZE = "big";' '  async function signIn() {' '    const tab = await chrome.tabs.create({ url });' '          await signIn();' '      invoiceUrl: typeof sub?.openInvoiceUrl' \
    '["none", "pastDue"].includes(plan.account));' '      catch (e) { if (e.status !== 409) throw e; }' '        if (e.code === "TRIAL_SANDBOX_SIZE" || e.code === "TRIAL_ON_TIMEOUT_PAUSE") {'; do
  [ "$(grep -cF -- "$line" "$CLOUD_JS")" = 1 ] || { echo "build.sh: '$line' is not in cloud.js exactly once (Web/pwa/first-run)" >&2; exit 1; }
done
sedi 's/^  const DEFAULT_SIZE = "big";/  const DEFAULT_SIZE = "medium";/
  s/^  async function signIn() {$/  async function signIn(provider) {/
  s/^    const tab = await chrome.tabs.create({ url });$/    const tab = await chrome.tabs.create({ url: globalThis.__botSignInURL?.(url, provider) || url });/
  s/^          await signIn();$/          await signIn(msg.provider);/
  s/^      invoiceUrl: typeof sub?.openInvoiceUrl/      trialSizes: view?.studioHost?.trialSizes || ["small"], trialPause: !!view?.studioHost?.trialPause,\
&/
  s/\["none", "pastDue"\].includes(plan.account));$/["none", "pastDue", "trialing"].includes(plan.account));/
  s/^      catch (e) { if (e.status !== 409) throw e; }$/      catch (e) { if (e.status === 402) { readPlan().catch(() => {}); throw new CloudError(e.message, "NEEDS_PLAN", 402); } if (e.status !== 409) throw e; }/
  s/^        if (e.code === "TRIAL_SANDBOX_SIZE" || e.code === "TRIAL_ON_TIMEOUT_PAUSE") {$/        if (e.code === "TRIAL_ON_TIMEOUT_PAUSE" \&\& body.onTimeout === "pause") { body.onTimeout = "delete"; body.timeoutMs = 3600000; continue; }\
&/' "$CLOUD_JS"
for line in 'const DEFAULT_SIZE = "medium";' 'async function signIn(provider) {' '__botSignInURL?.(url, provider) || url' 'await signIn(msg.provider);' 'trialPause: !!view?.studioHost?.trialPause,' '["none", "pastDue", "trialing"].includes(plan.account));' \
    'throw new CloudError(e.message, "NEEDS_PLAN", 402); }' 'body.onTimeout = "delete"; body.timeoutMs = 3600000; continue; }'; do
  [ "$(grep -cF -- "$line" "$CLOUD_JS")" = 1 ] || { echo "build.sh: the first run's patch '$line' did not apply" >&2; exit 1; }
done
# Decode downloads the same way as file previews, without calling JS for each byte.
CLOUD_PANEL="$OUT/src/panel/cloud-panel.js"
sedi 's/d.parts.map((b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))/d.parts.map(globalThis.__botSearch.bytes)/' "$CLOUD_PANEL"
grep -qF 'd.parts.map(globalThis.__botSearch.bytes)' "$CLOUD_PANEL"
# A chat whose sandbox fell asleep stays on screen (connect.inc.js): no screen over it.
sedi 's/^      let show = !!chat \&\& chat.where === "cloud" \&\& (!signedIn || phase !== "connected");$/      let show = !!chat \&\& chat.where === "cloud" \&\& (!signedIn || phase !== "connected") \&\& !status.slept;/
  s/^  function showOnboarding(root, {/  const slept = () => !!status.slept;\
&/
  s/^  function hideOnboarding() { views.delete(renderOnboarding); }$/&\
  globalThis.__botSlept = slept;/' "$CLOUD_PANEL"
grep -qF '&& !status.slept;' "$CLOUD_PANEL" && grep -qF 'const slept = () =>' "$CLOUD_PANEL" && grep -qF 'globalThis.__botSlept = slept;' "$CLOUD_PANEL" || { echo "build.sh: the sleep patch of cloud-panel.js did not apply" >&2; exit 1; }
one '    // Cloud mode draws its own setup screens; on this computer it adds a cloud offer.'
sedi 's/^    \/\/ Cloud mode draws its own setup screens; on this computer it adds a cloud offer.$/    if (globalThis.__botSlept?.()) return;\
&/' "$PANEL_JS"
# ---- the usage panel (Web/pwa/usage.inc.js), in place of Studio's rows of bars ----------------
from=$(grep -an '^  // One popover row, laid out like the desktop app' "$PANEL_JS" | cut -d: -f1)
to=$(grep -an '^  // Open the popover on demand ' "$PANEL_JS" | cut -d: -f1)
[ "$(printf '%s\n' "$from" "$to" | grep -c '^[0-9][0-9]*$')" = 2 ] && [ "$from" -lt "$to" ] || { echo "build.sh: the usage popover is not in chat.js exactly once" >&2; exit 1; }
for f in usageMenuRow usageSkeletonRow sandboxLoadSection renderUsageMenu; do
  [ "$(sed -n "${from},$((to - 1))p" "$PANEL_JS" | grep -ac "^  function $f(")" = 1 ] || { echo "build.sh: $f() is not in chat.js's usage popover" >&2; exit 1; }
done
{ head -n $((from - 1)) "$PANEL_JS"; cat "$WEB/pwa/usage.inc.js"; tail -n +"$to" "$PANEL_JS"; } > "$PANEL_JS.inc" && mv "$PANEL_JS.inc" "$PANEL_JS"
if grep -aqE 'usageMenuRow|usageSkeletonRow|sandboxLoadSection' "$PANEL_JS"; then echo "build.sh: chat.js still uses Studio's usage rows" >&2; exit 1; fi
# It opens with numbers: the sandbox is asked when the pointer or the focus reaches the ring, and
# the last reading stays until the answer replaces it (it was thrown away after 15 s). Open, it asks
# as often as the host reads. The ring takes the panel's colours.
for line in "$CLOUD_PANEL:    if (load && Date.now() - loadAt < LOAD_FRESH_MS) return { load };" "$PANEL_JS:    els.usageBtn.addEventListener(\"click\", (e) => {" \
    "$PANEL_JS:  const SANDBOX_LOAD_MS = 3000;" "$PANEL_JS:    els.usageBtn.classList.toggle(\"high\", pct >= 90);"; do
  [ "$(grep -acxF -- "${line#*:}" "${line%%:*}")" = 1 ] || { echo "build.sh: '${line#*:}' is not in ${line%%:*} exactly once" >&2; exit 1; }
done
sedi 's/^    if (load \&\& Date.now() - loadAt < LOAD_FRESH_MS) return { load };$/    if (load \&\& (!loadError || Date.now() - loadAt < LOAD_FRESH_MS)) return { load };/' "$CLOUD_PANEL"
sedi 's/^    els.usageBtn.addEventListener("click", (e) => {$/    for (const on of ["pointerenter", "focus"]) els.usageBtn.addEventListener(on, () => { if (chats.get(activeId)?.where === "cloud") globalThis.StudioCloudPanel?.askSandboxLoad?.(() => { if (menuIsOpen(els.usageMenu)) renderUsageMenu(); }); });\
&/' "$PANEL_JS"
sedi 's/^  const SANDBOX_LOAD_MS = 3000;$/  const SANDBOX_LOAD_MS = 2000;/' "$PANEL_JS"
sedi 's/^    els.usageBtn.classList.toggle("high", pct >= 90);$/&\
    els.usageBtn.classList.toggle("near", pct >= 75 \&\& pct < 90);/' "$PANEL_JS"
grep -qF 'if (load && (!loadError || Date.now()' "$CLOUD_PANEL" && grep -aqF 'for (const on of ["pointerenter", "focus"]) els.usageBtn' "$PANEL_JS" \
  && grep -aqF 'SANDBOX_LOAD_MS = 2000' "$PANEL_JS" && grep -aqF 'classList.toggle("near"' "$PANEL_JS" || { echo "build.sh: the usage patch did not apply" >&2; exit 1; }
# ---- drawing (Web/pwa/render.inc.js): what the page does again and again, done once -----------
drawn() { grep -qF -- "$2" "$1" || { echo "build.sh: the drawing patch '$2' did not apply" >&2; exit 1; }; }
at=$(grep -an '^  function chatMenuIsOpen() {$' "$PANEL_JS" | cut -d: -f1)
[ "$(printf '%s\n' "$at" | wc -l | tr -d ' ')" = 1 ] && [ -n "$at" ] || { echo "build.sh: chatMenuIsOpen() is not in chat.js exactly once" >&2; exit 1; }
{ head -n $((at - 1)) "$PANEL_JS"; cat "$WEB/pwa/render.inc.js"; tail -n +"$at" "$PANEL_JS"; } > "$PANEL_JS.inc" && mv "$PANEL_JS.inc" "$PANEL_JS"
sedi 's/^  function savePrefs(done) {$/  function savePrefs(done) { if (!done \&\& botSaveLater()) return;/' "$PANEL_JS"
drawn "$PANEL_JS" 'function savePrefs(done) { if (!done && botSaveLater()) return;'
# The list keeps its place by itself (overflow-anchor in phone.css): reading scrollTop before and
# after each repaint made the browser lay the whole page out twice.
sedi '/^  function renderChatMenuList() {$/,/^  }$/ {
  /^    const scrollTop = list.scrollTop;$/d
  /^    if (list.scrollTop !== scrollTop) list.scrollTop = scrollTop;$/d
}' "$PANEL_JS"
if sed -n '/^  function renderChatMenuList() {$/,/^  }$/p' "$PANEL_JS" | grep -q scrollTop; then echo "build.sh: renderChatMenuList() still reads scrollTop" >&2; exit 1; fi
# Neither layout shows the strip's sliding mark (phone.css), and placing it measured the strip.
sedi 's/^  function placeTabInd() {$/  function placeTabInd() { return;/' "$PANEL_JS"
drawn "$PANEL_JS" 'function placeTabInd() { return;'
# A sent message shows at once.
sedi 's/^    const tabsBlock = isCommand ? "" : await buildTabsContextBlock(chat);$/    const messageId = chat.harness === "codex" ? newId() : undefined;\
    const botSent = botDrawSent(chat, text, contexts, attachments, messageId, silent);\
&/
/^    const messageId = chat.harness === "codex" ? newId() : undefined;$/d
s/^      chat.turnRunning = false; \/\/ hand the turn back.*$/      botSent.undo();\
&/
/^    else userBubble(chat, text || (hasContext ? bubbleHint : ""), attachments, USAGE_CMD_RE.test(text) ? null : {$/,/^    });$/d
/^    \/\/ Reset the running-status metrics for this turn.$/,/^    refreshStatusWord(chat);$/d' "$PANEL_JS"
drawn "$PANEL_JS" 'const botSent = botDrawSent(chat, text, contexts, attachments, messageId, silent);'
drawn "$PANEL_JS" 'botSent.undo();'
[ "$(grep -acF 'const messageId = chat.harness === "codex"' "$PANEL_JS")" = 1 ] && ! grep -aqF 'else userBubble(chat, text || (hasContext' "$PANEL_JS" || { echo "build.sh: the sent message patch did not apply" >&2; exit 1; }
sedi 's/^        blk.el.replaceChildren(R.markdown(blk.buf));$/        if (!botFinishStream(blk)) blk.el.replaceChildren(R.markdown(blk.buf));/' "$PANEL_JS"
drawn "$PANEL_JS" 'if (!botFinishStream(blk)) blk.el.replaceChildren(R.markdown(blk.buf));'
# A save comes back from storage twice; draw the chats again only when it says something new.
PREFS="$OUT/src/prefs-sync.js"
sedi 's/^      const local = diff(last, read());$/      const now = read(), local = diff(last, now);/
s/^      apply(merge(next, local));$/      const merged = merge(next, local);\
      if (news(now, merged)) apply(merged);/
s/^  function createStore(chrome) {$/  \/\/ Whether next says anything the panel does not show already. The open chat is the panel'"'"'s own.\
  function news(now, next) {\
    const differ = (a, b, keys) => keys.some((k) => b[k] !== undefined \&\& !equal(a[k], b[k]));\
    if (differ(now, next, Object.keys(now).filter((k) => !["tabs", "history", "activeId"].includes(k)))) return true;\
    return ["tabs", "history"].some((list) => {\
      const a = now[list] || [], b = next[list] || [];\
      return a.length !== b.length || a.some((item, i) => item.id !== b[i].id || differ(item, b[i], Object.keys(list === "tabs" ? item : b[i])));\
    });\
  }\
&/' "$PREFS"
drawn "$PREFS" 'if (news(now, merged)) apply(merged);'
drawn "$PREFS" 'function news(now, next) {'
# The worker sends the counts on every streamed word; the tab's icon was painted on a canvas and
# made a PNG each time.
PANEL_MAIN="$OUT/src/panel/panel.js"
sedi 's/^    faviconCount = count;$/    if (faviconDrawn === count + ":" + unread) return;\
&/
s/^  function setFavicon(href) {$/  let faviconDrawn = "";\
  function setFavicon(href) {\
    faviconDrawn = faviconCount + ":" + faviconUnread;/' "$PANEL_MAIN"
drawn "$PANEL_MAIN" 'if (faviconDrawn === count + ":" + unread) return;'
drawn "$PANEL_MAIN" 'faviconDrawn = faviconCount + ":" + faviconUnread;'
# A patch that breaks a script stops the page from starting ("Couldn't open chats"): fail here.
if command -v node >/dev/null; then
  for f in "$PANEL_JS" "$CLOUD_JS" "$CLOUD_PANEL" "$RUNTIME" "$STARTUP" "$PREFS" "$PANEL_MAIN" "$OUT"/bot/*.js "$OUT"/pwa/*.js "$OUT"/pwa/first-run/*.js "$OUT"/flow/*.js "$WEB/pwa/sw.js"; do node --check "$f" || { echo "build.sh: $f no longer parses" >&2; exit 1; }; done
fi
cp "$WEB/pwa/manifest.webmanifest" "$OUT/manifest.webmanifest"

# ---- what the app loads: /b/<hash>/... --------------------------------------------------------
ESBUILD=${ESBUILD-$(command -v esbuild || true)}
BROTLI=${BROTLI-$(command -v brotli || true)}
if [ -n "${RELEASE:-}" ] && { [ -z "$ESBUILD" ] || [ -z "$BROTLI" ]; }; then echo "build.sh: a release needs esbuild and brotli" >&2; exit 1; fi
fail() { echo "build.sh: $1" >&2; exit 1; }
# Copies a file of the site to the address with its hash, and says that address.
hashed() {
  local at
  at="/b/$(sha256sum "$OUT$1" | cut -c1-12)$1"
  mkdir -p "$OUT$(dirname "$at")"
  cp "$OUT$1" "$OUT$at"
  echo "$at"
}
# "text" -> "address" in a file, which must have it.
point() {
  grep -qF "$2" "$OUT$1" || fail "'$2' not found in $1"
  sedi "s|$2|$3|g" "$OUT$1"
}

# Loaded when first needed: each names the next by its address, so the innermost comes first.
A2UI=$(hashed /src/panel/vendor/a2ui.js)
point /src/panel/a2ui.js '"vendor/a2ui.js"' "\"$A2UI\""
PDF=$(hashed /pwa/pdfjs/pdf.min.js)
PDF_WORKER=$(hashed /pwa/pdfjs/pdf.worker.min.js)
point /pwa/pdf-viewer.js '"./pdfjs/pdf.min.js"' "\"$PDF\""
point /pwa/pdf-viewer.js '"/pwa/pdfjs/pdf.worker.min.js"' "\"$PDF_WORKER\""
DICT_WORKER=$(hashed /pwa/dictation-worker.js)
DICT_MIC=$(hashed /pwa/dictation-mic.js)
point /src/panel/chat.js '"/pwa/dictation-worker.js"' "\"$DICT_WORKER\""
point /src/panel/chat.js '"/pwa/dictation-mic.js"' "\"$DICT_MIC\""
VIEWER=$(hashed /pwa/pdf-viewer.js)
FILES=$(hashed /pwa/files.js)
point /pwa/search.js '"./pdf-viewer.js"' "\"$VIEWER\""
point /pwa/search.js '"./files.js"' "\"$FILES\""
LATER="$A2UI $PDF $PDF_WORKER $VIEWER $FILES $DICT_WORKER $DICT_MIC"

# Puts scripts into one file: each a function under its address, which boot.js runs in turn. In
# app.js they stand as they are. The map is an index of the scripts' own maps, by first line.
bundle() {
  local out="$OUT$1" f js wrap=1 comma=""
  [ "$1" != /app.js ] || wrap=""
  shift
  : > "$out"
  printf '{"version":3,"sections":[' > "$out.map"
  for f in "$@"; do
    js="$OUT$f"
    if [ -n "$ESBUILD" ]; then
      (cd "$OUT" && "$ESBUILD" ".$f" --minify-whitespace --charset=utf8 --sourcemap=external --log-level=warning --outfile=min.js)
      js="$OUT/min.js"
    fi
    [ -z "$wrap" ] || printf '__botFiles["%s"] = (function () {\n' "$f" >> "$out"
    if [ -n "$ESBUILD" ]; then
      printf '%s{"offset":{"line":%d,"column":0},"map":' "$comma" "$(wc -l < "$out")" >> "$out.map"
      cat "$js.map" >> "$out.map"
      printf '}' >> "$out.map"
      comma=","
    fi
    cat "$js" >> "$out"
    [ -z "$wrap" ] || printf '\n});' >> "$out"
    printf '\n' >> "$out"
  done
  printf ']}\n' >> "$out.map"
  if [ -n "$ESBUILD" ]; then echo "//# sourceMappingURL=${out##*/}.map" >> "$out"; else rm "${out:?}.map"; fi
}
# The scripts app.js runs and then the ones startup.js runs, in their order (as addresses).
scripts() {
  grep -h -e '^  for (const src of \["/pwa/setup-script.js"' -e '^  const scripts = \[' "$OUT/pwa/app.js"
  grep -h '^      for (const path of \["window-mode.js"' "$STARTUP"
}
LIST=$(scripts | grep -o '"[^"]*\.js"' | tr -d '"' | sed -e 's|^\.\./|/src/|' -e 's|^\([^/]\)|/src/panel/\1|')
for f in /bot/shim.js /src/cloud.js /src/panel/startup.js /src/panel/window-mode.js /src/panel/chat.js /src/panel/panel.js; do
  grep -qxF "$f" <<< "$LIST" || fail "$f is not in the lists of scripts in app.js and startup.js"
done
# chat.js changes with almost every release, the others less: a file of its own.
bundle /app.js /pwa/boot.js /pwa/faces.js /pwa/app.js
# shellcheck disable=SC2046
bundle /panel.js $(printf '%s\n' "$LIST" | grep -vxF /src/panel/chat.js)
bundle /chat.js /src/panel/chat.js
rm -f "${OUT:?}/min.js" "${OUT:?}/min.js.map"
if grep -aqE 'import\("\.' "$OUT/panel.js" "$OUT/chat.js"; then fail "a script imports by a relative address: give it one with its hash, as files.js"; fi

# One stylesheet, in the order the page had them.
cat "$OUT/bot/bot.css" "$OUT/pwa/phone.css" "$OUT/src/panel/panel.css" "$OUT/pwa/first-run/first-run.css" > "$OUT/panel.css"
for f in InterVariable JetBrainsMono-Variable-latin JetBrainsMono-Variable-cyrillic; do
  at=$(hashed "/src/terminal/vendor/fonts/$f.woff2")
  point /panel.css "../terminal/vendor/fonts/$f.woff2" "$at"
  LATER="$LATER $at"
done
for f in $(grep -o '(/pwa/[^)]*\.[a-z0-9]*)' "$OUT/pwa/first-run/first-run.css" | tr -d '()' | sort -u); do
  at=$(hashed "$f")
  point /panel.css "$f" "$at"
  LATER="$LATER $at"
done
if [ -n "$ESBUILD" ]; then "$ESBUILD" "$OUT/panel.css" --minify-whitespace --charset=utf8 --log-level=warning --outfile="$OUT/panel.css" --allow-overwrite; fi

if command -v node >/dev/null; then for f in app panel chat; do node --check "$OUT/$f.js" || fail "$f.js does not parse"; done; fi
PAGE=/src/panel/panel.html
FIRST=""
for f in app.js panel.js chat.js panel.css; do
  at=$(hashed "/$f")
  [ ! -f "$OUT/$f.map" ] || mv "$OUT/$f.map" "$OUT$at.map"
  rm "${OUT:?}/${f:?}"
  point "$PAGE" "{$f}" "$at"
  FIRST="$FIRST $at"
done

# A page from before these addresses, caught in the middle of a release, asks for app.js here and
# would run it without boot.js: give it the script that loads the new page.
mv "$OUT/pwa/heal.js" "$OUT/pwa/app.js"
cp "$OUT/pwa/app.js" "$OUT/pwa/heal.js"

# The service worker's lists, and the build's name: the hash of all it is made of.
NAMES=""
for f in /icons/lizard.svg /icons/icon48.png /pwa/icons/favicon-32.png /pwa/icons/icon-192.png /pwa/icons/apple-touch-icon.png /manifest.webmanifest; do
  at=$(hashed "$f")
  NAMES="$NAMES,\"$f\":\"$at\""
  LATER="$LATER $at"
done
BUILD=$({ cat "$OUT$PAGE" "$WEB/pwa/sw.js" "$OUT/pwa/heal.js"; echo "$NAMES$FIRST$LATER"; } | sha256sum | cut -c1-12)
point "$PAGE" __BUILD__ "$BUILD"
at=$(hashed "$PAGE")
FIRST="$FIRST $at"
json() { printf '%s\n' "$@" | sed 's/.*/"&"/' | paste -sd, - | sed 's/^/[/; s/$/]/'; }
# shellcheck disable=SC2086
sed -e "s|__NAMES__|{\"$PAGE\":\"$at\"$NAMES}|" -e "s|__FIRST__|$(json $FIRST)|" -e "s|__LATER__|$(json $LATER)|" "$WEB/pwa/sw.js" > "$OUT/sw.js"
echo "$BUILD" > "$OUT/pwa/build.txt"
if [ -n "$BROTLI" ]; then find "$OUT/b" "$OUT/index.html" "$OUT/flow" "$OUT/pwa/landing" "$OUT/pwa/first-run" "$OUT$PAGE" -type f \( -name '*.js' -o -name '*.css' -o -name '*.html' \) -print0 | xargs -0 -P 8 -n 1 "$BROTLI" -q 11 -k; fi
echo "site $OUT, build $BUILD"

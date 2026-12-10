#!/usr/bin/env bash
# Puts the web app's site together in one folder (default: Web/pwa/site):
#   /src/...                Lizard Studio's panel and worker scripts (Web/studio/src)
#   /src/panel/panel.html   the web app's page (Web/pwa/panel.html) in place of the Mac app's
#   /icons/, /bot/, /pwa/   Studio's icons, Lizard Bot's shim and worker, the web app's own files
#   /sw.js, /manifest.webmanifest
# and names the build after its files, so a new build is a new service worker.
set -euo pipefail
WEB=$(cd "$(dirname "$0")/.." && pwd)
OUT=${1:-$WEB/pwa/site}
rm -rf "$OUT"
mkdir -p "$OUT/pwa"
cp -R "$WEB/studio/src" "$OUT/src"
cp -R "$WEB/studio/icons" "$OUT/icons"
cp -R "$WEB/bot" "$OUT/bot"
rm -f "$OUT/bot/panel.html"
for f in app.js phone.js search.js phone.css config.js setup-script.js; do cp "$WEB/pwa/$f" "$OUT/pwa/"; done
cp -R "$WEB/pwa/icons" "$OUT/pwa/icons"
cp "$WEB/pwa/panel.html" "$OUT/src/panel/panel.html"

# The chat list on a phone is one list by last activity, newest first, as in the ChatGPT app; the
# Mac app's lists open tabs first, in tab order. chat.js stays Lizard Studio's: one hook, which
# phone.js fills (window.__botChatOrder). Fail here when a new chat.js no longer has the line.
PANEL_JS="$OUT/src/panel/chat.js"
grep -q '^  function chatMenuEntries() {$' "$PANEL_JS" || { echo "build.sh: chatMenuEntries() not found in chat.js" >&2; exit 1; }
sed -i 's/^  function chatMenuEntries() {$/  function chatMenuEntries() { const rows = chatMenuEntriesInTabOrder(); return globalThis.__botChatOrder ? globalThis.__botChatOrder(rows) : rows; }\n  function chatMenuEntriesInTabOrder() {/' "$PANEL_JS"
cp "$WEB/pwa/manifest.webmanifest" "$OUT/manifest.webmanifest"

# Every file the app may load, for the service worker to keep.
(cd "$OUT" && find . -type f | sed 's|^\.||' | sort | sed 's/.*/"&"/' | paste -sd, - | sed 's/^/[/; s/$/]/' > pwa/files.json)
BUILD=$(cd "$OUT" && find . -type f | sort | xargs sha256sum | sha256sum | cut -c1-12)
sed "s/__BUILD__/$BUILD/" "$WEB/pwa/sw.js" > "$OUT/sw.js"
echo "$BUILD" > "$OUT/pwa/build.txt"
echo "site $OUT, build $BUILD"

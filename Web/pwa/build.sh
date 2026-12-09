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
cp "$WEB/pwa/manifest.webmanifest" "$OUT/manifest.webmanifest"

# Every file the app may load, for the service worker to keep.
(cd "$OUT" && find . -type f | sed 's|^\.||' | sort | sed 's/.*/"&"/' | paste -sd, - | sed 's/^/[/; s/$/]/' > pwa/files.json)
BUILD=$(cd "$OUT" && find . -type f | sort | xargs sha256sum | sha256sum | cut -c1-12)
sed "s/__BUILD__/$BUILD/" "$WEB/pwa/sw.js" > "$OUT/sw.js"
echo "$BUILD" > "$OUT/pwa/build.txt"
echo "site $OUT, build $BUILD"

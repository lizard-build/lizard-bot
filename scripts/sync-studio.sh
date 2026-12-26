#!/bin/bash
# Copies Lizard Studio's panel and worker scripts into Web/studio/ (what the app shows).
#
#   bash scripts/sync-studio.sh [<lizard-studio checkout>]   # default ../lizard-studio
#
# Lizard Crew shows Lizard Studio's own chat panel, so the two look and work the same. Run this
# after a change there, then commit Web/studio/ (its STUDIO_COMMIT says which commit it is).
set -euo pipefail
cd "$(dirname "$0")/.."
SRC=${1:-../lizard-studio}
[ -f "$SRC/src/panel/chat.js" ] || { echo "No Lizard Studio checkout at $SRC" >&2; exit 1; }
DEST=Web/studio
rm -rf "$DEST"
mkdir -p "$DEST/src/panel" "$DEST/src/terminal/vendor" "$DEST/icons"
cp -R "$SRC/src/panel/." "$DEST/src/panel/"
rm -f "$DEST/src/panel/panel.html" "$DEST/src/panel/terminal.js"   # Web/pwa/panel.html is the page
cp "$SRC/src/cloud.js" "$SRC/src/prefs-sync.js" "$SRC/src/session-runtime.js" "$DEST/src/"
cp -R "$SRC/src/terminal/vendor/fonts" "$DEST/src/terminal/vendor/fonts"
cp "$SRC/icons/"*.png "$SRC/icons/"*.svg "$DEST/icons/" 2>/dev/null || true
cp "$SRC/LICENSE" "$DEST/LICENSE"
commit=$(git -C "$SRC" rev-parse HEAD)
dirty=$(git -C "$SRC" status --porcelain -- src icons | grep -q . && echo " (with uncommitted changes)" || true)
printf '%s%s\n' "$commit" "$dirty" > "$DEST/STUDIO_COMMIT"
echo "Web/studio/ = lizard-studio $commit$dirty ($(du -sh "$DEST" | cut -f1))"

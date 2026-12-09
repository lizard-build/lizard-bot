#!/bin/bash
# Builds "Lizard Bot.app" (universal: Apple silicon and Intel) into dist/ and zips it.
#
#   bash scripts/bundle.sh [version]
#
# Needs Xcode (or its command line tools) on macOS 14 or later. The app is signed ad hoc:
# macOS blocks its first launch (System Settings → Privacy & Security → Open Anyway), and the
# privacy permissions you grant are tied to this build. A Developer ID signature and
# notarization would remove both.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION=${1:-0.1.0}
APP="dist/Lizard Bot.app"
BUILD=$(git rev-list --count HEAD 2>/dev/null || echo 1)

swift build -c release --arch arm64 --arch x86_64 --product LizardBot
BIN=$(swift build -c release --arch arm64 --arch x86_64 --product LizardBot --show-bin-path)/LizardBot

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/LizardBot"

# The icon: every size iconutil wants, from the 1024 px master.
SET=$(mktemp -d)/AppIcon.iconset
mkdir -p "$SET"
for s in 16 32 128 256 512; do
  sips -z $s $s Resources/AppIcon.png --out "$SET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) Resources/AppIcon.png --out "$SET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$SET" -o "$APP/Contents/Resources/AppIcon.icns"

# The window shows Lizard Studio's own chat panel (Web/studio, synced by scripts/sync-studio.sh)
# with Lizard Bot's worker and chrome.* (Web/bot). Web/test stays out.
mkdir -p "$APP/Contents/Resources/Web"
cp -R Web/bot Web/studio "$APP/Contents/Resources/Web/"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>build.lizard.bot</string>
  <key>CFBundleName</key><string>Lizard Bot</string>
  <key>CFBundleDisplayName</key><string>Lizard Bot</string>
  <key>CFBundleExecutable</key><string>LizardBot</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>${BUILD}</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>© Dragon Labs LLC</string>
  <key>NSAppleEventsUsageDescription</key><string>Claude drives Chrome and other apps on this Mac through AppleScript when you allow it.</string>
  <key>NSDesktopFolderUsageDescription</key><string>Claude reads and writes files on your Desktop when you allow it.</string>
  <key>NSDocumentsFolderUsageDescription</key><string>Claude reads and writes files in Documents when you allow it.</string>
  <key>NSDownloadsFolderUsageDescription</key><string>Claude reads and writes files in Downloads when you allow it.</string>
</dict>
</plist>
PLIST

codesign --force --deep --sign - "$APP"
codesign --verify --verbose "$APP"

(cd dist && rm -f "Lizard-Bot.zip" && ditto -c -k --keepParent "Lizard Bot.app" "Lizard-Bot.zip")
echo "Built $APP ($VERSION, build $BUILD)"

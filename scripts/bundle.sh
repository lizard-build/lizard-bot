#!/bin/bash
# Builds "Lizard Crew.app" (universal: Apple silicon and Intel) into dist/ and zips it.
#
#   bash scripts/bundle.sh [version]
#
# Needs Xcode (or its command line tools) on macOS 14 or later. The app is signed with
# MAC_SIGN_IDENTITY when set (CI: a self-signed certificate, the same for every build), else ad
# hoc. Neither is Apple's: macOS blocks the first launch (System Settings → Privacy & Security →
# Open Anyway). A Developer ID signature and notarization would remove that.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION=${1:-0.1.0}
APP="dist/Lizard Crew.app"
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
# The menu bar icon: the Lizard mark as a vector template (from Web/studio/icons/lizard.svg).
cp Resources/MenuBarIcon.pdf "$APP/Contents/Resources/MenuBarIcon.pdf"

# The window shows the web app's site (Web/pwa, served by Lizard): the app carries no copy of it.

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>build.lizard.bot</string>
  <key>CFBundleName</key><string>Lizard Crew</string>
  <key>CFBundleDisplayName</key><string>Lizard Crew</string>
  <key>CFBundleExecutable</key><string>LizardBot</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>${BUILD}</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <!-- 127.0.0.1: the sign-in's way back, and the CI test's local copy of the site. -->
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>NSHumanReadableCopyright</key><string>© Dragon Labs LLC</string>
  <key>NSMicrophoneUsageDescription</key><string>Dictate a message. Speech becomes text on this Mac.</string>
  <key>NSAppleEventsUsageDescription</key><string>Claude drives Chrome and other apps on this Mac through AppleScript when you allow it.</string>
  <key>NSDesktopFolderUsageDescription</key><string>Claude reads and writes files on your Desktop when you allow it.</string>
  <key>NSDocumentsFolderUsageDescription</key><string>Claude reads and writes files in Documents when you allow it.</string>
  <key>NSDownloadsFolderUsageDescription</key><string>Claude reads and writes files in Downloads when you allow it.</string>
</dict>
</plist>
PLIST

# The background service (Sources/LizardBot/App/Background.swift): launchd starts the app with
# --background at login and after a crash (not after a quit: SuccessfulExit). The app registers
# it with SMAppService, which looks for it here.
mkdir -p "$APP/Contents/Library/LaunchAgents"
cat > "$APP/Contents/Library/LaunchAgents/build.lizard.bot.agent.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>build.lizard.bot.agent</string>
  <key>BundleProgram</key><string>Contents/MacOS/LizardBot</string>
  <key>ProgramArguments</key>
  <array><string>Contents/MacOS/LizardBot</string><string>--background</string></array>
  <key>AssociatedBundleIdentifiers</key><array><string>build.lizard.bot</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
PLIST
plutil -lint "$APP/Contents/Library/LaunchAgents/build.lizard.bot.agent.plist"

# MAC_SIGN_IDENTITY (CI: the certificate from the repository's secrets) keeps the
# app's designated requirement the same from build to build, so macOS keeps the privacy
# permissions (Accessibility, Screen Recording, Automation) across updates. Without it: ad hoc,
# and every build asks again.
IDENTITY=${MAC_SIGN_IDENTITY:--}
codesign --force --deep --sign "$IDENTITY" "$APP"
codesign --verify --verbose "$APP"
codesign -d -r- "$APP" 2>&1 | tail -1

(cd dist && rm -f "Lizard-Crew.zip" && ditto -c -k --keepParent "Lizard Crew.app" "Lizard-Crew.zip")
echo "Built $APP ($VERSION, build $BUILD)"

#!/usr/bin/env bash
# Lizard Crew for iPhone (ios/), on a Mac with Xcode.
#
#   scripts/ios.sh project      make ios/LizardBot.xcodeproj (then open it in Xcode)
#   scripts/ios.sh test         build and test in the simulator
#   scripts/ios.sh shot [file]  open the app in the simulator and take a picture of it
#   scripts/ios.sh testflight   build, sign and upload to TestFlight
#
# testflight signs for Dragon Labs, LLC (TEAM_ID overrides it). It needs an app record in App
# Store Connect with the bundle id build.lizard.bot, and one of:
#   - an Apple account signed in to Xcode (Settings → Accounts), or
#   - an App Store Connect API key (Users and Access → Integrations, role Admin):
#     ASC_KEY_FILE (the .p8), ASC_KEY_ID, ASC_ISSUER_ID
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD OUT=$PWD/dist/ios
XCODEGEN_VERSION=2.49.1
mkdir -p "$OUT"

project() {
  local gen
  gen=$(command -v xcodegen || true)
  if [ -z "$gen" ]; then
    gen=$OUT/xcodegen/bin/xcodegen
    if [ ! -x "$gen" ]; then
      curl -fsSL "https://github.com/yonaskolb/XcodeGen/releases/download/$XCODEGEN_VERSION/xcodegen.zip" -o "$OUT/xcodegen.zip"
      unzip -qo "$OUT/xcodegen.zip" -d "$OUT"
    fi
  fi
  "$gen" generate --spec ios/project.yml --project ios
}
simulator() {
  xcrun simctl list devices available -j | python3 -c '
import json, sys
every = [d for name, ds in sorted(json.load(sys.stdin)["devices"].items()) if "iOS" in name for d in ds if d["name"].startswith("iPhone")]
print(every[-1]["udid"] if every else sys.exit("No iPhone simulator: Xcode → Settings → Components"))'
}
xc() { xcodebuild -project "$ROOT/ios/LizardBot.xcodeproj" -scheme LizardBot -derivedDataPath "$OUT/build" "$@"; }

case "${1:-}" in
  project) project ;;
  test)
    project; id=$(simulator); xcrun simctl list devices available | grep "$id"
    python3 ios/PickerProbe/serve.py & P=$!
    xcrun simctl bootstatus "$id" -b > /dev/null
    sips -s format heic -z 6048 8064 "$(ls /System/Library/Desktop\ Pictures/*.heic | head -1)" --out /tmp/big.heic | tail -1; ls -l /tmp/big.heic
    xcrun simctl addmedia "$id" /tmp/big.heic
    (while sleep 1; do ps axo rss,command | grep "WebKit.WebContent" | grep -v grep | awk -v t="$(date +%T)" '{if ($1>m) m=$1} END {print "MEM", t, int(m/1024) " MB"}'; done) & M=$!
    (while sleep 15; do P=$(pgrep -f 'LizardBot.app/LizardBot' | head -1); [ -n "$P" ] && { echo "CPU $(date +%T) $(ps -o %cpu=,stat= -p $P)"; }; done) &
    xcodebuild -project ios/LizardBot.xcodeproj -scheme UIDriver -derivedDataPath "$OUT/build" test -destination "id=$id" > /tmp/xc.log 2>&1 || { grep -i "error\|failed" /tmp/xc.log | head -40; }
    grep "Executed\|Terminat" /tmp/xc.log | head; kill $P $M
    cd /tmp; ls probe-*.png; for f in probe-*.png; do sips -Z 700 "$f" > /dev/null; done
    python3 -c "
import glob,base64
for f in sorted(glob.glob('/tmp/probe-*.png')): print('name',f)"
    mkdir -p "$OUT"; tar cf "$OUT/app.png" probe-*.png; exit 1 ;;
  shot)
    project
    id=$(simulator)
    xc build -destination "id=$id"
    xcrun simctl bootstatus "$id" -b > /dev/null
    xcrun simctl install "$id" "$OUT/build/Build/Products/Debug-iphonesimulator/LizardBot.app"
    xcrun simctl launch "$id" build.lizard.bot
    sleep "${WAIT:-25}"
    xcrun simctl io "$id" screenshot "${2:-$OUT/app.png}"
    ;;
  testflight)
    TEAM_ID=${TEAM_ID:-2XC7VA9J2W}
    auth=(-allowProvisioningUpdates)
    if [ -n "${ASC_KEY_FILE:-}" ]; then
      auth+=(-authenticationKeyPath "$ASC_KEY_FILE" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID")
    fi
    project
    rm -rf "$OUT/LizardBot.xcarchive"
    # TestFlight takes each build number once.
    xc archive -destination generic/platform=iOS -archivePath "$OUT/LizardBot.xcarchive" "${auth[@]}" \
      DEVELOPMENT_TEAM="$TEAM_ID" CURRENT_PROJECT_VERSION="$(date -u +%Y%m%d%H%M)"
    cat > "$OUT/export.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>signingStyle</key><string>automatic</string>
  <key>teamID</key><string>$TEAM_ID</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
PLIST
    xcodebuild -exportArchive -archivePath "$OUT/LizardBot.xcarchive" -exportOptionsPlist "$OUT/export.plist" \
      -exportPath "$OUT/export" "${auth[@]}"
    echo "Uploaded. App Store Connect → TestFlight shows it once Apple has processed it."
    ;;
  *) sed -n '2,15p' "$0"; exit 2 ;;
esac

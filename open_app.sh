#!/usr/bin/env bash
# Opens the test app twice, as built and then signed, and keeps logs and crash reports.
set -uo pipefail
R=$PWD/results/crash; mkdir -p "$R"
A=$(find app -maxdepth 2 -name '*.app' -type d | head -1)
UDID=$(python3 scripts/ios/create_sim.py "iPhone 16" 18 | tee "$R/sim.txt" | grep '^UDID=' | cut -d= -f2)
xcrun simctl boot "$UDID"; xcrun simctl bootstatus "$UDID" -b >/dev/null
ls "$A" "$A/Frameworks" > "$R/files.txt" 2>&1
plutil -p "$A/Info.plist" > "$R/info.txt"
codesign -dv --entitlements - "$A" > "$R/sign-before.txt" 2>&1

try() {
  local D="$R/$1"; mkdir -p "$D"; touch "$D/start"
  xcrun simctl install "$UDID" "$A"
  xcrun simctl launch --console-pty --terminate-running-process "$UDID" "$APP_ID" > "$D/console.txt" 2>&1 &
  sleep 25
  xcrun simctl io "$UDID" screenshot "$D/screen.png" >/dev/null 2>&1
  xcrun simctl spawn "$UDID" launchctl list | grep -c "$APP_ID" > "$D/running.txt"
  xcrun simctl spawn "$UDID" log show --last 1m --style compact --predicate 'process == "Aqari"' > "$D/log.txt" 2>&1
  sleep 5
  find ~/Library/Logs/DiagnosticReports -name 'Aqari*.ips' -newer "$D/start" -exec cp {} "$D/" \;
  xcrun simctl terminate "$UDID" "$APP_ID" 2>/dev/null
  echo "$1: running=$(cat "$D/running.txt") crash reports=$(ls "$D" | grep -c ips)"
}

try as-built
cat > ent.plist <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>application-identifier</key><string>TEST.$APP_ID</string><key>keychain-access-groups</key><array><string>TEST.$APP_ID</string></array></dict></plist>
P
codesign --force --deep -s - "$A"
codesign --force -s - --entitlements ent.plist "$A"
xcrun simctl uninstall "$UDID" "$APP_ID"
try signed
exit 0

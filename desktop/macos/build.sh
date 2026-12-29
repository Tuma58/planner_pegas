#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
app=build/PlannerPilot.app
mkdir -p "$app/Contents/MacOS" build/SwiftCache
swiftc -O -module-cache-path build/SwiftCache -target arm64-apple-macosx13.0 macos/main.swift -o "$app/Contents/MacOS/PlannerPilot"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Пегас-Планер · пилот</string>
<key>CFBundleIdentifier</key><string>ru.pegasavto.planner.pilot</string>
<key>CFBundleExecutable</key><string>PlannerPilot</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.3.0</string>
<key>CFBundleVersion</key><string>3</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
plutil -lint "$app/Contents/Info.plist"
if [ -n "${DEVELOPER_ID:-}" ]; then
  : "${APPLE_TEAM_ID:?}" "${NOTARY_PROFILE:?}"
  plutil -insert PlannerTeam -string "$APPLE_TEAM_ID" "$app/Contents/Info.plist"
  codesign --force --sign "$DEVELOPER_ID" --timestamp --options runtime "$app"
  ditto -c -k --keepParent "$app" build/notary.zip
  xcrun notarytool submit build/notary.zip --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$app"
  spctl --assess --type execute "$app"
else
  codesign --force --sign - --options runtime "$app"
fi
codesign --verify --strict "$app"
"$app/Contents/MacOS/PlannerPilot" --test-policy tests/navigation.txt

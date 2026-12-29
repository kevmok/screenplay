#!/bin/zsh
# Build the macOS test tools into native/harness/build: the monitor, the stand-in and the fixture
# app. Needs only the Command Line Tools' swiftc.
set -euo pipefail
here=${0:A:h}
out=$here/../build
mkdir -p $out
swiftc -O -o $out/monitor $here/monitor.swift
swiftc -O -o $out/standin $here/standin.swift
swiftc -O -o $out/axplace $here/axplace.swift
app=$out/ScreenplayFixture.app/Contents
mkdir -p $app/MacOS
swiftc -O -o $app/MacOS/ScreenplayFixture $here/fixture.swift
cat > $app/Info.plist <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>dev.screenplay.native-fixture</string>
  <key>CFBundleName</key><string>Screenplay Fixture</string>
  <key>CFBundleExecutable</key><string>ScreenplayFixture</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>
PLIST
echo built $out

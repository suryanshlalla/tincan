#!/bin/bash
# Builds Tincan.app and Tincan-<version>.dmg in dist/. Universal (Apple silicon + Intel).
# Needs only the Command Line Tools (swiftc, lipo, iconutil, hdiutil, codesign) and network
# access once, to download the official Node.js runtime (checked against its SHA-256).
# The app is ad-hoc signed: on first open macOS asks you to allow it (see docs/INSTALL.md).
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
VERSION=$(node -p "require('./package.json').version")
NODE_VER=v24.23.0
NODE_SHA_ARM=4826b81554389e505b393282725544a0dbf3604701d6a1f3701810632200c017
NODE_SHA_X64=8013a7c72370838f725c1bd38ca6929b80c55feec57a0503b0eae0ed979558b0
CACHE="$ROOT/build/cache"; WORK="$ROOT/build/work"; DIST="$ROOT/dist"
APP="$WORK/Tincan.app"
mkdir -p "$CACHE" "$DIST"
rm -rf "${WORK:?}"; mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/app"

# 1. Node runtime, both architectures, merged into one binary.
fetch_node () { # arch sha
  local f="node-$NODE_VER-darwin-$1.tar.xz"
  [ -f "$CACHE/$f" ] || curl -fL --progress-bar -o "$CACHE/$f" "https://nodejs.org/dist/$NODE_VER/$f"
  echo "$2  $CACHE/$f" | shasum -a 256 -c - >/dev/null || { echo "checksum mismatch for $f"; rm -f "$CACHE/$f"; exit 1; }
  if [ ! -f "$CACHE/node-$1" ]; then
    tar -xJf "$CACHE/$f" -C "$CACHE" --strip-components 2 "node-$NODE_VER-darwin-$1/bin/node"
    mv "$CACHE/node" "$CACHE/node-$1"
  fi
}
fetch_node arm64 "$NODE_SHA_ARM"
fetch_node x64 "$NODE_SHA_X64"
lipo -create "$CACHE/node-arm64" "$CACHE/node-x64" -output "$APP/Contents/Resources/node"
chmod 755 "$APP/Contents/Resources/node"

# 2. The agent: our code + production dependencies, native add-ons for macOS only.
cp -R daemon.js cli.js mcp.js package.json package-lock.json lib ui "$APP/Contents/Resources/app/"
( cd "$APP/Contents/Resources/app" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent )
find "$APP/Contents/Resources/app/node_modules" -type d -name prebuilds | while read -r d; do
  find "$d" -mindepth 1 -maxdepth 1 -type d ! -name darwin-arm64 ! -name darwin-x64 -exec rm -rf {} +
done

# 3. The native shell, both architectures.
for arch in arm64 x86_64; do
  swiftc -O -target "$arch-apple-macos13.0" mac/Tincan.swift -o "$WORK/Tincan-$arch" \
    -framework Cocoa -framework WebKit -framework ServiceManagement
done
lipo -create "$WORK/Tincan-arm64" "$WORK/Tincan-x86_64" -output "$APP/Contents/MacOS/Tincan"

# 4. Icon.
ICONSET="$WORK/Tincan.iconset"; mkdir -p "$ICONSET"
swift mac/make-icon.swift "$WORK/icon.png"
for s in 16 32 128 256 512; do
  sips -z $s $s "$WORK/icon.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) "$WORK/icon.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/Tincan.icns"

# 5. Info.plist.
cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Tincan</string>
  <key>CFBundleDisplayName</key><string>Tincan</string>
  <key>CFBundleIdentifier</key><string>app.tincan.mac</string>
  <key>CFBundleExecutable</key><string>Tincan</string>
  <key>CFBundleIconFile</key><string>Tincan</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>Tincan beta</string>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
EOF

# 6. Ad-hoc signature (free; macOS still asks once on first open).
codesign --force --deep --sign - "$APP"
codesign --verify --deep "$APP"

# 7. DMG: the app, a shortcut to Applications, and the first-open steps.
STAGE="$WORK/dmg"; mkdir -p "$STAGE"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
cp docs/FIRST-OPEN.txt "$STAGE/If macOS blocks Tincan.txt"
DMG="$DIST/Tincan-$VERSION.dmg"
rm -f "$DMG"
hdiutil create -volname "Tincan" -srcfolder "$STAGE" -ov -format UDZO -quiet "$DMG"
rm -rf "$DIST/Tincan.app"; cp -R "$APP" "$DIST/"
echo "Built $DMG ($(du -h "$DMG" | cut -f1))"
shasum -a 256 "$DMG"

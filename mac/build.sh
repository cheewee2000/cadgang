#!/bin/bash
# Build dist/cadgang.app: Swift shell + the system node binary + this repo (prod node_modules).
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=$(node -p "require('./package.json').version")
# a syntax error anywhere (an apostrophe in a quoted string broke the MCP server in 0.14.113) stops the build
for f in $(git ls-files 'src/*.js' 'src/**/*.js' 'web/*.js'); do node --check "$f" || exit 1; done
APP=dist/cadgang.app
RES=$APP/Contents/Resources
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$RES/app"
# Sparkle (auto-update): the framework ships inside the app; mac/release.sh signs each zip for it.
SPARKLE=mac/Sparkle
if [ ! -d "$SPARKLE/Sparkle.framework" ]; then
  mkdir -p "$SPARKLE"; curl -sL -o "$SPARKLE/sparkle.tar.xz" https://github.com/sparkle-project/Sparkle/releases/download/2.10.0/Sparkle-2.10.0.tar.xz
  tar -xf "$SPARKLE/sparkle.tar.xz" -C "$SPARKLE"; rm "$SPARKLE/sparkle.tar.xz"
fi
mkdir -p "$APP/Contents/Frameworks"; cp -R "$SPARKLE/Sparkle.framework" "$APP/Contents/Frameworks/"
# The oldest macOS the app runs on is written once, in Info.plist: swiftc otherwise builds for the build Mac's own macOS,
# and the app then refuses to open on anything older while the plist and the update feed say it will.
MIN=$(/usr/libexec/PlistBuddy -c 'Print LSMinimumSystemVersion' mac/Info.plist)
swiftc -O -target "$(uname -m)-apple-macos$MIN" -o "$APP/Contents/MacOS/cadgang" mac/main.swift mac/render.swift -framework Cocoa -framework WebKit -framework Metal -framework MetalKit -framework MetalFX \
  -F "$SPARKLE" -framework Sparkle -Xlinker -rpath -Xlinker @executable_path/../Frameworks
sed "s/__VERSION__/$VERSION/g" mac/Info.plist > "$APP/Contents/Info.plist"
# This Mac's half of node only: the app and the importer are built for it alone, and the other half was a third of every
# update download (38 MB of the zip, 114 MB installed) that could never run.
lipo "$(command -v node)" -thin "$(uname -m)" -output "$RES/node" 2>/dev/null || cp "$(command -v node)" "$RES/node"
# Icons: the Icon Composer bundle fills the macOS 26 squircle natively (Assets.car + its icns);
# the iconset-built icns is the fallback for older macOS. Both come from mac/icon/make.mjs.
if [ -d mac/AppIcon.icon ]; then
  ICONS=$(mktemp -d)
  xcrun actool "$PWD/mac/AppIcon.icon" --compile "$ICONS" --platform macosx --minimum-deployment-target "$MIN" \
    --app-icon AppIcon --output-partial-info-plist "$ICONS/p.plist" >/dev/null
  cp "$ICONS/Assets.car" "$RES/Assets.car"; cp "$ICONS/AppIcon.icns" "$RES/AppIcon.icns"; rm -rf "$ICONS"
elif [ -d mac/AppIcon.iconset ]; then
  iconutil -c icns mac/AppIcon.iconset -o "$RES/AppIcon.icns"
fi
rsync -a --exclude .cache --exclude __pycache__ package.json src web vercel stepdraw templates claude-mod "$RES/app/"
# three.js: the page has its own copy in web/vendor; the kernel's clash checks (src/core/cellapi.js) need the build only.
# The kernel's threaded build (replicad_multi, 24 MB) is not loaded by anything: src/core/brep.js takes replicad_single.
rsync -a --exclude /node_modules/.cache --exclude /node_modules/three/examples --exclude /node_modules/three/src \
  --exclude '/node_modules/replicad-opencascadejs/dist/replicad_multi.*' node_modules "$RES/app/"
# Native STEP/IGES/BREP import with its OCCT dylibs (src/core/step.js falls back to WASM without it).
bash mac/occt/build.sh "$RES/app/bin" >/dev/null 2>&1 || echo "warning: no native OCCT importer (brew install opencascade); the app falls back to WASM"
# A Dock-less way in from a shell: `dist/cadgang.app/Contents/MacOS/cadgang-open file.step`.
cp mac/cadgang-open "$APP/Contents/MacOS/cadgang-open"
# Signing. Set CADGANG_SIGN_ID to a "Developer ID Application: …" identity and every binary is signed with the hardened
# runtime, inside out, so Apple can notarize the zip (mac/release.sh does that with CADGANG_NOTARY_PROFILE) and a Mac
# that downloads it opens it without "can't be verified". CADGANG_SIGN_ID=- tries the same on this Mac with no certificate.
# Unset, the ad-hoc signature as before: it runs on the Mac that built it, and macOS refuses it anywhere else.
if [ -n "${CADGANG_SIGN_ID:-}" ]; then
  TS=--timestamp; [ "$CADGANG_SIGN_ID" = - ] && TS=
  sign() { codesign --force $TS --options runtime --sign "$CADGANG_SIGN_ID" "$@"; }
  # node, OCCT's importer and its dylibs, any native module, and cadgang-open: deepest first, the app itself last.
  { find "$RES" -type f -exec sh -c 'file -b "$1" | grep -q Mach-O' _ {} \; -print; find "$APP/Contents/MacOS" -type f ! -name cadgang; } \
    | awk -F/ '{print NF "\t" $0}' | sort -rn | cut -f2- | while IFS= read -r f; do
      if [ "$f" = "$RES/node" ]; then sign --entitlements mac/node.entitlements "$f"; else sign "$f"; fi
    done
  # Sparkle's parts in the order its documentation gives; Downloader keeps its own entitlements.
  F="$APP/Contents/Frameworks/Sparkle.framework/Versions/B"
  sign "$F/XPCServices/Installer.xpc"
  sign --preserve-metadata=entitlements "$F/XPCServices/Downloader.xpc"
  sign "$F/Autoupdate"; sign "$F/Updater.app"; sign "$APP/Contents/Frameworks/Sparkle.framework"
  # Under the hardened runtime the app loads only what its own team signed. It also loads 3Dconnexion's driver for a
  # 3D mouse, signed by theirs, so it is let load other teams' libraries (which is also what lets the - test load Sparkle).
  sign --entitlements mac/app.entitlements "$APP"
  codesign --verify --deep --strict "$APP"
else
  codesign --force --deep --sign - "$APP"
fi
# Zip for sharing (ditto keeps the bundle's resource forks and signature).
rm -f "dist/cadgang-$VERSION.zip"; ditto -c -k --keepParent "$APP" "dist/cadgang-$VERSION.zip"
echo "built $APP ($VERSION) and dist/cadgang-$VERSION.zip"

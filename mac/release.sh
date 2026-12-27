#!/bin/bash
# Cut a release: build the app, sign the zip for Sparkle, create the GitHub release with
# the zip, and publish the appcast to the VPS. Updates download the zip from GitHub: the VPS
# sent 120 MB too slowly and dropped the connection partway (0.14.142).
#
#   bash mac/release.sh ["release notes"]
#
# Needs: the Sparkle EdDSA private key in this Mac's keychain (mac/Sparkle/bin/generate_keys
# made it; its public half is SUPublicEDKey in Info.plist), ssh to the VPS, and `gh auth`.
# And, to sign and notarize: the Developer ID certificate and the `notary` profile in the keychain
# (`xcrun notarytool store-credentials notary`). CADGANG_SIGN_ID and CADGANG_NOTARY_PROFILE name others.
# The appcast lists the latest version only — every install updates to the newest.
set -euo pipefail
cd "$(dirname "$0")/.."
# Only a release bumps the version: branches and PRs never touch it, so merges never conflict on it.
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "commit or stash first: a release starts from a clean tree"; exit 1; }
# A release is always signed with the Developer ID and notarized: macOS refuses any other zip on a Mac that downloads it.
# Both are looked for before the version is bumped, so a Mac that can't do them stops here with nothing changed.
export CADGANG_SIGN_ID="${CADGANG_SIGN_ID:-Developer ID Application: CW&T Studio LLC (L6DVQR8JB9)}"
NOTARY="${CADGANG_NOTARY_PROFILE:-notary}"
security find-identity -v -p codesigning | grep -F "\"$CADGANG_SIGN_ID\"" >/dev/null || { echo "no \"$CADGANG_SIGN_ID\" certificate in the keychain: a release is signed with it"; exit 1; }
xcrun notarytool history --keychain-profile "$NOTARY" >/dev/null 2>&1 || { echo "the notary profile \"$NOTARY\" doesn't answer: xcrun notarytool store-credentials $NOTARY"; exit 1; }
npm version patch --no-git-tag-version >/dev/null
# Whatever fails from here to the commit (the build, a dropped connection to Apple, the stapler) puts the version back:
# it stayed bumped, the next release refused the dirty tree, and committing it skipped a number.
trap 'git checkout -q package.json package-lock.json' ERR
VERSION=$(node -p "require('./package.json').version")
NOTES="${1:-CADgang $VERSION}"
ZIP="dist/cadgang-$VERSION.zip"
VPS=cwandt@vps52023.dreamhostps.com
URL="https://www.experiments.cwandt.com/releases"
ENC="https://github.com/cheewee2000/cadgang/releases/download/v$VERSION/cadgang-$VERSION.zip"

bash mac/build.sh
# The build only warns when the native importer does not compile; a release without it reads every file 3 to 5 times slower.
[ -x dist/cadgang.app/Contents/Resources/app/bin/cadgang-occt ] || { echo "no native importer in the build (bash mac/occt/build.sh to see why): not released"; git checkout -q package.json package-lock.json; exit 1; }
# Notarize: Apple checks the signed app, and the ticket is stapled to it so it opens offline too. Before the commit, so
# an app that Apple or Gatekeeper refuses stops the release here.
OUT=$(xcrun notarytool submit "$ZIP" --keychain-profile "$NOTARY" --wait --output-format json)
STATUS=$(node -p 'JSON.parse(process.argv[1]).status' "$OUT")
if [ "$STATUS" != Accepted ]; then
  echo "notarization: $STATUS. Apple's log: xcrun notarytool log $(node -p 'JSON.parse(process.argv[1]).id' "$OUT") --keychain-profile $NOTARY"
  git checkout package.json package-lock.json; exit 1
fi
xcrun stapler staple dist/cadgang.app
spctl -a -t exec dist/cadgang.app || { echo "Gatekeeper refuses the notarized app"; git checkout package.json package-lock.json; exit 1; }
rm -f "$ZIP"; ditto -c -k --keepParent dist/cadgang.app "$ZIP"
git commit -q -m "Release v$VERSION" package.json package-lock.json && git push -q
trap - ERR
SIG=$(mac/Sparkle/bin/sign_update "$ZIP")     # sparkle:edSignature="…" length="…"
cat > dist/cadgang.xml <<EOF
<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>CADgang</title>
    <item>
      <title>CADgang $VERSION</title>
      <pubDate>$(date -R)</pubDate>
      <sparkle:version>$VERSION</sparkle:version>
      <sparkle:shortVersionString>$VERSION</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>$(/usr/libexec/PlistBuddy -c 'Print LSMinimumSystemVersion' mac/Info.plist)</sparkle:minimumSystemVersion>
      <description><![CDATA[$NOTES]]></description>
      <enclosure url="$ENC" type="application/octet-stream" $SIG/>
    </item>
  </channel>
</rss>
EOF
# The GitHub release first, so the zip is there before the appcast names it.
if gh release view "v$VERSION" >/dev/null 2>&1; then
  gh release upload "v$VERSION" "$ZIP" --clobber
else
  gh release create "v$VERSION" "$ZIP" --target "$(git rev-parse HEAD)" --title "CADgang $VERSION" --notes "$NOTES" --latest
fi
curl -sfIL "$ENC" >/dev/null || { echo "the zip isn't at $ENC: the appcast was not published"; exit 1; }
ssh "$VPS" 'mkdir -p ~/experiments.cwandt.com/releases'
scp -q dist/cadgang.xml "$VPS:~/experiments.cwandt.com/releases/"
curl -sfI "$URL/cadgang.xml" >/dev/null && echo "appcast live: $URL/cadgang.xml"
echo "released $VERSION: $ENC"

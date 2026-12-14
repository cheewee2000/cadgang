#!/bin/bash
# Cut a release: build the app, sign the zip for Sparkle, publish the zip and the
# appcast to the VPS, and create the GitHub release.
#
#   bash mac/release.sh ["release notes"]
#
# Needs: the Sparkle EdDSA private key in this Mac's keychain (mac/Sparkle/bin/generate_keys
# made it; its public half is SUPublicEDKey in Info.plist), ssh to the VPS, and `gh auth`.
# The appcast lists the latest version only — every install updates to the newest.
set -euo pipefail
cd "$(dirname "$0")/.."
# Only a release bumps the version: branches and PRs never touch it, so merges never conflict on it.
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "commit or stash first: a release starts from a clean tree"; exit 1; }
npm version patch --no-git-tag-version >/dev/null
VERSION=$(node -p "require('./package.json').version")
NOTES="${1:-CADgang $VERSION}"
ZIP="dist/cadgang-$VERSION.zip"
VPS=cwandt@vps52023.dreamhostps.com
URL="https://www.experiments.cwandt.com/releases"

bash mac/build.sh
# Notarize: Apple checks the signed app, and the ticket is stapled to it so it opens offline too. Needs CADGANG_SIGN_ID
# (see mac/build.sh) and CADGANG_NOTARY_PROFILE, a profile `xcrun notarytool store-credentials` saved in the keychain.
# Before the commit, so a refused app stops the release here.
if [ -n "${CADGANG_NOTARY_PROFILE:-}" ]; then
  OUT=$(xcrun notarytool submit "$ZIP" --keychain-profile "$CADGANG_NOTARY_PROFILE" --wait --output-format json)
  STATUS=$(node -p 'JSON.parse(process.argv[1]).status' "$OUT")
  if [ "$STATUS" != Accepted ]; then
    echo "notarization: $STATUS. Apple's log: xcrun notarytool log $(node -p 'JSON.parse(process.argv[1]).id' "$OUT") --keychain-profile $CADGANG_NOTARY_PROFILE"
    git checkout package.json package-lock.json; exit 1
  fi
  xcrun stapler staple dist/cadgang.app
  rm -f "$ZIP"; ditto -c -k --keepParent dist/cadgang.app "$ZIP"
else
  echo "warning: not notarized (no CADGANG_NOTARY_PROFILE): a Mac that downloads this zip will say it can't be verified"
fi
git commit -q -m "Release v$VERSION" package.json package-lock.json && git push -q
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
      <enclosure url="$URL/cadgang-$VERSION.zip" type="application/octet-stream" $SIG/>
    </item>
  </channel>
</rss>
EOF
ssh "$VPS" 'mkdir -p ~/experiments.cwandt.com/releases'
scp -q "$ZIP" dist/cadgang.xml "$VPS:~/experiments.cwandt.com/releases/"
curl -sfI "$URL/cadgang.xml" >/dev/null && echo "appcast live: $URL/cadgang.xml"
if gh release view "v$VERSION" >/dev/null 2>&1; then
  gh release upload "v$VERSION" "$ZIP" --clobber
else
  gh release create "v$VERSION" "$ZIP" --target "$(git rev-parse HEAD)" --title "CADgang $VERSION" --notes "$NOTES" --latest
fi
echo "released $VERSION: $URL/cadgang-$VERSION.zip"

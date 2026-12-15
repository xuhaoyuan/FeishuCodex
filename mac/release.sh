#!/bin/bash
# Build a signed update locally. Nothing is uploaded by this script.
set -euo pipefail
cd "$(dirname "$0")"
base="$(mktemp -d /private/tmp/FeishuCodex-release.XXXXXXXX)"
SPARKLE="$(bash sparkle.sh)"
account=local.feishu.codex.mac
readkey() { /usr/libexec/PlistBuddy -c "Print :$1" Info.plist; }
[[ "$("$SPARKLE/bin/generate_keys" --account "$account" -p)" == "$(readkey SUPublicEDKey)" ]] || {
  echo "The signing key does not match this distribution." >&2; exit 1;
}
version="$(readkey CFBundleShortVersionString)"
build="$(readkey CFBundleVersion)"
minimum="$(readkey LSMinimumSystemVersion)"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$build" =~ ^[0-9]+$ && "$minimum" =~ ^[0-9.]+$ ]]
url="https://github.com/xuhaoyuan/FeishuCodex/releases/download/v$version"
file="FeishuCodex-$version-arm64.dmg"
dist="$base/release"
stage="$base/stage"
mkdir "$dist"
BUILD_DIR="$stage" bash build.sh
ln -s /Applications "$stage/Applications"
hdiutil create -volname FeishuCodex -srcfolder "$stage" -format UDZO -fs HFS+ "$dist/$file"
hdiutil verify "$dist/$file" >/dev/null
cd "$dist"
signer="$SPARKLE/bin/sign_update"
sig="$("$signer" --account "$account" -p "$file")"
"$signer" --account "$account" --verify "$file" "$sig"
length="$(stat -f '%z' "$file")"
cat > appcast.xml <<XML
<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>FeishuCodex</title>
    <sparkle:bundleIdentifier>$account</sparkle:bundleIdentifier>
    <item>
      <title>FeishuCodex $version</title>
      <pubDate>$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S +0000')</pubDate>
      <sparkle:version>$build</sparkle:version>
      <sparkle:shortVersionString>$version</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>$minimum</sparkle:minimumSystemVersion>
      <enclosure url="$url/$file" sparkle:edSignature="$sig" length="$length" type="application/octet-stream" />
    </item>
  </channel>
</rss>
XML
"$signer" --account "$account" appcast.xml
"$signer" --account "$account" --verify appcast.xml
shasum -a 256 "$file" appcast.xml > SHA256SUMS
printf 'Release assets ready in %s\n' "$dist"

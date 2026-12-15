#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
dest="${BUILD_DIR:-$(mktemp -d /private/tmp/FeishuCodex.XXXXXXXX)}"
mkdir -p "$dest"
appdir="$dest/FeishuCodex.app"
if [[ -e "$appdir" ]]; then echo "构建目录已有 FeishuCodex.app，请使用空目录" >&2; exit 1; fi
app="$appdir/Contents"
resources="$app/Resources"
sparkle="$(bash sparkle.sh)"
mkdir -p "$app/MacOS" "$app/Helpers" "$app/Frameworks" "$resources/Bridge" "$resources/Licenses"
ditto --norsrc --noextattr "$sparkle/Sparkle.framework" "$app/Frameworks/Sparkle.framework"
cp -X "$sparkle/LICENSE" "$resources/Licenses/Sparkle.txt"
cp -X Info.plist "$app/"
cp -X icon/AppIcon.icns icon/Status.png icon/Status@2x.png AI-SETUP.md "$resources/"
cp -X ../feishu-codex/{main,bridge,codex,lark}.mjs "$resources/Bridge/"
for f in "$resources/Bridge/"*.mjs; do node --check "$f"; done
larkdir="${LARK_DIR:-$(npm root -g)/@larksuite/cli}"
node -e 'if(require(process.argv[1]).version!=="1.0.0") process.exit(1)' "$larkdir/package.json"
cp -X "$larkdir/LICENSE" "$resources/Licenses/lark-cli.txt"
cp -X "$larkdir/bin/lark-cli" "$app/Helpers/lark-cli"
chmod 755 "$app/Helpers/lark-cli"
swiftc -swift-version 5 -target arm64-apple-macosx13.0 -module-cache-path ../swift-cache -O -whole-module-optimization \
  -F "$sparkle" -framework Sparkle -Xlinker -rpath -Xlinker '@executable_path/../Frameworks' \
  App.swift Model.swift Doctor.swift Authorize.swift Setup.swift Views.swift -o "$app/MacOS/FeishuCodex"
plutil -lint "$app/Info.plist"
codesign --force --sign - --identifier local.feishu.codex.lark "$app/Helpers/lark-cli"
codesign --force --sign - "$appdir"
codesign --verify --deep --strict --verbose=2 "$appdir"
"$app/Helpers/lark-cli" --version
du -sh "$appdir"

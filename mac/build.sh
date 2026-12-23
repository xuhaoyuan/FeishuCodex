#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
# Opt-in only for local upgrades. A missing or different signing identity
# must stop the build instead of silently producing an ad-hoc replacement.
if [[ "${AGENTLINK_MATCH_INSTALLED:-0}" == 1 ]]; then
  installed="$HOME/Applications/AgentLink.app"
  [[ -d "$installed" && ! -L "$installed" ]] || { echo 'Missing local AgentLink.app' >&2; exit 1; }
  codesign --verify --deep --strict "$installed"
  expected="$(codesign -d -r- "$installed" 2>&1 | sed -n 's/^designated => //p')"
  pattern='^identifier "local\.feishu\.codex\.mac" and certificate leaf = H"([0-9a-fA-F]{40})"$'
  [[ "$expected" =~ $pattern ]] || { echo 'Unrecognized local signing requirement' >&2; exit 1; }
  fingerprint="${BASH_REMATCH[1]}"
  [[ "${AGENTLINK_LOCAL_CERT_SHA1:-$fingerprint}" == "$fingerprint" ]] || { echo 'Signing identity mismatch' >&2; exit 1; }
  AGENTLINK_LOCAL_CERT_SHA1="$fingerprint"
  codesign --verify --strict "-R=$expected" "$installed"
fi
dest="${BUILD_DIR:-$(mktemp -d /private/tmp/AgentLink.XXXXXXXX)}"
mkdir -p "$dest"
appdir="$dest/AgentLink.app"
if [[ -e "$appdir" ]]; then echo "构建目录已有 AgentLink.app，请使用空目录" >&2; exit 1; fi
app="$appdir/Contents"
resources="$app/Resources"
sparkle="$(bash sparkle.sh)"
mkdir -p "$app/MacOS" "$app/Helpers" "$app/Frameworks" "$resources/Bridge" "$resources/Licenses"
ditto --norsrc --noextattr "$sparkle/Sparkle.framework" "$app/Frameworks/Sparkle.framework"
cp -X "$sparkle/LICENSE" "$resources/Licenses/Sparkle.txt"
cp -X Info.plist "$app/"
cp -X icon/AppIcon.icns icon/Status.png icon/Status@2x.png AI-SETUP.md "$resources/"
cp -X ../feishu-codex/{main,bridge,assistant,assistant-cue,assistant-intent,assistant-assignments,assistant-model,assistant-threads,assistant-antigravity-model,assistant-antigravity-threads,delivery,local-path,welcome-help,codex,codex-images,member,member-command,member-antigravity,antigravity,lark,lark-assistant,lark-chat,lark-format,lark-cards,lark-stream,session-search,wechat,wechat-main,feedback,inbox,media,progress,voice}.mjs "$resources/Bridge/"
mkdir -p "$resources/Bridge/vendor/silk-wasm"
cp -X ../feishu-codex/vendor/silk-wasm/{index.mjs,silk.wasm,LICENSE,LICENSE.SILK,LICENSE.wav-file-decoder,NOTICE.md} "$resources/Bridge/vendor/silk-wasm/"
for f in "$resources/Bridge/"*.mjs; do node --check "$f"; done
# Syntax checks do not resolve imports. Verify both entry points from
# the staged files before signing. Importing them does not start a worker.
(cd "$resources/Bridge" && node --input-type=module -e 'import "./main.mjs"; import "./wechat-main.mjs"')
for f in ../feishu-codex/*.mjs; do
  [[ "$f" == *.test.mjs ]] && continue
  cmp "$f" "$resources/Bridge/${f##*/}"
done
larkdir="${LARK_DIR:-$(npm root -g)/@larksuite/cli}"
node -e 'if(require(process.argv[1]).version!=="1.0.0") process.exit(1)' "$larkdir/package.json"
cp -X "$larkdir/LICENSE" "$resources/Licenses/lark-cli.txt"
chmod 644 "$resources/Licenses/lark-cli.txt"
cp -X "$larkdir/bin/lark-cli" "$app/Helpers/lark-cli"
chmod 755 "$app/Helpers/lark-cli"
swiftc -swift-version 5 -target arm64-apple-macosx13.0 -module-cache-path ../swift-cache -O -whole-module-optimization \
  -F "$sparkle" -framework Sparkle -Xlinker -rpath -Xlinker '@executable_path/../Frameworks' \
  App.swift SleepControl.swift Model.swift WeChatModel.swift WeChatVault.swift WeChatMembers.swift WeChatView.swift FeishuView.swift MemberView.swift WeChatAuth.swift Doctor.swift Authorize.swift Setup.swift Channels.swift ChannelSettings.swift Storage.swift EnvironmentSetup.swift Diagnosis.swift DiagnosisView.swift Feedback.swift Views.swift -o "$app/MacOS/AgentLink"
swiftc -swift-version 5 -target arm64-apple-macosx13.0 -module-cache-path ../swift-cache -O -whole-module-optimization \
  MemberPDF.swift -o "$app/Helpers/member-pdf"
codesign --force --sign - --identifier local.agentlink.member-pdf "$app/Helpers/member-pdf"
plutil -lint "$app/Info.plist"
codesign --force --sign - --identifier local.feishu.codex.lark "$app/Helpers/lark-cli"
if [[ -n "${AGENTLINK_LOCAL_CERT_SHA1:-}" ]]; then
  [[ "$AGENTLINK_LOCAL_CERT_SHA1" =~ ^[0-9a-fA-F]{40}$ ]] || { echo "Invalid signing certificate fingerprint" >&2; exit 1; }
  req='identifier "local.feishu.codex.mac" and certificate leaf = H"'"$AGENTLINK_LOCAL_CERT_SHA1"'"'
  codesign --force --sign "$AGENTLINK_LOCAL_CERT_SHA1" --keychain "$HOME/Library/Keychains/login.keychain-db" \
    --timestamp=none "-r=designated => $req" "$appdir"
  codesign --verify --strict "-R=$req" "$appdir"
else
  codesign --force --sign - "$appdir"
fi
codesign --verify --deep --strict --verbose=2 "$appdir"
"$app/Helpers/lark-cli" --version
du -sh "$appdir"

#!/bin/bash
set -eu
cd "$(dirname "$0")"
node --test ../feishu-codex/*.test.mjs
dir="$(mktemp -d /private/tmp/FeishuCodex-tests.XXXXXXXX)"
swiftc -swift-version 5 -target arm64-apple-macosx13.0 -module-cache-path ../swift-cache SleepControl.swift SleepTests.swift Model.swift WeChatModel.swift WeChatMembers.swift WeChatView.swift MemberView.swift WeChatAuth.swift Doctor.swift Authorize.swift Setup.swift Channels.swift ChannelSettings.swift Views.swift SetupTests.swift MemberTests.swift -o "$dir/SetupTests"
"$dir/SetupTests"

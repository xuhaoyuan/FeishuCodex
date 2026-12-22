#!/bin/bash
set -eu
cd "$(dirname "$0")"
node --test ../feishu-codex/*.test.mjs
dir="$(mktemp -d /private/tmp/FeishuCodex-tests.XXXXXXXX)"
swiftc -swift-version 5 -target arm64-apple-macosx13.0 -module-cache-path ../swift-cache SleepControl.swift SleepTests.swift Model.swift WeChatModel.swift WeChatVault.swift WeChatMembers.swift WeChatView.swift FeishuView.swift MemberView.swift WeChatAuth.swift Doctor.swift Authorize.swift Setup.swift Channels.swift ChannelSettings.swift Storage.swift EnvironmentSetup.swift Diagnosis.swift DiagnosisView.swift Feedback.swift Views.swift SetupTests.swift StorageTests.swift VaultTests.swift MemberTests.swift EnvironmentTests.swift DiagnosisTests.swift DiagnosisViewTests.swift FeedbackTests.swift -o "$dir/SetupTests"
"$dir/SetupTests"

#!/bin/bash
set -euo pipefail
# Print the directory of the verified upstream Sparkle distribution.
out="${SPARKLE_CACHE_DIR:-$HOME/Library/Caches/local.feishu.codex.mac/Sparkle}"
version=2.11.0
digest=34940e60a4f8a0b1c3bcbb8a6ecc15a0708b55d0b667e9a3bfc732df354bb89e
mkdir -p "$out"
archive="$out/Sparkle-$version.tar.xz"
if [[ ! -f "$archive" ]]; then
  tmp="$(mktemp "$out/download.XXXXXXXX")"
  curl -fsSL --proto '=https' --proto-redir '=https' --max-time 180 --retry 2 "https://github.com/sparkle-project/Sparkle/releases/download/$version/Sparkle-$version.tar.xz" -o "$tmp"
  [[ "$(shasum -a 256 "$tmp" | cut -d ' ' -f1)" == "$digest" ]]
  mv "$tmp" "$archive"
fi
[[ "$(shasum -a 256 "$archive" | cut -d ' ' -f1)" == "$digest" ]] || { echo 'Unexpected Sparkle archive digest' >&2; exit 1; }
dir="$(mktemp -d /private/tmp/FeishuCodex-Sparkle.XXXXXXXX)"
tar -xf "$archive" -C "$dir"
codesign --verify --deep --strict "$dir/Sparkle.framework"
printf '%s\n' "$dir"

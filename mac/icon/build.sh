#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p AppIcon.iconset
swiftc -module-cache-path .modules Draw.swift -o Draw
./Draw
iconutil -c icns -o AppIcon.icns AppIcon.iconset

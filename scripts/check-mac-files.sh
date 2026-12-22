#!/bin/bash
# Checks the programs and libraries inside a Mac disk image without starting the app, so it also works on an Intel Mac.
#   scripts/check-mac-files.sh dist/BodyCamSync-TEST-Mac.dmg
set -euo pipefail
vol=$(mktemp -d)
hdiutil attach "$1" -nobrowse -readonly -mountpoint "$vol" >/dev/null
trap 'hdiutil detach "$vol" -force >/dev/null' EXIT
app=$(ls -d "$vol"/*.app)
res="$app/Contents/Resources"
bad=0; count=0

codesign --verify --deep --strict "$app"
for f in bin/whisper-cli \
  app.asar.unpacked/node_modules/ffmpeg-static/ffmpeg \
  app.asar.unpacked/node_modules/ffprobe-static/bin/darwin/arm64/ffprobe \
  app.asar.unpacked/node_modules/sherpa-onnx-darwin-arm64/sherpa-onnx.node; do
  [ -f "$res/$f" ] || { echo "MISSING $f"; bad=1; }
done
find "$res" -path '*onnxruntime-node*darwin/arm64/*.node' | grep -q . || { echo "MISSING onnxruntime for Apple silicon"; bad=1; }

while IFS= read -r -d '' f; do
  file -b "$f" | grep -q 'Mach-O' || continue
  count=$((count + 1))
  lipo -archs "$f" | grep -qw arm64 || { echo "NOT ARM64 ${f#"$app"/} ($(lipo -archs "$f"))"; bad=1; }
  # An unsigned program is stopped by macOS on Apple silicon.
  codesign --verify "$f" 2>/dev/null || { echo "NOT SIGNED ${f#"$app"/}"; bad=1; }
done < <(find "$app" -type f \( -perm -u+x -o -name '*.node' -o -name '*.dylib' \) -print0)
echo "$count programs and libraries checked"
[ "$count" -gt 5 ] && [ "$bad" = 0 ]

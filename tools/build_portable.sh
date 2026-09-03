#!/usr/bin/env bash
# HosMKT Updater 포터블 빌드 — 소스(updater/)를 app.asar로 패킹해 런타임 베이스에 얹는다.
# 사용: tools/build_portable.sh 1.9.14 [BASE]
#   BASE = 런타임 베이스(win-unpacked 폴더 또는 직전 포터블 폴더/zip). 생략 시 dist/base/ 또는 GitHub 최신 릴리스 zip.
set -euo pipefail
VER="${1:?버전 예: 1.9.14}"; BASE="${2:-}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; U="$ROOT/updater"; OUT="$U/dist/pack-$VER"; FOLDER="HosMKT-Updater-$VER-portable"
REPO_REL="tspjs2105/hosmkt-releases"
command -v npx >/dev/null || { echo "node/npx 필요"; exit 1; }
[ "$(node -p "require('$U/package.json').version")" = "$VER" ] || { echo "updater/package.json version != $VER"; exit 1; }
node "$U/src/collector.js" >/dev/null && node "$U/src/runner.js" >/dev/null && node "$U/src/config.js" >/dev/null && node --check "$U/main.js" && echo "self-tests OK"

# 1) 런타임 베이스 확보(app.asar 제외 전부)
if [ -z "$BASE" ]; then
  if [ -d "$U/dist/base" ]; then BASE="$U/dist/base";
  else mkdir -p "$U/dist/base-dl"; ZIP="$U/dist/base-dl/latest.zip"
       gh release download -R "$REPO_REL" --pattern 'HosMKT-Updater-*-portable.zip' -O "$ZIP" --clobber
       rm -rf "$U/dist/base"; mkdir -p "$U/dist/base"; unzip -q "$ZIP" -d "$U/dist/base-dl/x"; cp -a "$U/dist/base-dl/x"/*/. "$U/dist/base/"; BASE="$U/dist/base"; fi
fi
if [ -f "$BASE" ]; then T=$(mktemp -d); unzip -q "$BASE" -d "$T"; BASE="$(find "$T" -maxdepth 1 -mindepth 1 -type d | head -1)"; fi
[ -f "$BASE/HosMKT Updater.exe" ] || { echo "베이스에 HosMKT Updater.exe 없음: $BASE"; exit 1; }

# 2) 소스만 담은 스테이징 → asar (node_modules는 베이스 asar에서 재사용)
STAGE=$(mktemp -d); npx -q asar extract "$BASE/resources/app.asar" "$STAGE"
rm -rf "$STAGE/src" "$STAGE/ui" "$STAGE/docs"; cp -f "$U/main.js" "$U/preload.js" "$U/package.json" "$STAGE/"; cp -r "$U/src" "$U/ui" "$STAGE/"; [ -d "$U/docs" ] && cp -r "$U/docs" "$STAGE/" || true
rm -rf "$OUT"; mkdir -p "$OUT/$FOLDER"; cp -a "$BASE/." "$OUT/$FOLDER/"
npx -q asar pack "$STAGE" "$OUT/$FOLDER/resources/app.asar"

# 3) 검증: 패킹본 == 소스
V=$(mktemp -d); npx -q asar extract "$OUT/$FOLDER/resources/app.asar" "$V"
for f in main.js preload.js package.json $(cd "$U" && find src ui -type f); do cmp -s "$U/$f" "$V/$f" || { echo "DIFFERS: $f"; exit 1; }; done
(cd "$V" && node src/collector.js >/dev/null && node src/runner.js >/dev/null) && echo "packed self-tests OK"

# 4) zip + sha
(cd "$OUT" && rm -f "$FOLDER.zip" && zip -qr -9 "$FOLDER.zip" "$FOLDER")
sha256sum "$OUT/$FOLDER.zip" | tee "$OUT/sha256.txt"
echo "OUT: $OUT/$FOLDER.zip"

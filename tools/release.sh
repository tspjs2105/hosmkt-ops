#!/usr/bin/env bash
# GitHub 릴리스 생성 + zip 업로드. gh 로그인된 환경(사용자 PC 또는 저장소가 연결된 세션)에서 실행.
# 사용: tools/release.sh 1.9.14 path/to/HosMKT-Updater-1.9.14-portable.zip [notes.md]
set -euo pipefail
VER="${1:?버전}"; ZIP="${2:?zip}"; NOTES="${3:-}"; REPO="tspjs2105/hosmkt-releases"
SHA=$(sha256sum "$ZIP" | cut -d' ' -f1)
if [ -z "$NOTES" ]; then NOTES=$(mktemp); printf '## %s\n\n- `%s`\n- SHA256 `%s`\n' "$VER" "$(basename "$ZIP")" "$SHA" > "$NOTES"; fi
gh release create "v$VER" -R "$REPO" --title "HosMKT Updater $VER" --notes-file "$NOTES" --latest
gh release upload "v$VER" -R "$REPO" "$ZIP" --clobber
gh release view "v$VER" -R "$REPO" --json assets --jq '.assets[] | "\(.name) \(.size)"'
echo "SHA256 $SHA"

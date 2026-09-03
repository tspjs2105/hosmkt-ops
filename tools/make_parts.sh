#!/usr/bin/env bash
# zip을 16MB 파트로 쪼개고, 합치기+SHA256 검증 bat(ASCII/CRLF) 생성. 사용: tools/make_parts.sh <zip>
set -euo pipefail
Z="${1:?zip 경로}"; D="$(dirname "$Z")"; N="$(basename "$Z")"; V="$(echo "$N" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+')"
cd "$D"; rm -f "$N".part*; split -b 16000000 -d -a 2 "$N" "$N.part"; SHA=$(sha256sum "$N" | cut -d' ' -f1); PARTS=$(ls "$N".part* | sort)
{ printf '@echo off\r\nsetlocal\r\ncd /d "%%~dp0"\r\necho Merging %s parts into %s ...\r\ncopy /b ' "$(echo "$PARTS" | wc -l)" "$N"
  first=1; for p in $PARTS; do [ $first = 1 ] || printf '+'; printf '"%s"' "$p"; first=0; done
  printf ' "%s" >nul\r\nif errorlevel 1 (echo MERGE FAILED & pause & exit /b 1)\r\necho Verifying SHA256 ...\r\n' "$N"
  printf 'for /f "skip=1 tokens=1" %%%%h in ('"'"'certutil -hashfile "%s" SHA256'"'"') do (set HASH=%%%%h& goto :got)\r\n:got\r\nset EXPECT=%s\r\n' "$N" "$SHA"
  printf 'if /i "%%HASH%%"=="%%EXPECT%%" (echo OK: SHA256 matches. You can extract the zip now.) else (echo WARNING: SHA256 mismatch! & echo got:    %%HASH%% & echo expect: %%EXPECT%%)\r\npause\r\n'
} > "merge-$V.bat"
cat "$PARTS" | sha256sum | cut -d' ' -f1 | grep -q "$SHA" && echo "parts OK ($SHA)"; ls -la "$N".part* "merge-$V.bat"

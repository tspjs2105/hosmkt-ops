# tools

| 스크립트 | 하는 일 | 어디서 |
|---|---|---|
| `build_portable.sh <ver>` | updater/ 소스 → app.asar 패킹 → 포터블 폴더/zip + SHA256. 패킹본=소스 바이트 대조, 셀프테스트 실행 | node가 있는 곳(컨테이너·PC) |
| `make_parts.sh <zip>` | 16MB 파트 분할 + `merge-<ver>.bat`(ASCII/CRLF, certutil SHA 검증) | 〃 |
| `release.sh <ver> <zip> [notes.md]` | GitHub 릴리스 생성(Latest) + zip 업로드 | `gh` 로그인된 곳 |

런타임 베이스(Electron 실행 파일 등 190MB)는 git에 없다. `updater/dist/base/`에 직전 포터블 폴더를 두거나, 없으면 GitHub 최신 릴리스 zip을 받아 쓴다.

절대 규칙: 서비스키(`hosmkt-*.json`)·슬랙 웹훅은 커밋 금지(.gitignore + 커밋 전 grep). 원본 저장소 abmwc/HosMKT는 수정하지 않는다.

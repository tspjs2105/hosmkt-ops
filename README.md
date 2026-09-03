# hosmkt-ops

LABL 병원 마케팅 수치 수집 도구 운영 저장소. 소스·빌드·릴리스·보고서 스크립트를 한곳에서 관리한다.

| 폴더 | 내용 |
|---|---|
| `updater/` | HosMKT Updater (Electron) 소스. 태그 `v1.4.0`(원본 인계본)부터 `v1.9.13`까지 버전별 커밋 — `git diff v1.4.0 v1.9.13 -- updater/src` 로 개작 내역 전체 확인 가능 |
| `tools/` | 포터블 빌드 · 파트 분할 · GitHub 릴리스 스크립트 |
| `report-script/` | 수집상태 자동집계 Apps Script (clasp) |
| `docs/` | 차단 실측 로그, 핸드오프, CTO/개발이사 보고 |

- 배포 저장소: `tspjs2105/hosmkt-releases` (앱 자동 업데이트가 참조). 소스는 여기.
- 원본 `abmwc/HosMKT`는 수정하지 않는다. 서비스키·웹훅은 커밋 금지.

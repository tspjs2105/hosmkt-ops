# HosMKT 크롤러 2.0.0 — DB 연동(테스트 단계) 설계·운영 메모

작성: 2026-09-10 · 브랜치 `feature/db-sink` · 근거 문서: `크롤러_담당자_DB연동_인수인계.md`(서버 담당자, 2026-09-10)

## 한 줄 요약

수집 엔진은 그대로 두고, **수집 결과 전체를 로컬 outbox에 먼저 남긴 뒤 서버 수신 API로 배치 전송**하는 경로를 추가했다. 시트 쓰기 경로는 손대지 않았고, 기본값은 **꺼짐**(`dbSyncEnabled:false`)이라 켜기 전까지는 1.9.16과 동작이 같다(단 하나의 예외는 아래 "1.9.16과 달라진 점").

```
수집 → outbox(append-only JSONL, fsync) → POST /api/ingest/v1/observations → 이벤트별 영수증 → sent/hold/retry
```

## 새 파일

| 파일 | 역할 |
|---|---|
| `src/outbox.js` | 영구 outbox. `userData/outbox/events.jsonl`에 append-only + fsync. 상태 pending/sent/hold. 오래된 sent만 `archive/`로 이동(삭제 없음). SQLite 대신 JSONL을 쓴 이유: 포터블 빌드가 이전 app.asar의 node_modules를 재사용해 네이티브 모듈을 추가할 수 없음. |
| `src/db-sink.js` | 계약 v1 클라이언트. 작업 목록(record_id 매칭), 관측 기록, 배치 전송, 영수증 처리, 재시도/보류 정책. |
| `src/ingest-token.js` | 토큰을 Electron `safeStorage`(OS 보안 저장소)에만 저장. 화면·로그엔 SHA256 앞 8자 지문만. 환경변수 `LABL_INGEST_TOKEN`도 허용(개발용). |
| `test/mock-ingest-server.js` | 계약 v1 모의 서버(멱등성·409·422·429·부분 실패·응답 유실 재현). |
| `test/acceptance.js` | 인수인계 "완료 테스트" 12항목 + 부가 9항목. `node test/acceptance.js` → 21/21 통과. |

## 바뀐 파일

- `runner.js` — 판정 분기마다 `noteObs(kind, …)` 호출. 성공 경로는 `writeCells` **전에** 수집 결과 전체를 기록(변경 셀만이 아님). 병원 경계에서 quick flush, 실행 끝에 최종 flush. `summary.runId`, `summary.dbSync`.
- `collector.js` — XHS·도우인 모두 **셀렉터가 없어 못 읽은 값은 null**, 라벨만 있으면 0. `parseCountOrNull` 추가. `1.2万`은 12000.
- `sheets.js` — `getSheetTabsDetailed()`(sheet gid를 source 진단정보에 넣기 위함).
- `config.js` — `dbSyncEnabled:false`, `ingestBaseUrl:''`, `ingestDryRun:false`.
- `main.js` — outbox/sink 수명 관리(앱당 1개), IPC 7종, 수신 주소 메인 프로세스 검증.
- `preload.js`, `ui/index.html` — 설정 탭에 "DB 연동 (테스트 단계)" 섹션: 토글, 모의 전송, 수신 주소, 토큰 저장/삭제(지문 표시), 미전송/보류/전송완료 건수, 지금 전송, 보류 재시도, 보관함 열기.

## 계약 준수 요약

| 인수인계 요구 | 구현 |
|---|---|
| 변경 셀이 아니라 수집 결과 전체 | 성공 경로에서 like/save/cmt 전체를 관측으로 기록 |
| 시트 저장과 분리 | observe는 절대 throw하지 않음. 서버가 죽어도 outbox에만 남고 시트 쓰기는 그대로 |
| 0 유효 · 누락 null · `1.2万`≠1 | `safeMetric`은 안전 정수만(소수 거부), null 보존, `parseCount` 단위 처리 |
| 6개 상태 구분 | `mapStatus`: ok→success/partial, blocked, login_required, deleted(증거 있음)→not_found, 추정삭제·링크오류→error |
| event_id UUID 1회 발급, observed_at 유지 | outbox.add 시 발급. 재전송에도 payload 불변 |
| 200이어도 영수증 있는 것만 처리 | 영수증 없는 이벤트는 pending 유지 → 다음에 재전송(서버는 duplicate로 응답) |
| duplicate / 409 / 422 / 401·403 / 429 / 5xx | sent / hold / hold / halt(자동 반복 중단) / Retry-After / 지수 백오프(±20% 지터, 상한 30분) |
| 영구 오류 보류 + 사용자 표시 | hold 상태 + 화면 건수 + "보류 재시도"(작업 목록 재확인 뒤 매칭된 것만 복귀) |
| 매칭 후보 여러 개면 임의 선택 금지 | 후보 0/2+ → `RECORD_MAPPING_REQUIRED` 보류 |
| source는 진단용 | spreadsheet_id/sheet_id/row 동봉, 신원 결정엔 미사용 |
| 토큰 비노출 | safeStorage, 지문만, 로그 `Bearer ***` 마스킹, outbox에 토큰 없음(테스트 D) |
| SSRF 금지 | 수신 주소는 https만(루프백 http 예외), 자격증명/쿼리 포함 거부. 렌더러·메인 양쪽 검증 |
| 배치 100건·512KiB | `takeBatch` 상한, 413이면 반으로 줄여 재전송 |

## 검토에서 고친 것(빌드 전)

1. outbox가 pending/hold 2만 건을 넘으면 add마다 전체 파일 재작성 → 컴팩션은 "다시 쓰면 실제로 줄어들 때"만 하도록 변경(22k hold 추가 10.7초, 이후 2k 추가 0.9초).
2. 크래시로 잘린 마지막 줄 뒤 첫 이벤트 유실 → 열 때 개행 보충.
3. 도우인 save/cmt 셀렉터 없음 → 0으로 보내던 것 → null(partial).
4. 보류 재시도 시 record_id를 다시 채우지 않아 영원히 보류 → `releaseHolds()`가 작업 목록 재조회 후 채움.
5. 4xx가 배치 전체에 떨어지면 100건 통째 보류 → 1건씩 격리 재전송. 413은 배치 축소.
6. 수신 주소 검증이 렌더러에만 → 메인 프로세스(`validateBaseUrl`)에서도 강제.
7. `safeMetric`이 소수를 잘라 쓰던 것 → 거부.
8. 병원 경계 flush가 서버 불통 시 매번 30초 대기 → quick 모드(불통 후 5분 건너뜀, 최대 3배치).
9. 429 백오프가 고정 4초 → 시도 횟수 기반.
10. 기타: fd 누수, activeSink 해제 누락, 꺼진 상태에서 outbox 생성.

## 1.9.16과 달라진 점(DB 연동을 꺼도 적용됨)

수치 파싱이 바뀌었다. 이건 인수인계의 수치 규칙을 시트에도 같이 적용한 **의도된 변경**이다.

- `1.2万` 형태가 XHS `__INITIAL_STATE__`에서 오면 1.9.16은 `1`을 썼고, 2.0.0은 `12000`을 쓴다.
- 셀렉터가 없어 못 읽은 값은 1.9.16이 `0`을 썼고, 2.0.0은 **셀을 건드리지 않는다**(`decideMetricUpdate`가 null → 유지).

첫 실행 뒤 `갱신 셀` 수가 평소와 다르면 이 영향이다.

## 켜는 순서(운영)

1. 서버 담당자에게 **수신 기본 주소**(https)와 **설치별 토큰**을 받는다. 토큰은 메신저·문서에 남기지 말고 화면의 토큰 칸에 붙여넣고 [저장] — 저장 즉시 칸이 비워지고 지문 8자만 남는다.
2. 설정 → DB 연동: 수신 주소 입력 → [작업 목록 갱신]으로 매칭 목록 건수 확인.
3. **모의 전송**을 켠 채로 한 번 실행 → 로그의 `DB 연동(모의)` 줄과 미전송 건수로 관측이 쌓이는지 본다. 서버엔 안 간다.
4. 모의 전송을 끄고 "서버로 함께 보내기"를 켠다. 실행 끝에 `DB 연동 요약: 관측 N · 전송 N · 미전송 · 보류` 확인.
5. 보류가 있으면 [보류 재시도]에서 사유별 건수를 본다. `RECORD_MAPPING_REQUIRED`는 서버 매칭 테이블이 확정된 뒤 다시 누르면 된다.

DB-only 전환(시트 쓰기 중단)은 이 버전에 없다 — 인수인계 5단계대로 별도 승인 사항.

## 2.0.1 — 서버 담당자 회신(2026-09-10 17:51 KST) 반영

서버 쪽은 Cloudflare Worker `https://labl-marketing-ingest.tspjs21.workers.dev` + Supabase(서울)로 배포·검증 완료. 우리 db-sink/outbox 실물로 HTTPS 14개 검증 통과. 회신에서 요구한 크롤러 보완 3건을 2.0.1에 반영했다:

| 요구 | 반영 | 검증 |
|---|---|---|
| `safeMetric(' ')`·`false`→0, `true`→1 되는 것 거부 | 공백만·boolean·비숫자 문자열은 전부 null. 앞뒤 공백 붙은 숫자만 허용 | 셀프테스트 6건 추가 |
| `refreshJobs()`가 50페이지를 다 채우고도 next_cursor가 남으면 성공 처리하던 것 | `ok:false, incomplete:true` 반환, 기존 매칭 목록 유지, 전송 보류 로그 | 인수 테스트 J |
| 임의 https 호스트로 토큰이 나가지 않게 확정 도메인 대조 | `ALLOWED_INGEST_HOSTS` 허용 목록(현재 위 도메인 1개). 로컬 127.0.0.1/localhost http만 예외. main.js `save-config`에서도 같은 검증 | 인수 테스트 I(접미사 위장 포함) |

회신에서 확정된 계약 차이(크롤러는 이미 대응됨):
- 이벤트 충돌은 일괄 409가 아니라 **200 안의 `rejected + EVENT_CONFLICT`** → 영수증별 처리라 그대로 보류됨.
- 작업 목록은 500건/페이지. 5,227건이면 11페이지 → 상한 50페이지 안.
- 이벤트당 8 KiB 상한, `observed_at`은 서버보다 5분 이상 미래면 거부 → PC 시계가 크게 틀리면 `INVALID_EVENT` 보류가 쌓인다. 보류 코드에 `INVALID_EVENT`가 보이면 PC 시각부터 확인.
- 토큰당 분당 120회·일 30,000이벤트. 병원 경계 quick flush + 실행 끝 flush 구조라 정상 실행에선 여유.
- 멱등성은 **토큰 단위** → 토큰을 교체하기 전에 미전송 0인지 확인하고 교체한다.
- 서로 다른 업체에 같은 게시물이 12개 있어 서버가 보류 중. 후속으로 업체별 토큰/실행 또는 client identity 계약 추가 필요 — 크롤러 변경은 그때.

**실전 켜기 전 남은 것**: 서버 담당자가 준 토큰(2026-10-10 만료)을 사용자가 앱 화면에 직접 입력. 모의 전송 → 한 업체 소량 → 서버 DB 대조. 회신 문서도 "Windows/Electron 실제 수집 실행은 확인 안 됨"이라 이 단계는 우리가 한다.

## 서버 담당자에게 확인할 것(2.0.0 시점 — 회신으로 대부분 해소)

- 작업 목록 응답 필드명: `jobs[].record_id / platform / platform_post_id / collect_url / match_version`, `next_cursor` — 모의 서버와 같은가.
- 매칭 실패 시 요청 전체 422가 아니라 **이벤트별 영수증**(`rejected` + `code`)으로 주는지. 요청 전체 4xx면 크롤러가 1건씩 격리 재전송하므로 동작은 하지만 느리다.
- 429의 Retry-After 단위(초).
- 토큰 폐기 시 401을 주는지(크롤러는 401/403에서 자동 반복을 멈춘다).

## 보안 메모

- 토큰 원문은 `userData/ingest-token.bin`(safeStorage 암호문)에만 있다. 이 파일은 다른 PC로 옮겨도 못 푼다.
- `LABL_INGEST_TOKEN` 환경변수는 개발 PC 전용. 운영 PC엔 두지 않는다.
- outbox 파일에는 게시물 ID·수치·시트 좌표만 있고 작성자명·쿠키·xsec_token·토큰은 없다.
- 이 저장소에 비밀값은 없다. 실제 주소·토큰을 문서나 설정 파일에 써서 커밋하지 않는다.

# 수동 수집 → 코드 이관 패키지 (2026-09-03)

이 폴더는 9/2~9/3 이틀간 Claude가 브라우저로 직접 열어 확인한 방식을 그대로 코드로 옮긴 것이다.
목적은 두 가지: (1) 오늘 남은 8월 미수집 97행을 사용자 PC에서 스크립트로 끝내기, (2) 같은 로직을 HosMKT(크롤러)에 이식하기.

```
xhs_collect/
├─ xhs_core.js      핵심 로직 (URL 정규화·판정·카나리·세션 정책). 브라우저 종속 없음 → HosMKT collector.js 에 그대로 이식 가능
├─ run_collect.js   Playwright 독립 실행기. targets.json → results.csv
├─ writeback.py     results.csv → 구글시트 반영 (gspread). 헤더 이름으로 열을 찾음
├─ targets.json     오늘 기준 미수집 97행 (병원·탭·행·링크). 15개 8월 시트를 Drive로 읽어 뽑음
├─ selftest.js      실측 URL 21케이스 회귀 테스트 (node selftest.js → 21/21)
└─ README.md
```

---

## 1. 무엇을 옮겼나 — 수동 절차 ↔ 코드 대응

| 수동으로 하던 것 | 코드 |
|---|---|
| 시트에서 수집상태 빈 행·`차단` 행 골라내기 | `targets.json` (parse_sheet.py 로 생성. 조건: xhs 링크 ∧ 삭제날짜 없음 ∧ (수집상태 없음 ∨ `차단`) ∧ 링크에 `/404` 없음) |
| 링크를 explore 형식으로 열기, user/profile·rednote 처리 | `normalizeXhsUrl()` — 노트ID = 경로 마지막 24hex, 토큰은 그대로 |
| 페이지에서 `__INITIAL_STATE__.note.noteDetailMap[id].note.interactInfo` 읽기 | `XHS_EXTRACT_SCRIPT` (빈 문자열 = 0) |
| 최종 URL 보고 정상/삭제/차단 가르기 | `classifyXhs()` — `explore?source=404`·`/404?…errorCode=` → deleted, `/login` → login, `website-login/error` → risk(error_code) |
| 튕기면 카나리(온리프 27행 등) 열어서 세션 상태 확인 | `checkCanary()` + `CANARY_URLS` 4개. 404 나오면 자동 제외, 1개라도 열리면 세션 정상 |
| 카나리 정상인데 `/login` → 그 게시물만 로그인벽 | `decideXhs()` → `write_login_required` |
| 카나리도 `/login` → 쿠키 지우고 계속 | → `rotate` (실행기가 `browser.newContext()` = 빈 쿠키) |
| 300011 이 카나리에서도 → 멈춤 | → `stop_risk` (교체 금지, 종료) |
| 25건마다 쿠키 삭제 | `POLICY.ROTATE_EVERY = 25`, 세션 생성 상한 `MAX_SESSIONS_PER_HOUR = 6` |
| 삭제면 삭제날짜만, 수치 보존 | `writeback.py` kind=deleted → 삭제날짜 열만 |
| 시트에 `="2026-09-03 10:03"` 처럼 문자열로 입력 | `writeback.py` value_input_option=RAW (날짜 자동변환 방지) |
| 도우인 `user/self?modal_id=X` → `/video/X`, 라벨이면 0, 남의 영상 리다이렉트 배제 | `normalizeDouyinUrl()`, `DOUYIN_EXTRACT_SCRIPT`, `classifyDouyin()` |

## 2. 실행 순서 (오늘 남은 97행)

```bash
cd xhs_collect
npm i playwright && npx playwright install chromium
node run_collect.js targets.json results.csv        # 창이 뜨는 게 정상(headless 아님). 25건마다 새 창 컨텍스트
```
- 예상: 97행 + 카나리 ≈ 110 요청 → 세션 4~5개 → 약 15분.
- 중단돼도 다시 실행하면 results.csv 에 있는 행은 건너뛴다.
- `⛔ 상위 위험제어` 로 멈추면 **세션 교체하지 말고** 몇 시간 뒤 재실행. (오늘 14:41 발생, 15:35 까지 미해제)

```bash
pip install gspread google-auth
set GOOGLE_APPLICATION_CREDENTIALS=서비스계정.json     # 각 병원 시트를 이 서비스계정 이메일에 편집자 공유
python writeback.py results.csv targets.json --dry-run  # 어디에 뭘 쓸지 먼저 확인
python writeback.py results.csv targets.json
```
서비스계정이 번거로우면 `writeback.py` 의 `gc = gspread.oauth()` 주석을 켜서 본인 구글 계정으로 승인해도 된다.
HosMKT 에 이미 시트 쓰기가 있으므로 results.csv 를 HosMKT 가 읽어 반영하는 쪽이 더 간단할 수도 있다.

## 3. HosMKT(크롤러)에 이식할 때

1. `xhs_core.js` 를 `src/` 에 넣고 `collector.js` 의 추출/판정 부분을 `XHS_EXTRACT_SCRIPT`·`classifyXhs`·`normalizeXhsUrl` 로 교체.
2. `runner.js` 의 튕김 처리(`↻ 신원 교체 후 재시도`, 클러스터 쿨다운)를 `decideXhs` 의 action 분기로 교체:
   - `write_login_required` → 수치 유지, 수집상태 `로그인필요 YYYY-MM-DD HH:mm` (리포트 파서에 이 상태 추가)
   - `write_deleted` → 삭제날짜만
   - `rotate` → `rotateXhs()` 1회 후 재시도. 또 rotate 면 종료
   - `stop_risk` → 즉시 종료, 상태 `위험제어 중단`. 세션 교체 금지
3. `CANARY_URLS` 를 이 파일 값으로 교체하고, 404 카나리 자동 제외 로직 반영. **기존 카나리는 게스트로 안 열리는 게시물로 추정됨** (로그: "카나리도 막힘" 직후 다음 게시물 정상 수집 반복).
4. `bumpXhsRequest()` 는 유지(25건 주기). 튕김마다 하던 `rotateXhs()` 호출 제거. 시간당 세션 생성 상한 추가.
5. 도우인: `normalizeDouyinUrl` 로 `/video/` 변환이 실제로 실행되는지 확인 (온리프 도우인 11건이 1.9.12 에서도 "차단 상태 — 방문 생략" 처리됨).

## 4. 판정 신호 요약 (실측)

| 최종 URL | 의미 | 처리 |
|---|---|---|
| 원래 URL + noteDetailMap 有 | 정상 | 수치 갱신 |
| `explore?source=404`, `/404?source=note&errorCode=-51000x` | 삭제 | 삭제날짜 |
| `website-login/error?…error_code=300011` — 특정 게시물만 | 계정정지로 사라진 게시물 | 삭제날짜 |
| 같은 300011 — 카나리도 | 상위 위험제어 (세션 남발 후 발생) | 종료·대기 |
| `/login?redirectPath=` — 카나리 정상 | 게시물 로그인벽 | 로그인필요 표기 |
| `/login?redirectPath=` — 카나리도 | 세션 한도(~33건) | 쿠키 초기화 (JS document.cookie 만료로는 해제 안 됨 — 새 컨텍스트 필요) |
| `/404?source=/404/sec_…&error_code=300031 "This Page Isn't Available"` | **xsec_token 없음/무효** (삭제 아님. 토큰 포함 링크면 정상 열림) | 링크 오류 표기, 링크 재발급 |
| 새 세션 첫 1~2건의 `/login`·`website-login/error`·300011 | 워밍업 튕김 (재시도하면 정상) | 카나리 OK면 같은 게시물 1회 재시도 후 판정 |
| douyin 최종 URL에 요청 ID 없음 (`jingxuan?modal_id=다른ID`) | 남의 영상 | 수치 읽지 않음, 재시도 |

## 5. 아직 코드로 안 옮긴 것 / 주의

- `xhslink.cn`·`xhslink.com` 단축링크(파마스제주 기자단 다수): 리다이렉트 후 노트ID 검증 필요 — `normalizeXhsUrl` 은 null 반환. 실행기에서 `page.goto` 후 최종 URL로 재정규화하면 됨.
- 토큰 없는 `explore/<id>` 링크(클림홍대 기업계정 12행): 게스트로 열리는지 미확인. 실행기는 그대로 시도하고 login 이면 카나리 트리로 처리.
- 인스타그램·메이투안 탭은 대상 아님.
- 파마스제주 기자단 58~62·64행(삭제)·66·67·69행(로그인벽)은 크롤러가 `차단` 으로 잘못 찍은 것 — targets 에는 없음. results.csv 에 수동으로 행을 추가해 writeback 하거나 시트에서 직접 고칠 것.
- 갱신(이미 8/30 스탬프가 있는 행)은 targets 에서 뺐다. 3일치 변동이 미미해서다. 필요하면 parse_sheet.py 조건을 바꿔 다시 뽑으면 된다.

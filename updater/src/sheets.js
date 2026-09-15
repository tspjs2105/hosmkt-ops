'use strict';

// Google Sheets 접근 + 헤더/열 탐지 + 갱신 규칙(순수 함수).
// 순수 함수부는 파일 하단 셀프테스트로 검증 가능. `node src/sheets.js`.

const HEADER_SCAN_ROWS = 6;
const SCOPES = ['https://www.googleapis.com/auth/spreadsheets'];

// ---------- 순수 함수부 ----------

// "1,539" → 1539, ""/"-"/null → null (값 없음)
function parseMetric(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (s === '' || s === '-') return null;
  const n = parseInt(s.replace(/,/g, ''), 10);
  return Number.isNaN(n) ? null : n;
}

function normLabel(s) {
  return String(s == null ? '' : s).replace(/\s/g, '').trim();
}

// 1.8.2: 마스터 목록 헤더 판정. 병원 마스터 외에 약국/브랜드 링크 모음집도 마스터로 쓸 수 있게
// 이름 열 라벨(병원명/약국명/브랜드명)을 폭넓게 인식한다. 열 배치(B~E)는 동일해야 함.
function isMasterHeaderRow(labels) {
  const hasName = labels.some((l) => l.includes('병원명') || l.includes('약국명') || l.includes('브랜드명'));
  return hasName && labels.some((l) => l.includes('구글시트주소'));
}

// 1.8.4: 헤더 라벨로 마스터 종류 판별 → '병원' | '약국' | '브랜드' | null.
// 병원 마스터는 비고=제외 사유(비고 있으면 스킵), 약국/브랜드 마스터는 비고=콘텐츠 설명(스킵 안 함).
function masterKind(labels) {
  if (labels.some((l) => l.includes('병원명'))) return '병원';
  if (labels.some((l) => l.includes('약국명'))) return '약국';
  if (labels.some((l) => l.includes('브랜드명'))) return '브랜드';
  return null;
}

// 헤더 행 안에서 열 인덱스 매핑. 없으면 -1.
// rowLabels: 셀 라벨 배열(문자열)
function detectColumns(rowLabels) {
  const labels = rowLabels.map(normLabel);
  const find = (pred) => labels.findIndex(pred);
  const eq = (...opts) => (l) => opts.includes(l);
  const startsWith = (p) => (l) => l.startsWith(p);

  return {
    like: find(startsWith('좋아요')),
    comment: find(eq('댓글', '댓글수')),
    save: find(eq('저장', '저장수', '저장/공유')),
    link: find(startsWith('링크')),
    deleted: find((l) => l.includes('삭제')),
    authorId: find(startsWith('아이디')),
    follower: find(startsWith('팔로워')),
    authorName: find(eq('이름')),
    collectedAt: find(startsWith('수집상태')),
    postedAt: find((l) => l.includes('게시일')), // 1.9.14: 최초게시일/게시일 — 도우인 최근 게시물 우선 판정용
  };
}

// 1.9.14: 사람이 적은 날짜 칸을 느슨하게 해석 → Date(자정) 또는 null.
// 허용: 2026-08-04 · 2026.08.04 · 2026/8/4 · 26.08.04 · 08-04 · 8.4 · 8/4 · 8.40(숫자 8.4의 소수 서식)
// 연도 없는 형식은 now 기준 연도(미래가 되면 작년). 해석 불가 → null(호출부는 '최근'으로 취급).
function parseLooseDate(raw, now) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const base = now || new Date();
  let y = null, m = null, d = null;
  // 구분자 뒤 공백 허용 — 시트 날짜 서식은 '2026. 8. 4'처럼 렌더링된다(formattedValue).
  let mm = s.match(/^(\d{4})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})/);
  if (mm) { y = +mm[1]; m = +mm[2]; d = +mm[3]; }
  if (!mm) {
    mm = s.match(/^(\d{2})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})/);
    if (mm) { y = 2000 + +mm[1]; m = +mm[2]; d = +mm[3]; }
  }
  if (!mm) {
    mm = s.match(/^(\d{1,2})[.\-/]\s*(\d{1,3})\.?$/); // 8.4 · 8.40 · 08-04 · 8/4 · '8. 4.'
    if (mm) {
      m = +mm[1]; d = +mm[2];
      // 숫자 8.4에 소수 2자리 서식이 붙은 '8.40' → 일(日)이 31을 넘으면 끝 0을 서식 잔재로 본다.
      if (d > 31 && mm[2].endsWith('0')) d = Math.floor(d / 10);
    }
  }
  if (!mm) return null;
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  if (y == null) {
    y = base.getFullYear();
    const cand = new Date(y, m - 1, d);
    if (cand.getTime() > base.getTime() + 86400000) y -= 1; // 미래 날짜면 작년
  }
  const dt = new Date(y, m - 1, d);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

// 작성자 열 갱신 규칙(항상 최신값 덮어쓰기, 단 빈 값은 덮지 않음).
// next가 null/빈문자열 → null(유지), 기존값과 동일 → null(스킵), 아니면 next 기입.
// 팔로워 등 숫자는 콤마 차이 무시(호출부에서 콤마 제거 후 넘기거나, 여기서 비교 시 정규화).
function decideAuthorUpdate(existingRaw, next) {
  if (next === null || next === undefined) return null;
  const nextStr = String(next).trim();
  if (nextStr === '') return null;
  const existing = String(existingRaw == null ? '' : existingRaw).trim();
  // 콤마 표기 차이("1,175" vs "1175")는 동일값으로 취급 — 매 실행 재기록 방지
  if (nextStr.replace(/,/g, '') === existing.replace(/,/g, '')) return null;
  return next;
}

// 상위 몇 행에서 "링크"와 "좋아요"가 함께 있는 행 = 헤더 행 인덱스. 없으면 -1.
// grid: 행 배열, 각 행은 라벨(문자열) 배열
function findHeaderRow(grid) {
  const limit = Math.min(HEADER_SCAN_ROWS, grid.length);
  for (let r = 0; r < limit; r++) {
    const cols = detectColumns(grid[r] || []);
    if (cols.link !== -1 && cols.like !== -1) return r;
  }
  return -1;
}

// "합계"/"KPI" 같은 요약 행인지
function isSummaryLabel(s) {
  const l = normLabel(s);
  return l.includes('합계') || l.toUpperCase().includes('KPI');
}

// 갱신 규칙: 수집 성공(ok) 시 실제 라이브값으로 정정한다(낮아져도 기입).
//   - 이 함수는 processRow의 ok 경로에서만 호출되므로 liveValue는 확인된 수집값이다.
//   - liveValue가 null/undefined(수집 실패)면 기존값 유지(빈값으로 덮지 않음).
//   - 좋아요/저장/댓글은 실제로 감소할 수 있고(취소/삭제), 잘못 기입된 높은 값
//     (예: 수기 오류 69)도 정정돼야 하므로 낮아지는 것도 허용한다.
// 반환: 기입할 값(숫자) 또는 null(변경 없음)
function decideMetricUpdate(existingRaw, liveValue) {
  if (liveValue === null || liveValue === undefined) return null; // 수집 실패 → 유지
  const existing = parseMetric(existingRaw);
  if (existing === null) return liveValue; // 빈칸 → 기입
  return liveValue === existing ? null : liveValue; // 다르면 실제값으로 정정(감소 포함)
}

// 삭제날짜 기입 여부: 열 존재 && 비어있음 → 오늘 날짜
function decideDeletedDate(deletedColIdx, existingDeletedRaw, todayStr) {
  if (deletedColIdx === -1) return null;
  const cur = existingDeletedRaw == null ? '' : String(existingDeletedRaw).trim();
  if (cur !== '') return null; // 이미 채워짐
  return todayStr;
}

function todayIso(d) {
  const dt = d || new Date();
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function currentMonthTabName(d) {
  return `${(d || new Date()).getMonth() + 1}월`;
}

// 탭 이름에서 연·월 파싱. 마스터 시트 월 탭은 'YY년 M월'(예: '26년 8월' = 2026년 8월) 형식.
//   'YY년 M월'/'YYYY년 M월' → {year, month, ord}. 연도 없는 'N월'은 현재 연도로 가정(하위호환).
//   '요약'/'로그인정보'/'6.기자단' 등은 null.
//   ord = year*12 + month (연·월을 하나의 정렬키로) — 연도 넘나드는 범위 비교에 사용.
function parseYearMonth(name, curYear) {
  const str = String(name == null ? '' : name).trim();
  let m = /^(\d{2,4})\s*년\s*(\d{1,2})\s*월$/.exec(str);
  if (m) {
    let y = parseInt(m[1], 10);
    if (y < 100) y += 2000;
    const mo = parseInt(m[2], 10);
    if (mo < 1 || mo > 12) return null;
    return { name: str, year: y, month: mo, ord: y * 12 + mo };
  }
  m = /^(\d{1,2})\s*월$/.exec(str);
  if (m) {
    const mo = parseInt(m[1], 10);
    if (mo < 1 || mo > 12) return null;
    const y = curYear || new Date().getFullYear();
    return { name: str, year: y, month: mo, ord: y * 12 + mo };
  }
  return null;
}

// 2자리 연도 라벨: 2026 → '26'
function yy(year) { return String(year % 100).padStart(2, '0'); }
function ymLabel(year, month) { return `${yy(year)}년 ${month}월`; }

// 탭 목록에서 연·월 탭만 골라 (연,월) 오름차순 정렬. 반환: [{ name, year, month, ord }]
function orderedMonthTabs(allTabs, curYear) {
  const arr = [];
  for (const t of allTabs || []) {
    const p = parseYearMonth(t, curYear);
    if (p) arr.push(p);
  }
  arr.sort((a, b) => a.ord - b.ord);
  return arr;
}

// 현재 연·월에 해당하는 실제 탭 이름을 목록에서 찾는다(없으면 null).
function currentYearMonthTab(allTabs, d) {
  const now = d || new Date();
  const ord = now.getFullYear() * 12 + (now.getMonth() + 1);
  const found = orderedMonthTabs(allTabs, now.getFullYear()).find((x) => x.ord === ord);
  return found ? found.name : null;
}

function _clampMonth(v, dflt) {
  const n = parseInt(v, 10);
  return n >= 1 && n <= 12 ? n : dflt;
}

// 대상 탭 설정을 실제 처리 계획으로 해석. 순수 함수.
// cfg.masterTab: 'all' | 'range' | 'auto'/'' | '<탭명>'(지정)
// 기간(range): rangeStartYear/rangeStartMonth, rangeEndMode('current'|'fixed')/rangeEndYear/rangeEndMonth
// allTabs: 마스터 전체 탭 이름 배열(월 탭·현재월 탭 판정용).
// 반환: { mode, modeLabel, months:[탭명...], startOrd, endOrd }
function resolveScope(cfg, allTabs, d) {
  const mt = cfg && cfg.masterTab;
  const now = d || new Date();
  const curYear = now.getFullYear();
  const curMonth = now.getMonth() + 1;
  const nowOrd = curYear * 12 + curMonth;
  const parsed = orderedMonthTabs(allTabs, curYear);

  if (mt === 'all') {
    return { mode: 'all', modeLabel: '전체', months: parsed.map((x) => x.name), startOrd: null, endOrd: null };
  }
  if (mt === 'range') {
    const sy = parseInt(cfg.rangeStartYear, 10) || curYear;
    const sm = _clampMonth(cfg.rangeStartMonth, 1);
    let ey, em;
    if (cfg.rangeEndMode === 'fixed' && parseInt(cfg.rangeEndYear, 10)) {
      ey = parseInt(cfg.rangeEndYear, 10);
      em = _clampMonth(cfg.rangeEndMonth, curMonth);
    } else {
      ey = curYear; em = curMonth; // 'current'
    }
    let startOrd = sy * 12 + sm, endOrd = ey * 12 + em;
    if (startOrd > endOrd) { const t = startOrd; startOrd = endOrd; endOrd = t; }
    const loY = Math.floor((startOrd - 1) / 12), loM = startOrd - loY * 12;
    const hiY = Math.floor((endOrd - 1) / 12), hiM = endOrd - hiY * 12;
    const months = parsed.filter((x) => x.ord >= startOrd && x.ord <= endOrd).map((x) => x.name);
    return {
      mode: 'range',
      modeLabel: `기간 ${ymLabel(loY, loM)}~${ymLabel(hiY, hiM)}`,
      months, startOrd, endOrd,
    };
  }
  if (mt && mt !== 'auto') {
    return { mode: 'specific', modeLabel: '지정 월', months: [mt], startOrd: null, endOrd: null };
  }
  // auto(현재 월): 실제 탭 목록에서 이번 연·월 탭을 찾음. 없으면 빈 목록(runner가 안내).
  const cur = parsed.find((x) => x.ord === nowOrd);
  return { mode: 'auto', modeLabel: '자동·현재 월', months: cur ? [cur.name] : [], startOrd: nowOrd, endOrd: nowOrd };
}

// 1.8.3: 이어하기 저널 키에 마스터 ID를 포함 — 마스터(병원/약국/브랜드)를 바꿔 돌리면
// 이전 마스터의 진행 기록이 새 실행에 잘못 이어지지 않도록 분리한다.
function journalScopeKey(cfg, d) {
  const mid = String((cfg && cfg.masterSheetId) || '').slice(0, 8);
  return scopeKey(cfg, d) + (mid ? `@${mid}` : '');
}

// 이어하기 저널 검증용 스코프 키(allTabs 불필요 — cfg+현재시각만으로 결정).
// 대상 탭 설정이 바뀌거나 월이 넘어가면 키가 달라져 이전 진행을 새로 시작한다.
function scopeKey(cfg, d) {
  const mt = cfg && cfg.masterTab;
  const now = d || new Date();
  const curYear = now.getFullYear();
  const nowOrd = curYear * 12 + (now.getMonth() + 1);
  if (mt === 'all') return 'all';
  if (mt === 'range') {
    const sy = parseInt(cfg.rangeStartYear, 10) || curYear;
    const sm = _clampMonth(cfg.rangeStartMonth, 1);
    let eo;
    if (cfg.rangeEndMode === 'fixed' && parseInt(cfg.rangeEndYear, 10)) {
      eo = parseInt(cfg.rangeEndYear, 10) * 12 + _clampMonth(cfg.rangeEndMonth, 1);
    } else {
      eo = nowOrd;
    }
    let so = sy * 12 + sm;
    if (so > eo) { const t = so; so = eo; eo = t; }
    return `range:${so}-${eo}`;
  }
  if (mt && mt !== 'auto') return mt;
  return `ym:${nowOrd}`;
}

// 수집상태 열 기입용 로컬 타임스탬프 'YYYY-MM-DD HH:mm'.
function nowStamp(d) {
  const dt = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())} ${p(dt.getHours())}:${p(dt.getMinutes())}`;
}

// 열 인덱스(0-based) → A1 열 문자
function colToA1(idx) {
  let n = idx + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// 스프레드시트 URL/ID → ID
function extractSheetId(urlOrId) {
  if (!urlOrId) return '';
  const m = String(urlOrId).match(/\/d\/([a-zA-Z0-9-_]+)/);
  return m ? m[1] : String(urlOrId).trim();
}

// ---------- I/O 부 (googleapis) ----------

function makeSheetsClient(serviceKeyPath, googleapis) {
  const g = googleapis || require('googleapis').google;
  const key = JSON.parse(require('fs').readFileSync(serviceKeyPath, 'utf8'));
  const auth = new g.auth.JWT(key.client_email, null, key.private_key, SCOPES);
  // 1.9.16: 요청 타임아웃 60초 — 장시간 대기(퍼즐 9시간) 뒤 첫 시트 호출이 끊긴 소켓에서 무한 대기하던
  // 실측 사고(9/5 11:49 재개 직후 3시간 반 무응답, 정지도 안 먹음) 방지. 타임아웃은 일시 장애로 재시도.
  return { sheets: g.sheets({ version: 'v4', auth, timeout: 60000 }), clientEmail: key.client_email };
}

function readServiceEmail(serviceKeyPath) {
  try {
    const key = JSON.parse(require('fs').readFileSync(serviceKeyPath, 'utf8'));
    return key.client_email || '';
  } catch (e) {
    return '';
  }
}

// A1 표기용 시트명 인용: 공백·특수문자 대응, 내부 작은따옴표는 ''로 이스케이프
function quoteSheetName(name) {
  return `'${String(name).replace(/'/g, "''")}'`;
}

// Sheets API 분당 read/write 쿼터(429/RESOURCE_EXHAUSTED) 대응: 지수 백오프+지터 재시도.
// ponytail: 고정 5회, 부족하면 라운드 늘림.
function isRateLimit(err) {
  const code = err && (err.code || err.status);
  const reason = (err && err.errors && err.errors[0] && err.errors[0].reason) || '';
  const msg = String((err && err.message) || '');
  return code === 429 || code === 403 && /rate|quota/i.test(reason) ||
    /rateLimit|quota|RESOURCE_EXHAUSTED/i.test(reason + msg);
}
// 1.9.7: 구글 서버 일시 장애(5xx HTML 페이지)·연결 끊김도 재시도 대상.
// 실측: batchUpdate가 'Error 502 (Server Error)' HTML 본문이나 'socket hang up'으로
// 즉시 실패해 해당 행이 오류로 새던 사례 3건(셀린명동·온리프·블리비 기자단) — 재시도면 조용히 회복된다.
function isTransient(err) {
  if (isRateLimit(err)) return true;
  const code = Number(err && (err.code || err.status));
  if (code >= 500 && code < 600) return true;
  const msg = String((err && err.message) || '');
  return /socket hang up|ECONNRESET|ETIMEDOUT|ECONNABORTED|timeout|timed out|EPIPE|EAI_AGAIN|ENOTFOUND|network|Error 50\d \(Server Error\)/i.test(msg);
}
// 오류 패널 정리용: 구글 5xx HTML 본문이 통째로 로그에 찍히지 않게 요약한다.
function tidyErrMessage(err) {
  const msg = String((err && err.message) || err || '');
  const m = msg.match(/Error (5\d\d) \(Server Error\)/);
  if (m || /^\s*<!DOCTYPE html>/i.test(msg)) {
    return `Google Sheets 서버 일시 오류(${m ? m[1] : '5xx'}) — 재시도 소진, 다음 실행에서 자동 회복`;
  }
  if (/socket hang up|ECONNRESET/i.test(msg)) {
    return 'Google Sheets 연결 끊김(socket hang up) — 재시도 소진, 다음 실행에서 자동 회복';
  }
  return msg;
}
const CALL_TIMEOUT_MS = 90000; // 1.9.16: 인증 갱신 포함 호출 1건 상한(gaxios timeout이 못 잡는 경로 대비)
const WRITE_TIMEOUT_MS = 45000; // 2.0.2: 쓰기는 45초면 충분 — 90초 타임아웃×재시도로 한 행에 9분 걸리던 실측
const BACKOFF_MAX_MS = 15000;   // 2.0.2: 재시도 대기 상한 60초→15초(최악 합계 ~30초)
async function withRetry(fn, label = 'sheets', timeoutMs = CALL_TIMEOUT_MS) {
  const MAX = 5;
  for (let attempt = 0; ; attempt++) {
    let timer = null;
    try {
      return await Promise.race([
        fn(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} 요청 ${timeoutMs / 1000}초 초과(timeout)`)), timeoutMs); }),
      ]);
    } catch (err) {
      if (!isTransient(err) || attempt >= MAX) {
        // 권한 오류 등 실제 원인은 원문 유지, 일시 장애는 읽기 좋은 한 줄로.
        if (isTransient(err)) { try { err.message = tidyErrMessage(err); } catch (e) { /* 무시 */ } }
        throw err;
      }
      const wait = Math.min(BACKOFF_MAX_MS, 1000 * 2 ** attempt) + Math.floor(Math.random() * 1000);
      await new Promise((r) => setTimeout(r, wait));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

// 마스터 현재월 탭에서 병원 목록. 반환: [{ order, name, url, note }]
async function getMasterHospitals(sheets, masterSheetId, monthTab) {
  const tab = monthTab || currentMonthTabName();
  const res = await withRetry(() => sheets.spreadsheets.values.get({
    spreadsheetId: masterSheetId,
    range: `${quoteSheetName(tab)}!A1:Z500`,
    valueRenderOption: 'FORMATTED_VALUE',
  }), 'getMasterHospitals');
  const rows = res.data.values || [];
  // 헤더 행 탐지: '병원명' & '구글 시트 주소'
  let headerIdx = -1;
  for (let r = 0; r < Math.min(HEADER_SCAN_ROWS, rows.length); r++) {
    const labels = (rows[r] || []).map(normLabel);
    if (isMasterHeaderRow(labels)) {
      headerIdx = r;
      break;
    }
  }
  if (headerIdx === -1) return [];
  const kind = masterKind((rows[headerIdx] || []).map(normLabel)); // 1.8.4: 마스터 종류(비고 규칙 분기용)
  const hospitals = [];
  // 브리프 명시: B=순번, C=병원명, D=시트URL, E=비고 (0-based 1..4)
  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const name = (row[2] || '').trim();
    const url = (row[3] || '').trim();
    const note = (row[4] || '').trim();
    if (!name && !url) continue;
    hospitals.push({ order: (row[1] || '').trim(), name, url, note, kind });
  }
  return hospitals;
}

// 병원 스프레드시트 탭 이름 목록
async function getSheetTabs(sheets, spreadsheetId) {
  const res = await withRetry(() => sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties.title' }), 'getSheetTabs');
  return (res.data.sheets || []).map((s) => s.properties.title);
}

// 2.0.0: 탭 제목 + gid(sheetId)를 한 번에. 관측 이벤트의 source.sheet_id(진단용)에 쓴다.
// 호출 수는 getSheetTabs와 동일(같은 spreadsheets.get에서 필드만 하나 더 받는다).
async function getSheetTabsDetailed(sheets, spreadsheetId) {
  const res = await withRetry(() => sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties(title,sheetId)' }), 'getSheetTabsDetailed');
  return (res.data.sheets || []).map((s) => ({ title: s.properties.title, sheetId: s.properties.sheetId }));
}

// 한 탭을 그리드로 읽음: 값 + 하이퍼링크.
// 반환: rows[r][c] = { value: 표시문자열, hyperlink: string|null }
async function readTabGrid(sheets, spreadsheetId, tabTitle) {
  const res = await withRetry(() => sheets.spreadsheets.get({
    spreadsheetId,
    ranges: [quoteSheetName(tabTitle)],
    includeGridData: true,
    fields: 'sheets(data(rowData(values(formattedValue,hyperlink))))',
  }), 'readTabGrid');
  const sheet = (res.data.sheets || [])[0];
  const data = sheet && sheet.data && sheet.data[0];
  const rowData = (data && data.rowData) || [];
  return rowData.map((row) =>
    (row.values || []).map((cell) => ({
      value: cell.formattedValue == null ? '' : cell.formattedValue,
      hyperlink: cell.hyperlink || null,
    }))
  );
}

// 셀에서 URL 추출: 하이퍼링크 우선, 없으면 평문 URL 텍스트
function cellUrl(cell) {
  if (!cell) return null;
  if (cell.hyperlink) return cell.hyperlink;
  const v = String(cell.value || '').trim();
  if (/^https?:\/\//i.test(v)) return v;
  return null;
}

// 단일 셀 쓰기 (RAW)
async function writeCell(sheets, spreadsheetId, tabTitle, colIdx, rowNum1Based, value) {
  const a1 = `${quoteSheetName(tabTitle)}!${colToA1(colIdx)}${rowNum1Based}`;
  await withRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId,
    range: a1,
    valueInputOption: 'RAW',
    requestBody: { values: [[value]] },
  }), 'writeCell', WRITE_TIMEOUT_MS);
  return a1;
}

// 여러 셀 일괄 쓰기(RAW). cells=[{col,rowNum,value}]. 빈 배열이면 no-op.
// 행 단위 쓰기를 1콜로 묶어 쿼터·왕복을 줄인다.
// 2.0.2: clear={col, fromRow, toRow} 를 주면 그 열 구간을 같은 batchUpdate 안에서 비운다 — 별도 clear 호출이
// 없으므로 "clear는 됐는데 write는 실패" 나 "타임아웃난 clear가 뒤늦게 실행돼 방금 쓴 스탬프를 지움"이 불가능.
// 겹치는 셀은 열 배열에 합쳐 넣고 개별 range에서 뺀다(같은 요청 안 range 적용 순서에 기대지 않음).
async function writeCells(sheets, spreadsheetId, tabTitle, cells, clear = null) {
  if (!cells || !cells.length) return [];
  let rest = cells;
  const data = [];
  if (clear && clear.col != null && clear.col !== -1 && clear.toRow >= clear.fromRow) {
    const n = clear.toRow - clear.fromRow + 1;
    const colVals = new Array(n).fill('');
    rest = [];
    for (const c of cells) {
      if (c.col === clear.col && c.rowNum >= clear.fromRow && c.rowNum <= clear.toRow) colVals[c.rowNum - clear.fromRow] = c.value;
      else rest.push(c);
    }
    data.push({
      range: `${quoteSheetName(tabTitle)}!${colToA1(clear.col)}${clear.fromRow}:${colToA1(clear.col)}${clear.toRow}`,
      values: colVals.map((v) => [v]),
    });
  }
  for (const c of rest) data.push({
    range: `${quoteSheetName(tabTitle)}!${colToA1(c.col)}${c.rowNum}`,
    values: [[c.value]],
  });
  await withRetry(() => sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: { valueInputOption: 'RAW', data },
  }), 'writeCells', WRITE_TIMEOUT_MS);
  return data.map((d) => d.range);
}

// 한 열의 데이터 영역(fromRow1Based부터 끝까지) 값 비우기(서식 유지).
async function clearColumn(sheets, spreadsheetId, tabTitle, colIdx, fromRow1Based) {
  const col = colToA1(colIdx);
  const range = `${quoteSheetName(tabTitle)}!${col}${fromRow1Based}:${col}`;
  await withRetry(() => sheets.spreadsheets.values.clear({ spreadsheetId, range }), 'clearColumn', WRITE_TIMEOUT_MS);
  return range;
}

module.exports = {
  parseLooseDate,
  HEADER_SCAN_ROWS,
  SCOPES,
  parseMetric,
  normLabel,
  detectColumns,
  findHeaderRow,
  isSummaryLabel,
  decideMetricUpdate,
  decideAuthorUpdate,
  decideDeletedDate,
  todayIso,
  nowStamp,
  currentMonthTabName,
  isMasterHeaderRow,
  masterKind,
  parseYearMonth,
  orderedMonthTabs,
  currentYearMonthTab,
  resolveScope,
  scopeKey,
  journalScopeKey,
  colToA1,
  extractSheetId,
  makeSheetsClient,
  readServiceEmail,
  getMasterHospitals,
  getSheetTabs,
  getSheetTabsDetailed,
  readTabGrid,
  cellUrl,
  writeCell,
  writeCells,
  clearColumn,
};

// ---------- 셀프테스트 ----------
if (require.main === module) {
  // 1.9.14: 느슨한 날짜 해석
  (function(){
    const a = require('assert');
    const now = new Date(2026, 8, 4); // 2026-09-04
    const iso = (dt) => dt && `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    a.strictEqual(iso(parseLooseDate('2026-08-04', now)), '2026-08-04');
    a.strictEqual(iso(parseLooseDate('2026.8.4', now)), '2026-08-04');
    a.strictEqual(iso(parseLooseDate('26.08.04', now)), '2026-08-04');
    a.strictEqual(iso(parseLooseDate('8.4', now)), '2026-08-04');
    a.strictEqual(iso(parseLooseDate('8.40', now)), '2026-08-04');
    a.strictEqual(iso(parseLooseDate('08-04', now)), '2026-08-04');
    a.strictEqual(iso(parseLooseDate('2026. 8. 4', now)), '2026-08-04'); // 시트 날짜 서식 렌더링
    a.strictEqual(iso(parseLooseDate('8. 4.', now)), '2026-08-04');
    a.strictEqual(iso(parseLooseDate('12.25', now)), '2025-12-25'); // 미래 → 작년
    a.strictEqual(parseLooseDate('', now), null);
    a.strictEqual(parseLooseDate('메인1', now), null);
    a.strictEqual(parseLooseDate('13.40', now), null);
    a.strictEqual(detectColumns(['구분', '콘텐츠명', '최초게시일', '링크', '좋아요', '수집상태']).postedAt, 2);
  })();
  // 1.9.7: 일시 장애 판정·메시지 정리
  (function(){
    const assert2 = require('assert');
    const html502 = { message: '<!DOCTYPE html>\n<html lang=en>...<title>Error 502 (Server Error)!!1</title>...' };
    const hang = { message: 'request to https://sheets.googleapis.com/... failed, reason: socket hang up' };
    const perm = { code: 403, message: 'The caller does not have permission', errors: [{ reason: 'forbidden' }] };
    assert2.strictEqual(isTransient(html502), true);
    assert2.strictEqual(isTransient(hang), true);
    assert2.strictEqual(isTransient({ code: 503, message: 'x' }), true);
    assert2.strictEqual(isTransient(perm), false);
    assert2.strictEqual(isTransient({ message: 'readTabGrid 요청 90초 초과(timeout)' }), true); // 1.9.16
    assert2.ok(/502/.test(tidyErrMessage(html502)));
    assert2.ok(/socket hang up/.test(tidyErrMessage(hang)));
    assert2.strictEqual(tidyErrMessage(perm), 'The caller does not have permission');
  })();

  const assert = require('assert');

  // parseMetric
  assert.strictEqual(parseMetric('1,539'), 1539);
  assert.strictEqual(parseMetric(''), null);
  assert.strictEqual(parseMetric('-'), null);
  assert.strictEqual(parseMetric(null), null);
  assert.strictEqual(parseMetric('0'), 0);
  assert.strictEqual(parseMetric(42), 42);

  // detectColumns
  const cols = detectColumns(['순번', '좋아요', '저장수', '댓글', '링크', '삭제날짜']);
  assert.strictEqual(cols.like, 1);
  assert.strictEqual(cols.save, 2);
  assert.strictEqual(cols.comment, 3);
  assert.strictEqual(cols.link, 4);
  assert.strictEqual(cols.deleted, 5);

  assert.strictEqual(cols.collectedAt, -1); // 수집상태 열 없음

  const cols2 = detectColumns(['좋아요', '댓글수', '저장/공유', '링크', '수집상태']);
  assert.strictEqual(cols2.comment, 1);
  assert.strictEqual(cols2.save, 2);
  assert.strictEqual(cols2.deleted, -1);
  assert.strictEqual(cols2.authorId, -1);
  assert.strictEqual(cols2.follower, -1);
  assert.strictEqual(cols2.authorName, -1);
  assert.strictEqual(cols2.collectedAt, 4); // '수집상태'로 시작하는 열 감지

  // detectColumns: 실제 병원 시트 헤더(작성자 열 포함)
  const cols3 = detectColumns([
    'NO.', '아이디', '팔로워수', '이름', '방문일시', '시술', '진행상태',
    '', '', '', '업로드날짜', '삭제날짜', '좋아요', '저장수', '댓글수', '링크',
  ]);
  assert.strictEqual(cols3.authorId, 1);
  assert.strictEqual(cols3.follower, 2);
  assert.strictEqual(cols3.authorName, 3);
  assert.strictEqual(cols3.like, 12);
  assert.strictEqual(cols3.save, 13);
  assert.strictEqual(cols3.comment, 14);
  assert.strictEqual(cols3.link, 15);
  assert.strictEqual(cols3.deleted, 11);

  // decideAuthorUpdate: 빈값 유지·덮어쓰기·동일값 스킵
  assert.strictEqual(decideAuthorUpdate('米娅', ''), null); // 빈 값 → 유지
  assert.strictEqual(decideAuthorUpdate('米娅', null), null); // null → 유지
  assert.strictEqual(decideAuthorUpdate('', 'zy0902_'), 'zy0902_'); // 빈칸에 기입
  assert.strictEqual(decideAuthorUpdate('old', 'new'), 'new'); // 덮어쓰기
  assert.strictEqual(decideAuthorUpdate('米娅', '米娅'), null); // 동일 → 스킵
  assert.strictEqual(decideAuthorUpdate('1175 ', 1175), null); // 숫자/공백 동일 → 스킵
  assert.strictEqual(decideAuthorUpdate('1000', 800), 800); // 낮아져도 기록
  assert.strictEqual(decideAuthorUpdate('1,175', '1175'), null); // 콤마 차이 = 동일 → 스킵
  assert.strictEqual(decideAuthorUpdate('1175', '1,175'), null); // 반대 방향도 동일
  assert.strictEqual(decideAuthorUpdate('10+', '10+'), null); // 라벨 원문 동일 → 스킵
  assert.strictEqual(quoteSheetName("6.기자단"), "'6.기자단'"); // A1 인용
  assert.strictEqual(quoteSheetName("탭'명"), "'탭''명'"); // 작은따옴표 이스케이프

  // findHeaderRow
  const grid = [
    ['제목행'],
    ['순번', '좋아요', '저장', '댓글', '링크'],
    ['1', '10', '5', '2', 'http://x'],
  ];
  assert.strictEqual(findHeaderRow(grid), 1);
  assert.strictEqual(findHeaderRow([['a'], ['b']]), -1);

  // decideMetricUpdate: 수집 성공값으로 정정(감소 포함), 실패(null)면 유지
  assert.strictEqual(decideMetricUpdate('100', 120), 120); // 증가
  assert.strictEqual(decideMetricUpdate('100', 100), null); // 동일 → 스킵
  assert.strictEqual(decideMetricUpdate('69', 1), 1); // 잘못된 높은값 정정(감소 허용)
  assert.strictEqual(decideMetricUpdate('100', 80), 80); // 실제 감소 반영
  assert.strictEqual(decideMetricUpdate('', 0), 0); // 빈칸 → 0 기입
  assert.strictEqual(decideMetricUpdate('1,539', 1600), 1600);
  assert.strictEqual(decideMetricUpdate('100', null), null); // 라이브 없음 → 유지

  // decideDeletedDate
  assert.strictEqual(decideDeletedDate(-1, '', '2026-07-05'), null); // 열 없음
  assert.strictEqual(decideDeletedDate(3, '', '2026-07-05'), '2026-07-05'); // 비어있음→기입
  assert.strictEqual(decideDeletedDate(3, '2026-01-01', '2026-07-05'), null); // 이미 채워짐

  // colToA1
  assert.strictEqual(colToA1(0), 'A');
  assert.strictEqual(colToA1(25), 'Z');
  assert.strictEqual(colToA1(26), 'AA');

  // extractSheetId
  assert.strictEqual(
    extractSheetId('https://docs.google.com/spreadsheets/d/ABC123-_x/edit#gid=0'),
    'ABC123-_x'
  );
  assert.strictEqual(extractSheetId('PLAINID'), 'PLAINID');

  // isSummaryLabel
  assert.strictEqual(isSummaryLabel('합계'), true);
  assert.strictEqual(isSummaryLabel('KPI 달성'), true);
  assert.strictEqual(isSummaryLabel('http://x'), false);

  // cellUrl
  assert.strictEqual(cellUrl({ value: '링크', hyperlink: 'http://a' }), 'http://a');
  assert.strictEqual(cellUrl({ value: 'https://b', hyperlink: null }), 'https://b');
  assert.strictEqual(cellUrl({ value: '텍스트', hyperlink: null }), null);

  // currentMonthTabName
  assert.strictEqual(currentMonthTabName(new Date(2026, 6, 5)), '7월');

  // isMasterHeaderRow (1.8.2: 약국/브랜드 마스터 인식)
  assert.strictEqual(isMasterHeaderRow(['', '순번', '병원명', '구글 시트 주소', '비고'].map((x) => x.replace(/\s/g, ''))), true);
  assert.strictEqual(isMasterHeaderRow(['', '순번', '약국명', '구글시트주소', '비고']), true);
  assert.strictEqual(isMasterHeaderRow(['', '순번', '브랜드명', '구글시트주소', '비고']), true);
  assert.strictEqual(isMasterHeaderRow(['', '순번', '업체명', '구글시트주소', '비고']), false);
  assert.strictEqual(isMasterHeaderRow(['', '순번', '약국명', '주소', '비고']), false);

  // masterKind (1.8.4: 비고 규칙 분기)
  assert.strictEqual(masterKind(['', '순번', '병원명', '구글시트주소', '비고']), '병원');
  assert.strictEqual(masterKind(['', '순번', '약국명', '구글시트주소', '비고']), '약국');
  assert.strictEqual(masterKind(['', '순번', '브랜드명', '구글시트주소', '비고']), '브랜드');
  assert.strictEqual(masterKind(['', '순번', '업체명', '구글시트주소', '비고']), null);

  // parseYearMonth
  assert.deepStrictEqual(parseYearMonth('26년 8월'), { name: '26년 8월', year: 2026, month: 8, ord: 2026 * 12 + 8 });
  assert.deepStrictEqual(parseYearMonth('25년 1월'), { name: '25년 1월', year: 2025, month: 1, ord: 2025 * 12 + 1 });
  assert.strictEqual(parseYearMonth('요약'), null);
  assert.strictEqual(parseYearMonth('로그인정보'), null);
  assert.strictEqual(parseYearMonth('13월'), null);
  assert.deepStrictEqual(parseYearMonth('2026년 3월'), { name: '2026년 3월', year: 2026, month: 3, ord: 2026 * 12 + 3 });
  assert.strictEqual(parseYearMonth('8월', 2026).year, 2026);

  const TABS = ['요약', '로그인정보', '25년 1월', '25년 2월', '25년 11월', '25년 12월', '26년 1월', '26년 7월', '26년 8월'];
  assert.deepStrictEqual(
    orderedMonthTabs(TABS, 2026).map((x) => x.name),
    ['25년 1월', '25년 2월', '25년 11월', '25년 12월', '26년 1월', '26년 7월', '26년 8월']
  );
  assert.strictEqual(currentYearMonthTab(TABS, new Date(2026, 7, 15)), '26년 8월');
  assert.strictEqual(currentYearMonthTab(TABS, new Date(2026, 8, 15)), null);

  const D = new Date(2026, 7, 15); // 2026-08
  const rAll = resolveScope({ masterTab: 'all' }, TABS, D);
  assert.strictEqual(rAll.mode, 'all');
  assert.strictEqual(rAll.months.length, 7);
  assert.strictEqual(rAll.months[0], '25년 1월');
  assert.strictEqual(rAll.months[rAll.months.length - 1], '26년 8월');
  const rRange = resolveScope({ masterTab: 'range', rangeStartYear: 2025, rangeStartMonth: 12, rangeEndMode: 'fixed', rangeEndYear: 2026, rangeEndMonth: 7 }, TABS, D);
  assert.strictEqual(rRange.modeLabel, '기간 25년 12월~26년 7월');
  assert.deepStrictEqual(rRange.months, ['25년 12월', '26년 1월', '26년 7월']);
  const rCur = resolveScope({ masterTab: 'range', rangeStartYear: 2025, rangeStartMonth: 11, rangeEndMode: 'current' }, TABS, D);
  assert.strictEqual(rCur.modeLabel, '기간 25년 11월~26년 8월');
  assert.deepStrictEqual(rCur.months, ['25년 11월', '25년 12월', '26년 1월', '26년 7월', '26년 8월']);
  const rAuto = resolveScope({ masterTab: 'auto' }, TABS, D);
  assert.deepStrictEqual(rAuto.months, ['26년 8월']);
  const rSpec = resolveScope({ masterTab: '25년 3월' }, TABS, D);
  assert.strictEqual(rSpec.mode, 'specific');
  assert.deepStrictEqual(rSpec.months, ['25년 3월']);

  assert.strictEqual(scopeKey({ masterTab: 'all' }, D), 'all');
  assert.strictEqual(scopeKey({ masterTab: 'range', rangeStartYear: 2025, rangeStartMonth: 12, rangeEndMode: 'current' }, D), 'range:' + (2025 * 12 + 12) + '-' + (2026 * 12 + 8));
  assert.strictEqual(scopeKey({ masterTab: '25년 3월' }, D), '25년 3월');
  assert.strictEqual(scopeKey({ masterTab: 'auto' }, D), 'ym:' + (2026 * 12 + 8));
  assert.strictEqual(scopeKey({ masterTab: '' }, D), 'ym:' + (2026 * 12 + 8));

  // journalScopeKey (1.8.3: 마스터별 저널 분리)
  assert.strictEqual(journalScopeKey({ masterTab: 'all', masterSheetId: '17kM5Y8pDEsbfOfx' }, D), 'all@17kM5Y8p');
  assert.strictEqual(journalScopeKey({ masterTab: 'all', masterSheetId: '12OlZKA1nja' }, D), 'all@12OlZKA1');
  assert.strictEqual(journalScopeKey({ masterTab: 'all' }, D), 'all');
  assert.ok(journalScopeKey({ masterTab: 'all', masterSheetId: 'A' }, D) !== journalScopeKey({ masterTab: 'all', masterSheetId: 'B' }, D));

  // nowStamp: 로컬 'YYYY-MM-DD HH:mm' (수집상태 스탬프)
  assert.strictEqual(nowStamp(new Date(2026, 6, 5, 9, 3)), '2026-07-05 09:03');
  assert.strictEqual(nowStamp(new Date(2026, 11, 25, 14, 30)), '2026-12-25 14:30');

  // 2.0.2: writeCells의 clear 동봉 — 열 구간 배열에 스탬프를 합치고 개별 range에서 제외한다
  (async () => {
    let captured = null;
    const fake = { spreadsheets: { values: { batchUpdate: async (req) => { captured = req.requestBody.data; return {}; } } } };
    await writeCells(fake, 'SID', '6.기자단', [
      { col: 9, rowNum: 5, value: '2026-09-15 17:00' }, // 스탬프(구간 안)
      { col: 3, rowNum: 5, value: 120 },                // 수치
      { col: 9, rowNum: 99, value: 'x' },               // 스탬프(구간 밖) → 개별 range
    ], { col: 9, fromRow: 3, toRow: 10 });
    assert.strictEqual(captured.length, 3, '열 구간 1 + 개별 2');
    assert.strictEqual(captured[0].range, "'6.기자단'!J3:J10");
    assert.strictEqual(captured[0].values.length, 8);
    assert.deepStrictEqual(captured[0].values[2], ['2026-09-15 17:00'], '5행 스탬프가 구간 배열에 합쳐짐');
    assert.deepStrictEqual(captured[0].values[0], [''], '나머지는 빈 문자열(=지움)');
    assert.ok(!captured.slice(1).some((d) => d.range === "'6.기자단'!J5"), '겹치는 셀은 개별 range에서 제외');
    assert.ok(captured.slice(1).some((d) => d.range === "'6.기자단'!J99"));
    console.log('sheets.js 셀프테스트 통과');
  })().catch((e) => { console.error(e); process.exit(1); });
}

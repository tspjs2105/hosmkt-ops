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
  };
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
  return { sheets: g.sheets({ version: 'v4', auth }), clientEmail: key.client_email };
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
async function withRetry(fn, label = 'sheets') {
  const MAX = 5;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimit(err) || attempt >= MAX) throw err;
      const wait = Math.min(60000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 1000);
      await new Promise((r) => setTimeout(r, wait));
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
    if (labels.some((l) => l.includes('병원명')) && labels.some((l) => l.includes('구글시트주소'))) {
      headerIdx = r;
      break;
    }
  }
  if (headerIdx === -1) return [];
  const hospitals = [];
  // 브리프 명시: B=순번, C=병원명, D=시트URL, E=비고 (0-based 1..4)
  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const name = (row[2] || '').trim();
    const url = (row[3] || '').trim();
    const note = (row[4] || '').trim();
    if (!name && !url) continue;
    hospitals.push({ order: (row[1] || '').trim(), name, url, note });
  }
  return hospitals;
}

// 병원 스프레드시트 탭 이름 목록
async function getSheetTabs(sheets, spreadsheetId) {
  const res = await withRetry(() => sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties.title' }), 'getSheetTabs');
  return (res.data.sheets || []).map((s) => s.properties.title);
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
  }), 'writeCell');
  return a1;
}

// 여러 셀 일괄 쓰기(RAW). cells=[{col,rowNum,value}]. 빈 배열이면 no-op.
// 행 단위 쓰기를 1콜로 묶어 쿼터·왕복을 줄인다.
async function writeCells(sheets, spreadsheetId, tabTitle, cells) {
  if (!cells || !cells.length) return [];
  const data = cells.map((c) => ({
    range: `${quoteSheetName(tabTitle)}!${colToA1(c.col)}${c.rowNum}`,
    values: [[c.value]],
  }));
  await withRetry(() => sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: { valueInputOption: 'RAW', data },
  }), 'writeCells');
  return data.map((d) => d.range);
}

// 한 열의 데이터 영역(fromRow1Based부터 끝까지) 값 비우기(서식 유지).
async function clearColumn(sheets, spreadsheetId, tabTitle, colIdx, fromRow1Based) {
  const col = colToA1(colIdx);
  const range = `${quoteSheetName(tabTitle)}!${col}${fromRow1Based}:${col}`;
  await withRetry(() => sheets.spreadsheets.values.clear({ spreadsheetId, range }), 'clearColumn');
  return range;
}

module.exports = {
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
  colToA1,
  extractSheetId,
  makeSheetsClient,
  readServiceEmail,
  getMasterHospitals,
  getSheetTabs,
  readTabGrid,
  cellUrl,
  writeCell,
  writeCells,
  clearColumn,
};

// ---------- 셀프테스트 ----------
if (require.main === module) {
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

  // nowStamp: 로컬 'YYYY-MM-DD HH:mm' (수집상태 스탬프)
  assert.strictEqual(nowStamp(new Date(2026, 6, 5, 9, 3)), '2026-07-05 09:03');
  assert.strictEqual(nowStamp(new Date(2026, 11, 25, 14, 30)), '2026-12-25 14:30');

  console.log('sheets.js 셀프테스트 통과');
}

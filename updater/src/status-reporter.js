'use strict';

// 1.9.0: 실행 상태 리포터 — 크롤링 진행 상황을 상태 시트('실행상태' 탭)에 주기적으로 기록해
// 외부(Vercel 대시보드)에서 볼 수 있게 한다.
// - 입력: main.js가 sendLog로 흘리는 로그 라인(feedLine) — 러너의 진행 마커를 재사용(러너 무변경).
// - 쓰기: 30초 스로틀 + 병원 전환/시작/종료 시 즉시. 시트 쓰기 실패는 조용히 무시(수집 방해 금지).
// - 형태: A1 헤더 + A2 값 1행(항상 덮어쓰기) → 웹에서 gviz/CSV로 읽기 쉬움.

const TAB = '실행상태';
const HEADERS = ['갱신시각', '상태', '실행모드', '마스터/작업', '큐', '월', '월진행', '병원', '병원명', '행', '진행률', '갱신셀', '삭제복구', '오류', '앱버전'];
const WRITE_INTERVAL_MS = 30000; // 통상 쓰기 간격
const TICK_MS = 10000;           // dirty 검사 주기

function makeReporter({ sheets, spreadsheetId, version = '', log = () => {}, onUpdate = null }) {
  // 1.9.3: spreadsheetId가 비어도 동작(시트 기록만 생략) — 슬랙 알림만 쓰는 구성 지원.
  const sheetEnabled = !!spreadsheetId;
  // 방어: makeSheetsClient의 { sheets, clientEmail } 래퍼가 그대로 들어와도 동작하게 언랩.
  if (sheets && !sheets.spreadsheets && sheets.sheets && sheets.sheets.spreadsheets) sheets = sheets.sheets;
  const st = {
    상태: '실행 중', 모드: '', 작업: '', 큐: '',
    월: '', mI: 0, mN: 0,
    hK: 0, hN: 0, 병원명: '',
    rI: 0, rN: 0,
    갱신: 0, 삭제복구: 0, 오류: 0,
  };
  let tabReady = false;
  let lastWrite = 0;
  let dirty = false;
  let writing = false;
  let timer = null;
  let stopped = false;

  // ── 진행률 계산(앱 배너 runFrac과 동일 수식) ──
  function frac() {
    const rowFrac = st.rN > 0 ? Math.min(1, st.rI / st.rN) : 0;
    const hospFrac = st.hN > 0 ? Math.min(1, (Math.max(0, st.hK - 1) + rowFrac) / st.hN) : 0;
    if (st.mN > 1) return Math.min(1, (Math.max(0, st.mI - 1) + hospFrac) / st.mN);
    return hospFrac;
  }

  async function ensureTab() {
    if (tabReady) return;
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title: TAB } } }] },
      });
    } catch (e) {
      // 이미 있으면 그대로 사용. 그 외 오류는 flush에서 드러남.
    }
    tabReady = true;
  }

  async function flush(force = false) {
    if (writing) return;
    const now = Date.now();
    if (!force && now - lastWrite < WRITE_INTERVAL_MS) return;
    if (!force && !dirty) return;
    writing = true;
    try {
      const pct = Math.round(frac() * 100);
      // 슬랙 등 외부 소비자에 먼저 통지(시트 실패와 무관하게 동작해야 함).
      if (onUpdate) { try { onUpdate(st, frac()); } catch (e) { /* 무시 */ } }
      if (!sheetEnabled) { lastWrite = now; dirty = false; return; }
      await ensureTab();
      const row = [
        new Date().toISOString(), st.상태, st.모드, st.작업, st.큐,
        st.월, st.mN ? `${st.mI}/${st.mN}` : '',
        st.hN ? `${st.hK}/${st.hN}` : '', st.병원명,
        st.rN ? `${st.rI}/${st.rN}` : '', String(pct),
        String(st.갱신), String(st.삭제복구), String(st.오류), version,
      ];
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${TAB}!A1:O2`,
        valueInputOption: 'RAW',
        requestBody: { values: [HEADERS, row] },
      });
      lastWrite = now;
      dirty = false;
      if (!flush._okOnce) { flush._okOnce = true; log('[상태공유] 상태 시트 기록 시작됨 ✓'); }
    } catch (e) {
      // 조용히 무시 — 상태 공유 실패가 수집을 막으면 안 된다. (진단용 1회 로그)
      if (!flush._warned) { flush._warned = true; log(`[상태공유] 기록 실패(이후 무시): ${e && e.message ? e.message : e}`); }
    } finally {
      writing = false;
    }
  }

  // 로그 라인에서 진행 마커 추출(UI 배너 파서와 동일 규칙).
  function feedLine(rawLine) {
    if (stopped) return;
    const line = String(rawLine || '');
    let mm;
    if ((mm = line.match(/^▶ 큐 계획:\s*\[(.*)\]\s*$/))) {
      st.큐 = `0/${mm[1].split(',').filter(Boolean).length}`;
      dirty = true; return;
    }
    if ((mm = line.match(/^▶ 큐 작업:\s*(.+?)\s*\((\d+)\/(\d+)\)/))) {
      st.작업 = mm[1].trim(); st.큐 = `${mm[2]}/${mm[3]}`;
      st.월 = ''; st.mI = 0; st.mN = 0; st.hK = 0; st.hN = 0; st.병원명 = ''; st.rI = 0; st.rN = 0;
      dirty = true; flush(true); return;
    }
    if ((mm = line.match(/^▶ 처리 계획\(([^)]*)\):\s*\[(.*)\]\s*$/))) {
      st.모드 = mm[1].trim();
      st.mN = mm[2].split(',').filter(Boolean).length; st.mI = 0;
      dirty = true; return;
    }
    if ((mm = line.match(/^▶ 진행 월:\s*(.+?)\s*\((\d+)\/(\d+)\)/))) {
      st.월 = mm[1].trim(); st.mI = parseInt(mm[2], 10); st.mN = parseInt(mm[3], 10);
      dirty = true; return;
    }
    if ((mm = line.match(/^▶ 병원 진행:\s*(.+?)\s*\((\d+)\/(\d+)\)/))) {
      st.병원명 = mm[1].trim(); st.hK = parseInt(mm[2], 10); st.hN = parseInt(mm[3], 10);
      st.rI = 0; st.rN = 0;
      dirty = true; flush(true); return;
    }
    if ((mm = line.match(/^▶ 행 진행:\s*.+?\s+(\d+)\/(\d+)\s*$/))) {
      st.rI = parseInt(mm[1], 10); st.rN = parseInt(mm[2], 10);
      dirty = true; return;
    }
    if (/^\s*\[갱신\]/.test(line)) { st.갱신++; dirty = true; return; }
    if (/^\s*\[삭제복구\]/.test(line)) { st.삭제복구++; dirty = true; return; }
    if (/^\s*\[오류\]/.test(line)) { st.오류++; dirty = true; return; }
  }

  function start(modeLabel) {
    if (modeLabel) st.모드 = modeLabel;
    dirty = true;
    flush(true);
    timer = setInterval(() => flush(false), TICK_MS);
    if (timer.unref) timer.unref();
  }

  // 종료 기록: 최종 카운터(summary 합산)로 덮고 상태 확정.
  async function finish(finalState, counters = {}) {
    stopped = true;
    if (timer) { clearInterval(timer); timer = null; }
    st.상태 = finalState || '완료';
    if (typeof counters.updatedCells === 'number') st.갱신 = counters.updatedCells;
    if (typeof counters.undeleted === 'number') st.삭제복구 = counters.undeleted;
    if (typeof counters.errors === 'number') st.오류 = counters.errors;
    if (st.상태 === '완료' && st.hN) { st.hK = st.hN; st.rI = st.rN; if (st.mN) st.mI = st.mN; }
    dirty = true;
    await flush(true);
  }

  return { feedLine, start, finish, _st: st, _frac: frac };
}

module.exports = { makeReporter, TAB, HEADERS };

// ---------- 셀프테스트 (시트 클라이언트 없이 파서·진행률만) ----------
if (require.main === module) {
  const assert = require('assert');
  const calls = [];
  const fakeSheets = {
    spreadsheets: {
      batchUpdate: async () => {},
      values: { update: async (req) => { calls.push(req.requestBody.values[1]); } },
    },
  };
  // 래퍼 형태({sheets:...})로 넘겨 언랩 방어까지 검증 (1.9.2 버그 재발 방지)
  const r = makeReporter({ sheets: { sheets: fakeSheets, clientEmail: 'x@y' }, spreadsheetId: 'x', version: '1.9.2' });
  r.feedLine('▶ 처리 계획(삭제 전수 재검): [26년 7월, 26년 8월]');
  r.feedLine('▶ 진행 월: 26년 7월 (1/2)');
  r.feedLine('▶ 병원 진행: 더나 (5/10)');
  r.feedLine('▶ 행 진행: 6.기자단 50/100');
  // (1-1 + (5-1+0.5)/10)/2 = (0+0.45)/2 = 0.225
  assert.strictEqual(Math.round(r._frac() * 100), 23);
  r.feedLine('  [갱신] x'); r.feedLine('  [갱신] y'); r.feedLine('    [삭제복구] z'); r.feedLine('[오류] e');
  assert.strictEqual(r._st.갱신, 2);
  assert.strictEqual(r._st.삭제복구, 1);
  assert.strictEqual(r._st.오류, 1);
  r.feedLine('▶ 큐 작업: 약국 · 전체 탭 · 미완성만 (2/3)');
  assert.strictEqual(r._st.큐, '2/3');
  assert.strictEqual(r._st.hN, 0); // 작업 전환 시 리셋
  (async () => {
    await r.finish('완료', { updatedCells: 77, undeleted: 3, errors: 2 });
    const last = calls[calls.length - 1];
    assert.strictEqual(last[1], '완료');
    assert.strictEqual(last[11], '77');
    assert.strictEqual(last[12], '3');
    assert.strictEqual(last[13], '2');
    console.log('status-reporter.js 셀프테스트 통과');
  })();
}

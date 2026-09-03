'use strict';

// 1.9.0: 실행 상태 리포터 — 크롤링 진행 상황을 상태 시트('실행상태' 탭)에 주기적으로 기록해
// 외부(Vercel 대시보드)에서 볼 수 있게 한다.
// - 입력: main.js가 sendLog로 흘리는 로그 라인(feedLine) — 러너의 진행 마커를 재사용(러너 무변경).
// - 쓰기: 30초 스로틀 + 병원 전환/시작/종료 시 즉시. 시트 쓰기 실패는 조용히 무시(수집 방해 금지).
// - 형태: A1 헤더 + A2 값 1행(항상 덮어쓰기) → 웹에서 gviz/CSV로 읽기 쉬움.
// 1.9.4: 큐 작업별 상태를 '큐상태' 탭에 한 줄씩 기록(대시보드 상세용). 전체 진행률·ETA 컬럼 추가.

const TAB = '실행상태';
const QTAB = '큐상태';
const HEADERS = [
  '갱신시각', '상태', '실행모드', '마스터/작업', '큐', '월', '월진행', '병원', '병원명', '행',
  '진행률', '갱신셀', '삭제복구', '오류', '앱버전',
  // 1.9.4 추가 (뒤에 붙이므로 기존 대시보드와 호환)
  '전체진행률', '시작시각', '예상종료', '경과초', '작업수',
];
const QHEADERS = ['순번', '작업', '상태', '진행률', '갱신셀', '오류', '시작', '종료'];
const WRITE_INTERVAL_MS = 30000; // 통상 쓰기 간격
const TICK_MS = 10000;           // dirty 검사 주기
const QMAX = 200;                // 큐상태 탭 정리 범위

function iso(ms) { return ms ? new Date(ms).toISOString() : ''; }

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
    startedAt: 0,
    jobs: [],   // [{name, state, pct, upd, err, start, end}]
    jI: 0, jN: 0,
  };
  let tabReady = false;
  let qTabReady = false;
  let qCleared = false;
  let lastWrite = 0;
  let dirty = false;
  let chain = Promise.resolve(); // 쓰기 직렬화 — force flush가 조용히 건너뛰지 않도록.
  let timer = null;
  let stopped = false;

  // ── 현재 작업(큐 1개 분) 진행률 — 앱 배너 runFrac과 동일 수식 ──
  function frac() {
    const rowFrac = st.rN > 0 ? Math.min(1, st.rI / st.rN) : 0;
    const hospFrac = st.hN > 0 ? Math.min(1, (Math.max(0, st.hK - 1) + rowFrac) / st.hN) : 0;
    if (st.mN > 1) return Math.min(1, (Math.max(0, st.mI - 1) + hospFrac) / st.mN);
    return hospFrac;
  }

  // ── 큐 전체 진행률. 큐가 아니면 현재 작업 진행률과 같다. ──
  function overallFrac() {
    if (!st.jN) return frac();
    const done = st.jobs.filter((j) => j.state === '완료' || j.state === '실패' || j.state === '건너뜀').length;
    const cur = st.jobs.some((j) => j.state === '진행') ? frac() : 0;
    return Math.min(1, (done + cur) / st.jN);
  }

  // ── 남은 시간(ms). 진행률이 너무 낮으면 null(추정 불가). ──
  function etaMs() {
    if (!st.startedAt) return null;
    const f = overallFrac();
    if (f < 0.02) return null;
    const elapsed = Date.now() - st.startedAt;
    return Math.max(0, Math.round(elapsed * (1 - f) / f));
  }

  function curJob() { return st.jobs.find((j) => j.state === '진행') || null; }

  async function ensureTab(title, flagSetter, flagGetter) {
    if (flagGetter()) return;
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title } } }] },
      });
    } catch (e) {
      // 이미 있으면 그대로 사용. 그 외 오류는 flush에서 드러남.
    }
    flagSetter(true);
  }

  // 큐 표 기록. 작업이 없으면(단일 실행) 건드리지 않는다.
  async function flushQueue() {
    if (!sheetEnabled || !st.jN) return;
    await ensureTab(QTAB, (v) => { qTabReady = v; }, () => qTabReady);
    if (!qCleared) {
      qCleared = true;
      try { await sheets.spreadsheets.values.clear({ spreadsheetId, range: `${QTAB}!A1:H${QMAX}` }); } catch (e) { /* 무시 */ }
    }
    const rows = st.jobs.map((j, i) => [
      String(i + 1), j.name, j.state,
      String(j.state === '완료' ? 100 : (j.state === '진행' ? Math.round(frac() * 100) : (j.pct || 0))),
      String(j.upd || 0), String(j.err || 0), iso(j.start), iso(j.end),
    ]);
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${QTAB}!A1:H${rows.length + 1}`,
      valueInputOption: 'RAW',
      requestBody: { values: [QHEADERS, ...rows] },
    });
  }

  // 직렬 큐. 앞선 쓰기가 끝난 뒤 실행되므로 finish()의 await가 반드시 반영된다.
  function flush(force = false) {
    chain = chain.then(() => doFlush(force)).catch(() => {});
    return chain;
  }

  async function doFlush(force) {
    const now = Date.now();
    if (!force && now - lastWrite < WRITE_INTERVAL_MS) return;
    if (!force && !dirty) return;
    try {
      const pct = Math.round(frac() * 100);
      const allPct = Math.round(overallFrac() * 100);
      // 슬랙 등 외부 소비자에 먼저 통지(시트 실패와 무관하게 동작해야 함).
      if (onUpdate) { try { onUpdate(st, overallFrac()); } catch (e) { /* 무시 */ } }
      if (!sheetEnabled) { lastWrite = now; dirty = false; return; }
      await ensureTab(TAB, (v) => { tabReady = v; }, () => tabReady);
      const eta = etaMs();
      const row = [
        new Date().toISOString(), st.상태, st.모드, st.작업, st.큐,
        st.월, st.mN ? `${st.mI}/${st.mN}` : '',
        st.hN ? `${st.hK}/${st.hN}` : '', st.병원명,
        st.rN ? `${st.rI}/${st.rN}` : '', String(pct),
        String(st.갱신), String(st.삭제복구), String(st.오류), version,
        String(allPct), iso(st.startedAt),
        eta == null ? '' : iso(Date.now() + eta),
        String(st.startedAt ? Math.round((Date.now() - st.startedAt) / 1000) : 0),
        st.jN ? `${st.jI}/${st.jN}` : '',
      ];
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${TAB}!A1:T2`,
        valueInputOption: 'RAW',
        requestBody: { values: [HEADERS, row] },
      });
      await flushQueue();
      lastWrite = now;
      dirty = false;
      if (!flush._okOnce) { flush._okOnce = true; log('[상태공유] 상태 시트 기록 시작됨 ✓'); }
    } catch (e) {
      // 조용히 무시 — 상태 공유 실패가 수집을 막으면 안 된다. (진단용 1회 로그)
      if (!flush._warned) { flush._warned = true; log(`[상태공유] 기록 실패(이후 무시): ${e && e.message ? e.message : e}`); }
    }
  }

  // 로그 라인에서 진행 마커 추출(UI 배너 파서와 동일 규칙).
  function feedLine(rawLine) {
    if (stopped) return;
    const line = String(rawLine || '');
    let mm;
    if ((mm = line.match(/^▶ 큐 계획:\s*\[(.*)\]\s*$/))) {
      const names = mm[1].split(',').map((s) => s.trim()).filter(Boolean);
      st.jobs = names.map((n) => ({ name: n, state: '대기', pct: 0, upd: 0, err: 0, start: 0, end: 0 }));
      st.jN = names.length; st.jI = 0;
      st.큐 = `0/${names.length}`;
      dirty = true; flush(true); return;
    }
    if ((mm = line.match(/^▶ 큐 작업:\s*(.+?)\s*\((\d+)\/(\d+)\)/))) {
      const idx = parseInt(mm[2], 10);
      st.작업 = mm[1].trim(); st.큐 = `${mm[2]}/${mm[3]}`;
      st.jI = idx; st.jN = parseInt(mm[3], 10);
      const j = st.jobs[idx - 1];
      if (j) { j.name = st.작업; j.state = '진행'; j.start = Date.now(); }
      st.월 = ''; st.mI = 0; st.mN = 0; st.hK = 0; st.hN = 0; st.병원명 = ''; st.rI = 0; st.rN = 0;
      dirty = true; flush(true); return;
    }
    if ((mm = line.match(/^▶ 큐 작업 완료:\s*(.+?)\s*—\s*갱신\s*(\d+).*?오류\s*(\d+)건/))) {
      const j = curJob() || st.jobs[st.jI - 1];
      if (j) { j.state = '완료'; j.pct = 100; j.end = Date.now(); j.upd = parseInt(mm[2], 10) || 0; j.err = parseInt(mm[3], 10) || 0; }
      dirty = true; flush(true); return;
    }
    if ((mm = line.match(/^▶ 큐 작업 실패:/))) {
      const j = curJob() || st.jobs[st.jI - 1];
      if (j) { j.state = '실패'; j.pct = Math.round(frac() * 100); j.end = Date.now(); }
      dirty = true; flush(true); return;
    }
    if (/^큐 중단 —/.test(line)) {
      st.jobs.forEach((j) => { if (j.state === '대기') j.state = '건너뜀'; });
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
    st.startedAt = Date.now();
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
    st.jobs.forEach((j) => { if (j.state === '진행') { j.state = st.상태 === '완료' ? '완료' : '중단'; j.end = Date.now(); if (st.상태 === '완료') j.pct = 100; } });
    dirty = true;
    await flush(true);
  }

  return { feedLine, start, finish, _st: st, _frac: frac, _overall: overallFrac, _eta: etaMs };
}

module.exports = { makeReporter, TAB, QTAB, HEADERS, QHEADERS };

// ---------- 셀프테스트 (시트 클라이언트 없이 파서·진행률만) ----------
if (require.main === module) {
  const assert = require('assert');
  const calls = [];
  const qcalls = [];
  const fakeSheets = {
    spreadsheets: {
      batchUpdate: async () => {},
      values: {
        clear: async () => {},
        update: async (req) => {
          if (/^큐상태!/.test(req.range)) qcalls.push(req.requestBody.values);
          else calls.push(req.requestBody.values[1]);
        },
      },
    },
  };
  // 래퍼 형태({sheets:...})로 넘겨 언랩 방어까지 검증 (1.9.2 버그 재발 방지)
  const r = makeReporter({ sheets: { sheets: fakeSheets, clientEmail: 'x@y' }, spreadsheetId: 'x', version: '1.9.4' });
  r.start('삭제 전수 재검');
  r.feedLine('▶ 처리 계획(삭제 전수 재검): [26년 7월, 26년 8월]');
  r.feedLine('▶ 진행 월: 26년 7월 (1/2)');
  r.feedLine('▶ 병원 진행: 더나 (5/10)');
  r.feedLine('▶ 행 진행: 6.기자단 50/100');
  // (1-1 + (5-1+0.5)/10)/2 = (0+0.45)/2 = 0.225
  assert.strictEqual(Math.round(r._frac() * 100), 23);
  assert.strictEqual(Math.round(r._overall() * 100), 23); // 큐 없음 → 동일
  r.feedLine('  [갱신] x'); r.feedLine('  [갱신] y'); r.feedLine('    [삭제복구] z'); r.feedLine('[오류] e');
  assert.strictEqual(r._st.갱신, 2);
  assert.strictEqual(r._st.삭제복구, 1);
  assert.strictEqual(r._st.오류, 1);

  // 큐 흐름
  r.feedLine('▶ 큐 계획: [약국, 병원, 기자단]');
  assert.strictEqual(r._st.jN, 3);
  assert.strictEqual(r._st.jobs[0].state, '대기');
  r.feedLine('▶ 큐 작업: 약국 (1/3)');
  assert.strictEqual(r._st.jobs[0].state, '진행');
  assert.strictEqual(r._st.hN, 0); // 작업 전환 시 리셋
  assert.strictEqual(Math.round(r._overall() * 100), 0);
  r.feedLine('▶ 큐 작업 완료: 약국 — 갱신 120 · 신규 삭제 3 · 오류 2건');
  assert.strictEqual(r._st.jobs[0].state, '완료');
  assert.strictEqual(r._st.jobs[0].upd, 120);
  assert.strictEqual(r._st.jobs[0].err, 2);
  assert.strictEqual(Math.round(r._overall() * 100), 33); // 1/3 완료
  r.feedLine('▶ 큐 작업: 병원 (2/3)');
  r.feedLine('▶ 병원 진행: 더나 (1/2)');
  r.feedLine('▶ 행 진행: 1.KOS 50/100');   // 작업 진행률 25%
  assert.strictEqual(Math.round(r._frac() * 100), 25);
  assert.strictEqual(Math.round(r._overall() * 100), 42); // (1 + 0.25)/3
  r.feedLine('큐 중단 — 남은 작업 1개 건너뜀.');
  assert.strictEqual(r._st.jobs[2].state, '건너뜀');

  (async () => {
    await r.finish('완료', { updatedCells: 77, undeleted: 3, errors: 2 });
    const last = calls[calls.length - 1];
    assert.strictEqual(last[1], '완료');
    assert.strictEqual(last[11], '77');
    assert.strictEqual(last[12], '3');
    assert.strictEqual(last[13], '2');
    assert.strictEqual(last[19], '2/3');   // 작업수
    const q = qcalls[qcalls.length - 1];
    assert.strictEqual(q[0][0], '순번');
    assert.strictEqual(q.length, 4);       // 헤더 + 3작업
    assert.strictEqual(q[1][2], '완료');
    assert.strictEqual(q[3][2], '건너뜀');
    console.log('status-reporter.js 셀프테스트 통과');
  })();
}

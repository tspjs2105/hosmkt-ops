'use strict';
/**
 * 2.0.2: 시트 쓰기 큐 — 셀 단위 쓰기를 (스프레드시트, 탭)별로 모아 배치 1콜(values.batchUpdate)로 내보낸다.
 *
 * 왜: 9/15 실측(더나 6.기자단 402행) — 삭제날짜·확인불가·링크오류 스탬프가 행마다 writeCell 1콜씩 나가
 * 절반이 60~120초씩 막히고(쿼터/스로틀) 한 건은 90초 타임아웃 후 재시도까지 9분. 행당 38초 중 32초가 시트 대기.
 *
 * 규칙
 *  - push는 즉시 반환. FLUSH_EVERY건이 쌓이면 자동 flush. 탭 끝·재시도 라운드 끝·실행 끝에서 반드시 flush.
 *  - 지연 clear(full 모드): 탭 진입 때 수집상태 열을 비우지 않고, 그 탭에서 스탬프가 처음 나가는 batch에
 *    열 비우기를 **같은 요청으로** 합쳐 보낸다(writeCells의 clear 인자). 별도 clear 호출이 없으므로 반쯤 지워진
 *    상태가 생기지 않는다. 0건 성공으로 끝난 탭은 이전 스탬프가 그대로 남는다(블리비 8월 사고 재발 방지).
 *  - flush 실패: 그 그룹을 1회만 다시 큐에 넣는다(다음 flush·실행 끝에서 재시도). 두 번째 실패면 버리고 던진다.
 */

const FLUSH_EVERY = 60; // 셀 단위(행당 5~7셀 → 약 10행). 관측은 outbox에 먼저 남으므로 시트 지연은 안전.

function key(spreadsheetId, tab) { return `${spreadsheetId}\u0000${tab}`; }

function createWriteQueue({ sheets, S, emit, flushEvery = FLUSH_EVERY }) {
  const log = typeof emit === 'function' ? emit : () => {};
  const groups = new Map();   // key → { spreadsheetId, tab, cells: [] }
  const tabMeta = new Map();  // key → { col, fromRow } — 지연 clear 대상(full 모드)
  const cleared = new Set();  // 이번 실행에서 clear 완료한 key
  let size = 0;
  let flushing = null;        // 동시 flush 방지
  const stats = { pushed: 0, calls: 0, cleared: 0, failed: 0 };

  function registerTab(spreadsheetId, tab, meta) {
    if (meta && meta.col != null && meta.col !== -1 && meta.toRow >= meta.fromRow) {
      tabMeta.set(key(spreadsheetId, tab), { col: meta.col, fromRow: meta.fromRow, toRow: meta.toRow });
    }
  }

  async function push(spreadsheetId, tab, cells) {
    const arr = Array.isArray(cells) ? cells : [cells];
    if (!arr.length) return;
    const k = key(spreadsheetId, tab);
    if (!groups.has(k)) groups.set(k, { spreadsheetId, tab, cells: [] });
    const g = groups.get(k);
    for (const c of arr) {
      if (!c || c.col == null || c.col === -1 || !c.rowNum) continue;
      // 같은 셀을 두 번 쓰면 나중 값만(배치 내 중복 range는 API가 순서대로 적용하지만 낭비)
      const i = g.cells.findIndex((x) => x.col === c.col && x.rowNum === c.rowNum);
      if (i !== -1) g.cells[i] = { col: c.col, rowNum: c.rowNum, value: c.value };
      else { g.cells.push({ col: c.col, rowNum: c.rowNum, value: c.value }); size += 1; }
      stats.pushed += 1;
    }
    if (size >= flushEvery) await flush();
  }

  async function flushGroup(g) {
    const k = key(g.spreadsheetId, g.tab);
    const meta = tabMeta.get(k);
    const needClear = !!(meta && !cleared.has(k) && g.cells.some((c) => c.col === meta.col));
    await S.writeCells(sheets, g.spreadsheetId, g.tab, g.cells, needClear ? meta : null);
    if (needClear) { cleared.add(k); stats.cleared += 1; }
    stats.calls += 1;
  }

  async function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      const list = [...groups.values()];
      groups.clear(); size = 0;
      let firstErr = null;
      for (const g of list) {
        if (!g.cells.length) continue;
        try { await flushGroup(g); } catch (err) {
          if (!g.retried) {
            // 1회 재큐 — 다음 flush(탭 끝·실행 끝)에서 다시 시도. 같은 셀이 그 사이 또 push되면 나중 값이 이긴다.
            g.retried = true;
            const k = key(g.spreadsheetId, g.tab);
            const cur = groups.get(k);
            if (cur) { for (const c of g.cells) if (!cur.cells.some((x) => x.col === c.col && x.rowNum === c.rowNum)) { cur.cells.push(c); size += 1; } }
            else { groups.set(k, g); size += g.cells.length; }
            log(`  [시트 쓰기 지연] ${g.tab} ${g.cells.length}셀 — ${err && err.message ? err.message : err} → 다음 배치에서 재시도`);
            continue;
          }
          stats.failed += g.cells.length;
          log(`  [시트 쓰기 실패] ${g.tab} ${g.cells.length}셀 — ${err && err.message ? err.message : err}`);
          if (!firstErr) firstErr = err;
        }
      }
      if (firstErr) throw firstErr;
    })();
    try { return await flushing; } finally { flushing = null; }
  }

  function pendingCount() { return size; }
  function isCleared(spreadsheetId, tab) { return cleared.has(key(spreadsheetId, tab)); }

  return { push, flush, registerTab, pendingCount, isCleared, stats };
}

module.exports = { createWriteQueue, FLUSH_EVERY };

// ---------- 셀프테스트 ----------
if (require.main === module) {
  const assert = require('assert');
  (async () => {
    const calls = [];
    const S = {
      writeCells: async (_s, sid, tab, cells, clear) => { calls.push(['write', sid, tab, cells.length, clear ? `${clear.col}:${clear.fromRow}-${clear.toRow}` : null]); if (tab === 'BAD') throw new Error('boom'); },
    };
    const q = createWriteQueue({ sheets: {}, S, emit: () => {}, flushEvery: 3 });
    q.registerTab('A', 'T1', { col: 9, fromRow: 3, toRow: 50 });

    // 1) 지연 clear: 스탬프 열이 포함된 첫 batch에 clear가 합쳐져 나간다(별도 호출 없음)
    await q.push('A', 'T1', { col: 2, rowNum: 5, value: 10 });        // 수치만 — clear 안 함
    await q.flush();
    assert.deepStrictEqual(calls, [['write', 'A', 'T1', 1, null]], '수치만 쓰면 clear 없음');
    await q.push('A', 'T1', { col: 9, rowNum: 5, value: 'stamp' });
    await q.flush();
    assert.deepStrictEqual(calls[1], ['write', 'A', 'T1', 1, '9:3-50'], '스탬프 첫 batch에 clear 동봉');
    await q.push('A', 'T1', { col: 9, rowNum: 6, value: 'stamp2' });
    await q.flush();
    assert.deepStrictEqual(calls[2], ['write', 'A', 'T1', 1, null], 'clear는 탭당 1회');

    // 2) 자동 flush(flushEvery)
    calls.length = 0;
    await q.push('A', 'T2', [{ col: 1, rowNum: 1, value: 1 }, { col: 1, rowNum: 2, value: 2 }]);
    assert.strictEqual(calls.length, 0);
    await q.push('A', 'T2', { col: 1, rowNum: 3, value: 3 });
    assert.deepStrictEqual(calls, [['write', 'A', 'T2', 3, null]], '3건 쌓이면 자동 flush');

    // 3) 같은 셀 중복 push → 나중 값 1개
    calls.length = 0;
    await q.push('A', 'T3', { col: 1, rowNum: 1, value: 'a' });
    await q.push('A', 'T3', { col: 1, rowNum: 1, value: 'b' });
    await q.flush();
    assert.deepStrictEqual(calls, [['write', 'A', 'T3', 1, null]]);

    // 4) 한 그룹 실패 → 1회 재큐(다른 그룹은 정상 기록), 두 번째 실패에서 버리고 던진다
    calls.length = 0;
    await q.push('A', 'BAD', { col: 1, rowNum: 1, value: 'x' });
    await q.push('A', 'T4', { col: 1, rowNum: 1, value: 'y' });
    await q.flush(); // 첫 실패: 던지지 않고 재큐
    assert.ok(calls.some((c) => c[2] === 'T4'), '실패 그룹 외에는 정상 기록');
    assert.strictEqual(q.pendingCount(), 1, '실패 셀 1회 재큐');
    await assert.rejects(() => q.flush(), /boom/);
    assert.strictEqual(q.pendingCount(), 0, '두 번째 실패면 제거(무한 재시도 금지)');
    assert.strictEqual(q.stats.failed, 1);

    // 5) 0건 성공 탭: registerTab만 하고 flush → clear 안 함(이전 스탬프 보존)
    calls.length = 0;
    q.registerTab('A', 'T5', { col: 9, fromRow: 3, toRow: 20 });
    await q.flush();
    assert.strictEqual(calls.length, 0, '쓸 게 없으면 clear도 없음');
    assert.strictEqual(q.isCleared('A', 'T5'), false);

    console.log('write-queue.js 셀프테스트 통과');
  })().catch((e) => { console.error(e); process.exit(1); });
}

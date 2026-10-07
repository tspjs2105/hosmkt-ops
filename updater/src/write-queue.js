'use strict';
/**
 * 2.0.2: 시트 쓰기 큐 — 셀 단위 쓰기를 (스프레드시트, 탭)별로 모아 배치 1콜(values.batchUpdate)로 내보낸다.
 *
 * 왜: 9/15 실측(더나 6.기자단 402행) — 삭제날짜·확인불가·링크오류 스탬프가 행마다 writeCell 1콜씩 나가
 * 절반이 60~120초씩 막히고(쿼터/스로틀) 한 건은 90초 타임아웃 후 재시도까지 9분. 행당 38초 중 32초가 시트 대기.
 *
 * 규칙
 *  - push는 즉시 반환. FLUSH_EVERY건이 쌓이면 자동 flush. 탭 끝·재시도 라운드 끝·실행 끝에서 반드시 flush.
 *  - flush 실패: 그 그룹을 1회만 다시 큐에 넣는다(다음 flush·실행 끝에서 재시도). 두 번째 실패면 버리고 던진다.
 */

const FLUSH_EVERY = 60; // 셀 단위(행당 5~7셀 → 약 10행). 관측은 outbox에 먼저 남으므로 시트 지연은 안전.

function key(spreadsheetId, tab) { return `${spreadsheetId}\u0000${tab}`; }

function createWriteQueue({ sheets, S, emit, flushEvery = FLUSH_EVERY }) {
  const log = typeof emit === 'function' ? emit : () => {};
  const groups = new Map();   // key → { spreadsheetId, tab, cells: [] }
  let size = 0;
  let flushing = null;        // 동시 flush 방지
  const stats = { pushed: 0, calls: 0, failed: 0, lastError: '' };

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
    // 2.0.7: 셀 하나가 잘못돼도(범위 밖 열 등 400 'Invalid data[N]') 배치 전체를 잃지 않는다 —
    //   그 셀만 빼고 즉시 재시도(최대 5번). 10/7 실측: K열 1셀 때문에 60셀 배치가 두 번 실패 → 238셀 유실.
    for (let attempt = 0; ; attempt++) {
      try { await S.writeCells(sheets, g.spreadsheetId, g.tab, g.cells); stats.calls += 1; return; } catch (err) {
        const m = /Invalid data\[(\d+)\]/.exec(err && err.message ? err.message : '');
        if (!m || attempt >= 5 || !g.cells[Number(m[1])]) throw err;
        const bad = g.cells.splice(Number(m[1]), 1)[0];
        stats.failed += 1; stats.lastError = err.message;
        log(`  [시트 쓰기 제외] ${g.tab} col${bad.col + 1}!${bad.rowNum} — ${err.message.slice(0, 120)} → 그 셀만 빼고 재시도`);
        if (!g.cells.length) return;
      }
    }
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
          stats.failed += g.cells.length; stats.lastError = err && err.message ? err.message : String(err);
          log(`  [시트 쓰기 실패] ${g.tab} ${g.cells.length}셀 — ${err && err.message ? err.message : err}`);
          if (!firstErr) firstErr = err;
        }
      }
      if (firstErr) throw firstErr;
    })();
    try { return await flushing; } finally { flushing = null; }
  }

  function pendingCount() { return size; }

  return { push, flush, pendingCount, stats };
}

module.exports = { createWriteQueue, FLUSH_EVERY };

// ---------- 셀프테스트 ----------
if (require.main === module) {
  const assert = require('assert');
  (async () => {
    const calls = [];
    const S = { writeCells: async (_s, sid, tab, cells) => { calls.push([sid, tab, cells.length]); if (tab === 'BAD') throw new Error('boom'); } };
    const q = createWriteQueue({ sheets: {}, S, emit: () => {}, flushEvery: 3 });

    // 자동 flush(flushEvery)
    await q.push('A', 'T2', [{ col: 1, rowNum: 1, value: 1 }, { col: 1, rowNum: 2, value: 2 }]);
    assert.strictEqual(calls.length, 0);
    await q.push('A', 'T2', { col: 1, rowNum: 3, value: 3 });
    assert.deepStrictEqual(calls, [['A', 'T2', 3]], '3건 쌓이면 자동 flush');

    // 같은 셀 중복 push → 나중 값 1개
    calls.length = 0;
    await q.push('A', 'T3', { col: 1, rowNum: 1, value: 'a' });
    await q.push('A', 'T3', { col: 1, rowNum: 1, value: 'b' });
    await q.flush();
    assert.deepStrictEqual(calls, [['A', 'T3', 1]]);

    // 한 그룹 실패 → 1회 재큐(다른 그룹은 정상 기록), 두 번째 실패에서 버리고 던진다
    calls.length = 0;
    await q.push('A', 'BAD', { col: 1, rowNum: 1, value: 'x' });
    await q.push('A', 'T4', { col: 1, rowNum: 1, value: 'y' });
    await q.flush();
    assert.ok(calls.some((c) => c[1] === 'T4'), '실패 그룹 외에는 정상 기록');
    assert.strictEqual(q.pendingCount(), 1, '실패 셀 1회 재큐');
    await assert.rejects(() => q.flush(), /boom/);
    assert.strictEqual(q.pendingCount(), 0, '두 번째 실패면 제거(무한 재시도 금지)');
    assert.strictEqual(q.stats.failed, 1);

    // 2.0.7: 'Invalid data[N]' → 그 셀만 제외하고 나머지는 기록
    {
      const got = [];
      const S2 = { writeCells: async (_s, _sid, _tab, cells) => { const i = cells.findIndex((c) => c.col === 99); if (i !== -1) throw new Error(`Invalid data[${i}]: Range ('T'!CV1) exceeds grid limits. Max rows: 1002, max columns: 10`); got.push(cells.map((c) => c.col)); } };
      const q2 = createWriteQueue({ sheets: {}, S: S2, emit: () => {}, flushEvery: 100 });
      await q2.push('A', 'T', [{ col: 1, rowNum: 1, value: 'a' }, { col: 99, rowNum: 1, value: 'bad' }, { col: 2, rowNum: 1, value: 'b' }]);
      await q2.flush();
      assert.deepStrictEqual(got, [[1, 2]], '잘못된 셀만 빼고 나머지 기록');
      assert.strictEqual(q2.stats.failed, 1); assert.ok(/exceeds grid/.test(q2.stats.lastError));
    }
    console.log('write-queue.js 셀프테스트 통과');
  })().catch((e) => { console.error(e); process.exit(1); });
}

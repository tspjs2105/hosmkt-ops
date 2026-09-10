'use strict';
/**
 * 2.0.0 DB 연동 인수 테스트 — 인수인계 문서 "완료 테스트" 12항목.
 * 모의 서버만 사용한다. 운영 시트·실제 서버·실제 사이트에 전혀 접근하지 않는다.
 *
 * 실행: node test/acceptance.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const outboxMod = require('../src/outbox');
const dbSink = require('../src/db-sink');
const { createMockServer } = require('./mock-ingest-server');

const XHS_1 = 'aaaaaaaaaaaaaaaaaaaaaaaa';   // rec-1
const DY_1 = '7300000000000000001';         // rec-2
const XHS_MULTI = 'bbbbbbbbbbbbbbbbbbbbbbbb'; // rec-3a / rec-3b (후보 2개)
const XHS_OTHER = 'cccccccccccccccccccccccc'; // 타 업체 소유

let pass = 0, fail = 0;
const silent = () => {};

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `hosmkt-${tag}-`));
}

// 실제 outbox 파일을 쓰는 sink 한 벌을 만든다.
function makeRig({ base, token = 'test-token-ok', dryRun = false, dir = null }) {
  const d = dir || tmpDir('ob');
  const ob = outboxMod.open({ dir: d });
  const cfg = { dbSyncEnabled: true, ingestBaseUrl: base, ingestDryRun: dryRun };
  const sink = dbSink.createSink({
    outbox: ob, getConfig: () => cfg, getToken: () => token, log: silent, version: '2.0.0',
  });
  return { ob, sink, cfg, dir: d };
}

async function test(name, fn) {
  const m = createMockServer({});
  const base = await m.listen();
  try {
    await fn({ mock: m, base });
    pass++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ❌ ${name}\n     ${e && e.message ? e.message : e}`);
  } finally {
    await m.close();
  }
}

(async function main() {
  console.log(`\n== DB 연동 인수 테스트 (모의 서버) — collector ${require('../package.json').version} ==\n`);

  // ---------------------------------------------------------------- 1
  await test('1. 동일 이벤트 두 번 전송 — 서버에 한 번만 저장, 두 번째는 duplicate', async ({ mock, base }) => {
    const { ob, sink } = makeRig({ base });
    await sink.refreshJobs();
    const rec = sink.observe({
      runId: 'run-1', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok',
      metrics: { likes: 10, saves: 2, comments: 1 },
    });
    assert.ok(rec, '관측이 만들어져야 한다');
    await sink.flush();
    assert.strictEqual(ob.counts().sent, 1);
    assert.strictEqual(mock.state.observations.length, 1);

    // 같은 event_id로 강제 재전송(응답 유실 뒤 재시도 상황을 손으로 재현)
    const before = mock.state.observations.length;
    const r = await dbSink.request(`${base}/api/ingest/v1/observations`, {
      method: 'POST', headers: { Authorization: 'Bearer test-token-ok' },
      body: JSON.stringify({ schema_version: 1, events: [ob.get(rec.event_id).payload] }),
    });
    assert.strictEqual(r.json.receipts[0].status, 'duplicate', '두 번째는 duplicate여야 한다');
    assert.strictEqual(mock.state.observations.length, before, '추가 저장이 있으면 안 된다');
  });

  // ---------------------------------------------------------------- 2
  await test('2. 같은 event_id 다른 payload — 409 성격의 EVENT_CONFLICT, 기존값 보존', async ({ mock, base }) => {
    const { ob, sink } = makeRig({ base });
    await sink.refreshJobs();
    const rec = sink.observe({ runId: 'run-1', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 10, saves: 2, comments: 1 } });
    await sink.flush();
    const stored = mock.state.observations[0];

    const tampered = { ...ob.get(rec.event_id).payload, metrics: { likes: 999, saves: 999, comments: 999 } };
    const r = await dbSink.request(`${base}/api/ingest/v1/observations`, {
      method: 'POST', headers: { Authorization: 'Bearer test-token-ok' },
      body: JSON.stringify({ schema_version: 1, events: [tampered] }),
    });
    assert.strictEqual(r.json.receipts[0].status, 'rejected');
    assert.strictEqual(r.json.receipts[0].code, 'EVENT_CONFLICT');
    assert.strictEqual(mock.state.observations.length, 1);
    assert.strictEqual(stored.metrics.likes, 10, '기존 값이 덮어써지면 안 된다');
  });

  // ---------------------------------------------------------------- 3
  await test('3. 0·null·감소 수치 — 0은 유효, 누락은 null, 감소도 그대로 기록', async ({ mock, base }) => {
    const { sink } = makeRig({ base });
    await sink.refreshJobs();
    // 좋아요 0
    sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 0, saves: 0, comments: 0 } });
    // 일부 누락 → partial, 누락은 null (0으로 만들지 않는다)
    sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 5, saves: null, comments: 3 } });
    // 감소
    sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 2, saves: 1, comments: 0 } });
    await sink.flush();

    const obs = mock.state.observations;
    assert.strictEqual(obs.length, 3);
    assert.strictEqual(obs[0].status, 'success');
    assert.strictEqual(obs[0].metrics.likes, 0, '0은 유효한 값');
    assert.strictEqual(obs[1].status, 'partial', '일부 누락은 partial');
    assert.strictEqual(obs[1].metrics.saves, null, '누락은 null — 0으로 만들면 안 된다');
    assert.strictEqual(obs[2].metrics.likes, 2, '감소도 그대로 기록');

    // 1.2만 같은 단위 문자열이 parseInt로 1이 되지 않는지 (collector 쪽 파서)
    const C = require('../src/collector');
    assert.strictEqual(C.parseCountOrNull('1.2万'), 12000);
    assert.strictEqual(C.parseCountOrNull(''), null, '빈 값은 null');
    assert.strictEqual(C.parseCountOrNull('0'), 0);
  });

  // ---------------------------------------------------------------- 4
  await test('4. 차단·로그인필요·삭제 구분 — 실패도 관측으로 남고 수치는 만들지 않는다', async ({ mock, base }) => {
    const { sink } = makeRig({ base });
    await sink.refreshJobs();
    sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'blocked' });
    sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'login_required' });
    // 플랫폼 증거 있는 삭제 → not_found
    sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'deleted', platformEvidence: true });
    // 증거 없는 추정 삭제 → not_found로 올리지 않는다
    sink.observe({ runId: 'r', platform: 'douyin', postId: DY_1, kind: 'deleted', platformEvidence: false });
    await sink.flush();

    const st = mock.state.observations.map((x) => x.status);
    assert.deepStrictEqual(st, ['blocked', 'login_required', 'not_found', 'error']);
    for (const o of mock.state.observations) {
      assert.deepStrictEqual(o.metrics, { likes: null, saves: null, comments: null }, '실패 관측은 수치를 만들지 않는다');
    }
  });

  // ---------------------------------------------------------------- 5
  await test('5. 네트워크 단절 뒤 재시작 — 앱을 껐다 켜도 미전송 건이 남아 전송된다', async ({ mock, base }) => {
    const dir = tmpDir('restart');
    let rig = makeRig({ base, dir });
    await rig.sink.refreshJobs();
    rig.sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 7, saves: 1, comments: 0 } });

    mock.state.failOnce = 'network';
    await rig.sink.flush();
    assert.strictEqual(rig.ob.counts().sent, 0, '실패했으니 전송완료가 없어야 한다');
    assert.strictEqual(rig.ob.counts().pending, 1, 'outbox에 남아 있어야 한다');
    rig.ob.close();

    // 재시작: 같은 폴더를 다시 연다
    rig = makeRig({ base, dir });
    assert.strictEqual(rig.ob.counts().pending, 1, '재시작 후에도 미전송 건이 살아 있어야 한다');
    const ev = rig.ob.list('pending')[0];
    ev.next_attempt_at = 0;             // 백오프 대기 건너뛰기(테스트 편의)
    await rig.sink.refreshJobs();
    await rig.sink.flush();
    assert.strictEqual(rig.ob.counts().sent, 1);
    assert.strictEqual(mock.state.observations[0].metrics.likes, 7);
  });

  // ---------------------------------------------------------------- 6
  await test('6. 서버 저장 뒤 응답 유실 — 재전송해도 중복 저장되지 않는다', async ({ mock, base }) => {
    const { ob, sink } = makeRig({ base });
    await sink.refreshJobs();
    const rec = sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 3, saves: 0, comments: 0 } });
    mock.state.dropReceiptFor.add(rec.event_id);   // 저장은 하고 영수증은 안 준다

    await sink.flush();
    assert.strictEqual(ob.counts().sent, 0, '영수증이 없으니 전송완료로 지우면 안 된다');
    assert.strictEqual(ob.counts().pending, 1);
    assert.strictEqual(mock.state.observations.length, 1, '서버에는 이미 저장되어 있다');

    // 재전송 — 같은 event_id를 유지하므로 서버가 duplicate로 받는다
    mock.state.dropReceiptFor.clear();
    ob.get(rec.event_id).next_attempt_at = 0;
    await sink.flush();
    assert.strictEqual(ob.counts().sent, 1);
    assert.strictEqual(mock.state.observations.length, 1, '중복 저장이 있으면 안 된다');
    assert.strictEqual(ob.get(rec.event_id).payload.observed_at, rec.payload.observed_at, 'observed_at은 재전송에도 유지');
  });

  // ---------------------------------------------------------------- 7
  await test('7. 일부 이벤트만 실패 — 성공분만 완료 처리, 실패분은 보류', async ({ mock, base }) => {
    const { ob, sink } = makeRig({ base });
    await sink.refreshJobs();
    const a = sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 1, saves: 1, comments: 1 } });
    const b = sink.observe({ runId: 'r', platform: 'douyin', postId: DY_1, kind: 'ok', metrics: { likes: 2, saves: 0, comments: 0 } });
    mock.state.rejectEventIds.add(b.event_id);

    await sink.flush();
    assert.strictEqual(ob.get(a.event_id).state, 'sent', '성공분은 완료');
    assert.strictEqual(ob.get(b.event_id).state, 'hold', '실패분은 보류(무한 재시도 금지)');
    assert.strictEqual(ob.get(b.event_id).hold_code, 'TEST_REJECT');
    assert.strictEqual(mock.state.observations.length, 1);
  });

  // ---------------------------------------------------------------- 8
  await test('8. 만료·타 업체 토큰 — 자동 반복을 멈추고 데이터는 보존', async ({ mock, base }) => {
    // (a) 만료 토큰
    const exp = makeRig({ base, token: 'test-token-expired' });
    const jr = await exp.sink.refreshJobs();
    assert.strictEqual(jr.ok, false);
    assert.ok(exp.sink.status().halted, '401이면 halted로 멈춰야 한다');
    exp.sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 1, saves: 1, comments: 1 } });
    const f = await exp.sink.flush();
    assert.strictEqual(f.reason, 'halted', '멈춘 상태에서 자동 전송하지 않는다');
    assert.ok(exp.ob.counts().total >= 1, '데이터는 보존된다');

    // (b) 타 업체 토큰 — 남의 작업 목록이 보이면 안 되고, 남의 record_id도 못 쓴다
    const other = makeRig({ base, token: 'test-token-other' });
    await other.sink.refreshJobs();
    assert.strictEqual(other.sink.resolveRecordId('xiaohongshu', XHS_1).record_id, null, '타 업체 토큰으로 우리 대상이 보이면 안 된다');
    assert.ok(other.sink.resolveRecordId('xiaohongshu', XHS_OTHER).record_id, '자기 범위는 보인다');

    // 남의 record_id를 손으로 넣어 보내도 서버가 거절해야 한다
    const r = await dbSink.request(`${base}/api/ingest/v1/observations`, {
      method: 'POST', headers: { Authorization: 'Bearer test-token-other' },
      body: JSON.stringify({ schema_version: 1, events: [{
        event_id: require('crypto').randomUUID(), run_id: 'r', record_id: 'rec-1',
        observed_at: new Date().toISOString(), platform: 'xiaohongshu', platform_post_id: XHS_1,
        status: 'success', metrics: { likes: 1, saves: 1, comments: 1 }, source: null, collector_version: '2.0.0',
      }] }),
    });
    assert.strictEqual(r.json.receipts[0].code, 'RECORD_MAPPING_REQUIRED', '범위 밖 record_id는 서버가 막는다');
    assert.strictEqual(mock.state.observations.length, 0);
  });

  // ---------------------------------------------------------------- 9
  await test('9. 늦게 도착한 과거 관측 — 최신값을 되돌리지 않는다', async ({ mock, base }) => {
    const { ob, sink } = makeRig({ base });
    await sink.refreshJobs();
    const older = sink.observe({ runId: 'r1', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 10, saves: 0, comments: 0 } });
    // 관측 시각을 과거로 (전송이 밀려 늦게 도착한 상황)
    ob.get(older.event_id).payload.observed_at = new Date(Date.now() - 3 * 3600e3).toISOString();
    const newer = sink.observe({ runId: 'r2', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 50, saves: 0, comments: 0 } });

    // 최신 것을 먼저 보내고, 과거 것을 나중에 보낸다
    await dbSink.request(`${base}/api/ingest/v1/observations`, {
      method: 'POST', headers: { Authorization: 'Bearer test-token-ok' },
      body: JSON.stringify({ schema_version: 1, events: [ob.get(newer.event_id).payload] }),
    });
    await dbSink.request(`${base}/api/ingest/v1/observations`, {
      method: 'POST', headers: { Authorization: 'Bearer test-token-ok' },
      body: JSON.stringify({ schema_version: 1, events: [ob.get(older.event_id).payload] }),
    });
    assert.strictEqual(mock.state.observations.length, 2, '둘 다 이력으로 남는다');
    assert.strictEqual(mock.latestSuccess('rec-1').metrics.likes, 50, '집계는 observed_at 기준 최신값');
  });

  // ---------------------------------------------------------------- 10
  await test('10. 동일 URL 여러 월 — 후보가 여럿이면 임의 선택하지 않고 보류', async ({ mock, base }) => {
    const { ob, sink } = makeRig({ base });
    await sink.refreshJobs();
    const r = sink.resolveRecordId('xiaohongshu', XHS_MULTI);
    assert.strictEqual(r.record_id, null, '후보 2건이면 확정하지 않는다');
    assert.ok(/후보 2건/.test(r.reason));

    const rec = sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_MULTI, kind: 'ok', metrics: { likes: 4, saves: 0, comments: 0 } });
    assert.strictEqual(ob.get(rec.event_id).state, 'hold');
    assert.strictEqual(ob.get(rec.event_id).hold_code, 'RECORD_MAPPING_REQUIRED');
    await sink.flush();
    assert.strictEqual(mock.state.observations.length, 0, '보류 건은 서버로 나가지 않는다');

    // 매칭이 여전히 불명확하면 '보류 재시도'를 눌러도 보류에 남는다(서버에 헛되이 보내지 않음)
    let rr = await sink.releaseHolds(null);
    assert.strictEqual(rr.released, 0);
    assert.strictEqual(rr.stillUnmapped, 1);
    assert.strictEqual(ob.get(rec.event_id).state, 'hold');

    // 서버 매칭이 확정되면 '보류 재시도'가 작업 목록을 다시 받아 record_id를 채우고 전송한다
    mock.state.jobs = mock.state.jobs.filter((j) => j.record_id !== 'rec-3b');
    rr = await sink.releaseHolds(null);
    assert.strictEqual(rr.released, 1);
    assert.strictEqual(ob.get(rec.event_id).payload.record_id, 'rec-3a', '보류 해제 시 record_id가 채워져야 한다');
    await sink.flush();
    assert.strictEqual(mock.state.observations.length, 1);
    assert.strictEqual(mock.state.observations[0].record_id, 'rec-3a');
  });

  // ---------------------------------------------------------------- 11
  await test('11. 시트 원본 ID와 사본 ID 불일치 — source는 진단용일 뿐 신원 근거가 아니다', async ({ mock, base }) => {
    const { sink } = makeRig({ base });
    await sink.refreshJobs();
    // 사본 시트(다른 spreadsheet_id, 다른 행 번호)에서 온 관측
    sink.observe({
      runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok',
      metrics: { likes: 9, saves: 1, comments: 1 },
      source: { spreadsheet_id: 'COPY_SHEET_ID_XXXX', sheet_id: 999, row: 41 },
    });
    await sink.flush();
    const o = mock.state.observations[0];
    assert.strictEqual(o.record_id, 'rec-1', 'record_id는 게시물 ID 매칭으로 정해진다');
    assert.strictEqual(o.source.spreadsheet_id, 'COPY_SHEET_ID_XXXX', 'source는 그대로 진단용으로 보존');
    assert.notStrictEqual(o.record_id, o.source.sheet_id, 'sheet_id+row로 DB 행을 정하지 않는다');

    // 같은 게시물을 원본 시트에서 다시 봐도 같은 record_id로 간다
    sink.observe({
      runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok',
      metrics: { likes: 9, saves: 1, comments: 1 },
      source: { spreadsheet_id: 'ORIGINAL_SHEET_ID', sheet_id: 12, row: 7 },
    });
    await sink.flush();
    assert.strictEqual(mock.state.observations[1].record_id, 'rec-1');
  });

  // ---------------------------------------------------------------- 12
  await test('12. 서버 전송 실패 시 기존 수집 결과 보존 — 시트 쓰기 경로와 완전 분리', async ({ mock, base }) => {
    // (a) 서버가 계속 죽어 있어도 관측은 로컬에 남는다
    const { ob, sink } = makeRig({ base: 'https://127.0.0.1:1/never' });
    sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 11, saves: 2, comments: 3 } });
    await sink.flush();
    assert.strictEqual(ob.counts().total, 1);
    assert.strictEqual(ob.counts().sent, 0);
    const file = fs.readFileSync(ob.file, 'utf8');
    assert.ok(file.includes('"likes":11'), '디스크에 실제로 남아 있어야 한다');

    // (b) observe가 어떤 입력에도 throw하지 않는다 — 수집 루프를 멈추면 안 된다
    for (const bad of [null, {}, { platform: 'xiaohongshu' }, { postId: 'x' }, { platform: 'x', postId: 'y', kind: 'ok', metrics: { likes: 'NaN' } }]) {
      assert.doesNotThrow(() => sink.observe(bad));
    }

    // (c) DB 연동이 꺼져 있으면 아무 일도 일어나지 않는다(기존 동작 그대로)
    const offDir = tmpDir('off');
    const offOb = outboxMod.open({ dir: offDir });
    const offSink = dbSink.createSink({
      outbox: offOb, getConfig: () => ({ dbSyncEnabled: false }), getToken: () => null, log: silent, version: '2.0.0',
    });
    offSink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 1, saves: 1, comments: 1 } });
    assert.strictEqual(offOb.counts().total, 0, '꺼져 있으면 outbox에도 쌓이지 않는다');

    // (d) 모의 전송 모드는 실제로 보내지 않는다
    const dry = makeRig({ base, dryRun: true });
    await dry.sink.refreshJobs();
    dry.sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 1, saves: 1, comments: 1 } });
    await dry.sink.flush();
    assert.strictEqual(mock.state.observations.length, 0, '모의 전송은 서버에 닿지 않는다');
    assert.strictEqual(dry.ob.counts().pending, 1, '데이터는 보존된다');
  });

  // ---------------------------------------------------------------- 부가
  await test('부가 A. 429 Retry-After 존중 — 대기 시간을 지키고 데이터는 보존', async ({ mock, base }) => {
    const { ob, sink } = makeRig({ base });
    await sink.refreshJobs();
    sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 1, saves: 1, comments: 1 } });
    mock.state.throttleUntil = Date.now() + 60_000;
    mock.state.retryAfter = 5;
    await sink.flush();
    assert.strictEqual(ob.counts().pending, 1);
    const rec = ob.list('pending')[0];
    assert.ok(rec.next_attempt_at > Date.now() + 3000, 'Retry-After만큼 미뤄야 한다');
    assert.strictEqual(mock.state.observations.length, 0);
  });

  await test('부가 B. 5xx는 지수 백오프로 재시도, 400대 영구 오류는 보류', async ({ mock, base }) => {
    const { ob, sink } = makeRig({ base });
    await sink.refreshJobs();
    sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 1, saves: 1, comments: 1 } });
    mock.state.failOnce = 503;
    await sink.flush();
    assert.strictEqual(ob.counts().pending, 1, '5xx는 재시도 대상');
    const rec = ob.list('pending')[0];
    assert.ok(rec.next_attempt_at > Date.now(), '백오프가 걸려야 한다');
    assert.ok(dbSink.backoffMs(20) <= 30 * 60000 * 1.2, '백오프 상한 30분');
  });

  await test('부가 C. 배치 상한 — 100건·512KiB를 넘기지 않는다', async ({ mock, base }) => {
    const { ob, sink } = makeRig({ base });
    await sink.refreshJobs();
    for (let i = 0; i < 250; i++) {
      sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: i, saves: 0, comments: 0 } });
    }
    const batch = ob.takeBatch(dbSink.MAX_EVENTS_PER_BATCH, dbSink.MAX_BATCH_BYTES);
    assert.ok(batch.length <= 100, `한 배치 ${batch.length}건 — 100 이하여야 한다`);
    const bytes = Buffer.byteLength(JSON.stringify({ schema_version: 1, events: batch.map((r) => r.payload) }));
    assert.ok(bytes <= 512 * 1024, '512KiB 이하');
    await sink.flush({ maxBatches: 10 });
    assert.strictEqual(ob.counts().sent, 250, '여러 배치로 나눠 전부 전송된다');
  });

  await test('부가 D. 토큰 원문이 로그·상태에 새지 않는다', async ({ base }) => {
    const lines = [];
    const d = tmpDir('leak');
    const ob = outboxMod.open({ dir: d });
    const sink = dbSink.createSink({
      outbox: ob, getConfig: () => ({ dbSyncEnabled: true, ingestBaseUrl: base }),
      getToken: () => 'test-token-ok', log: (m) => lines.push(String(m)), version: '2.0.0',
    });
    await sink.refreshJobs();
    sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: 1, saves: 1, comments: 1 } });
    await sink.flush();
    const all = lines.join('\n') + JSON.stringify(sink.status()) + fs.readFileSync(ob.file, 'utf8');
    assert.ok(!all.includes('test-token-ok'), '토큰 원문이 어디에도 남으면 안 된다');
    assert.strictEqual(dbSink.redact('Authorization: Bearer abc.def-123'), 'Authorization: Bearer ***');
  });

  await test('부가 E. 4xx가 배치 전체에 떨어지면 1건씩 격리해 문제 건만 보류', async ({ mock, base }) => {
    const { ob, sink } = makeRig({ base });
    await sink.refreshJobs();
    const good = [];
    for (let i = 0; i < 5; i++) good.push(sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: i, saves: 0, comments: 0 } }));
    // 배치 안의 1건만 스키마가 깨진 상황 → 서버가 배치 전체에 400을 준다고 가정
    ob.get(good[2].event_id).payload.status = 'weird';
    // 모의 서버는 이벤트별 영수증을 주므로, 배치 단위 400을 흉내내기 위해 schema_version 검사를 깨뜨린다
    const origListen = mock.server.listeners('request')[0];
    let firstBatch = true;
    mock.server.removeAllListeners('request');
    mock.server.on('request', (req, res) => {
      if (req.method === 'POST' && firstBatch) {
        firstBatch = false;
        req.on('data', () => {}); req.on('end', () => { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"code":"BAD_EVENT"}'); });
        return;
      }
      origListen(req, res);
    });
    await sink.flush({ maxBatches: 10 });    // 400 → 격리 모드 → 같은 flush 안에서 1건씩 재전송
    assert.strictEqual(ob.counts().sent, 4, '문제 없는 4건은 전송돼야 한다(배치 전체 보류 금지)');
    assert.strictEqual(ob.counts().hold, 1);
    assert.strictEqual(ob.get(good[2].event_id).state, 'hold');
  });

  await test('부가 F. 413은 배치를 줄여 재전송(보류 아님)', async ({ mock, base }) => {
    const { ob, sink } = makeRig({ base });
    await sink.refreshJobs();
    for (let i = 0; i < 8; i++) sink.observe({ runId: 'r', platform: 'xiaohongshu', postId: XHS_1, kind: 'ok', metrics: { likes: i, saves: 0, comments: 0 } });
    const orig = mock.server.listeners('request')[0];
    mock.server.removeAllListeners('request');
    mock.server.on('request', (req, res) => {
      // 5건 이상 묶이면 413 — 서버 한도가 작은 상황
      if (req.method === 'POST') {
        let raw = ''; req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const n = (JSON.parse(raw).events || []).length;
          if (n > 4) { res.writeHead(413, { 'content-type': 'application/json' }); return res.end('{"code":"PAYLOAD_TOO_LARGE"}'); }
          const fake = Object.assign(Object.create(Object.getPrototypeOf(req)), req, { url: req.url, method: req.method, headers: req.headers });
          // 원 핸들러에 본문을 다시 흘려주기 위해 간단히 재생
          const { PassThrough } = require('stream');
          const pt = new PassThrough(); pt.headers = req.headers; pt.method = req.method; pt.url = req.url; pt.socket = req.socket;
          orig(pt, res); pt.end(raw);
        });
        return;
      }
      orig(req, res);
    });
    await sink.flush({ maxBatches: 10 });
    assert.strictEqual(ob.counts().hold, 0, '413은 보류가 아니라 축소 재전송');
    assert.strictEqual(ob.counts().sent, 8);
  });

  await test('부가 G. 크래시로 잘린 마지막 줄 뒤의 첫 이벤트도 살아남는다', async () => {
    const d = tmpDir('crash');
    let ob = outboxMod.open({ dir: d });
    ob.add({ a: 1 }); ob.close();
    fs.appendFileSync(path.join(d, 'events.jsonl'), '{"t":"add","rec":{"event_id":"cut-off');   // 개행 없이 끊김
    ob = outboxMod.open({ dir: d });
    const r2 = ob.add({ a: 2 }); ob.close();
    ob = outboxMod.open({ dir: d });
    assert.strictEqual(ob.counts().total, 2);
    assert.ok(ob.get(r2.event_id), '재시작 뒤에도 두 번째 이벤트가 있어야 한다');
  });

  await test('부가 H. 수치는 정수만 — 소수는 잘라 쓰지 않고 거부', async () => {
    assert.strictEqual(dbSink.safeMetric(1.9), null);
    assert.strictEqual(dbSink.safeMetric('1.2'), null);
    assert.strictEqual(dbSink.safeMetric(0), 0);
    assert.strictEqual(dbSink.safeMetric('12000'), 12000);
    assert.strictEqual(dbSink.safeMetric(-1), null);
  });

  await test('부가 I. 수신 주소는 확정 도메인만(로컬 http 예외) — 토큰이 엉뚱한 호스트로 나가지 않는다', async () => {
    assert.strictEqual(dbSink.validateBaseUrl('https://labl-marketing-ingest.tspjs21.workers.dev/').ok, true, '확정 도메인');
    assert.strictEqual(dbSink.validateBaseUrl('https://ingest.example.com/').ok, false, '허용 목록 밖 https도 거부(2026-09-10 서버 요청)');
    assert.strictEqual(dbSink.validateBaseUrl('https://labl-marketing-ingest.tspjs21.workers.dev.evil.com/').ok, false, '접미사 위장 거부');
    assert.strictEqual(dbSink.validateBaseUrl('http://127.0.0.1:4321').ok, true);
    assert.strictEqual(dbSink.validateBaseUrl('http://localhost:4321').ok, true);
    assert.strictEqual(dbSink.validateBaseUrl('http://ingest.example.com').ok, false);
    assert.strictEqual(dbSink.validateBaseUrl('http://169.254.169.254/').ok, false);
    assert.strictEqual(dbSink.validateBaseUrl('https://user:pw@host/').ok, false);
    assert.strictEqual(dbSink.validateBaseUrl('https://host/?x=1').ok, false);
    // 거부된 주소로는 어떤 요청도 나가지 않는다
    const d = tmpDir('ssrf');
    const ob = outboxMod.open({ dir: d });
    let hit = 0;
    const srv = require('http').createServer((_q, r) => { hit++; r.end('{}'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const bad = `http://127.0.0.1.nip.io:${srv.address().port}`;   // 루프백처럼 보이지만 호스트명이 다름
    const sink = dbSink.createSink({ outbox: ob, getConfig: () => ({ dbSyncEnabled: true, ingestBaseUrl: bad }), getToken: () => 'test-token-ok', log: silent, version: '2.0.0' });
    await sink.refreshJobs(); await sink.flush();
    srv.close();
    assert.strictEqual(hit, 0, '거부된 주소로 요청이 나가면 안 된다');
  });

  await test('부가 J. 작업 목록 페이지 상한 초과 — 불완전 목록으로 매칭하지 않는다', async ({ base }) => {
    // 서버 5건을 1건씩 페이지네이션, 클라이언트 상한 2페이지 → 3건 남음
    const d = tmpDir('pages');
    const ob = outboxMod.open({ dir: d });
    const m2 = createMockServer({ jobsPageSize: 1 });
    const base2 = await m2.listen();
    try {
      const sink = dbSink.createSink({
        outbox: ob, getConfig: () => ({ dbSyncEnabled: true, ingestBaseUrl: base2 }),
        getToken: () => 'test-token-ok', log: silent, version: '2.0.0', jobsPageLimit: 2,
      });
      const r = await sink.refreshJobs();
      assert.strictEqual(r.ok, false, '상한을 넘기면 성공으로 끝내지 않는다');
      assert.strictEqual(r.incomplete, true);
      assert.strictEqual(sink.status().jobs, 0, '불완전 목록을 매칭에 쓰지 않는다');
      // 상한을 넉넉히 주면 정상
      const sink2 = dbSink.createSink({
        outbox: ob, getConfig: () => ({ dbSyncEnabled: true, ingestBaseUrl: base2 }),
        getToken: () => 'test-token-ok', log: silent, version: '2.0.0', jobsPageLimit: 50,
      });
      assert.strictEqual((await sink2.refreshJobs()).ok, true);
    } finally { await m2.close(); }
  });

  console.log(`\n== 결과: 통과 ${pass} · 실패 ${fail} ==\n`);
  process.exit(fail ? 1 : 0);
})();

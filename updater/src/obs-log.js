'use strict';

// 2.0.9: 분석용 관측 기록.
// 게시물 한 건을 볼 때마다 한 줄(JSON)을 월별 파일 observations-YYYY-MM.jsonl 에 덧붙인다.
//  - 서버 연동(DB 연동) 설정과 무관하게 항상 남긴다. 네트워크를 쓰지 않는다.
//  - 덧붙이기만 한다(읽거나 고쳐 쓰지 않음). 파일을 메모리에 올리지 않는다.
//  - 절대 throw하지 않는다 — 기록 실패가 수집을 멈추면 안 된다.
// 한 줄의 모양(평평하게, 엑셀·스크립트로 바로 읽히게):
//  { at, date, run_id, month_tab, hospital, tab, row, platform, post_id, kind,
//    likes, saves, comments, detail, spreadsheet_id, sheet_gid, v }
//  kind: ok(수치 읽음) · deleted · unverified(확인불가) · link_error · login_required · blocked

const fs = require('fs');
const path = require('path');

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

// 수치: 0 이상의 정수만 숫자로 남긴다. 빈칸·공백·불리언은 0으로 바꾸지 않고 null.
function metric(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim());
  return null;
}

function toRecord(o, now, version) {
  const kst = new Date(now.getTime() + KST_OFFSET_MS).toISOString();
  const m = (o && o.metrics) || {};
  const src = (o && o.source) || {};
  const isOk = o.kind === 'ok';
  return {
    at: now.toISOString(),            // 관측 시각(UTC)
    date: kst.slice(0, 10),           // 관측 날짜(한국 시간)
    run_id: o.runId || null,
    month_tab: o.monthTab || null,    // 마스터 시트의 월 탭(예: 26년 11월)
    hospital: o.hospital || null,
    tab: o.sheetTitle || null,        // 병원 시트의 탭(예: 3.도우인계정)
    row: src.row != null ? src.row : null,
    platform: o.platform || null,     // xiaohongshu | douyin
    post_id: o.postId != null ? String(o.postId) : null,
    kind: o.kind || null,
    likes: isOk ? metric(m.likes) : null,
    saves: isOk ? metric(m.saves) : null,
    comments: isOk ? metric(m.comments) : null,
    detail: o.detail || null,
    spreadsheet_id: src.spreadsheet_id || null,
    sheet_gid: src.sheet_id != null ? src.sheet_id : null,
    v: version || null,
  };
}

function fileFor(dir, rec) {
  return path.join(dir, `observations-${rec.date.slice(0, 7)}.jsonl`);
}

function open({ dir, version = null, now = () => new Date() } = {}) {
  if (!dir) throw new Error('obs-log: dir 필요');
  let ready = false;
  function observe(o) {
    try {
      if (!o || !o.platform || !o.kind) return null;
      if (!ready) { fs.mkdirSync(dir, { recursive: true }); ready = true; }
      const rec = toRecord(o, now(), version);
      fs.appendFileSync(fileFor(dir, rec), JSON.stringify(rec) + '\n', 'utf8');
      return rec;
    } catch (e) {
      return null;
    }
  }
  return { observe, dir };
}

module.exports = { open, toRecord, metric };

// ---------- 셀프테스트 ----------
if (require.main === module) {
  const assert = require('assert');
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'obslog-'));
  try {
    // 수치 정규화: 0과 빈값을 구분한다
    assert.strictEqual(metric(0), 0);
    assert.strictEqual(metric(12.9), 12);
    assert.strictEqual(metric('34'), 34);
    assert.strictEqual(metric(' '), null);
    assert.strictEqual(metric(''), null);
    assert.strictEqual(metric(false), null);
    assert.strictEqual(metric(true), null);
    assert.strictEqual(metric(-1), null);
    assert.strictEqual(metric(null), null);

    // 한국 시간 기준 월 파일: UTC 10/31 16:00 = KST 11/1 01:00 → 11월 파일
    let t = new Date('2026-10-31T16:00:00.000Z');
    const log = open({ dir: tmp, version: '2.0.9', now: () => t });
    const a = log.observe({
      runId: 'r1', platform: 'douyin', postId: '7707219773856443471', kind: 'ok',
      metrics: { likes: 2, saves: 0, comments: null }, hospital: '더나', monthTab: '26년 11월',
      sheetTitle: '3.도우인계정', source: { spreadsheet_id: 'S', sheet_id: 5, row: 26 },
    });
    assert.deepStrictEqual([a.date, a.likes, a.saves, a.comments, a.hospital, a.row, a.v], ['2026-11-01', 2, 0, null, '더나', 26, '2.0.9']);
    assert.ok(fs.existsSync(path.join(tmp, 'observations-2026-11.jsonl')));

    // 실패 관측은 수치를 만들지 않는다. 게시물 ID가 없어도(링크 오류) 남긴다.
    t = new Date('2026-11-17T04:00:00.000Z');
    const b = log.observe({ runId: 'r1', platform: 'xiaohongshu', postId: null, kind: 'link_error', metrics: { likes: 9 }, detail: '프로필 링크', hospital: 'A', sheetTitle: '6.기자단', source: { row: 3 } });
    assert.deepStrictEqual([b.kind, b.likes, b.post_id, b.detail], ['link_error', null, null, '프로필 링크']);

    // 덧붙이기: 같은 달 파일에 두 줄, 각 줄이 그대로 JSON
    const lines = fs.readFileSync(path.join(tmp, 'observations-2026-11.jsonl'), 'utf8').trim().split('\n');
    assert.strictEqual(lines.length, 2);
    assert.strictEqual(JSON.parse(lines[1]).hospital, 'A');

    // 잘못된 입력·쓸 수 없는 경로에서도 throw하지 않는다
    assert.strictEqual(log.observe(null), null);
    assert.strictEqual(log.observe({ platform: 'douyin' }), null);
    const blocked = path.join(tmp, 'file-not-dir');
    fs.writeFileSync(blocked, 'x');
    assert.strictEqual(open({ dir: path.join(blocked, 'sub') }).observe({ platform: 'douyin', kind: 'ok' }), null);
    assert.throws(() => open({}));
    console.log('obs-log.js 셀프테스트 통과');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

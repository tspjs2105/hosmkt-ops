'use strict';

// 2.0.0: 영구 outbox — 수집 관측(observation) 이벤트를 서버로 보내기 전에 반드시 먼저 기록하는 저장소.
//
// 설계 원칙 (인수인계 문서 요구사항)
//  · "미전송 이벤트는 삭제되지 않는 별도 outbox가 필요하다" — run.log(꼬리 잘림)와 분리된 자체 파일.
//  · 서버 전송 실패가 수집 결과를 잃게 하면 안 된다 → 이벤트는 전송 시도 '전에' 디스크에 append+fsync.
//  · event_id는 관측 최초 생성 시 한 번만 발급하고 재전송에도 유지 → 서버 멱등성의 근거.
//  · 200 응답만으로 전부 지우지 않는다 → 영수증에 나온 event_id만 개별로 sent 처리.
//
// SQLite 대신 append-only JSONL을 쓰는 이유: 이 앱은 포터블 빌드에서 node_modules를 재설치하지 않고
// 기존 app.asar의 의존성을 그대로 재사용한다(빌드 절차상 네이티브 모듈 추가 불가). JSONL + fsync로
// 원자적 append·재시작 복원·무손실을 만족하고, 필요해지면 같은 API로 SQLite 구현체를 갈아끼우면 된다.
//
// 파일 구조
//   <dir>/events.jsonl          현재 활성 로그(add/state 이벤트 append)
//   <dir>/archive/sent-YYYYMM.jsonl  컴팩션 때 옮겨진 오래된 성공분(삭제 아님, 이동)

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COMPACT_AT_LINES = 20000;      // 이 줄 수를 넘으면 컴팩션
const SENT_RETENTION_MS = 7 * 86400000; // 활성 파일에 남겨 두는 성공분 보관 기간(그 뒤엔 archive로 이동)

// 상태: pending(전송 대기) | sent(서버 영수증 확인) | hold(영구 오류·매칭 필요 — 사람이 봐야 함)
const STATES = ['pending', 'sent', 'hold'];

function nowIso() { return new Date().toISOString(); }

// payload 해시 — 같은 event_id로 다른 내용을 보내지 않는지 자체 점검용(서버의 409 판정과 같은 기준).
function payloadHash(payload) {
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

// 키 순서에 무관한 직렬화(해시 안정성).
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

function open(opts) {
  const dir = opts && opts.dir;
  if (!dir) throw new Error('outbox: dir 필요');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'events.jsonl');

  const records = new Map(); // event_id → record
  let lines = 0;

  // ---------- 복원 ----------
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      lines++;
      let e;
      try { e = JSON.parse(line); } catch (err) { continue; } // 크래시로 잘린 마지막 줄 등은 무시
      if (e.t === 'add' && e.rec && e.rec.event_id) {
        records.set(e.rec.event_id, e.rec);
      } else if (e.t === 'state' && records.has(e.event_id)) {
        Object.assign(records.get(e.event_id), e.patch || {});
      }
    }
  }

  // 크래시로 마지막 줄이 잘려 개행 없이 끝났으면 개행을 보충한다.
  // 안 그러면 다음 add가 잘린 줄 뒤에 이어 붙어 그 이벤트까지 잃는다.
  try {
    const st = fs.statSync(file);
    if (st.size > 0) {
      const tail = Buffer.alloc(1);
      const rfd = fs.openSync(file, 'r');
      try { fs.readSync(rfd, tail, 0, 1, st.size - 1); } finally { fs.closeSync(rfd); }
      if (tail[0] !== 0x0a) fs.appendFileSync(file, '\n');
    }
  } catch (e) { /* 파일이 없으면 그만 */ }

  // append 전용 fd — 매 append마다 fsync해서 전원이 꺼져도 이벤트가 남게 한다.
  let fd = fs.openSync(file, 'a');

  function appendLine(obj) {
    const buf = Buffer.from(JSON.stringify(obj) + '\n', 'utf8');
    fs.writeSync(fd, buf, 0, buf.length, null);
    try { fs.fsyncSync(fd); } catch (e) { /* 일부 파일시스템은 미지원 — append 자체는 성공 */ }
    lines++;
  }

  // ---------- 쓰기 API ----------

  // 관측 1건 저장. payload는 서버로 보낼 이벤트 본문(event_id 제외).
  // 반환: 저장된 record. event_id는 여기서 한 번만 발급된다.
  function add(payload, meta) {
    const event_id = crypto.randomUUID();
    const rec = {
      event_id,
      state: 'pending',
      created_at: nowIso(),
      attempts: 0,
      next_attempt_at: 0,     // ms epoch. 백오프 대기 중이면 미래 시각
      payload: { event_id, ...payload },
      payload_hash: payloadHash({ event_id, ...payload }),
      observation_id: null,
      last_error: null,
      hold_reason: null,
      meta: meta || null,     // 로컬 진단용(서버로 보내지 않음)
    };
    records.set(event_id, rec);
    appendLine({ t: 'add', rec });
    maybeCompact();
    return rec;
  }

  function patch(event_id, p) {
    const rec = records.get(event_id);
    if (!rec) return null;
    Object.assign(rec, p);
    appendLine({ t: 'state', event_id, patch: p });
    return rec;
  }

  function markSent(event_id, observation_id, receiptStatus) {
    return patch(event_id, {
      state: 'sent',
      observation_id: observation_id || null,
      receipt_status: receiptStatus || 'accepted',
      sent_at: nowIso(),
      last_error: null,
    });
  }

  // 영구 오류(409 충돌·422 매칭필요·400/413 등) — 무한 재시도하지 않고 사람이 보도록 보류.
  function markHold(event_id, reason, code) {
    return patch(event_id, {
      state: 'hold',
      hold_reason: String(reason || '').slice(0, 300),
      hold_code: code || null,
      held_at: nowIso(),
    });
  }

  // 일시 오류(네트워크·5xx·429) — 시도 횟수와 다음 시도 시각만 갱신하고 pending 유지.
  function markRetry(event_id, error, nextAttemptAt) {
    const rec = records.get(event_id);
    if (!rec) return null;
    return patch(event_id, {
      attempts: (rec.attempts || 0) + 1,
      next_attempt_at: nextAttemptAt || 0,
      last_error: String(error || '').slice(0, 300),
    });
  }

  // 보류분을 다시 대기열로(사용자가 매칭/토큰 문제를 고친 뒤 호출).
  // 보류(미전송) 이벤트의 record_id를 채운다. 서버에 간 적 없는 이벤트만 허용 —
  // 이미 전송된 payload를 바꾸면 같은 event_id에 다른 내용이 되어 409가 난다.
  function setRecordId(event_id, record_id) {
    const rec = records.get(event_id);
    if (!rec || rec.state === 'sent') return false;
    if (rec.payload.record_id === record_id) return true;
    const payload = { ...rec.payload, record_id };
    patch(event_id, { payload, payload_hash: payloadHash(payload) });
    return true;
  }

  function releaseEvent(event_id) {
    const rec = records.get(event_id);
    if (!rec || rec.state !== 'hold') return false;
    patch(event_id, { state: 'pending', next_attempt_at: 0, hold_reason: null, hold_code: null });
    return true;
  }

  function releaseHold(codes) {
    let n = 0;
    for (const rec of records.values()) {
      if (rec.state !== 'hold') continue;
      if (Array.isArray(codes) && codes.length && !codes.includes(rec.hold_code)) continue;
      patch(rec.event_id, { state: 'pending', next_attempt_at: 0, hold_reason: null, hold_code: null });
      n++;
    }
    return n;
  }

  // ---------- 읽기 API ----------

  // 보낼 배치 하나. limit(건수)·maxBytes(직렬화 크기) 둘 다 지킨다.
  function takeBatch(limit, maxBytes, now) {
    const t = now || Date.now();
    const out = [];
    let bytes = 64; // {"schema_version":1,"events":[...]} 포장 여유
    for (const rec of records.values()) {
      if (rec.state !== 'pending') continue;
      if ((rec.next_attempt_at || 0) > t) continue; // 백오프 대기 중
      const size = Buffer.byteLength(JSON.stringify(rec.payload), 'utf8') + 1;
      if (out.length >= limit) break;
      if (out.length && bytes + size > maxBytes) break;
      out.push(rec);
      bytes += size;
    }
    return out;
  }

  function counts(now) {
    const t = now || Date.now();
    const c = { pending: 0, sent: 0, hold: 0, waiting: 0, total: records.size };
    for (const rec of records.values()) {
      if (STATES.includes(rec.state)) c[rec.state]++;
      if (rec.state === 'pending' && (rec.next_attempt_at || 0) > t) c.waiting++;
    }
    return c;
  }

  function get(event_id) { return records.get(event_id) || null; }

  function list(state) {
    const out = [];
    for (const rec of records.values()) if (!state || rec.state === state) out.push(rec);
    return out;
  }

  // ---------- 컴팩션 ----------
  // 활성 파일이 커지면 현재 스냅샷만 다시 쓴다. 오래된 sent는 archive로 '이동'(삭제 아님).
  // pending·hold는 나이와 무관하게 항상 유지한다.
  // 컴팩션은 "다시 쓰면 실제로 줄어들 때"만 한다. pending·hold만 2만 건이 넘는 상황에서
  // add마다 전체 파일을 다시 쓰면 수집 루프가 멈춘다(검토 지적). 줄어들 게 없으면
  // 임계치를 현재 크기 기준으로 올려 다음 판단을 미룬다.
  let compactAt = COMPACT_AT_LINES;
  function maybeCompact(force) {
    if (!force && lines < compactAt) return false;
    if (!force) {
      // 상태 패치 줄(중복)이나 오래된 sent가 없으면 다시 써도 이득이 없다.
      const dupLines = lines - records.size;
      const cutoffPeek = Date.now() - SENT_RETENTION_MS;
      let oldSent = 0;
      for (const rec of records.values()) {
        if (rec.state !== 'sent') continue;
        const at = Date.parse(rec.sent_at || rec.created_at || '') || 0;
        if (at && at < cutoffPeek) oldSent++;
      }
      if (dupLines + oldSent < Math.max(1000, Math.floor(lines * 0.2))) {
        compactAt = lines + COMPACT_AT_LINES; // 다음엔 2만 줄 더 쌓인 뒤에 다시 본다
        return false;
      }
    }
    const cutoff = Date.now() - SENT_RETENTION_MS;
    const keep = [];
    const archive = [];
    for (const rec of records.values()) {
      if (rec.state === 'sent') {
        const at = Date.parse(rec.sent_at || rec.created_at || '') || 0;
        if (at && at < cutoff) { archive.push(rec); continue; }
      }
      keep.push(rec);
    }
    if (archive.length) {
      const adir = path.join(dir, 'archive');
      fs.mkdirSync(adir, { recursive: true });
      const stamp = new Date().toISOString().slice(0, 7).replace('-', '');
      const afile = path.join(adir, `sent-${stamp}.jsonl`);
      fs.appendFileSync(afile, archive.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
      for (const r of archive) records.delete(r.event_id);
    }
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, keep.map((r) => JSON.stringify({ t: 'add', rec: r })).join('\n') + (keep.length ? '\n' : ''), 'utf8');
    try { fs.closeSync(fd); } catch (e) { /* 무시 */ }
    fs.renameSync(tmp, file);
    fd = fs.openSync(file, 'a');
    lines = keep.length;
    compactAt = Math.max(COMPACT_AT_LINES, lines + COMPACT_AT_LINES);
    return true;
  }

  function close() {
    try { fs.closeSync(fd); } catch (e) { /* 무시 */ }
  }

  return { add, markSent, markHold, markRetry, releaseHold, releaseEvent, setRecordId, takeBatch, counts, get, list, compact: () => maybeCompact(true), close, dir, file };
}

module.exports = { open, payloadHash, stableStringify };

// ---------- 셀프테스트 ----------
if (require.main === module) {
  const assert = require('assert');
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-'));

  const ob = open({ dir: tmp });
  const a = ob.add({ run_id: 'r1', record_id: 'rec-1', status: 'success', metrics: { likes: 1, saves: 0, comments: null } });
  const b = ob.add({ run_id: 'r1', record_id: 'rec-2', status: 'blocked' });
  assert.ok(a.event_id && a.event_id !== b.event_id, 'event_id는 건마다 새로 발급');
  assert.strictEqual(a.payload.event_id, a.event_id, 'payload에 event_id 포함');
  assert.strictEqual(ob.counts().pending, 2);

  // 배치: 건수 제한
  assert.strictEqual(ob.takeBatch(1, 1e6).length, 1, '건수 제한 준수');
  // 배치: 크기 제한(최소 1건은 항상 나간다 — 무한 정체 방지)
  assert.strictEqual(ob.takeBatch(100, 10).length, 1, '크기 제한이어도 1건은 포함');

  ob.markSent(a.event_id, 'obs-1');
  assert.strictEqual(ob.counts().pending, 1);
  assert.strictEqual(ob.counts().sent, 1);

  // 백오프 중인 건은 배치에서 빠진다
  ob.markRetry(b.event_id, 'ECONNRESET', Date.now() + 60000);
  assert.strictEqual(ob.takeBatch(100, 1e6).length, 0, '백오프 대기 중이면 제외');
  assert.strictEqual(ob.counts().waiting, 1);
  assert.strictEqual(ob.get(b.event_id).attempts, 1);

  // 재시작 복원: 같은 디렉터리를 다시 열어도 상태가 유지된다
  ob.close();
  const ob2 = open({ dir: tmp });
  assert.strictEqual(ob2.counts().total, 2, '재시작 후 전체 건수 유지');
  assert.strictEqual(ob2.get(a.event_id).state, 'sent', '재시작 후 sent 유지');
  assert.strictEqual(ob2.get(b.event_id).attempts, 1, '재시작 후 시도 횟수 유지');
  assert.strictEqual(ob2.get(a.event_id).event_id, a.event_id, '재시작 후 event_id 동일(재전송 멱등)');

  // hold / release
  ob2.markHold(b.event_id, '매칭 필요', 'RECORD_MAPPING_REQUIRED');
  assert.strictEqual(ob2.counts().hold, 1);
  assert.strictEqual(ob2.takeBatch(100, 1e6, Date.now() + 1e6).length, 0, 'hold는 전송 대상 아님');
  assert.strictEqual(ob2.releaseHold(['RECORD_MAPPING_REQUIRED']), 1);
  assert.strictEqual(ob2.counts().pending, 1);

  // 컴팩션: pending·hold는 남고, 오래된 sent만 archive로 이동
  ob2.markSent(b.event_id, 'obs-2');
  const old = ob2.get(a.event_id);
  old.sent_at = new Date(Date.now() - 30 * 86400000).toISOString();
  ob2.compact();
  assert.strictEqual(ob2.get(a.event_id), null, '오래된 sent는 활성 파일에서 이동');
  assert.ok(fs.existsSync(path.join(tmp, 'archive')), 'archive 디렉터리에 보존(삭제 아님)');
  ob2.close();

  // 해시 안정성: 키 순서가 달라도 같은 해시
  assert.strictEqual(payloadHash({ a: 1, b: 2 }), payloadHash({ b: 2, a: 1 }), '키 순서 무관 해시');
  assert.notStrictEqual(payloadHash({ a: 1 }), payloadHash({ a: 2 }), '값이 다르면 해시 다름');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('outbox.js 셀프테스트 통과');
}

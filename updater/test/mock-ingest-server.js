'use strict';
/**
 * 수신 API v1 모의 서버 — 테스트 전용. 운영 서버가 아니다.
 *
 * 인수인계 문서의 계약 v1을 그대로 구현해 크롤러 쪽 동작을 검증한다:
 *  - GET  /api/ingest/v1/jobs?cursor=      토큰 범위 내 작업 목록(페이지네이션)
 *  - POST /api/ingest/v1/observations      이벤트별 영수증 반환
 *
 * 서버 담당자가 실제 API를 낼 때 이 파일의 규칙(멱등성·409·422·429·부분 실패)을
 * 그대로 만족하면 크롤러는 코드 변경 없이 붙는다.
 *
 * 실행: node test/mock-ingest-server.js [port]
 */

const http = require('http');
const crypto = require('crypto');
const { stableStringify } = require('../src/outbox');

// 토큰 → 허용 범위. 서버가 강제하며 클라이언트가 넓힐 수 없다.
const TOKENS = {
  'test-token-ok': { client: 'labl', scope: ['h1', 'h2'], expired: false },
  'test-token-expired': { client: 'labl', scope: ['h1'], expired: true },
  'test-token-other': { client: 'other-corp', scope: ['x1'], expired: false },
};

function createMockServer(opts) {
  const o = opts || {};
  const state = {
    // record_id → 작업. platform_post_id는 서버가 지정한 게시물 신원.
    jobs: o.jobs || [
      { record_id: 'rec-1', client: 'labl', platform: 'xiaohongshu', platform_post_id: 'aaaaaaaaaaaaaaaaaaaaaaaa', collect_url: 'https://www.xiaohongshu.com/explore/aaaaaaaaaaaaaaaaaaaaaaaa', match_version: 1 },
      { record_id: 'rec-2', client: 'labl', platform: 'douyin', platform_post_id: '7300000000000000001', collect_url: 'https://www.douyin.com/video/7300000000000000001', match_version: 1 },
      // 같은 게시물이 여러 달에 걸쳐 등장 — 후보 2개. 크롤러는 임의 선택하면 안 된다.
      { record_id: 'rec-3a', client: 'labl', platform: 'xiaohongshu', platform_post_id: 'bbbbbbbbbbbbbbbbbbbbbbbb', collect_url: '', match_version: 1 },
      { record_id: 'rec-3b', client: 'labl', platform: 'xiaohongshu', platform_post_id: 'bbbbbbbbbbbbbbbbbbbbbbbb', collect_url: '', match_version: 1 },
      { record_id: 'other-1', client: 'other-corp', platform: 'xiaohongshu', platform_post_id: 'cccccccccccccccccccccccc', collect_url: '', match_version: 1 },
    ],
    // event_id → { payload_hash, observation_id, received_at }
    stored: new Map(),
    // observation 이력(append-only). 같은 record_id의 최신 성공 관측 집계에 쓴다.
    observations: [],
    requests: 0,
    // 제어 스위치 — 테스트가 켠다.
    failOnce: null,        // 'network' | 'lost-response' | 5xx 코드
    throttleUntil: 0,
    retryAfter: 1,
    rejectEventIds: new Set(),   // 부분 실패용
    dropReceiptFor: new Set(),   // 영수증 유실(저장은 됨)용
    jobsPageSize: o.jobsPageSize || 100,
  };

  function auth(req) {
    const h = String(req.headers.authorization || '');
    const m = h.match(/^Bearer\s+(.+)$/i);
    if (!m) return { ok: false, status: 401, code: 'NO_TOKEN' };
    const t = TOKENS[m[1]];
    if (!t) return { ok: false, status: 401, code: 'UNKNOWN_TOKEN' };
    if (t.expired) return { ok: false, status: 401, code: 'TOKEN_EXPIRED' };
    return { ok: true, token: t };
  }

  function json(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
  }

  function validEvent(e) {
    if (!e || typeof e !== 'object') return 'BAD_EVENT';
    if (!e.event_id || !/^[0-9a-f-]{36}$/i.test(String(e.event_id))) return 'BAD_EVENT_ID';
    if (!e.observed_at || isNaN(Date.parse(e.observed_at))) return 'BAD_OBSERVED_AT';
    if (!['xiaohongshu', 'douyin'].includes(e.platform)) return 'BAD_PLATFORM';
    if (!['success', 'partial', 'blocked', 'login_required', 'not_found', 'error'].includes(e.status)) return 'BAD_STATUS';
    const m = e.metrics || {};
    for (const k of ['likes', 'saves', 'comments']) {
      const v = m[k];
      if (v === null || v === undefined) continue;
      if (!Number.isSafeInteger(v) || v < 0) return 'BAD_METRIC';
    }
    return null;
  }

  const server = http.createServer((req, res) => {
    state.requests++;
    const url = new URL(req.url, 'http://localhost');

    // ---- 작업 목록 ----
    if (req.method === 'GET' && url.pathname === '/api/ingest/v1/jobs') {
      const a = auth(req);
      if (!a.ok) return json(res, a.status, { code: a.code });
      // 토큰의 client 범위를 서버가 강제 — 쿼리로 넓힐 수 없다.
      const mine = state.jobs.filter((j) => j.client === a.token.client);
      const start = Number(url.searchParams.get('cursor') || 0) || 0;
      const page = mine.slice(start, start + state.jobsPageSize);
      const next = start + state.jobsPageSize < mine.length ? String(start + state.jobsPageSize) : '';
      return json(res, 200, {
        jobs: page.map((j) => ({
          record_id: j.record_id, platform: j.platform,
          platform_post_id: j.platform_post_id, collect_url: j.collect_url, match_version: j.match_version,
        })),
        next_cursor: next,
      });
    }

    // ---- 관측 수신 ----
    if (req.method === 'POST' && url.pathname === '/api/ingest/v1/observations') {
      const a = auth(req);
      if (!a.ok) return json(res, a.status, { code: a.code });

      if (state.failOnce === 'network') { state.failOnce = null; return req.socket.destroy(); }
      if (typeof state.failOnce === 'number') { const c = state.failOnce; state.failOnce = null; return json(res, c, { code: 'SERVER_ERROR' }); }
      if (Date.now() < state.throttleUntil) {
        res.writeHead(429, { 'retry-after': String(state.retryAfter), 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'RATE_LIMITED' }));
      }

      let raw = '';
      req.on('data', (c) => { raw += c; if (raw.length > 512 * 1024 + 1024) req.destroy(); });
      req.on('end', () => {
        let body;
        try { body = JSON.parse(raw); } catch (e) { return json(res, 400, { code: 'BAD_JSON' }); }
        if (body.schema_version !== 1) return json(res, 400, { code: 'BAD_SCHEMA_VERSION' });
        const events = Array.isArray(body.events) ? body.events : null;
        if (!events || !events.length) return json(res, 400, { code: 'NO_EVENTS' });
        if (events.length > 100) return json(res, 413, { code: 'TOO_MANY_EVENTS' });
        if (Buffer.byteLength(raw) > 512 * 1024) return json(res, 413, { code: 'PAYLOAD_TOO_LARGE' });

        const receipts = [];
        for (const e of events) {
          const bad = validEvent(e);
          if (bad) { receipts.push({ event_id: e && e.event_id, status: 'rejected', code: bad, reason: bad }); continue; }

          // 매칭: record_id가 없거나 내 범위 밖이면 422 상당 — 이벤트별 거절로 돌려준다.
          const job = state.jobs.find((j) => j.record_id === e.record_id);
          if (!e.record_id || !job || job.client !== a.token.client) {
            receipts.push({ event_id: e.event_id, status: 'rejected', code: 'RECORD_MAPPING_REQUIRED', reason: '매칭 불명확' });
            continue;
          }
          if (state.rejectEventIds.has(e.event_id)) {
            receipts.push({ event_id: e.event_id, status: 'rejected', code: 'TEST_REJECT', reason: '테스트 거절' });
            continue;
          }

          const hash = crypto.createHash('sha256').update(stableStringify(e)).digest('hex');
          const prev = state.stored.get(e.event_id);
          if (prev) {
            if (prev.payload_hash !== hash) {
              // 같은 ID 다른 payload — 덮어쓰지 않는다.
              receipts.push({ event_id: e.event_id, status: 'rejected', code: 'EVENT_CONFLICT', reason: '같은 event_id에 다른 내용' });
              continue;
            }
            // 같은 ID 같은 payload — 추가 저장 없이 duplicate.
            receipts.push({ event_id: e.event_id, status: 'duplicate', observation_id: prev.observation_id });
            continue;
          }

          const observation_id = 'obs-' + crypto.randomUUID();
          state.stored.set(e.event_id, { payload_hash: hash, observation_id, received_at: new Date().toISOString() });
          state.observations.push({ ...e, observation_id, received_at: new Date().toISOString() });
          if (state.dropReceiptFor.has(e.event_id)) continue;   // 저장했지만 영수증은 안 준다(응답 유실 재현)
          receipts.push({ event_id: e.event_id, status: 'accepted', observation_id });
        }

        if (state.failOnce === 'lost-response') { state.failOnce = null; return req.socket.destroy(); }
        return json(res, 200, { receipts });
      });
      return;
    }

    return json(res, 404, { code: 'NOT_FOUND' });
  });

  // 같은 record_id의 "최신 성공 관측"을 observed_at 기준으로 고른다.
  // 늦게 도착한 과거 관측이 최신값을 되돌리면 안 된다.
  function latestSuccess(record_id) {
    const rows = state.observations.filter((x) => x.record_id === record_id && x.status === 'success');
    if (!rows.length) return null;
    return rows.reduce((a, b) => (Date.parse(b.observed_at) > Date.parse(a.observed_at) ? b : a));
  }

  return {
    server, state, latestSuccess,
    listen: () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((r) => server.close(() => r())),
  };
}

module.exports = { createMockServer, TOKENS };

if (require.main === module) {
  const m = createMockServer({});
  const port = Number(process.argv[2] || 0);
  m.server.listen(port, '127.0.0.1', () => {
    console.log(`모의 수신 서버: http://127.0.0.1:${m.server.address().port}`);
    console.log('토큰:', Object.keys(TOKENS).join(', '));
  });
}

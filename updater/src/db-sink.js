'use strict';

// 2.0.0: db-sink — 수집 관측을 LABL 수신 API로 보내는 모듈.
//
// 경계 원칙 (인수인계 문서)
//  · 수집 엔진(collector)·시트 저장(sheets.writeCells)은 건드리지 않는다. 이 모듈은 '또 하나의 출구'다.
//  · 서버 전송 실패가 시트 저장이나 수집 결과를 잃게 하지 않는다 → 관측은 전송 전에 outbox에 먼저 기록.
//  · 변경된 셀만이 아니라 수집 결과 전체를 보낸다(값이 같아도 새 관측).
//  · record_id는 서버 작업 목록에서 받은 것만 쓴다. 후보가 없거나 여러 개면 보류(임의 선택 금지).
//  · 비밀값(토큰)은 로그·소스·설정 파일에 남기지 않는다. 이 모듈은 토큰을 메모리에서만 다룬다.
//
// 현재 단계: 서버 API 미배포. 기본 DB_SYNC_ENABLED=false, mock 모드로만 검증한다.

const http = require('http');
const https = require('https');
const { URL } = require('url');

const SCHEMA_VERSION = 1;
const MAX_EVENTS_PER_BATCH = 100;      // 계약 v1 상한
const MAX_BATCH_BYTES = 512 * 1024;    // 512 KiB
const REQUEST_TIMEOUT_MS = 30000;
const NET_FAIL_COOLDOWN_MS = 5 * 60000; // 서버 불통 뒤 수집 중 flush 건너뛰는 시간
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 30 * 60000;     // 30분
const JOBS_PAGE_LIMIT = 50;            // 무한 페이지네이션 방지

// 서버 상태 enum — 이 6개 외의 값을 보내지 않는다.
const STATUSES = ['success', 'partial', 'blocked', 'login_required', 'not_found', 'error'];

// ---------- 수치 정규화 ----------
// 규칙: 0은 유효한 값이다. 빈 값·미수집·접근 실패는 0이 아니라 null.
// 음수 없음, 안전 정수만. 소수/NaN/Infinity는 null.
function safeMetric(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return null;                 // true/false → 1/0 변환 금지(서버 요청 2026-09-10)
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return null;                             // 공백만 있는 문자열은 미수집
    if (!/^\d+$/.test(t)) return null;                     // 숫자 아닌 문자열 거부(Number(' ')=0 방지)
    v = t;
  }
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return null;
  if (n < 0) return null;
  if (!Number.isSafeInteger(n)) return null; // 소수는 잘라 쓰지 않고 거부(1.2 → 1 금지)
  return n;
}

function normalizeMetrics(m) {
  if (!m) return { likes: null, saves: null, comments: null };
  return { likes: safeMetric(m.likes), saves: safeMetric(m.saves), comments: safeMetric(m.comments) };
}

// ---------- 상태 매핑 ----------
// 크롤러 내부 판정 → 서버 enum. '삭제'는 플랫폼이 명시한 증거가 있을 때만 not_found로 올린다.
// 추정 삭제(도우인 리다이렉트 N일 반복 등)는 error로 보내고 사유를 남긴다 — 서버가 삭제로 굳히지 않게.
function mapStatus(kind, opts) {
  const o = opts || {};
  switch (kind) {
    case 'ok': {
      const m = normalizeMetrics(o.metrics);
      const missing = ['likes', 'saves', 'comments'].filter((k) => m[k] === null).length;
      if (missing === 0) return 'success';
      if (missing === 3) return 'error';   // 전부 못 읽었으면 성공이 아니다
      return 'partial';
    }
    case 'deleted':          return o.platformEvidence ? 'not_found' : 'error';
    case 'login_required':   return 'login_required';
    case 'blocked':          return 'blocked';
    case 'link_error':       return 'error';
    case 'unverified':       return 'error';
    default:                 return 'error';
  }
}

// ---------- HTTP ----------
function request(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return resolve({ ok: false, network: true, error: `잘못된 주소: ${e.message}` }); }
    const lib = u.protocol === 'http:' ? http : https;
    const payload = body == null ? null : Buffer.from(body, 'utf8');
    const req = lib.request(
      {
        method,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(payload ? { 'Content-Length': payload.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch (e) { /* 본문이 JSON이 아닐 수 있다 */ }
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            json,
            text: text.slice(0, 500),
            retryAfter: res.headers['retry-after'] ? Number(res.headers['retry-after']) : null,
          });
        });
      }
    );
    req.on('error', (e) => resolve({ ok: false, network: true, error: e.message }));
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve({ ok: false, network: true, error: `요청 ${Math.round(timeoutMs / 1000)}초 초과` }); });
    if (payload) req.write(payload);
    req.end();
  });
}

// 지수 백오프 + 지터(±20%).
function backoffMs(attempt) {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, Math.max(0, attempt)));
  const jitter = base * 0.2 * (Math.random() * 2 - 1);
  return Math.max(1000, Math.round(base + jitter));
}

// 로그에 토큰이 새지 않게. 어떤 문자열이든 Bearer 뒤를 가린다.
function redact(s) {
  return String(s == null ? '' : s).replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***');
}

/**
 * sink 생성.
 *  outbox      : outbox.open()으로 만든 인스턴스 (필수)
 *  getConfig() : { dbSyncEnabled, ingestBaseUrl, ingestDryRun } 를 돌려주는 함수
 *  getToken()  : 설치별 범위 제한 토큰 문자열 또는 null (메모리에서만 사용)
 *  log(msg)    : 로그 콜백 (토큰은 절대 넘기지 않는다)
 *  version     : collector_version 으로 보낼 앱 버전
 */
// 수신 주소 검증 — 렌더러 검사와 별개로 여기서도 막는다(설정 파일을 손으로 고쳐도 토큰이
// 엉뚱한 호스트로 나가면 안 된다). https만 허용, http는 루프백(로컬 모의 서버)만.
// 확정된 수신 도메인만 허용한다(SSRF·토큰 유출 방지). 로컬 테스트 서버는 예외.
// 서버 담당자가 도메인을 바꾸면 여기와 설계 문서를 함께 갱신한다.
const ALLOWED_INGEST_HOSTS = [
  'labl-marketing-ingest.tspjs21.workers.dev',
];

function validateBaseUrl(str) {
  const v = String(str || '').trim().replace(/\/+$/, '');
  if (!v) return { ok: false, url: '', reason: '' };
  let u;
  try { u = new URL(v); } catch (e) { return { ok: false, url: '', reason: '주소 형식 오류' }; }
  if (u.username || u.password) return { ok: false, url: '', reason: '주소에 자격증명 포함 금지' };
  if (u.search || u.hash) return { ok: false, url: '', reason: '기본 주소에 쿼리/해시 금지' };
  const loop = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname);
  if (u.protocol === 'http:' && loop) return { ok: true, url: v, reason: null };
  if (u.protocol !== 'https:') return { ok: false, url: '', reason: 'https 주소만 허용(로컬 테스트 서버 제외)' };
  if (!ALLOWED_INGEST_HOSTS.includes(u.hostname.toLowerCase())) {
    return { ok: false, url: '', reason: `허용된 수신 도메인이 아님: ${u.hostname} (허용: ${ALLOWED_INGEST_HOSTS.join(', ')})` };
  }
  return { ok: true, url: v, reason: null };
}

function createSink({ outbox, getConfig, getToken, log, version, jobsPageLimit }) {
  const PAGE_LIMIT = Number(jobsPageLimit) > 0 ? Number(jobsPageLimit) : JOBS_PAGE_LIMIT; // 테스트용 축소 허용
  const emit = typeof log === 'function' ? log : () => {};
  const cfg = () => (typeof getConfig === 'function' ? getConfig() : {}) || {};

  let jobMap = new Map();      // `${platform}:${post_id}` → [record_id, ...]
  let jobsLoadedAt = 0;
  let halted = null;           // 401/403이면 사유 문자열 — 자동 재시도를 멈춘다
  let flushing = false;
  const stats = { observed: 0, sent: 0, held: 0, retried: 0, unmapped: 0 };

  function enabled() { return !!cfg().dbSyncEnabled; }
  let badUrlWarned = '';
  function baseUrl() {
    const v = validateBaseUrl(cfg().ingestBaseUrl);
    if (!v.ok && v.reason && badUrlWarned !== v.reason) {
      badUrlWarned = v.reason;
      emit(`⛔ DB 연동: 수신 주소 거부 — ${v.reason}. 전송하지 않고 outbox에만 보관합니다.`);
    }
    return v.url;
  }
  let lastNetFailAt = 0;      // 서버가 안 닿는 동안 병원 경계 flush를 건너뛰기 위한 시각
  let singleUntil = 0;        // 4xx 배치 격리: 이 건수만큼은 1건씩 보낸다
  let batchLimit = MAX_EVENTS_PER_BATCH;

  function authHeaders() {
    const t = typeof getToken === 'function' ? getToken() : null;
    return t ? { Authorization: `Bearer ${t}` } : {};
  }

  // ---------- 작업 목록(record_id 매칭) ----------
  async function refreshJobs() {
    if (!enabled() || !baseUrl()) return { ok: false, reason: 'disabled' };
    const map = new Map();
    let cursor = '';
    for (let page = 0; page < PAGE_LIMIT; page++) {
      const url = `${baseUrl()}/api/ingest/v1/jobs${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`;
      const r = await request(url, { headers: authHeaders() });
      if (r.status === 401 || r.status === 403) {
        halted = `작업 목록 인증 실패(${r.status}) — 토큰·범위를 확인하세요`;
        emit(`⛔ DB 연동 중단: ${halted}`);
        return { ok: false, reason: 'auth' };
      }
      if (!r.ok) return { ok: false, reason: r.error || `HTTP ${r.status}` };
      const jobs = (r.json && r.json.jobs) || [];
      for (const j of jobs) {
        if (!j || !j.record_id || !j.platform || !j.platform_post_id) continue;
        const key = `${j.platform}:${j.platform_post_id}`;
        const arr = map.get(key) || [];
        if (!arr.includes(j.record_id)) arr.push(j.record_id);
        map.set(key, arr);
      }
      cursor = (r.json && r.json.next_cursor) || '';
      if (!cursor) break;
    }
    if (cursor) {
      // 페이지 상한을 다 썼는데도 다음 페이지가 남았다 — 불완전 목록으로 매칭하면 안 된다(서버 요청 2026-09-10).
      emit(`DB 연동: 작업 목록이 ${PAGE_LIMIT}페이지를 넘어 불완전 — 기존 목록 유지, 전송 보류`);
      return { ok: false, reason: `작업 목록 불완전(${PAGE_LIMIT}페이지 초과)`, incomplete: true };
    }
    jobMap = map;
    jobsLoadedAt = Date.now();
    emit(`DB 연동: 작업 목록 ${jobMap.size}건 매칭 준비`);
    return { ok: true, size: jobMap.size };
  }

  // 후보가 정확히 1개일 때만 확정. 0개·2개 이상은 보류 사유를 돌려준다(임의 선택 금지).
  function resolveRecordId(platform, postId) {
    const arr = jobMap.get(`${platform}:${postId}`);
    if (!arr || !arr.length) return { record_id: null, reason: '작업 목록에 없는 게시물' };
    if (arr.length > 1) return { record_id: null, reason: `매칭 후보 ${arr.length}건 — 서버 매칭 테이블 확정 필요` };
    return { record_id: arr[0], reason: null };
  }

  // ---------- 관측 기록 ----------
  /**
   * 관측 1건을 outbox에 기록한다. 전송은 flush()가 별도로 한다.
   * 이 함수는 절대 throw하지 않는다 — 수집 루프를 멈추면 안 되기 때문.
   *  runId, platform('xiaohongshu'|'douyin'), postId, kind, metrics{likes,saves,comments},
   *  platformEvidence(bool), detail(string, 로컬 전용), source{spreadsheet_id, sheet_id, row},
   *  meta(로컬 진단용)
   */
  function observe(o) {
    try {
      if (!enabled()) return null;
      if (!o || !o.platform || !o.postId) return null;   // 게시물 신원이 없으면 관측으로 만들지 않는다
      const status = mapStatus(o.kind, { metrics: o.metrics, platformEvidence: o.platformEvidence });
      if (!STATUSES.includes(status)) return null;
      const metrics = status === 'success' || status === 'partial' ? normalizeMetrics(o.metrics)
        : { likes: null, saves: null, comments: null }; // 실패 관측은 수치를 만들어 보내지 않는다

      const { record_id, reason } = resolveRecordId(o.platform, o.postId);
      const payload = {
        run_id: o.runId,
        record_id: record_id,
        observed_at: new Date().toISOString(),   // UTC ISO. received_at은 서버가 정한다
        platform: o.platform,
        platform_post_id: String(o.postId),
        status,
        metrics,
        source: o.source || null,
        collector_version: version || null,
      };
      const rec = outbox.add(payload, {
        detail: o.detail || null,        // 로컬 진단용 — 서버로 보내지 않는다
        sheet_title: o.sheetTitle || null,
        kind: o.kind,
      });
      stats.observed++;
      if (!record_id) {
        outbox.markHold(rec.event_id, reason, 'RECORD_MAPPING_REQUIRED');
        stats.held++; stats.unmapped++;
      }
      return rec;
    } catch (e) {
      emit(`DB 연동: 관측 기록 실패(수집은 계속) — ${redact(e && e.message)}`);
      return null;
    }
  }

  // ---------- 전송 ----------
  async function sendBatch(batch) {
    const body = JSON.stringify({ schema_version: SCHEMA_VERSION, events: batch.map((r) => r.payload) });
    if (cfg().ingestDryRun) {
      emit(`DB 연동(모의): ${batch.length}건 전송 생략 — 실제 서버로 보내지 않음`);
      return { sent: 0, dryRun: true };
    }
    const r = await request(`${baseUrl()}/api/ingest/v1/observations`, {
      method: 'POST', headers: authHeaders(), body,
    });

    // 인증 실패 — 자동 반복을 멈춘다.
    if (r.status === 401 || r.status === 403) {
      halted = `수신 API 인증 실패(${r.status}) — 토큰 만료·범위 확인 필요`;
      emit(`⛔ DB 연동 중단: ${halted} (미전송 ${batch.length}건은 outbox에 보존)`);
      return { sent: 0, halted: true };
    }
    // 속도 제한 — Retry-After 존중. 없으면 시도 횟수 기반 지수 백오프.
    if (r.status === 429) {
      const maxAttempt = batch.reduce((m, x) => Math.max(m, (x.attempts || 0) + 1), 1);
      const waitMs = (r.retryAfter ? r.retryAfter * 1000 : backoffMs(maxAttempt));
      const at = Date.now() + waitMs;
      for (const rec of batch) outbox.markRetry(rec.event_id, `429 rate limit`, at);
      stats.retried += batch.length;
      emit(`DB 연동: 속도 제한(429) — ${Math.round(waitMs / 1000)}초 뒤 재시도 (${batch.length}건 보존)`);
      return { sent: 0, throttled: true };
    }
    // 413 — 배치가 너무 큼: 이벤트 잘못이 아니라 묶음 크기 문제. 반으로 줄여 다시 보낸다.
    if (r.status === 413 && batch.length > 1) {
      batchLimit = Math.max(1, Math.floor(batch.length / 2));
      for (const rec of batch) outbox.markRetry(rec.event_id, '413 배치 축소', 0);
      emit(`DB 연동: 배치가 너무 큼(413) — ${batch.length}→${batchLimit}건으로 줄여 재전송`);
      return { sent: 0, retry: false, shrunk: true };
    }
    // 400/409/422가 배치 전체에 떨어졌고 여러 건이면 어느 건이 문제인지 모른다 →
    // 전부 보류하지 않고 1건씩 다시 보내 문제 건만 보류되게 한다.
    if ((r.status === 400 || r.status === 422 || r.status === 409) && batch.length > 1) {
      singleUntil = Math.max(singleUntil, batch.length);
      for (const rec of batch) outbox.markRetry(rec.event_id, `${r.status} 배치 격리`, 0);
      emit(`DB 연동: 오류 ${r.status}가 배치(${batch.length}건)에 떨어짐 — 1건씩 재전송해 문제 건만 가려냅니다`);
      return { sent: 0, isolate: true };
    }
    // 영구 오류(단건) — 무한 재시도하지 않고 보류로 옮긴다.
    if (r.status === 400 || r.status === 413 || r.status === 422 || r.status === 409) {
      const code = (r.json && (r.json.code || r.json.error)) || `HTTP_${r.status}`;
      for (const rec of batch) outbox.markHold(rec.event_id, `${code}: ${redact(r.text)}`, code);
      stats.held += batch.length;
      emit(`DB 연동: 영구 오류 ${r.status} ${code} — ${batch.length}건 보류(사람 확인 필요)`);
      return { sent: 0, held: batch.length };
    }
    // 네트워크·5xx — 지수 백오프.
    if (!r.ok) {
      if (r.network) lastNetFailAt = Date.now();
      for (const rec of batch) {
        const at = Date.now() + backoffMs((rec.attempts || 0) + 1);
        outbox.markRetry(rec.event_id, r.error || `HTTP ${r.status}`, at);
      }
      stats.retried += batch.length;
      emit(`DB 연동: 전송 실패(${r.error || 'HTTP ' + r.status}) — ${batch.length}건 보존 후 재시도`);
      return { sent: 0, retry: true };
    }

    // 200 — 영수증에 나온 event_id만 개별 처리한다. 200이라고 배치 전체를 지우지 않는다.
    const receipts = (r.json && r.json.receipts) || [];
    const byId = new Map(receipts.map((x) => [x && x.event_id, x]));
    let sent = 0, held = 0, left = 0;
    for (const rec of batch) {
      const rc = byId.get(rec.event_id);
      if (!rc) {                       // 영수증 누락 → 미전송으로 남겨 다음에 재시도(멱등이라 안전)
        left++;
        outbox.markRetry(rec.event_id, '영수증 누락', Date.now() + backoffMs((rec.attempts || 0) + 1));
        continue;
      }
      const st = String(rc.status || '').toLowerCase();
      if (st === 'accepted' || st === 'duplicate') {
        outbox.markSent(rec.event_id, rc.observation_id, st);
        sent++;
      } else {                          // rejected/conflict 등 — 보류
        outbox.markHold(rec.event_id, `영수증 ${st}: ${redact(rc.reason || '')}`, rc.code || st.toUpperCase());
        held++;
      }
    }
    stats.sent += sent; stats.held += held;
    if (left) emit(`DB 연동: 영수증 없는 ${left}건 — 다음 회차 재전송(같은 event_id 유지)`);
    return { sent, held, left };
  }

  // 대기 중인 관측을 배치로 내보낸다. 동시 실행 방지.
  // quick=true: 수집 중(병원 경계)에 부르는 모드. 서버가 방금 안 닿았으면 건너뛰어
  // 수집 루프가 타임아웃(30초)에 매번 묶이지 않게 한다. 남은 건 실행 끝에 다시 시도.
  async function flush(opts) {
    const maxBatches = (opts && opts.maxBatches) || 20;
    const quick = !!(opts && opts.quick);
    if (!enabled() || !baseUrl()) return { sent: 0, reason: 'disabled' };
    if (halted) return { sent: 0, reason: 'halted', halted };
    if (flushing) return { sent: 0, reason: 'busy' };
    if (quick && lastNetFailAt && Date.now() - lastNetFailAt < NET_FAIL_COOLDOWN_MS) return { sent: 0, reason: 'cooldown' };
    flushing = true;
    let sent = 0;
    try {
      for (let i = 0; i < maxBatches; i++) {
        const limit = singleUntil > 0 ? 1 : batchLimit;
        const batch = outbox.takeBatch(limit, MAX_BATCH_BYTES);
        if (!batch.length) break;
        if (singleUntil > 0) singleUntil -= batch.length;
        const r = await sendBatch(batch);
        sent += r.sent || 0;
        if (r.halted || r.throttled || r.retry || r.dryRun) break;
        if (quick && i >= 2) break; // 수집 중엔 오래 붙잡지 않는다
      }
    } finally {
      flushing = false;
    }
    return { sent, counts: outbox.counts(), halted };
  }

  function status() {
    return { enabled: enabled(), baseUrl: baseUrl(), halted, jobs: jobMap.size, jobsLoadedAt, counts: outbox.counts(), stats };
  }

  function resume() { halted = null; return true; }

  // 보류 재시도: 작업 목록을 다시 받아 매칭이 확정된 이벤트에 record_id를 채운 뒤 대기로 돌린다.
  // 매칭이 여전히 안 되는 이벤트는 그대로 보류에 남긴다(서버에 헛되이 보내지 않는다).
  async function releaseHolds(codes) {
    const want = Array.isArray(codes) && codes.length ? codes : null;
    if (enabled() && baseUrl()) { try { await refreshJobs(); } catch (e) { /* 아래에서 매칭 실패로 남는다 */ } }
    let released = 0, stillUnmapped = 0;
    for (const rec of outbox.list('hold')) {
      if (want && !want.includes(rec.hold_code)) continue;
      if (!rec.payload.record_id) {
        const { record_id } = resolveRecordId(rec.payload.platform, rec.payload.platform_post_id);
        if (!record_id) { stillUnmapped++; continue; }   // 여전히 매칭 안 됨 — 보류 유지
        outbox.setRecordId(rec.event_id, record_id);
      }
      if (outbox.releaseEvent(rec.event_id)) released++;
    }
    halted = null;
    return { released, stillUnmapped };
  }
  function setJobsForTest(pairs) { jobMap = new Map(pairs); jobsLoadedAt = Date.now(); }

  return { observe, flush, refreshJobs, status, resume, releaseHolds, resolveRecordId, setJobsForTest, outbox };
}

module.exports = {
  createSink, mapStatus, safeMetric, normalizeMetrics, backoffMs, redact, request, validateBaseUrl, ALLOWED_INGEST_HOSTS,
  SCHEMA_VERSION, MAX_EVENTS_PER_BATCH, MAX_BATCH_BYTES, STATUSES,
};

// ---------- 셀프테스트 ----------
if (require.main === module) {
  const assert = require('assert');

  // 수치 정규화: 0은 유효, 미수집은 null, 음수·소수·문자는 null
  assert.strictEqual(safeMetric(0), 0, '0은 유효한 값');
  assert.strictEqual(safeMetric('231'), 231);
  assert.strictEqual(safeMetric(null), null, '미수집은 null');
  assert.strictEqual(safeMetric(''), null, '빈 값은 null');
  assert.strictEqual(safeMetric(undefined), null);
  assert.strictEqual(safeMetric(-1), null, '음수는 null');
  assert.strictEqual(safeMetric('1.2만'), null, '단위 문자열은 여기서 만들지 않는다(수집기가 이미 환산)');
  assert.strictEqual(safeMetric(12000), 12000);
  assert.strictEqual(safeMetric(' '), null, '공백은 null(Number(" ")=0 금지)');
  assert.strictEqual(safeMetric(false), null, 'boolean은 null');
  assert.strictEqual(safeMetric(true), null, 'boolean은 null');
  assert.strictEqual(safeMetric(' 12 '), 12, '앞뒤 공백은 허용');
  assert.strictEqual(safeMetric('1e3'), null, '지수 표기 거부');
  assert.strictEqual(validateBaseUrl('https://labl-marketing-ingest.tspjs21.workers.dev/').url, 'https://labl-marketing-ingest.tspjs21.workers.dev');
  assert.strictEqual(validateBaseUrl('https://evil.example.com').ok, false, '허용 목록 밖 도메인 거부');
  assert.strictEqual(validateBaseUrl('http://127.0.0.1:8787').ok, true, '로컬 테스트 서버 허용');
  assert.deepStrictEqual(normalizeMetrics(null), { likes: null, saves: null, comments: null });

  // 상태 매핑
  assert.strictEqual(mapStatus('ok', { metrics: { likes: 1, saves: 2, comments: 3 } }), 'success');
  assert.strictEqual(mapStatus('ok', { metrics: { likes: 0, saves: 0, comments: 0 } }), 'success', '0만 있어도 성공');
  assert.strictEqual(mapStatus('ok', { metrics: { likes: 1, saves: null, comments: 3 } }), 'partial');
  assert.strictEqual(mapStatus('ok', { metrics: {} }), 'error', '전부 못 읽으면 성공 아님');
  assert.strictEqual(mapStatus('deleted', { platformEvidence: true }), 'not_found');
  assert.strictEqual(mapStatus('deleted', { platformEvidence: false }), 'error', '추정 삭제는 not_found로 올리지 않음');
  assert.strictEqual(mapStatus('login_required'), 'login_required');
  assert.strictEqual(mapStatus('blocked'), 'blocked');
  assert.strictEqual(mapStatus('link_error'), 'error');

  // 백오프: 증가하고 상한을 넘지 않는다
  assert.ok(backoffMs(0) >= 1000);
  assert.ok(backoffMs(20) <= BACKOFF_MAX_MS * 1.2);
  assert.ok(backoffMs(5) > backoffMs(0), '시도가 늘면 대기도 늘어남');

  // 토큰 마스킹
  assert.strictEqual(redact('Authorization: Bearer abc.def-123'), 'Authorization: Bearer ***');
  assert.ok(!redact('Bearer supersecrettoken').includes('supersecret'), '토큰이 로그에 남지 않음');

  // 매칭: 후보 0개·2개는 확정하지 않는다
  const fakeOutbox = { add: () => ({ event_id: 'x' }), markHold: () => {}, counts: () => ({}), takeBatch: () => [] };
  const s = createSink({ outbox: fakeOutbox, getConfig: () => ({ dbSyncEnabled: true, ingestBaseUrl: 'https://x' }), getToken: () => 't', log: () => {}, version: '2.0.0' });
  s.setJobsForTest([['xiaohongshu:aaa', ['rec-1']], ['xiaohongshu:bbb', ['rec-2', 'rec-3']]]);
  assert.strictEqual(s.resolveRecordId('xiaohongshu', 'aaa').record_id, 'rec-1');
  assert.strictEqual(s.resolveRecordId('xiaohongshu', 'bbb').record_id, null, '후보 여러 개면 임의 선택 안 함');
  assert.ok(s.resolveRecordId('xiaohongshu', 'bbb').reason.includes('후보'));
  assert.strictEqual(s.resolveRecordId('douyin', 'zzz').record_id, null, '목록에 없으면 보류');

  // 비활성 상태에서는 관측을 만들지 않는다(기존 동작 보존)
  const off = createSink({ outbox: fakeOutbox, getConfig: () => ({ dbSyncEnabled: false }), getToken: () => null, log: () => {}, version: '2.0.0' });
  assert.strictEqual(off.observe({ platform: 'xiaohongshu', postId: 'a', kind: 'ok', metrics: {} }), null, '토글 off면 no-op');

  console.log('db-sink.js 셀프테스트 통과');
}

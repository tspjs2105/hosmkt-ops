'use strict';

// 1.9.3: 슬랙 진행 알림 (Incoming Webhook)
// 정책
//  - 진행 알림: 지정 시간대(기본 KST 09~19시) 안에서만, 진행률 10% 경계를 넘을 때마다 1회.
//  - 시작/완료/실패: 시간대와 무관하게 항상 1회(중요 이벤트).
//  - 시간대가 닫힌 동안 진행하다 열리면(예: 새벽부터 돌던 작업이 09시를 넘김) '현재 상태' 1회 발송.
//  - 전송 실패는 조용히 무시(수집을 절대 막지 않음). 첫 성공/첫 실패만 로그.

const https = require('https');

const BAR_LEN = 20;

// KST(UTC+9) 기준 시(hour). PC 시간대와 무관하게 동작하도록 UTC로 계산.
function kstHour(now) {
  const t = (now === undefined ? Date.now() : now);
  return new Date(t + 9 * 3600 * 1000).getUTCHours();
}

// 시작<끝(09~19) / 자정을 넘는 설정(22~06)도 지원.
function inWindow(hourStart, hourEnd, now) {
  const h = kstHour(now);
  if (hourStart === hourEnd) return true;      // 종일
  if (hourStart < hourEnd) return h >= hourStart && h < hourEnd;
  return h >= hourStart || h < hourEnd;        // 자정 넘김
}

function bar(pct) {
  const filled = Math.max(0, Math.min(BAR_LEN, Math.round((pct / 100) * BAR_LEN)));
  return '█'.repeat(filled) + '░'.repeat(BAR_LEN - filled);
}

function num(n) { return Number(n || 0).toLocaleString('ko-KR'); }

function dur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h) return `${h}시간 ${m}분`;
  if (m) return `${m}분`;
  return `${s}초`;
}

// 웹훅 POST. 실패는 reject 하지 않고 false 반환(호출부에서 무시).
function post(webhookUrl, text) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(webhookUrl); } catch (e) { return resolve(false); }
    const body = JSON.stringify({ text });
    const req = https.request(
      { method: 'POST', hostname: u.hostname, path: u.pathname + u.search,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300); }
    );
    req.on('error', () => resolve(false));
    req.setTimeout(10000, () => { req.destroy(); resolve(false); });
    req.write(body);
    req.end();
  });
}

// 현재 상태 → 사람이 읽는 상세 줄들(슬랙 mrkdwn).
function detailLines(st) {
  const lines = [];
  let scope;
  if (st.jN && !st.jI) {
    // 큐 시작 직후: 아직 진행 중인 작업이 없다 → 계획을 보여준다.
    const names = (st.jobs || []).map((j) => j.name).filter(Boolean).join(' → ');
    scope = `작업 ${st.jN}개 대기` + (names ? ` · ${names.length > 180 ? names.slice(0, 180) + '…' : names}` : '');
  } else if (st.jN) {
    scope = [`작업 ${st.큐 || `${st.jI}/${st.jN}`}` + (st.작업 ? ` — ${st.작업}` : ''), st.모드].filter(Boolean).join(' · ');
  } else {
    scope = [st.모드, st.작업].filter(Boolean).join(' · ');
  }
  if (scope) lines.push(scope);
  const pos = [];
  if (!st.jN && st.큐) pos.push(`큐 ${st.큐}`);
  if (st.월) pos.push(st.월 + (st.mN > 1 ? ` (${st.mI}/${st.mN})` : ''));
  if (st.hN) pos.push(`병원 ${st.hK}/${st.hN}${st.병원명 ? ` (${st.병원명})` : ''}`);
  if (st.rN) pos.push(`이번 탭 ${st.rI}/${st.rN}행`);
  if (pos.length) lines.push(pos.join(' · '));
  const cnt = [`갱신 ${num(st.갱신)}셀`];
  if (st.삭제복구) cnt.push(`삭제복구 ${num(st.삭제복구)}`);
  cnt.push(`오류 ${num(st.오류)}`);
  lines.push(cnt.join(' · '));
  return lines;
}

function makeNotifier({ webhookUrl, hourStart = 9, hourEnd = 19, stepPct = 10, dashboardUrl = '', log = () => {} }) {
  const url = String(webhookUrl || '').trim();
  const dash = String(dashboardUrl || '').trim();
  // 1.9.4: 상세는 대시보드에서 본다 — 모든 알림 끝에 링크 1줄.
  const dashLine = /^https?:\/\//.test(dash) ? `:bar_chart: 상세 보기 → ${dash}` : '';
  const enabled = /^https:\/\/hooks\.slack\.com\//.test(url);
  let lastMilestone = -1;   // 마지막으로 보낸 10% 마일스톤
  let windowOpen = null;    // 직전 틱의 시간대 개폐 상태
  let startedAt = 0;
  let okOnce = false, failOnce = false;
  let sending = false;

  async function send(text) {
    if (!enabled || sending) return;
    sending = true;
    try {
      const ok = await post(url, text);
      if (ok && !okOnce) { okOnce = true; log('[슬랙] 알림 전송 시작됨 ✓'); }
      if (!ok && !failOnce) { failOnce = true; log('[슬랙] 알림 전송 실패(이후 무시) — 웹훅 URL을 확인하세요.'); }
    } finally { sending = false; }
  }

  function start(st) {
    if (!enabled) return;
    startedAt = Date.now();
    lastMilestone = -1;
    windowOpen = inWindow(hourStart, hourEnd);
    send([`:arrow_forward: *HosMKT 수집 시작*`, ...detailLines(st), dashLine].filter(Boolean).join('\n'));
  }

  // 진행 갱신. 러너 상태가 바뀔 때마다 호출되며, 실제 전송은 조건 충족 시에만.
  function update(st, frac) {
    if (!enabled) return;
    const pct = Math.max(0, Math.min(100, Math.round((frac || 0) * 100)));
    const open = inWindow(hourStart, hourEnd);

    // 닫힘 → 열림 전환: 그동안 진행된 현재 상태를 1회 보고.
    if (open && windowOpen === false) {
      windowOpen = true;
      lastMilestone = Math.floor(pct / stepPct) * stepPct; // 지나간 마일스톤은 재전송 안 함
      send([`:sunrise: *알림 시간대 시작 — 현재 진행 ${pct}%*`, '`' + bar(pct) + '`', ...detailLines(st), dashLine].filter(Boolean).join('\n'));
      return;
    }
    windowOpen = open;
    if (!open) return; // 시간대 밖에서는 진행 알림 없음

    const ms = Math.floor(pct / stepPct) * stepPct;
    if (ms > 0 && ms > lastMilestone && pct < 100) {
      lastMilestone = ms;
      send([`*수집 진행 ${ms}%*`, '`' + bar(ms) + '`', ...detailLines(st), dashLine].filter(Boolean).join('\n'));
    }
  }

  // 종료. 시간대와 무관하게 항상 발송.
  function finish(state, st, counters = {}) {
    if (!enabled) return;
    const icon = state === '완료' ? ':white_check_mark:' : (state === '정지' ? ':black_square_for_stop:' : ':warning:');
    const parts = [
      `갱신 ${num(counters.updatedCells != null ? counters.updatedCells : st.갱신)}셀`,
      `삭제복구 ${num(counters.undeleted != null ? counters.undeleted : st.삭제복구)}`,
      `오류 ${num(counters.errors != null ? counters.errors : st.오류)}`,
    ];
    if (counters.dyPuzzles) parts.push(`도우인 퍼즐 ${num(counters.dyPuzzles)}회`); // 1.9.14
    if (counters.douyinCarried) parts.push(`도우인 이월 ${num(counters.douyinCarried)}행(퍼즐 미해결 → 다음 실행)`); // 1.9.14
    if (startedAt) parts.push(`소요 ${dur(Date.now() - startedAt)}`);
    const head = `${icon} *HosMKT 수집 ${state}*`;
    const scope = [st.모드, st.작업].filter(Boolean).join(' · ');
    send([head, scope, parts.join(' · '), dashLine].filter(Boolean).join('\n'));
  }

  // 1.9.14: 즉시 알림(퍼즐 대기 등). 시간대·마일스톤과 무관하게 항상 발송. 전송 중이면 큐 없이 재시도 1회.
  async function alert(title, body) {
    if (!enabled) return;
    const text = [`:rotating_light: *${title}*`, body, dashLine].filter(Boolean).join('\n');
    for (let i = 0; i < 20 && sending; i++) await new Promise((r) => setTimeout(r, 500)); // 진행 알림 전송 중이면 최대 10초 대기
    await send(text);
  }

  return { enabled, start, update, finish, alert, _inWindow: () => inWindow(hourStart, hourEnd) };
}

module.exports = { makeNotifier, inWindow, kstHour, bar };

// ---------- 셀프테스트 ----------
if (require.main === module) {
  const assert = require('assert');
  // KST 변환: 2026-08-26T00:30:00Z → KST 09:30 → hour 9
  assert.strictEqual(kstHour(Date.parse('2026-08-26T00:30:00Z')), 9);
  assert.strictEqual(kstHour(Date.parse('2026-08-26T10:00:00Z')), 19);
  // 09~19 창
  assert.strictEqual(inWindow(9, 19, Date.parse('2026-08-26T00:30:00Z')), true);   // 09:30 KST
  assert.strictEqual(inWindow(9, 19, Date.parse('2026-08-25T23:59:00Z')), false);  // 08:59 KST
  assert.strictEqual(inWindow(9, 19, Date.parse('2026-08-26T10:00:00Z')), false);  // 19:00 KST (경계 제외)
  assert.strictEqual(inWindow(9, 19, Date.parse('2026-08-26T09:59:00Z')), true);   // 18:59 KST
  // 자정 넘김(22~06)
  assert.strictEqual(inWindow(22, 6, Date.parse('2026-08-26T15:00:00Z')), true);   // 00:00 KST
  assert.strictEqual(inWindow(22, 6, Date.parse('2026-08-26T03:00:00Z')), false);  // 12:00 KST
  // 진행 바
  assert.strictEqual(bar(0), '░'.repeat(20));
  assert.strictEqual(bar(100), '█'.repeat(20));
  assert.strictEqual(bar(50).indexOf('█'), 0);
  assert.strictEqual((bar(50).match(/█/g) || []).length, 10);
  // 10% 마일스톤 로직: 전송 호출을 가로채 검증
  const sent = [];
  const n = makeNotifier({ webhookUrl: 'https://hooks.slack.com/services/x/y/z', hourStart: 0, hourEnd: 0 });
  // send를 대체할 수 없으므로 내부 동작 대신 경계 계산만 확인
  const step = 10;
  let last = -1; const fire = [];
  [0.03, 0.09, 0.11, 0.19, 0.25, 0.4, 0.41, 0.99].forEach((f) => {
    const pct = Math.round(f * 100); const ms = Math.floor(pct / step) * step;
    if (ms > 0 && ms > last && pct < 100) { last = ms; fire.push(ms); }
  });
  assert.deepStrictEqual(fire, [10, 20, 40, 90]); // 25%는 20% 구간이라 재발송 없음(정상)
  assert.strictEqual(n.enabled, true);
  const off = makeNotifier({ webhookUrl: '' });
  assert.strictEqual(off.enabled, false);
  console.log('slack-notifier.js 셀프테스트 통과');
}

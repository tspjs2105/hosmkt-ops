'use strict';

// 전체 오케스트레이션: 마스터 → 병원별 → 탭별 → 행별 수집·갱신.
// 병원/행 단위 try-catch로 하나 실패해도 계속.

const S = require('./sheets');
const C = require('./collector');

// ── 2.0.0: DB 연동(관측 방출) ──────────────────────────────────────────────
// 수집 엔진과 시트 저장은 그대로 두고, 판정이 끝난 지점에서 '관측 이벤트'만 별도로 흘려보낸다.
// 이 경로는 절대 수집을 막지 않는다: sink가 없거나 토글이 꺼져 있으면 전부 no-op이고,
// 예외는 여기서 삼킨다(서버 문제로 시트 저장·수집 결과를 잃지 않게).
let activeSink = null;
// 2.0.9: 분석용 관측 기록(obs-log). 서버 연동과 무관하게 항상 남긴다. 없으면(테스트) no-op.
let activeObsLog = null;
let curMonthTab = ''; // 지금 처리 중인 마스터 월 탭(관측 기록에 싣는다)
// 2.0.2: 시트 쓰기 큐(run() 수명). 스탬프·수치·삭제날짜 전부 여기로 모아 배치 쓰기. 없으면(테스트) 즉시 쓰기로 폴백.
let activeWriteQ = null;
const WQ = require('./write-queue');
async function qWrite(sheets, spreadsheetId, tab, cells) {
  const arr = Array.isArray(cells) ? cells : [cells];
  if (activeWriteQ) return activeWriteQ.push(spreadsheetId, tab, arr);
  return S.writeCells(sheets, spreadsheetId, tab, arr.filter((c) => c && c.col !== -1));
}
async function qFlush(emit, label) {
  if (!activeWriteQ) return;
  try { await activeWriteQ.flush(); } catch (err) {
    if (typeof emit === 'function') emit(`  [시트 배치 쓰기 실패${label ? ' · ' + label : ''}] ${err && err.message ? err.message : err}`);
  }
}

// 지금 처리 중인 행의 관측 컨텍스트. processRow는 행 루프·재시도 모두 await로 순차 실행되므로
// 모듈 하나에 담아도 행끼리 섞이지 않는다(판정 분기 20곳에 인자를 늘리는 대신 여기서 공유).
let obsCtx = null;

// 시트 gid 캐시: source(진단용)에 sheet_id를 넣기 위해 병원 단위로 한 번 채운다.
const gidCache = new Map(); // `${spreadsheetId}|${tab}` → sheetId(gid)

function setObsCtx(ctx) { obsCtx = ctx; }

// 관측 1건 방출. kind: 'ok'|'deleted'|'login_required'|'blocked'|'link_error'|'unverified'
function noteObs(kind, opts) {
  if (!obsCtx || (!activeSink && !activeObsLog)) return;
  const o = {
    runId: obsCtx.runId,
    platform: obsCtx.platform,
    postId: obsCtx.postId,
    kind,
    metrics: (opts && opts.metrics) || null,
    platformEvidence: !!(opts && opts.platformEvidence),
    detail: (opts && opts.detail) || null,
    source: obsCtx.source,
    sheetTitle: obsCtx.tab,
    hospital: obsCtx.hospital || null,   // 분석용 기록에만 쓰인다
    monthTab: obsCtx.month || null,
  };
  if (activeSink) { try { activeSink.observe(o); } catch (e) { /* 관측 실패가 수집을 멈추면 안 된다 */ } }
  if (activeObsLog) { try { activeObsLog.observe(o); } catch (e) { /* 위와 같음 */ } }
}

// 모아둔 관측을 서버로 내보낸다. 실패해도 outbox에 남으므로 여기서는 조용히 넘어간다.
async function flushObs(emit, quick) {
  if (!activeSink) return;
  try {
    const r = await activeSink.flush(quick ? { quick: true, maxBatches: 3 } : undefined);
    if (r && r.sent) emit(`DB 연동: ${r.sent}건 전송 완료 (대기 ${r.counts ? r.counts.pending : '?'} · 보류 ${r.counts ? r.counts.hold : '?'})`);
  } catch (e) { /* 전송 실패는 outbox가 보존 */ }
}

// 게스트 예방적 신원 회전: N게시물마다 새 세션(빈 쿠키 컨텍스트)+UA로 갈아 세션 한도를 미리 푼다.
// 1.9.12: 통제 실험 확증 — 차단은 세션(쿠키) 단위 누적 요청 수 기준이며 한도는 세션당 ~33건
// (404 응답도 포함). 시간 경과·요청 간격·URL 형식·시간대는 변수가 아니고, 새 쿠키 컨텍스트로만
// 즉시 리셋된다. rotateXhs()가 매번 새 인메모리 파티션(빈 쿠키)을 만들므로, 한도(~33)보다 넉넉히
// 낮은 25건마다 회전하면 어떤 세션도 한도에 닿지 않아 무한히 이어갈 수 있다(워밍업 1건 여유 포함).
const XHS_ROTATE_EVERY = 25;

// 1.9.13: 차단은 세 층이다(9/2~3 실측 133건 + 1.9.12 실행 로그).
//  (A) 세션 한도(~33건) → /login. 쿠키 리셋으로 즉시 해제 → 25건 주기 예방 교체가 정답.
//  (B) 게시물 단위 문제(삭제·계정정지·로그인벽) → 세션과 무관. 세션 교체로 대응하면 안 됨.
//  (C) 짧은 시간에 새 세션을 너무 많이 만들면 오는 상위 위험제어 → website-login/error 300011.
//      쿠키 리셋으로 안 풀림. 1.9.12는 (B)를 (A)로 오판해 튕길 때마다 세션을 갈다 (C)를 불렀다.
// 따라서 교체는 25건 주기(+세션 한도 확정 시 1회)로만 하고, 시간당 세션 생성 상한을 둔다.
const SESSION_CAP_PER_HOUR_DEFAULT = 6;

// 같은 세션에서 카나리를 다시 확인하는 최소 간격(요청 수). 직전 카나리 정상 뒤 이만큼 안에는
// /login 튕김을 게시물 로그인벽으로 본다(세션 한도는 25건 주기 교체로 사실상 안 옴). 단 연속 login
// 3건이면 강제 재확인.
const CANARY_REUSE_REQS = 10;
const LOGIN_STREAK_FORCE_CANARY = 3;
// 1.9.15: 새 세션 첫 N건은 워밍업 튕김(/login·website-login/error·300011)이 실제 차단이 아닌 경우가 있다
// (실측 9/4 00:22, 00:38 — 재시도로 전부 정상). sessionReqs는 워밍업 /explore 1건을 포함하므로 +1.
const WARMUP_GRACE = 2;

// 판정 불가(unknown: 타임아웃·데이터 없음)가 연속 이만큼이면 네트워크/렌더러 문제로 보고 중단
// (100행에 헛 '차단' 스탬프를 찍지 않기 위해).
const UNKNOWN_STREAK_STOP = 8;

// 1.9.12: 현재 게스트 세션의 xhs 요청 1건 계수 — 게시물·작성자 프로필·카나리·재시도 모두 서버 요청이라
// 한도에 똑같이 잡히므로 한 카운터로 센다. XHS_ROTATE_EVERY 도달 시 새 세션으로 교체(상한 적용).
async function bumpXhsRequest(wins, summary, emit, control, n = 1) {
  summary.xhsVisits = (summary.xhsVisits || 0) + n;
  summary.sessionReqs = (summary.sessionReqs || 0) + n;
  if (summary.sessionReqs >= XHS_ROTATE_EVERY) {
    // 1.9.16: 상한에 걸리면 여기서 잠들지 않는다(실측 9/7: 33~38분 대기 3회, 그동안 도우인 행도 멈춤).
    // 대신 '교체 대기' 표시만 두고, 다음 샤오홍슈 행에서 시간이 될 때까지 기다렸다 교체한다.
    const readyAt = xhsCapReadyAt(summary);
    if (readyAt > Date.now()) {
      if (!summary.xhsRotatePending) {
        const cap = Number(summary.sessionCapPerHour) > 0 ? Number(summary.sessionCapPerHour) : SESSION_CAP_PER_HOUR_DEFAULT;
        emit(`    ⏸ 세션 생성 상한(시간당 ${cap}회) — ${Math.ceil((readyAt - Date.now()) / 60000)}분 뒤 교체 가능. 다음 샤오홍슈 행에서 대기 후 교체`);
      }
      summary.xhsRotatePending = true;
      summary.xhsCapReadyAt = readyAt;
      return;
    }
    await rotateWithCap(wins, summary, emit, control, `${XHS_ROTATE_EVERY}건 주기`);
  }
}

// 1.9.16: 시간당 상한 기준으로 다음 세션 교체가 가능해지는 시각(ms). 지금 가능하면 0.
function xhsCapReadyAt(summary) {
  const cap = Number(summary.sessionCapPerHour) > 0 ? Number(summary.sessionCapPerHour) : SESSION_CAP_PER_HOUR_DEFAULT;
  const now = Date.now();
  summary.rotationTimes = (summary.rotationTimes || []).filter((t) => now - t < 3600000);
  if (summary.rotationTimes.length < cap) return 0;
  return summary.rotationTimes[0] + 3600000;
}

// 샤오홍슈 행 방문 직전 게이트. 교체 대기 중이면 시간이 될 때까지 여기서 기다렸다가 교체한다(정지 유효).
// 2.0.3: 이월 폐지 — 행을 뒤로 미루지 않고 그 자리에서 결과를 낸다("한 번에 싹 다").
async function xhsRotateGate({ wins, summary, emit, control }) {
  if (!summary.xhsRotatePending) return true;
  const readyAt = xhsCapReadyAt(summary);
  if (readyAt > Date.now()) {
    emit(`    ⏸ 샤오홍슈 세션 교체 가능까지 ${Math.ceil((readyAt - Date.now()) / 60000)}분 대기(정지 버튼 유효)`);
    await gatedSleep(readyAt - Date.now(), control);
  }
  summary.xhsRotatePending = false;
  await rotateWithCap(wins, summary, emit, control, `${XHS_ROTATE_EVERY}건 주기(대기 후)`);
  return true;
}

// 1.9.13: 세션 교체 + 시간당 상한. 상한에 걸리면 가장 오래된 교체가 1시간을 넘길 때까지 대기(정지 유효).
async function rotateWithCap(wins, summary, emit, control, why) {
  const cap = Number(summary.sessionCapPerHour) > 0 ? Number(summary.sessionCapPerHour) : SESSION_CAP_PER_HOUR_DEFAULT;
  const now = Date.now();
  summary.rotationTimes = (summary.rotationTimes || []).filter((t) => now - t < 3600000);
  if (summary.rotationTimes.length >= cap) {
    const waitMs = Math.max(1000, summary.rotationTimes[0] + 3600000 - now);
    emit(`    ⏸ 세션 생성 상한(시간당 ${cap}회) 도달 — ${Math.ceil(waitMs / 60000)}분 대기 후 교체(정지 버튼 유효)`);
    await gatedSleep(waitMs, control);
    summary.rotationTimes = summary.rotationTimes.filter((t) => Date.now() - t < 3600000);
  }
  await wins.rotateXhs(); // 내부에서 sessionReqs=1(워밍업분)·세션 카나리 캐시 리셋
  summary.xhsRotatePending = false; // 1.9.16: 어느 경로로든 교체됐으면 대기 표시 해제
  summary.xhsCapReadyAt = 0;
  summary.rotationTimes.push(Date.now());
  summary.rotations = (summary.rotations || 0) + 1;
  emit(`    게스트 세션 교체(빈 쿠키, ${why} · 누적 ${summary.rotations}회)`);
}

// 1.9.13: 같은 세션에서 카나리 확인(교체 없이). 결과 캐시: 정상이면 sessionCanaryOkAt=sessionReqs.
async function checkCanary(wins, summary, emit, control) {
  const r = await C.canaryCheck(wins.ensureXhs());
  // 캐시는 계수 전에 기록 — 계수 중 25건 주기 교체가 일어나면 rotateXhs가 캐시를 null로 지운다(새 세션 미확인).
  if (r.status === 'ok') summary.sessionCanaryOkAt = (summary.sessionReqs || 0) + (r.requests || 0);
  await bumpXhsRequest(wins, summary, emit, control, r.requests || 0);
  if (r.status === 'none' || (r.status === 'unknown' && (r.expired || 0) >= 2)) {
    // 2.0.2: 후보 소진(대부분 토큰 만료). 피드에서 재수확 1회 시도(요청 1건) 후 재판정.
    const info = C.canaryInfo();
    emit(`    ⚠ 카나리 후보 없음(토큰 만료 ${info.expired}·삭제 ${info.dead}·풀 ${info.pool}) — 피드에서 재수확 시도`);
    let n = 0;
    try { await C.warmupXhs(wins.ensureXhs()); n = C.canaryInfo().pool; } catch (_) { /* 무시 */ }
    await bumpXhsRequest(wins, summary, emit, control, 1);
    if (n > 0) {
      const r2 = await C.canaryCheck(wins.ensureXhs());
      if (r2.status === 'ok') summary.sessionCanaryOkAt = (summary.sessionReqs || 0) + (r2.requests || 0);
      await bumpXhsRequest(wins, summary, emit, control, r2.requests || 0);
      emit(`    카나리 재수확 ${n}건 → 판정 ${r2.status}`);
      return r2;
    }
    emit('    ⚠ 피드 수확도 실패 — 이번 세션은 카나리 없이 진행(홈 튕김은 삭제 보류)');
  }
  return r;
}
function canaryRecentlyOk(summary) {
  return summary.sessionCanaryOkAt != null && (summary.sessionReqs - summary.sessionCanaryOkAt) < CANARY_REUSE_REQS;
}

// 상위 위험제어(300011 등) 확정 → 세션 교체 금지, 즉시 종료.
function riskErr() {
  const e = new Error('샤오홍슈 상위 위험제어(300011) — 세션 교체로 풀리지 않음. 작업 중단.');
  e.code = 'XHS_RISK';
  return e;
}

// 타겟 재시도(retryList/수동)용 최종 스윕 라운드. 각 라운드 시작 시 새 세션을 확보해 재수집.
const FINAL_SWEEP_MAX_ROUNDS = 3;

function stopErr() {
  const e = new Error('사용자 정지됨.');
  e.code = 'STOPPED';
  return e;
}

// 게스트 스티키 차단 확정 → 작업 중단(헛대기 방지). STOPPED처럼 상위로 전파.
function blockedErr() {
  const e = new Error('샤오홍슈 위험제어(연속 차단) — 작업 중단.');
  e.code = 'XHS_BLOCKED';
  return e;
}

// 병원/행 단위 catch에서 삼키면 안 되는 치명 오류(정지/스티키 차단).
function isFatal(err) {
  return !!(err && (err.code === 'STOPPED' || err.code === 'XHS_BLOCKED' || err.code === 'XHS_RISK'));
}

// 정지 요청 확인. control = { stopped }.
async function gate(control) {
  if (control && control.stopped) throw stopErr();
}

// 정지에 반응하는 긴 대기(쿨다운용). 1초 단위로 쪼개 정지를 확인.
async function gatedSleep(ms, control) {
  let left = ms;
  while (left > 0) {
    await gate(control); // 정지 시 throw
    const chunk = Math.min(1000, left);
    await C.sleep(chunk);
    left -= chunk;
  }
}


// 1.9.15: '차단' 스탬프 함수 제거 — 판정 못 한 행에는 아무것도 쓰지 않는다(빈칸=미수집). 실패 사유는 확인불가/링크오류/로그인필요로 분리.

// 1.9.14: 수집상태 '확인불가 YYYY-MM-DD HH:mm' — 도우인 퍼즐 아닌 실패 2회(수치 못 읽음). 수치 유지.
// 종전엔 '차단'으로 찍어 삭제·차단 집계를 오염시켰다(실제로는 대부분 느린 로드/셀렉터 미출현).
async function stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail = '', obsKind = 'unverified' }) {
  // 2.0.0: 시트 기입 여부와 무관하게 '본 것'은 관측으로 남긴다(실패도 실패 관측으로 기록).
  noteObs(obsKind, { detail });
  if (cols.collectedAt === -1) return;
  if (mode !== 'full') {
    const existing = String((row[cols.collectedAt] && row[cols.collectedAt].value) || '').trim();
    if (existing.startsWith('확인불가') && existing.includes(today)) return;
  }
  const d = String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  await qWrite(sheets, spreadsheetId, tab, { col: cols.collectedAt, rowNum, value: `확인불가 ${S.nowStamp()}${d ? ' ' + d : ''}` });
}

// 1.9.15: 수집상태 '링크오류 YYYY-MM-DD HH:mm 사유' — xsec_token 없음/무효(300031), 게시물 아닌 링크 등.
// 담당자가 공유 링크를 다시 붙여야 풀리는 문제. 카나리·세션 교체 없음, 수치 유지.
async function stampLinkError({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, reason = '' }) {
  noteObs('link_error', { detail: reason });
  if (cols.collectedAt === -1) return;
  if (mode !== 'full') {
    const existing = String((row[cols.collectedAt] && row[cols.collectedAt].value) || '').trim();
    if (existing.startsWith('링크오류') && existing.includes(today)) return;
  }
  const rs = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  await qWrite(sheets, spreadsheetId, tab, { col: cols.collectedAt, rowNum, value: `링크오류 ${S.nowStamp()}${rs ? ' ' + rs : ''}` });
}

// 1.9.14: 도우인 최근수집 건너뛰기 판정(순수 함수). prev=이전 수집상태 원문, postedRaw=게시일 원문.
// 접두어 없는 성공 스탬프('YYYY-MM-DD HH:mm')가 refreshDays 이내이고, 게시일이 recentDays보다 오래됐을 때만 true.
// 게시일 해석 불가/빈칸 → 최근 취급(false). refreshDays 0 → 항상 false(전량 방문).
function douyinSkipFresh({ prev, postedRaw, refreshDays, recentDays, now }) {
  if (!(refreshDays > 0)) return false;
  const p = String(prev || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(p)) return false;
  const stamp = new Date(p.slice(0, 10));
  if (Number.isNaN(stamp.getTime())) return false;
  const t = now || new Date();
  const ageDays = (t.getTime() - stamp.getTime()) / 86400000;
  if (ageDays >= refreshDays) return false;
  const posted = S.parseLooseDate(postedRaw, t);
  if (!posted) return false;
  const postAgeDays = (t.getTime() - posted.getTime()) / 86400000;
  return postAgeDays > recentDays;
}

// 1.9.16: 도우인 리다이렉트 이력 기록/삭제 — summary.dyRedirects[pid] = { n, days[] } (main이 state.json에 보존)
function noteDyRedirect(summary, pid, today) {
  const rec = summary.dyRedirects[pid] || { n: 0, days: [] };
  rec.n += 1;
  if (!rec.days.includes(today)) rec.days.push(today);
  if (rec.days.length > 10) rec.days = rec.days.slice(-10);
  summary.dyRedirects[pid] = rec;
  return rec;
}
function forgetDyRedirect(summary, pid) {
  if (summary.dyRedirects && summary.dyRedirects[pid]) delete summary.dyRedirects[pid];
}

function douyinSessionTag(summary) {
  const mins = summary.dySessionStartAt ? Math.round((Date.now() - summary.dySessionStartAt) / 60000) : 0;
  return `세션 ${summary.dySessionReqs || 0}번째 요청 · 세션 시작 후 ${mins}분`;
}
// 도우인 퍼즐이 풀릴 때까지 그 자리에서 대기(정지에만 반응). 알림 10분·30분·1시간·이후 매시간. 요청 없음(DOM 확인만).
// 2.0.3: 이월 폐지 — 퍼즐이 뜬 링크에서 멈춰 기다렸다가 같은 링크를 다시 연다. 창을 닫으면 다시 띄워 그 링크를 연다.
// 2.0.9: 대기 상한(DY_PUZZLE_WAIT_MAX_MIN). 종전 무기한 대기는 새벽 자동 실행을 5~63시간 멈춰 세웠다(11/8~11/17 실측).
//   상한을 넘기면 이번 실행에서는 수집 창 경로를 닫고(summary.dyDesktopOff) 나머지 행을 계속한다 — 도우인은
//   공유 페이지가 주 경로라 대부분 영향이 없다. 반환: 풀림 true / 상한 초과·이미 중단 false.
const DY_PUZZLE_WAIT_MAX_MIN = 10;
async function waitDouyinPuzzleUntilSolved(wins, { emit, notify, control, summary, url }) {
  if (summary.dyDesktopOff) return false;
  const open = () => { const d = wins.ensureDouyin(); try { d.show(); } catch (_) { /* 무시 */ } return d; };
  let dwin = open();
  summary.dyPuzzles++;
  const startedAt = Date.now();
  const schedule = [10, 30, 60];
  let nextIdx = 0, nextAtMin = schedule[0];
  emit(`⏸ 도우인 퍼즐 — 수집 창에서 풀어주세요. 최대 ${DY_PUZZLE_WAIT_MAX_MIN}분 대기 후 이 실행에서는 수집 창 없이 계속합니다 (${douyinSessionTag(summary)})`);
  if (typeof notify === 'function') notify('도우인 퍼즐 해결 필요', `수집 창에서 봇 확인 퍼즐을 풀어주세요. ${DY_PUZZLE_WAIT_MAX_MIN}분 안에 풀리면 같은 링크부터 이어서 수집합니다. (${douyinSessionTag(summary)})`, { slack: true });
  for (;;) {
    await gatedSleep(5000, control);
    if (Date.now() - startedAt >= DY_PUZZLE_WAIT_MAX_MIN * 60000) {
      summary.dyDesktopOff = true;
      emit(`⏭ 도우인 퍼즐 ${DY_PUZZLE_WAIT_MAX_MIN}분 미해결 — 이번 실행은 도우인 수집 창을 닫고 계속합니다(공유 페이지로 못 읽는 도우인 행만 확인불가, 수치 유지)`);
      if (typeof notify === 'function') notify('도우인 퍼즐 미해결', `${DY_PUZZLE_WAIT_MAX_MIN}분 동안 풀리지 않아 수집 창 없이 계속합니다.`, { slack: true });
      wins.closeDouyin();
      return false;
    }
    if (!wins.douyin || wins.douyin.isDestroyed()) { // 사용자가 창을 닫음 → 다시 띄워 같은 링크를 열고 재확인
      dwin = open();
      try { await C.collectDouyinPost(dwin, url); } catch (_) { /* 로드 실패는 무시 */ }
      continue;
    }
    if (!(await C.douyinPuzzlePresent(dwin))) {
      emit('▶ 도우인 퍼즐 해결됨 — 같은 링크 재접속');
      if (typeof notify === 'function') notify('도우인 퍼즐 해결됨', '같은 링크부터 이어서 수집합니다.', { slack: true });
      return true;
    }
    const mins = Math.round((Date.now() - startedAt) / 60000);
    if (mins >= nextAtMin) {
      while (mins >= nextAtMin) { nextIdx += 1; nextAtMin = nextIdx < schedule.length ? schedule[nextIdx] : nextAtMin + 60; }
      emit(`    … 도우인 퍼즐 대기 중 ${mins}분`);
      if (typeof notify === 'function') notify('도우인 퍼즐 대기 중', `${mins}분째 대기 — 수집 창에서 퍼즐을 풀어주세요.`, { slack: true });
    }
  }
}
// 퍼즐이 떠 있는 동안 기다렸다가 같은 링크를 다시 연다. 퍼즐이 없을 때까지 반복.
async function douyinCollectThroughPuzzle(wins, url, ctx) {
  if (ctx.summary.dyDesktopOff) return { kind: 'puzzle' }; // 2.0.9: 이번 실행에서 수집 창 중단됨
  let result = await C.collectDouyinPost(wins.ensureDouyin(), url).catch(() => ({ kind: 'unknown' }));
  while (await C.douyinPuzzlePresent(wins.ensureDouyin())) {
    if (!(await waitDouyinPuzzleUntilSolved(wins, { ...ctx, url }))) return { kind: 'puzzle' };
    ctx.summary.dySessionReqs++;
    result = await C.collectDouyinPost(wins.ensureDouyin(), url).catch(() => ({ kind: 'unknown' }));
  }
  return result;
}

// 1.9.13: 수집상태 '로그인필요 YYYY-MM-DD HH:mm' — 게시물 단위 로그인벽(세션 정상). 수치 유지.
async function stampLoginRequired({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode }) {
  noteObs('login_required', { detail: '게시물 로그인벽' });
  if (cols.collectedAt === -1) return;
  if (mode !== 'full') {
    const existing = String((row[cols.collectedAt] && row[cols.collectedAt].value) || '').trim();
    if (existing.startsWith('로그인필요') && existing.includes(today)) return;
  }
  await qWrite(sheets, spreadsheetId, tab, { col: cols.collectedAt, rowNum, value: `로그인필요 ${S.nowStamp()}` });
}

// 2.0.8: 샤오홍슈 404는 하루 한 번으로 삭제를 확정하지 않는다.
//   실측(엠레드 10월 KOC, 10/23·25·28): 살아 있는 글이 게스트에게 `/explore?source=404`로 나왔다가 이틀 뒤 정상 수집되는
//   일이 반복됐고 삭제날짜가 세 번 찍혔다(담당자가 지워도 다시 생김). 도우인 리다이렉트 3일 규칙과 같은 틀:
//   첫날 → 확인불가 '404 1일째(삭제 추정)'. 다른 날 또 404 → 모바일(별도 세션)로 확인해 /404면 삭제, 글이 보이면 삭제 아님.
//   정상 수집되면 이력을 지운다. 이력은 summary.dyRedirects['xhs:'+noteId]에 두어 state.json에 함께 보존된다.
async function xhsDeadConfirm({ label, tag, wins, sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, summary, emit, hospName, pid, r }) {
  const rec = noteDyRedirect(summary, 'xhs:' + pid, today);
  if (rec.days.length < 2) {
    summary.xhsDeadHeld = (summary.xhsDeadHeld || 0) + 1;
    if (r != null) summary.retryRows.push({ spreadsheetId, tab, r, hospName });
    emit(`    [의심삭제] ${tag} — ${label} → 404 ${rec.days.length}일째, 삭제 보류(다음 실행 재확인)`);
    await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `404 ${rec.days.length}일째(삭제 추정, 다음 실행 재확인)`, obsKind: 'unverified' });
    return;
  }
  summary.mobileProbes = (summary.mobileProbes || 0) + 1;
  if (summary.mobileProbes > 25) { wins.closeMobile(); summary.mobileProbes = 1; }
  const url = S.cellUrl(row[cols.link]);
  const verdict = url ? await C.confirmDeletedMobile(wins.ensureMobile(), url).catch(() => 'unknown') : 'unknown';
  if (verdict === 'deleted') {
    emit(`    [삭제판정] ${tag} — ${label}, ${rec.days.length}일 반복(${rec.days.slice(-3).join(',')}) + 모바일 /404 → 삭제`);
    await markDeleted({ sheets, spreadsheetId, tab, cols, rowNum, row, today, summary, emit, hospName, pid });
    return;
  }
  summary.xhsDeadHeld = (summary.xhsDeadHeld || 0) + 1;
  if (r != null) summary.retryRows.push({ spreadsheetId, tab, r, hospName });
  if (verdict === 'alive') {
    forgetDyRedirect(summary, 'xhs:' + pid);
    emit(`    [확인불가] ${tag} 수치 유지 — 웹 404 ${rec.days.length}일 반복이나 모바일에서 글이 보임 → 삭제 아님(게스트 차단/토큰 의심)`);
    await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: '웹 404 반복, 모바일 정상 표출 — 삭제 아님', obsKind: 'unverified' });
    return;
  }
  emit(`    [확인불가] ${tag} 수치 유지 — ${label}, 404 ${rec.days.length}일째이나 모바일 판정 불가 → 삭제 보류`);
  await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `404 ${rec.days.length}일째, 모바일 판정 불가 삭제보류`, obsKind: 'unverified' });
}

// 2.0.2: 'dead' 결과의 최종 판정. 명시 신호(/404 경로·errorCode)는 그대로 삭제. 홈 튕김(/, /explore)은
// 세션이 흔들릴 때도 나오므로(9/15 실측: 카나리 전멸 상태에서 402행 탭이 줄줄이 '명시 404(/)') 카나리가
// 정상일 때만 삭제로 확정하고, 아니면 확인불가(수치 유지·삭제 보류)로 남긴다.
async function deadVerdict({ res, where, wins, sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, summary, emit, hospName, pid, control, r }) {
  const tag = `[${hospName}] ${tab}!${rowNum} (${pid})`;
  if (res.explicit !== false) { // explicit === true 또는 구형 결과(필드 없음) → 종전 규칙
    await xhsDeadConfirm({ label: `${where}명시 404(${res.detail || ''})`, tag, wins, sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, summary, emit, hospName, pid, r });
    return;
  }
  // 홈 튕김 — 카나리로 세션 상태 확인. 최근 확인 결과는 연속 홈 튕김 2건까지만 재사용(세션이 방금 흔들렸을 수
  // 있으므로), 그 이상이면 요청을 써서라도 새로 확인한다(캐시만 믿고 줄줄이 삭제날짜 찍는 사고 방지).
  summary.homeBounceStreak = (summary.homeBounceStreak || 0) + 1;
  // 2.0.8: 최근 10분 안에 "다른 게시물로 이동"이 있었으면 위험제어 구간으로 보고 홈 튕김 삭제를 보류한다
  //   (10/28·10/30 실측: 남의 수치 기입과 홈 튕김 '삭제'가 같은 구간에서 연달아 나옴 — 산 글에 삭제날짜 위험).
  const riskRecent = summary.xhsRedirectAt && Date.now() - summary.xhsRedirectAt < 10 * 60000;
  const useCache = !riskRecent && canaryRecentlyOk(summary) && summary.homeBounceStreak <= 2;
  const c = riskRecent ? { status: 'risk' } : (useCache ? { status: 'ok', cached: true } : await checkCanary(wins, summary, emit, control));
  if (c.status === 'ok') {
    await xhsDeadConfirm({ label: `${where}${res.detail || '홈 튕김'} + 카나리 정상${c.cached ? '(최근)' : ''}`, tag, wins, sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, summary, emit, hospName, pid, r });
    return;
  }
  summary.deadHeld = (summary.deadHeld || 0) + 1;
  if (r != null) summary.retryRows.push({ spreadsheetId, tab, r, hospName });
  emit(`    [확인불가] ${tag} 수치 유지 — ${where}${res.detail || '홈 튕김'} · 카나리 ${c.status} → 삭제 보류(다음 실행 재판정)`);
  await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `${res.detail || '홈 튕김'} 카나리 ${c.status} 삭제보류`, obsKind: 'unverified' });
}

// 삭제 확정 처리: 삭제날짜 열이 있고 비었으면 오늘 날짜 기입(수치는 유지). 공용.
async function markDeleted({ sheets, spreadsheetId, tab, cols, rowNum, row, today, summary, emit, hospName, pid, inferred = false }) {
  // 2.0.0: 플랫폼이 명시한 404/소멸 신호로 판정한 삭제만 not_found로 올린다.
  // 추정 삭제(도우인 리다이렉트 N일 반복 등)는 inferred=true로 표시 → 서버에는 실패 관측으로만 간다.
  noteObs('deleted', { platformEvidence: !inferred, detail: inferred ? '추정 삭제(플랫폼 명시 신호 없음)' : '플랫폼 404/소멸 신호' });
  summary.deadRows++;
  // 1.9.15: 계정 단위 소멸 의심 보고용 — 아이디 열이 있으면 아이디, 없으면 첫 칸(구분: 계정1/계정2 등)으로 묶는다.
  try {
    const acct = String(((cols.authorId !== -1 ? row[cols.authorId] : row[0]) || {}).value || '').trim();
    if (acct) {
      const key = `${hospName}|${tab}|${acct}`;
      summary.deadByAccount[key] = (summary.deadByAccount[key] || 0) + 1;
    }
  } catch (_) { /* 보고용 — 실패 무시 */ }
  const dateVal = S.decideDeletedDate(cols.deleted, (row[cols.deleted] && row[cols.deleted].value) || '', today);
  if (dateVal !== null) {
    await qWrite(sheets, spreadsheetId, tab, { col: cols.deleted, rowNum, value: dateVal });
    summary.newDeleted++;
    emit(`    [삭제확인] [${hospName}] ${tab}!${rowNum} (${pid}) → 삭제날짜 ${dateVal}`);
  } else {
    emit(`    [삭제확인] [${hospName}] ${tab}!${rowNum} (${pid}) 수치 유지`);
  }
}

// log(msg) 콜백으로 진행 상황 append.
// resume=true면 journal.completed에 있는 병원명은 건너뜀. journal은 { loadProgress, saveProgress, clearProgress } 형태.
// control={stopped}로 실행 중 정지 제어(선택).
// notify(title,body): OS 알림 콜백(선택). lastDouyinUrl: 지난 실행 마지막 성공 도우인 URL(선택) — 시작 퍼즐 게이트용.
// only=[병원명...](수동 선택 수집)이면 목록에 없는 병원은 건너뜀. null/빈배열이면 전체.
// retryList=[{spreadsheetId,tab,r,hospName}...] 주어지면 병원 루프를 건너뛰고 그 행들만 재처리
//   (전체 완주 후 저장한 '실패 행'만 타겟 재시도 — 이미 된 행 재스캔 방지).
// unresolvedPath 주어지면 실행 끝에 최종 미해결(summary.retryRows)을 그 JSON 파일에 저장.
async function run({ config, log, resume = false, journal = null, control = null, only = null, onlyTabs = null, retryList = null, unresolvedPath = null, runMode = 'full', notify = null, lastDouyinUrl = null, dyRedirects = null, sink = null, obsLog = null }) {
  const emit = typeof log === 'function' ? log : () => {};
  // 2.0.0: 실행 단위 ID — 이 실행에서 나온 모든 관측이 같은 run_id를 공유한다.
  // activeSink는 아래 try 직전에 건다(사전 검증에서 throw하면 finally가 안 돌아 stale로 남는 것 방지).
  activeSink = null;
  activeObsLog = null;
  curMonthTab = '';
  obsCtx = null;
  gidCache.clear();
  const summary = {
    runId: require('crypto').randomUUID(),
    hospitals: 0,
    updatedCells: 0,
    newDeleted: 0,
    deadRows: 0,
    skipped: 0,
    offTarget: 0,
    resumedSkip: 0,
    errors: [],
    retryRows: [], // 게스트 튕김으로 확인불가 처리된 xhs 행 — 시간차 재시도 대상
    unresolved: 0, // 모든 재시도(시트 라이트 + 최종 스윕) 후에도 남은 미해결 튕김 행 수
    loginStreak: 0, // 1.9.13: 연속 /login 튕김 수 — LOGIN_STREAK_FORCE_CANARY 도달 시 카나리 강제 재확인
    unknownStreak: 0, // 1.9.13: 연속 판정불가 수 — UNKNOWN_STREAK_STOP 도달 시 네트워크/렌더러 문제로 중단
    loginWalls: 0, // 1.9.13: 게시물 로그인벽으로 판정한 행 수
    linkErrors: 0, // 1.9.15: 링크오류(토큰 없음/무효·게시물 아닌 링크) 행 수
    warmupRetries: 0, // 1.9.15: 새 세션 워밍업 튕김으로 재시도한 횟수
    deadByAccount: {}, // 1.9.15: 병원|탭|계정 → 이번 실행 삭제판정 행 수(계정 단위 소멸 의심 보고용)
    riskControl: false, // 1.9.13: 상위 위험제어(300011)로 중단됐는지
    sessionCapPerHour: Number(config.sessionCapPerHour) > 0 ? Number(config.sessionCapPerHour) : SESSION_CAP_PER_HOUR_DEFAULT,
    rotationTimes: [], // 세션 교체 시각(최근 1시간)
    runMode, // 'full' | 'incompleteRecheck' | 'incomplete' | 'deletedRecheck' — 실행 스코프
    undeleted: 0, // 재검증에서 오삭제로 밝혀져 삭제날짜를 지운 행 수
    stopped: false,
    blocked: false, // 게스트 스티키 차단으로 중단됐는지
    lastDouyinUrl: lastDouyinUrl || null, // 마지막 성공 도우인 게시물 URL(성공 없으면 입력값 유지)
    // 1.9.16: 도우인 리다이렉트(jingxuan) 이력 — postId → { n, days:[YYYY-MM-DD...] }. main이 state.json에 보존.
    // 실측(9/4~9/6 5회 실행): 리다이렉트 369건 중 209건이 2회 이상 반복, 다른 실행에서 정상이었던 건 22건(6%).
    // → 게시물에 붙는 상태(삭제·비공개)가 대부분. 서로 다른 3일에 반복되면 삭제로 확정, 그 전엔 확인불가.
    dyRedirects: (dyRedirects && typeof dyRedirects === 'object') ? dyRedirects : {},
    dyRedirectDeleted: 0, // 3일 반복으로 삭제 확정한 수
    xhsRotatePending: false, // 1.9.16: 25건 도달했으나 시간당 상한으로 교체 대기 중
    xhsCapReadyAt: 0,
    dyRetrySkipped: 0, // 이전 실행에서도 리다이렉트였던 게시물 — 재시도 생략 수
    // 1.9.14: 도우인 퍼즐은 '차단'이 아니라 '사람 확인 요청' — 세션을 차단 처리하지 않는다.
    dyPuzzles: 0, // 이번 실행에서 퍼즐이 뜬 횟수
    dySessionReqs: 0, // 현재 도우인 게스트 세션에서 보낸 요청 수(퍼즐 규칙 실측용 로그)
    dySessionStartAt: 0, // 현재 도우인 세션 시작 시각(ms)
    dySkippedFresh: 0, // 최근 성공 수집(douyinRefreshDays 이내)·오래된 게시물이라 건너뛴 도우인 행 수
    dyUnverified: 0, // 퍼즐 아닌 실패 2회 → '확인불가' 스탬프 행 수
    // 2.0.9: 도우인 공유 페이지(주 경로) 집계
    dyShareReqs: 0, dyShareOk: 0, dyShareDeleted: 0, dyShareHidden: 0, dyShareFail: 0,
    dyShareFailStreak: 0, dyShareOffUntil: 0,
    dyDesktopOff: false, // 퍼즐 대기 상한 초과 → 이번 실행에서 수집 창 경로 중단
    douyinRefreshDays: Number(config.douyinRefreshDays) >= 0 ? Number(config.douyinRefreshDays) : 7,
    douyinRecentDays: Number(config.douyinRecentDays) >= 0 ? Number(config.douyinRecentDays) : 14,
  };

  if (!config.serviceKeyPath) {
    throw new Error('서비스 계정 키 파일이 설정되지 않았습니다.');
  }

  // 관리 대상 판정 — partition 기준(가장 견고). 사이트가 하나도 없으면 수집할 게 없음.
  const sites = Array.isArray(config.loginSites) ? config.loginSites : [];
  if (!sites.length) {
    const e = new Error('관리 대상 사이트가 없습니다 — 관리 사이트에서 사이트를 추가하세요.');
    e.code = 'NO_SITES';
    throw e;
  }
  const managedXhs = sites.some((s) => s && s.partition === 'persist:xhs');
  const managedDouyin = sites.some((s) => s && s.partition === 'persist:douyin');

  // 1.9.9: 차단 회피 페이싱 구간 적용(config.pacingProfile) — 실행 시작 시 1회.
  const paceKey = C.setPacing(config.pacingProfile);
  const paceProf = C.PACING_PROFILES[paceKey];
  emit(`▶ 페이싱: ${paceProf.label} (게시물 간 ${paceProf.humanMin / 1000}~${paceProf.humanMax / 1000}s · ${paceProf.breakEvery}개마다 ${paceProf.breakMin / 1000}~${paceProf.breakMax / 1000}s 휴식)`);

  // 게스트 모드가 유일 경로: 로그인 없이 공개 수치(좋아요/저장/댓글/팔로워)를 수집한다.
  // 워밍업으로 익명 쿠키를 확보하고, 튕김(세션 스로틀)은 반응형 신원 교체로 즉시 복구한다.
  emit('게스트 모드로 공개 수치 수집(로그인 불필요).');

  // 2. Sheets 클라이언트
  const { sheets } = S.makeSheetsClient(config.serviceKeyPath);

  // 3. 처리 계획 수립 — 대상 탭 설정을 월 순서 그룹으로 변환.
  //   전체/기간: 마스터의 월 탭을 오름차순으로, 각 월의 병원 명단을 읽어 '월 그룹'을 만든다.
  //   같은 병원이 여러 달에 겹치면 처음 나온 달에만 배정(시트 ID 기준 전역 중복 제거) —
  //   병원 시트는 어차피 모든 탭을 순회하므로 한 번 처리로 그 병원의 전체 월 데이터가 갱신된다.
  //   자동/지정: 단일 월 그룹 하나.
  // 연·월 탭 판정을 위해 마스터 전체 탭 목록을 읽는다(자동/전체/기간 모두 필요; 지정 모드도 무해).
  const scopeAllTabs = await S.getSheetTabs(sheets, config.masterSheetId);
  const scope = S.resolveScope(config, scopeAllTabs);
  const siteLabel = [managedXhs ? '샤오홍슈' : null, managedDouyin ? '도우인' : null].filter(Boolean).join(' + ') || '(없음)';
  emit(`▶ 대상 사이트: ${siteLabel}`);

  const hospitalGroups = []; // [{ month, hospitals: [...] }]
  const seenSheets = new Set();
  if (scope.mode === 'all' || scope.mode === 'range') {
    if (!scope.months.length) {
      emit(`⚠ ${scope.modeLabel}: 처리할 월 탭이 없습니다. 마스터 시트에 'N월' 형식 탭이 있는지 확인하세요.`);
    }
    for (const mTab of scope.months) {
      let list;
      try {
        list = await S.getMasterHospitals(sheets, config.masterSheetId, mTab);
      } catch (err) {
        emit(`  [마스터 탭 스킵] '${mTab}' — ${err && err.message ? err.message : err}`);
        continue;
      }
      const fresh = [];
      for (const h of list) {
        const key = S.extractSheetId(h.url) || `${h.name}\u0000${h.url}`;
        if (seenSheets.has(key)) continue;
        seenSheets.add(key);
        fresh.push(h);
      }
      hospitalGroups.push({ month: mTab, hospitals: fresh });
      emit(`  · '${mTab}' 탭: 병원 ${list.length}곳${fresh.length < list.length ? ` (중복 제외 신규 ${fresh.length})` : ''}`);
    }
  } else {
    const mTab = scope.months[0];
    emit(`마스터 시트 '${mTab}' 탭에서 병원 목록 읽는 중...`);
    const list = await S.getMasterHospitals(sheets, config.masterSheetId, mTab);
    hospitalGroups.push({ month: mTab, hospitals: list });
  }
  // 처리 계획을 배너용으로 emit(월 칩·모드 태그 파싱용). 대괄호 안 콤마 구분.
  const planMonths = hospitalGroups.map((g) => g.month);
  emit(`▶ 처리 계획(${scope.modeLabel}): [${planMonths.join(', ')}]`);
  const totalHosp = hospitalGroups.reduce((n, g) => n + g.hospitals.length, 0);
  emit(`병원 ${totalHosp}곳 발견.`);

  const managed = { xhs: managedXhs, douyin: managedDouyin };
  // 수집 창 홀더. 관리 중인 사이트만 창을 생성하고 runner가 소유한다(finally에서 정리).
  // 실행 중 사용자가 창을 닫아도 ensure*()가 새 창을 만들어 수집을 이어간다.
  // 현재 게스트 신원. 1.9.13: UA는 실행당 1회만 고르고 교체 때는 유지한다 — 사용자 실측(같은 크롬,
  // 같은 UA, 쿠키만 삭제)이 무한 진행의 조건이었고, 같은 IP에서 UA까지 계속 바뀌는 건 지문 변동 신호.
  const initialXhsUa = C.pickChromeUa();
  const initialXhsPartition = C.nextXhsPartition();
  const wins = {
    xhsUa: initialXhsUa,
    xhsPartition: initialXhsPartition,
    xhs: managedXhs ? C.makeCollectorWindow({ show: config.showBrowser, partition: initialXhsPartition, ua: initialXhsUa }) : null,
    douyin: null, // 지연 생성(ensureDouyin) — 도우인 링크 없는 병원/탭에선 아예 안 만든다.
    douyinPartition: C.nextDouyinPartition(), // 1.9.13: 실행당 1개 게스트 세션(재생성은 창만, 세션 유지)
    ensureXhs() {
      if (!managedXhs) return null;
      if (!this.xhs || this.xhs.isDestroyed()) {
        emit('수집 창이 닫힘 — 새 창을 열어 계속합니다.');
        this.xhs = C.makeCollectorWindow({ show: config.showBrowser, partition: this.xhsPartition, ua: this.xhsUa });
      }
      return this.xhs;
    },
    ensureDouyin() {
      if (!managedDouyin) return null;
      if (!this.douyin || this.douyin.isDestroyed()) {
        // 1.9.13: 게스트 인메모리 파티션(persist:douyin의 캡차/상태 잔존 회피)
        this.douyin = C.makeCollectorWindow({ show: config.showBrowser, partition: this.douyinPartition });
        if (!summary.dySessionStartAt) summary.dySessionStartAt = Date.now(); // 1.9.14: 세션(파티션) 첫 창 시각
      }
      return this.douyin;
    },
    // 도우인 창 닫기: 영상 오디오/렌더러 힙 해제. 다음 탭이 도우인 아닐 때 호출 → xhs 탭 도는 내내
    // 도우인 영상 소리가 나던 문제 제거. 다음 도우인 링크에서 ensureDouyin이 다시 만든다(워밍업 불필요).
    closeDouyin() {
      if (this.douyin && !this.douyin.isDestroyed()) {
        try { this.douyin.destroy(); } catch (_) { /* 무시 */ }
      }
      this.douyin = null;
    },
    // 삭제 확정용 모바일 UA 창(지연 생성). 데스크톱 게스트 튕김만으론 삭제/제한을 못 가르므로
    // 모바일 웹의 명시적 /404로 최종 확정한다. 사용 빈도 낮아 재생성 불필요.
    mobile: null,
    ensureMobile() {
      if (!this.mobile || this.mobile.isDestroyed()) this.mobile = C.makeMobileWindow();
      return this.mobile;
    },
    closeMobile() {
      if (this.mobile && !this.mobile.isDestroyed()) { try { this.mobile.destroy(); } catch (_) { /* 무시 */ } }
      this.mobile = null;
    },
    // 게스트 신원 교체: 새 인메모리 파티션+UA로 새 창을 먼저 만들고 warmup한 뒤 옛 창을 destroy.
    // (create-후-destroy 필수 — destroy-먼저면 GPU 비활성 환경에서 새 창 GL 컨텍스트가 깨져 warmup 무한 정지)
    // 스토리지 초기화 API는 직후 warmup을 멈추므로 쓰지 않는다 — 매번 새 인메모리 파티션(창 파괴 시 세션 폐기).
    async rotateXhs() {
      if (!managedXhs) return;
      const oldWin = this.xhs;
      this.xhsPartition = C.nextXhsPartition();
      // UA 유지(1.9.13) — this.xhsUa 그대로
      const nw = C.makeCollectorWindow({ show: config.showBrowser, partition: this.xhsPartition, ua: this.xhsUa });
      try { await C.warmupXhs(nw); } catch (_) { /* 워밍업 실패는 수집에 영향 없음 */ }
      this.xhs = nw;
      if (oldWin && !oldWin.isDestroyed()) { try { oldWin.destroy(); } catch (_) {} }
      // 1.9.12: 새 세션은 요청 한도 카운터도 0부터 — 워밍업(/explore) 1건은 미리 계수해 둔다.
      summary.sessionReqs = 1;
      summary.sessionCanaryOkAt = null; // 1.9.13: 새 세션은 카나리 미확인 상태
      summary.loginStreak = 0;
    },
    // 도우인 수집창 재생성: 영상 페이지가 무거워 렌더러 힙이 크게 쌓인다. xhs와 동일하게
    // 창 destroy → 새 창.
    recycleDouyin() {
      if (!managedDouyin || !this.douyin || this.douyin.isDestroyed()) return;
      const old = this.douyin;
      try {
        old.destroy();
      } catch (_) {
        /* destroy 실패는 무시 */
      }
      this.douyin = C.makeCollectorWindow({ show: config.showBrowser, partition: this.douyinPartition });
    },
    // 1.9.13: 도우인 세션 자체를 새로 — 프리플라이트 퍼즐 재확인용
    freshDouyinSession() {
      this.closeDouyin();
      this.douyinPartition = C.nextDouyinPartition();
      summary.dySessionReqs = 0; // 1.9.14: 새 세션 → 요청 계수·시작 시각 초기화
      summary.dySessionStartAt = 0;
    },
  };
  const today = S.todayIso();

  // 탭 필터가 걸린 부분 실행은 병원을 일부 탭만 처리하므로 저널(완료 기록)을 건드리면 안 됨 —
  // 기록하면 이후 전체 실행의 이어하기에서 그 병원이 통째로 스킵된다.
  const partialRun = Array.isArray(onlyTabs) && onlyTabs.length > 0;
  if (partialRun) journal = null;

  // 저널 초기화: resume이면 기존 progress의 completed 이어받기, 아니면 새로 시작.
  const existing = resume && journal ? journal.loadProgress() : null;
  const progress = {
    date: today,
    tab: S.journalScopeKey(config), // 이어하기 저널 스코프 키(대상 탭 설정·월 전환·마스터 변경 시 달라짐)
    startedAt: (existing && existing.startedAt) || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    completed: existing && Array.isArray(existing.completed) ? [...existing.completed] : [],
    finished: false,
  };
  if (journal) {
    if (!resume) journal.clearProgress();
    journal.saveProgress(progress);
  }
  const done = new Set(progress.completed);

  // 작성자 프로필 수집은 run 전체에서 작성자별 1회만(병원 넘어가도 캐시 유지).
  const authorCache = new Map();

  // 차단 회피: 게시물 직행 전 홈 피드를 먼저 열어 사람 흐름을 흉내낸다.
  if (managedXhs) {
    emit('워밍업: 샤오홍슈 피드 여는 중...');
    try {
      await C.warmupXhs(wins.ensureXhs());
    } catch (e) {
      /* 워밍업 실패는 수집에 영향 없음 */
    }
    summary.sessionReqs = 1; // 1.9.12: 첫 세션의 워밍업 1건 계수
    emit(`게스트 세션 한도 대응: ${XHS_ROTATE_EVERY}건마다 새 세션(빈 쿠키)으로 자동 교체`);
  }

  let stopped = false;
  activeSink = sink || null; // 2.0.0: 여기서부터 finally가 반드시 해제한다
  activeObsLog = obsLog || null; // 2.0.9
  activeWriteQ = WQ.createWriteQueue({ sheets, S, emit }); // 2.0.2
  try {
    // 도우인 시작 게이트: 지난 실행의 마지막 성공 도우인 URL을 열어 봇 퍼즐 벽인지 먼저 확인.
    // 퍼즐이면 창을 띄우고 사용자 해결을 최대 10분 대기(자동 풀이 없음). 미해결이면 도우인 차단 표시.
    // 로드 실패(퍼즐 아님)는 통과 — 본수집이 판정한다.
    // 2.0.9: 프리플라이트 폐지 — 도우인은 공유 페이지가 주 경로라 시작부터 수집 창을 열 이유가 없다.
    //   이 단계가 새벽 자동 실행을 시작 45초 만에 퍼즐 대기로 세웠다(11/17: 05:00 시작 → 5시간 대기, 수집 0건).
    const DY_PREFLIGHT = false;
    if (DY_PREFLIGHT && managed.douyin && lastDouyinUrl) {
      emit('도우인 프리플라이트: 봇 퍼즐 확인 중...');
      const dwin = wins.ensureDouyin();
      try { await C.collectDouyinPost(dwin, lastDouyinUrl); } catch (_) { /* 로드 실패는 통과 */ }
      if (await C.douyinPuzzlePresent(dwin)) {
        // 1.9.13: 퍼즐은 세션에 붙는 경우가 많다 — 사용자 대기 전에 새 게스트 세션으로 1회 재확인.
        wins.freshDouyinSession();
        const dwin2 = wins.ensureDouyin();
        try { await C.collectDouyinPost(dwin2, lastDouyinUrl); } catch (_) { /* 통과 */ }
        if (await C.douyinPuzzlePresent(dwin2)) {
          await waitDouyinPuzzleUntilSolved(wins, { emit, notify, control, summary, url: lastDouyinUrl }); // 2.0.3: 풀릴 때까지 대기
        } else {
          emit('도우인 퍼즐 — 새 게스트 세션에서는 없음, 수집 계속.');
        }
      }
      wins.closeDouyin();
    }

    if (Array.isArray(retryList) && retryList.length) {
      // 타겟 재시도 모드: 저장해둔 실패 행만 처리(병원 전체 재스캔 안 함).
      emit(`타겟 재시도 모드 — 실패 행 ${retryList.length}개만 처리.`);
      summary.retryRows = retryList.slice();
      await finalSweep({ sheets, wins, today, emit, summary, control, managed, authorCache, notify });
    } else {
    let monthIdx = 0;
    // 1.8.2: 전체 진행 표시용 — 이번 실행에서 돌 병원(약국/브랜드) 총수와 순번.
    const hospTotal = hospitalGroups.reduce((a, g) => a + g.hospitals.length, 0);
    let hospSeq = 0;
    // 1.9.11: 차단 중단 시 "몇 곳을 못 돌았는지" 정직하게 보고하기 위한 추적.
    summary.hospTotal = hospTotal;
    summary.hospSeq = 0;
    // 1.9.11: 월 작업 사이 휴식(분) — 요청량을 시간으로 분산해 위험제어 문턱을 낮춘다.
    const interRestMs = Math.max(0, Number(config.interRestMin != null ? config.interRestMin : 3)) * 60000;
    for (const grp of hospitalGroups) {
      await gate(control);
      monthIdx++;
      if (monthIdx > 1 && interRestMs > 0) {
        emit(`… 월 작업 간 휴식 ${Math.round(interRestMs / 60000)}분 (차단 회피)`);
        await gatedSleep(interRestMs, control);
      }
      curMonthTab = grp.month || '';
      if (grp.month) emit(`▶ 진행 월: ${grp.month} (${monthIdx}/${hospitalGroups.length})`);
      for (const hosp of grp.hospitals) {
        await gate(control); // 병원 시작 전 일시정지/정지 확인
        hospSeq++;
        summary.hospSeq = hospSeq;
        if (Array.isArray(only) && only.length && !only.includes(hosp.name)) {
          emit(`[선택 제외] ${hosp.name}`);
          continue;
        }
        if (resume && done.has(hosp.name)) {
          emit(`[이어하기 스킵] ${hosp.name}`);
          summary.resumedSkip++;
          continue;
        }
        // 1.8.4: 시트 주소가 빈 행은 처리 불가 → 스킵(이전엔 빈 ID로 API 호출해 [오류]로 새던 케이스).
        if (!hosp.url) {
          emit(`[스킵] ${hosp.name} — 구글 시트 주소 없음`);
          summary.skipped++;
          markDone(journal, progress, done, hosp.name);
          continue;
        }
        // 1.8.4: 비고 스킵은 병원 마스터에만 적용(병원: 비고=제외 사유).
        // 약국/브랜드 마스터의 비고는 콘텐츠 설명("KOL 8" 등)이므로 무시하고 수집한다.
        const noteSkips = !hosp.kind || hosp.kind === '병원';
        if (hosp.note && noteSkips) {
          emit(`[스킵] ${hosp.name} — 비고: ${hosp.note}`);
          summary.skipped++;
          markDone(journal, progress, done, hosp.name);
          continue;
        }
        summary.hospitals++;
        emit(`▶ 병원 진행: ${hosp.name} (${hospSeq}/${hospTotal})`);
        try {
          await processHospital({ sheets, wins, hosp, today, emit, summary, control, managed, authorCache, onlyTabs, notify });
          // 성공한 병원만 완료로 기록 — 실패 병원을 완료 처리하면
          // 일시 오류(네트워크/권한)가 그날 내내 이어하기 스킵으로 굳어진다.
          markDone(journal, progress, done, hosp.name);
        } catch (err) {
          if (isFatal(err)) throw err;
          const msg = err && err.message ? err.message : String(err);
          if (err && err.code === 403) {
            const { clientEmail } = S.makeSheetsClient(config.serviceKeyPath);
            emit(`[스킵] ${hosp.name} — 편집자 공유 필요: ${clientEmail}`);
          } else {
            emit(`[오류] ${hosp.name} — ${msg}`);
          }
          summary.errors.push(`${hosp.name}: ${msg}`);
        }
      }
    }
    // (자동 최종 스윕 없음 — 규칙 C: 튕김은 행 단위로 즉시 판정. 2.0.3: 이월 없음 — 퍼즐·세션 대기는 그 행에서 처리)
    }
  } catch (err) {
    if (err && (err.code === 'XHS_BLOCKED' || err.code === 'XHS_RISK')) {
      // 스티키 차단/상위 위험제어 — 재시도도 튕길 것이므로 생략하고 부분 결과 반환.
      summary.blocked = true;
      if (err.code === 'XHS_RISK') summary.riskControl = true;
    } else if (err && err.code === 'STOPPED') {
      // 정지: finished 저장 안 함(저널 미완료 유지 → 이어하기 연동)
      stopped = true;
    } else {
      throw err;
    }
  } finally {
    // 2.0.2: 시트 쓰기 큐 잔여분을 창 정리보다 먼저 내보낸다(정지·차단·오류로 빠져나와도 기록은 남긴다).
    await qFlush(emit, '실행 종료');
    // runner가 만든 수집 창 정리.
    if (wins.mobile && !wins.mobile.isDestroyed()) wins.mobile.destroy();
    if (wins.xhs && !wins.xhs.isDestroyed()) wins.xhs.destroy();
    if (wins.douyin && !wins.douyin.isDestroyed()) wins.douyin.destroy();
    // 최종 미해결 행 저장(전체 완주 후 그 행만 타겟 재시도용).
    if (unresolvedPath) {
      try {
        require('fs').writeFileSync(unresolvedPath, JSON.stringify(summary.retryRows || []), 'utf8');
        emit(`미해결 ${(summary.retryRows || []).length}행 저장: ${unresolvedPath}`);
      } catch (e) { emit(`미해결 저장 실패: ${e.message}`); }
    }
    if (activeWriteQ) {
      const w = activeWriteQ.stats;
      emit(`시트 쓰기 요약: 셀 ${w.pushed} · API 호출 ${w.calls} · 실패 ${w.failed}셀`);
      summary.sheetWrites = { ...w };
      // 2.0.6: 배치 쓰기 실패는 행 오류 목록에 안 잡혀 UI엔 "오류 3건"으로만 보였다(10/6 실측: 347셀 전부 실패인데 화면은 3건).
      //   실패 셀이 있으면 오류 목록 맨 앞에 한 줄로 올려 사용자가 바로 보게 한다.
      if (w.failed > 0) summary.errors.unshift(`시트 쓰기 실패 ${w.failed}셀 / ${w.pushed}셀 — ${w.lastError || '원인 미상'}${w.calls === 0 ? ' (성공한 쓰기 0건: 서비스 계정 편집자 공유 누락 의심)' : ''}`);
    }
    activeWriteQ = null;
    // 2.0.0: 남은 관측을 마지막으로 내보내고 상태를 요약에 싣는다. 못 보낸 건 outbox에 그대로 남는다.
    await flushObs(emit);
    if (activeSink) {
      const st = activeSink.status();
      summary.dbSync = st;
      const c = st.counts || {};
      emit(`DB 연동 요약: 관측 ${st.stats.observed} · 전송 ${st.stats.sent} · 미전송 ${c.pending || 0} · 보류 ${c.hold || 0}${st.halted ? ` · 중단(${st.halted})` : ''}`);
      if (c.hold) emit(`  ⚠ 보류 ${c.hold}건 — 매칭/인증 확인 필요(자동 재시도하지 않음)`);
    }
    activeSink = null;
    activeObsLog = null;
    obsCtx = null;
  }

  if (summary.xhsDeadHeld) emit(`샤오홍슈 404 삭제 보류 ${summary.xhsDeadHeld}행 — 하루 한 번의 404로는 삭제날짜를 찍지 않음(2.0.8, 다른 날 반복 + 모바일 확인 후 확정)`);
  if (summary.xhsRedirects) emit(`샤오홍슈 다른 게시물로 이동 ${summary.xhsRedirects}건 — 남의 수치 기입 차단(2.0.8), 해당 행은 확인불가 또는 재시도 성공`);
  if (summary.deadHeld) emit(`홈 튕김 삭제 보류 ${summary.deadHeld}행 — 카나리 미확인으로 삭제날짜를 찍지 않음(다음 실행 재판정)`);
  if (summary.dyShareReqs) emit(`도우인 공유 페이지 ${summary.dyShareReqs}건 — 수치 ${summary.dyShareOk} · 삭제 표시 ${summary.dyShareDeleted} · 비공개·제한 ${summary.dyShareHidden} · 실패 ${summary.dyShareFail}(수집 창으로 넘김)${summary.dyDesktopOff ? ' · 수집 창은 퍼즐 미해결로 중단' : ''}`);
  if (summary.dyPuzzles || summary.dyRedirectCount) emit(`도우인 퍼즐 ${summary.dyPuzzles}회 · 확인불가 ${summary.dyUnverified}행 · 최근수집 건너뜀 ${summary.dySkippedFresh}행 · 리다이렉트 ${summary.dyRedirectCount || 0}(재시도 생략 ${summary.dyRetrySkipped}, 3일 반복 삭제 ${summary.dyRedirectDeleted})`);
  // 1.9.16: 리다이렉트 이력 정리 — 60일 넘게 안 본 항목 제거(state.json 비대 방지)
  try {
    const cutoff = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
    for (const [k, v] of Object.entries(summary.dyRedirects)) {
      const last = v && v.days && v.days.length ? v.days[v.days.length - 1] : '';
      if (!last || last < cutoff) delete summary.dyRedirects[k];
    }
  } catch (_) { /* 정리 실패 무시 */ }

  if (stopped) {
    summary.stopped = true;
    emit('사용자 정지됨.');
    return summary;
  }

  if (summary.blocked) {
    // 저널 finished 저장 안 함 → 잠잠할 때 재실행 시 이어하기 가능.
    // 1.9.11: "몇 곳을 못 돌았는지"를 명시 — '완료·오류 0'처럼 보이는 침묵 누락 방지.
    const un = Math.max(0, (summary.hospTotal || 0) - (summary.hospSeq || 0));
    summary.unvisited = un;
    emit(`⛔ 샤오홍슈 위험제어로 작업 중단 — 병원 ${summary.hospSeq || 0}/${summary.hospTotal || 0}에서 멈춤 · 미수집 ${un}곳(+ 진행 중 1곳 일부). 잠잠해지면 재실행하세요(미완성만 모드 권장).`);
    return summary;
  }

  // 모든 재시도 후에도 남은 미해결 튕김 — 수치는 보존됨(오삭제 없음). 재실행 권장만 안내.
  summary.unresolved = summary.retryRows.length;
  if (summary.unresolved) {
    emit(`⚠ 최종 미해결 ${summary.unresolved}행 — 수치 보존(오삭제 없음). IP 잠잠할 때 재실행 권장.`);
  }

  if (journal) {
    journal.saveProgress({ ...progress, finished: true, updatedAt: new Date().toISOString() });
  }
  emit('완료.');
  return summary;
}

// 병원 하나 처리 완료 기록 후 progress 즉시 저장(중간 종료 대비).
function markDone(journal, progress, done, name) {
  if (done.has(name)) return;
  done.add(name);
  progress.completed.push(name);
  progress.updatedAt = new Date().toISOString();
  if (journal) journal.saveProgress(progress);
}

async function processHospital({ sheets, wins, hosp, today, emit, summary, control, managed, authorCache, onlyTabs = null, notify = null }) {
  const spreadsheetId = S.extractSheetId(hosp.url);
  emit(`▶ ${hosp.name} 처리 시작`);

  let tabs;
  try {
    // 2.0.0: 제목과 gid를 한 번에 받아 gid 캐시를 채운다(관측 source의 sheet_id용). API 호출 수는 그대로.
    const detailed = await S.getSheetTabsDetailed(sheets, spreadsheetId);
    for (const d of detailed) gidCache.set(`${spreadsheetId}|${d.title}`, d.sheetId);
    tabs = detailed.map((d) => d.title);
  } catch (err) {
    // 403 등 접근 실패 → 상위로
    if (err && err.code === 403) err.code = 403;
    throw err;
  }

  const activeTabs = tabs.filter((t) => !(Array.isArray(onlyTabs) && onlyTabs.length && !onlyTabs.includes(t)));
  for (let i = 0; i < activeTabs.length; i++) {
    const tab = activeTabs[i];
    try {
      await processTab({ sheets, wins, spreadsheetId, tab, today, emit, summary, hospName: hosp.name, control, managed, authorCache, notify });
    } catch (err) {
      if (isFatal(err)) throw err;
      emit(`  [탭 오류] ${tab} — ${err && err.message ? err.message : err}`);
      summary.errors.push(`${hosp.name}/${tab}: ${err && err.message ? err.message : err}`);
    }
    // 다음 탭이 도우인 탭이 아니면 도우인 창을 닫는다(영상 오디오/힙 해제). 다음 도우인 링크서 재생성.
    const nextTab = activeTabs[i + 1];
    // 1.9.14: 퍼즐 대기 중엔 창을 닫지 않는다(사용자가 풀어야 할 퍼즐 페이지).
    if (!nextTab || !/도우인|douyin/i.test(nextTab)) wins.closeDouyin();
  }
  wins.closeDouyin(); // 병원 종료 시에도 정리
  await flushObs(emit, true); // 2.0.0: 병원 단위로 모아 전송(quick: 서버 불통이면 건너뜀, 실패해도 outbox 보존)
}

// 탭 grid 로딩 + 헤더/열 감지. 링크 탭이 아니면 null. (processTab·재시도 패스 공용)
async function loadTabGrid(sheets, spreadsheetId, tab) {
  const grid = await S.readTabGrid(sheets, spreadsheetId, tab);
  const labelGrid = grid.map((row) => row.map((c) => c.value));
  const headerRow = S.findHeaderRow(labelGrid);
  if (headerRow === -1) return null; // 링크 탭 아님
  const cols = S.detectColumns(labelGrid[headerRow]);
  return { grid, headerRow, cols };
}

async function processTab({ sheets, wins, spreadsheetId, tab, today, emit, summary, hospName, control, managed, authorCache, notify }) {
  const loaded = await loadTabGrid(sheets, spreadsheetId, tab);
  if (!loaded) return;
  const { grid, headerRow, cols } = loaded;
  emit(`  · [${hospName}] ${tab} (링크 열 감지)`);

  // 수집상태 열 확보: 없으면 헤더행 마지막 셀 다음 칸에 헤더 1회 기입 후 그 인덱스 사용.
  if (cols.collectedAt === -1) {
    const idx = (grid[headerRow] || []).length;
    await S.writeCell(sheets, spreadsheetId, tab, idx, headerRow + 1, '수집상태');
    cols.collectedAt = idx;
  }

  // full 모드(본류)에서만: 탭 진입 직후 수집상태 데이터 영역을 비워 이번 실행 스탬프만 남긴다.
  // (재시도/최종 스윕 경로는 절대 clear 금지 — 스탬프 보존). clear 후 메모리 grid에는 옛 값이
  // 잔존하므로 full 모드에서는 grid의 수집상태 값을 신뢰하지 않는다(stampBlocked·스킵 판정 참고).
  // 2.0.3: 수집상태 열을 비우지 않는다. 방문한 행만 새 스탬프로 덮어쓰고, 안 간 행(대상 외 플랫폼·건너뜀)은 그대로 둔다.
  // (종전 '탭 진입 시 clear'가 도우인만 돌린 실행에서 샤오홍슈 스탬프를 지우고, 수치만 남고 수집상태가 빈 행을 만들었다.)

  // 차단 회피: 순차 접근은 예측 가능한 봇 패턴 → 행 순서를 섞는다.
  // 각 행은 독립적이라 순서가 결과에 영향 없음(로그만 무순).
  const rowIdx = [];
  for (let r = headerRow + 1; r < grid.length; r++) rowIdx.push(r);
  for (let i = rowIdx.length - 1; i > 0; i--) {
    const j = C.rand(0, i + 1);
    const tmp = rowIdx[i];
    rowIdx[i] = rowIdx[j];
    rowIdx[j] = tmp;
  }

  // 1.9.15: 같은 게시물 ID가 여러 행에 기재된 경우 보고(수동수집 실측: 클림홍대 기업계정 22~39행에 중복). 수집은 그대로 진행.
  try {
    const seen = new Map();
    for (let r = headerRow + 1; r < grid.length; r++) {
      const u = S.cellUrl((grid[r] || [])[cols.link]);
      if (!u) continue;
      const id = C.isDouyin(u) ? C.douyinPostId(u) : C.xhsNoteId(u);
      if (!id) continue;
      if (!seen.has(id)) seen.set(id, []);
      seen.get(id).push(r + 1);
    }
    const dups = [...seen.entries()].filter(([, rows]) => rows.length > 1);
    if (dups.length) {
      emit(`  · [${hospName}] ${tab} 같은 게시물 중복 기재 ${dups.length}건: ` + dups.slice(0, 8).map(([id, rows]) => `${id.slice(-6)}→${rows.join(',')}행`).join(' / ') + (dups.length > 8 ? ' …' : ''));
    }
  } catch (_) { /* 보고용 */ }

  // 1.8.2: 탭 내 행 진행 표시 — 5행마다·마지막에 카운터 emit(로그 폭증 방지).
  const rowTotal = rowIdx.length;
  let rowDone = 0;
  const skippedBefore = summary.dySkippedFresh;
  try {
    for (const r of rowIdx) {
      try {
        await processRow({ sheets, wins, spreadsheetId, tab, grid, r, cols, today, emit, summary, hospName, control, managed, authorCache, notify });
      } catch (err) {
        if (isFatal(err)) throw err;
        emit(`    [행 오류] [${hospName}] ${tab}!${r + 1} — ${err && err.message ? err.message : err}`);
        summary.errors.push(`${hospName}/${tab}!${r + 1}: ${err && err.message ? err.message : err}`);
      }
      rowDone++;
      if (rowTotal && (rowDone % 5 === 0 || rowDone === rowTotal)) {
        emit(`▶ 행 진행: ${tab} ${rowDone}/${rowTotal}`);
      }
    }
  } finally {
    await qFlush(emit, `${hospName}/${tab}`); // 탭 끝: 남은 배치 내보내기(실패는 로그·다음 탭 계속)
  }
  const skippedHere = summary.dySkippedFresh - skippedBefore;
  if (skippedHere) emit(`  · [${hospName}] ${tab} 도우인 ${skippedHere}행 건너뜀 — ${summary.douyinRefreshDays}일 내 수집됨·오래된 게시물(이전 스탬프 유지)`);
  // 1.9.15: 같은 계정 게시물이 이번 실행에서 3건 이상 삭제판정 → 계정 단위 소멸 의심(정지·정리)으로 묶어 보고.
  const prefix = `${hospName}|${tab}|`;
  for (const [key, n] of Object.entries(summary.deadByAccount || {})) {
    if (key.startsWith(prefix) && n >= 3) emit(`  ⚠ [${hospName}] ${tab} 계정 '${key.slice(prefix.length)}' 게시물 ${n}건 삭제판정 — 계정 단위 소멸(정지·정리) 의심`);
  }
}

// (spreadsheetId, tab)별로 튕긴 행을 묶는다 → [{ spreadsheetId, tab, hospName, rows:[r...] }].
function groupRetryRows(rows) {
  const groups = new Map();
  for (const item of rows) {
    const key = item.spreadsheetId + '\u0000' + item.tab;
    if (!groups.has(key)) {
      groups.set(key, { spreadsheetId: item.spreadsheetId, tab: item.tab, hospName: item.hospName, rows: [] });
    }
    groups.get(key).rows.push(item.r);
  }
  return [...groups.values()];
}

// 튕긴 행 목록을 1회 패스로 재처리. 재시도 중 다시 튕긴 행은 processRow가 summary.retryRows에
// 새로 push하므로, 호출자는 이 함수 호출 전에 rowsToRetry에 해당하는 행들을 큐에서 미리
// 제거해두어야 이번 라운드 결과가 정확히 집계된다(재푸시 vs 잔여 혼동 방지).
async function retryRowsOnce(rowsToRetry, { sheets, wins, today, emit, summary, control, managed, authorCache, notify }) {
  for (const g of groupRetryRows(rowsToRetry)) {
    await gate(control);
    let loaded;
    try {
      loaded = await loadTabGrid(sheets, g.spreadsheetId, g.tab);
    } catch (err) {
      if (isFatal(err)) throw err;
      emit(`  [재시도 탭 오류] [${g.hospName}] ${g.tab} — ${err && err.message ? err.message : err}`);
      continue;
    }
    if (!loaded) continue;
    const { grid, cols } = loaded;
    for (const r of g.rows) {
      try {
        await processRow({ sheets, wins, spreadsheetId: g.spreadsheetId, tab: g.tab, grid, r, cols, today, emit, summary, hospName: g.hospName, control, managed, authorCache, notify });
      } catch (err) {
        if (isFatal(err)) throw err;
        emit(`    [행 오류] [${g.hospName}] ${g.tab}!${r + 1} — ${err && err.message ? err.message : err}`);
        summary.errors.push(`${g.hospName}/${g.tab}!${r + 1}: ${err && err.message ? err.message : err}`);
      }
    }
    await qFlush(emit, `재시도 ${g.hospName}/${g.tab}`);
  }
}

// 병원 단위 라이트 재시도: 방금 끝난 병원에서 튕긴 행만 즉시 재시도. 라운드 시작 시 새 세션을
// 확보하고, 반응형 신원 교체(processRow 내부)가 잔여 튕김을 처리한다.
// 최종 전체 스윕: 병원 루프 종료 후 남은 모든 튕김 행을 라운드마다 새 세션(신원 교체)으로 재수집.
// 소진되거나 최대 라운드 도달 시 종료. 라운드 간 짧은 대기만(정지 반응성 유지).
async function finalSweep(ctx) {
  for (let round = 0; round < FINAL_SWEEP_MAX_ROUNDS; round++) {
    if (!ctx.summary.retryRows.length) break;
    const batch = ctx.summary.retryRows;
    ctx.summary.retryRows = []; // 스냅샷 후 비움 — 재튕김분만 다음 라운드로 흘러간다.
    if (round > 0) await gatedSleep(5000, ctx.control); // 라운드 간 짧은 대기(정지 반응성 유지)
    ctx.emit(`최종 스윕 라운드 ${round + 1}: ${batch.length}행 — 새 세션으로 재시도`);
    await rotateWithCap(ctx.wins, ctx.summary, ctx.emit, ctx.control, '최종 스윕'); // 1.9.13: 상한 적용
    await retryRowsOnce(batch, ctx);
  }
}

// 2.0.11: incomplete·incompleteRecheck 모드의 "끝난 행" 판정.
// 수집상태가 'YYYY-MM-DD ...'(정상 스탬프)이고 좋아요·저장·댓글 중 하나라도 값이 있으면 true.
// 수치 열을 못 찾았으면 빈 행으로 보아 false(방문하는 안전한 쪽).
function isFilledNormalRow(stamp, row, cols) {
  if (!/^\d{4}-\d{2}-\d{2}/.test(String(stamp || '').trim())) return false;
  return [cols.like, cols.save, cols.comment].some((ci) =>
    ci !== undefined && ci !== -1 && String((row[ci] && row[ci].value) || '').trim() !== '');
}

async function processRow({ sheets, wins, spreadsheetId, tab, grid, r, cols, today, emit, summary, hospName, control, managed, authorCache, notify }) {
  const row = grid[r] || [];
  const linkCell = row[cols.link];
  const url = S.cellUrl(linkCell);
  if (!url) return; // 링크 없음

  // 대상 외 링크 조용히 패스: 관리하지 않는 사이트(other) 또는 미관리 종류.
  const kind = C.classifyUrl(url);
  const supported =
    (kind === 'xhs' && managed && managed.xhs) ||
    (kind === 'douyin' && managed && managed.douyin);
  if (!supported) {
    summary.offTarget++;
    return;
  }

  // 요약 행 제외 — 앞쪽 3개 셀(순번/구분 영역)만 검사.
  // 전체 행 검사 시 URL 슬러그의 우연한 'Kpi' 문자열(예: xhslink.com/o/23xFKpikwsu)에 오탐.
  if (row.slice(0, 3).some((c) => S.isSummaryLabel(c && c.value))) return;

  const rowNum = r + 1; // 1-based

  // 실행 스코프 모드(summary.runMode):
  //  'full'             — 모든 행 재수집(수치 최신화). 삭제날짜 행은 스킵(확정).
  //  'incompleteRecheck'— 미완 행 + 삭제날짜 행 재검증(살아있으면 삭제날짜 지우고 갱신). 수치 채워진 정상 스탬프 행·오늘 처리된 행 스킵.
  //  'incomplete'       — 미완 행만(빈칸·확인불가·로그인필요·링크 재확인 재시도). 삭제날짜 행, 수치 채워진 정상 스탬프 행, 오늘 처리된 행은 스킵.
  //                       2.0.11 전에는 수치 채움 여부를 보지 않아 정상 행도 매번 새로고침됐다. 이 모드는 수치를 갱신하지 않는다 — 정기 실행은 'full'.
  //  'deletedRecheck'   — 삭제날짜 찍힌 행만 전수 재검증. 살아있으면 삭제날짜 지우고 수치 갱신.
  //                       미완/정상행은 전부 스킵 → 과거 오삭제만 빠르게 되살리는 전용 모드.
  const mode = summary.runMode || 'full';
  const delRaw = cols.deleted !== -1 ? String((row[cols.deleted] && row[cols.deleted].value) || '').trim() : '';
  const hasDeleted = delRaw !== '';
  let isRecheck = false; // 삭제날짜 행 재검증 중(살아있으면 되살림)
  if (hasDeleted) {
    if (mode === 'incompleteRecheck' || mode === 'deletedRecheck') {
      isRecheck = true; // 삭제 재검증 진행
    } else {
      summary.skipped++;
      return; // full·incomplete: 삭제 확정 행은 스킵
    }
  } else if (mode === 'deletedRecheck') {
    // 삭제 전수 재검: 삭제날짜 없는 행(미완·정상 모두)은 손대지 않는다.
    summary.skipped++;
    return;
  } else if (mode !== 'full') {
    // incomplete·incompleteRecheck: 수집상태가 오늘 날짜로 시작하면 이번 실행에서 이미 성공 처리됨 → 스킵.
    // 확인불가·차단(과거 잔재) 스탬프는 오늘로 시작하지 않으므로 재시도 대상으로 남는다(미완/판정보류만 재처리).
    // incomplete 모드는 clear를 안 하므로 grid의 수집상태 값이 유효하다.
    const stamp = cols.collectedAt !== -1 ? String((row[cols.collectedAt] && row[cols.collectedAt].value) || '').trim() : '';
    if (stamp.startsWith(today) || (stamp.startsWith('로그인필요') && stamp.includes(today))
        || (stamp.startsWith('링크오류') && stamp.includes(today))) {
      summary.skipped++; // 1.9.13: 오늘 '로그인필요' 판정 행도 이미 판단됨 → 재방문 낭비 방지. 1.9.15: 오늘 '링크오류'도(링크가 바뀌기 전엔 결과 동일)
      return;
    }
    // 2.0.11: 수치가 채워져 있고 수집상태가 정상 날짜(과거) 스탬프인 행은 이미 끝난 행 → 스킵.
    // 확인불가·로그인필요·링크 재확인·빈칸은 그대로 재시도 대상.
    if (isFilledNormalRow(stamp, row, cols)) {
      summary.skipped++;
      return;
    }
  }

  const pid = C.postId(url);

  // 2.0.0: 이 행의 관측 컨텍스트. 게시물 신원(노트ID/영상ID)이 없으면 sink가 알아서 관측을 만들지 않는다.
  // source는 진단용이며, 서버는 이것으로 권한이나 게시물 신원을 판단하지 않는다(행 번호는 정렬로 바뀔 수 있음).
  setObsCtx({
    runId: summary.runId,
    platform: C.isDouyin(url) ? 'douyin' : 'xiaohongshu',
    postId: C.isDouyin(url) ? C.douyinPostId(url) : C.xhsNoteId(url),
    tab,
    hospital: hospName,
    month: curMonthTab,
    source: {
      spreadsheet_id: spreadsheetId,
      sheet_id: gidCache.has(`${spreadsheetId}|${tab}`) ? gidCache.get(`${spreadsheetId}|${tab}`) : null,
      row: rowNum,
    },
  });

  // 게시물 아닌 xhs 링크(프로필 /user/profile 등)는 수집 자체가 불가능한 대상 —
  // 방문·신원교체 낭비 없이 확인불가로 종결(삭제 아님, 규칙 C 대상 아님).
  if (!C.isDouyin(url) && !C.isXhsPost(url)) {
    // 1.9.15: 담당자가 고쳐야 하는 문제 → '링크오류'로 명시(종전엔 로그만 남기고 빈칸)
    // 1.9.16: 사유 세분화 — 실측: 온리프·데이뷰 기자단에 /404 에러 페이지 주소가 그대로 붙어 있었음
    const prob = C.xhsLinkProblem(url);
    const reason = prob === 'error_page' ? '에러 페이지 주소가 기재됨(공유 링크 재복사)'
      : prob === 'profile' ? '프로필 링크(게시물 링크 재복사)'
      : '게시물 아닌 링크(공유 링크 재복사)';
    summary.linkErrors++;
    emit(`    [링크오류] [${hospName}] ${tab}!${rowNum} (${pid}) 수치 유지 — ${reason}`);
    if (prob === 'error_page') {
      // 2.0.5: 404 페이지 주소가 링크 칸에 적힌 행 — 담당자가 읽을 문장으로. 수집상태 = '링크 재확인 필요',
      // 그 오른쪽 칸에 사유. (9/16 실측 84행, 전부 6.기자단 — 대행사 납품 링크가 이미 죽어 있던 것)
      noteObs('link_error', { detail: reason });
      if (cols.collectedAt !== -1) {
        // 2.0.7: 오른쪽 칸은 헤더가 거기까지 있을 때만(예: 비고 열). 헤더가 수집상태에서 끝나면 시트에 그 열이 없어
        //   "Range exceeds grid limits"로 배치 전체가 실패한다(10/7 온리프 6.기자단, 238셀) → 수집상태 한 칸에 합쳐 쓴다.
        const note = '샤오홍슈 404페이지 발견. 죽은 링크이니 새로운 주소를 주세요.';
        const hasRight = hasNoteCell(cols);
        await qWrite(sheets, spreadsheetId, tab, hasRight
          ? [{ col: cols.collectedAt, rowNum, value: '링크 재확인 필요' }, { col: cols.collectedAt + 1, rowNum, value: note }]
          : [{ col: cols.collectedAt, rowNum, value: `링크 재확인 필요 — ${note}` }]);
      }
      return;
    }
    await stampLinkError({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, reason });
    return;
  }
  // 1.9.16: 도우인 프로필/계정 링크(게시물 ID 없음)는 방문해도 못 읽는다(실측: 매 실행 확인불가 2회 방문) → 링크오류.
  if (C.isDouyin(url) && C.douyinLinkProblem(url) === 'no_post_id') {
    summary.linkErrors++;
    emit(`    [링크오류] [${hospName}] ${tab}!${rowNum} (${pid}) 수치 유지 — 도우인 게시물 ID 없음(프로필/계정 링크)`);
    await stampLinkError({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, reason: '도우인 게시물 ID 없음(게시물 링크 재복사)' });
    return;
  }
  // 1.9.15: xsec_token 없는 게시물 링크 — 어떤 세션에서도 300031(실측). 방문 없이 링크오류 종결(요청 절약).
  if (!C.isDouyin(url) && C.xhsTokenMissing(url)) {
    summary.linkErrors++;
    emit(`    [링크오류] [${hospName}] ${tab}!${rowNum} (${pid}) 수치 유지 — xsec_token 없음(공유 링크 재복사 필요)`);
    await stampLinkError({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, reason: 'xsec_token 없음(공유 링크 재복사)' });
    return;
  }

  await gate(control); // 게시물 수집 직전 정지 확인

  const isDy = C.isDouyin(url);

  // 1.9.14: 도우인 최근수집 건너뛰기(full 모드, 재시도/이월 경로 제외). 이전 스탬프가 성공 타임스탬프이고
  // douyinRefreshDays 이내이며 게시일이 douyinRecentDays보다 오래됐으면 방문하지 않고 스탬프만 복원.
  // (게시일 해석 불가·빈칸은 '최근'으로 보고 방문.) 종전 전량 재방문 대비 요청량을 크게 줄여 퍼즐 빈도를 낮춘다.
  if (isDy && mode === 'full' && summary.douyinRefreshDays > 0 && cols.collectedAt !== -1) {
    const prev = String((row[cols.collectedAt] && row[cols.collectedAt].value) || '').trim();
    const postedRaw = cols.postedAt !== -1 ? (row[cols.postedAt] && row[cols.postedAt].value) : '';
    if (douyinSkipFresh({ prev, postedRaw, refreshDays: summary.douyinRefreshDays, recentDays: summary.douyinRecentDays })) {
      summary.dySkippedFresh++; // 2.0.3: 열을 비우지 않으므로 복원 불필요
      return;
    }
  }

  // 샤오홍슈 세션 교체 대기 중이면 여기서 기다렸다 교체하고 진행(2.0.3: 이월 없음).
  if (!isDy) await xhsRotateGate({ wins, summary, emit, control });

  // 2.0.9: 도우인은 공유 페이지(iesdouyin)를 먼저 본다 — 퍼즐 없이 수치와 삭제 사유를 준다(collector.js 참고).
  //   ok      → 그 수치로 아래 갱신 로직 진행(수집 창을 열지 않는다)
  //   deleted → 플랫폼이 삭제를 명시. 서로 다른 2일에 확인되면 삭제날짜, 그 전엔 보류
  //   hidden  → 비공개·심사 등(삭제 명시 아님). 종전 리다이렉트 3일 규칙과 같은 틀로 3일에 확정
  //   unknown → 공유 페이지를 못 읽음 → 종전 수집 창 경로로 넘긴다(퍼즐 대기 상한 10분)
  let result = null;
  let viaShare = false;
  if (isDy) {
    const shareOn = !(summary.dyShareOffUntil && Date.now() < summary.dyShareOffUntil);
    const sh = shareOn
      ? await C.fetchDouyinShare(url).catch(() => ({ kind: 'unknown', detail: '공유 페이지 요청 실패' }))
      : { kind: 'unknown', detail: '공유 페이지 일시 중지 중' };
    if (shareOn) summary.dyShareReqs++;
    const dyKey = sh.id || pid;
    const tagDy = `[${hospName}] ${tab}!${rowNum} (${dyKey || pid})`;
    if (sh.kind === 'ok') {
      result = sh; viaShare = true;
      summary.dyShareOk++; summary.dyShareFailStreak = 0;
    } else if ((sh.kind === 'deleted' || sh.kind === 'hidden') && dyKey) {
      summary.dyShareFailStreak = 0;
      summary.visits = (summary.visits || 0) + 1;
      await C.humanSleep();
      const explicit = sh.kind === 'deleted';
      const need = explicit ? 2 : 3;
      const label = explicit ? '삭제 표시' : '비공개·제한';
      if (explicit) summary.dyShareDeleted++; else summary.dyShareHidden++;
      const rec = noteDyRedirect(summary, dyKey, today);
      if (rec.days.length >= need) {
        summary.dyRedirectDeleted++;
        emit(`    [삭제판정] ${tagDy} 도우인 공유 페이지 ${label}(${sh.reason}) ${rec.days.length}일 확인(${rec.days.slice(-3).join(',')}) → 삭제(수치 유지)`);
        await markDeleted({ sheets, spreadsheetId, tab, cols, rowNum, row, today, summary, emit, hospName, pid: dyKey, inferred: !explicit });
        return;
      }
      emit(`    [의심삭제] ${tagDy} 도우인 공유 페이지 ${label}(${sh.reason}) ${rec.days.length}일째 — 삭제 보류(서로 다른 ${need}일 확인 후 확정), 수치 유지`);
      await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `도우인 ${label} ${rec.days.length}일째(${sh.reason})` });
      return;
    } else {
      if (shareOn) {
        summary.dyShareFail++;
        summary.dyShareFailStreak = (summary.dyShareFailStreak || 0) + 1;
        if (summary.dyShareFailStreak >= 5) { // 연속 실패 = 페이지가 막혔거나 바뀜 → 두드리지 않고 15분 쉰다
          summary.dyShareFailStreak = 0;
          summary.dyShareOffUntil = Date.now() + 15 * 60 * 1000;
          emit(`⚠ 도우인 공유 페이지 5건 연속 실패(${sh.detail || ''}) — 15분 동안 공유 페이지 요청 중지`);
        }
      }
      if (summary.dyDesktopOff) { // 수집 창은 이번 실행에서 퍼즐 미해결로 닫힘 → 이 행은 확인불가(수치 유지)
        summary.dyUnverified++;
        emit(`    [확인불가] ${tagDy} 도우인 공유 페이지 실패(${sh.detail || ''}) · 수집 창은 퍼즐 미해결 — 수치 유지`);
        await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: '도우인 공유 페이지 실패 · 수집 창 퍼즐 미해결' });
        await C.humanSleep();
        return;
      }
      emit(`    ↪ ${tagDy} 도우인 공유 페이지 실패(${sh.detail || ''}) → 수집 창으로 확인`);
    }
  }

  // 창이 닫혀 있으면 ensure*()가 새 창을 만들어 계속 — 세션은 파티션에 있어 유지됨.
  // 규칙 2: 도우인 → 도우인 전용 창으로 수집 (dead 판정 없음)
  if (!result) {
    if (isDy) summary.dySessionReqs++; // 1.9.14: 퍼즐 규칙 실측용(세션 몇 번째 요청에서 퍼즐이 뜨는지)
    result = isDy
      ? await C.collectDouyinPost(wins.ensureDouyin(), url)
      : await C.collectPost(wins.ensureXhs(), url);
  }

  // 차단 회피: 게시물 사이 랜덤 지연 + 주기적 긴 휴식.
  summary.visits = (summary.visits || 0) + 1;
  await C.humanSleep();
  if (summary.visits % C.LONG_BREAK_EVERY === 0) {
    emit('    … 차단 회피용 휴식 중');
    await C.longBreak();
  }
  // RAM 상한: 게스트 xhs는 N게시물마다 수집창을 재생성해 렌더러 힙 누수를 끊는다.
  // 롱브레이크와 독립된 전용 카운터(글로벌 visits는 도우인 포함이라 불규칙) — 쿠키는
  // 파티션에 유지되어 워밍업 재수행이 필요 없다(무거운 피드 재로드 회피).
  if (viaShare) {
    // 2.0.9: 공유 페이지로 읽은 행은 수집 창을 쓰지 않았다 — 재생성·세션 계수 없음
  } else if (C.isDouyin(url)) {
    summary.douyinVisits = (summary.douyinVisits || 0) + 1;
    // 1.9.14: 실패한 방문 뒤엔 재생성하지 않는다 — 퍼즐 페이지를 날려버리면 감지·해결이 불가능해진다.
    if (result.kind === 'ok' && summary.douyinVisits % C.DOUYIN_RECYCLE_EVERY === 0) {
      wins.recycleDouyin();
      emit('    도우인 수집창 재생성(메모리 해제)');
    }
  } else {
    // 예방적 게스트 신원 교체: 세션당 xhs 요청 수(게시물+프로필, 404 포함)를 세어 한도 전에
    // 새 세션(빈 쿠키)으로 갈아탄다. 렌더러 힙 누수도 함께 끊는다(rotateXhs가 새 창 생성+워밍업 후 옛 창 destroy).
    await bumpXhsRequest(wins, summary, emit, control);
  }

  // 1.9.5: 도우인 리다이렉트 = 요청한 게시물이 아닌 페이지(추천 피드 등)로 이동됨.
  // 삭제된 게시물의 새 동작(실측: /note/<id> → /jingxuan?modal_id=<남의 영상>)으로, 이전에는
  // 이 상태에서 남의 영상 수치가 기입되는 허위 데이터 사고가 났다. 수치는 절대 기록하지 않고,
  // 도우인 삭제판정 불신 정책에 따라 삭제날짜도 찍지 않는다(로그로만 의심 표시). 차단 아님.
  if (isDy && result.kind === 'redirected') {
    // 1.9.13: 실측 — 세션 첫 접속은 정상 게시물도 /jingxuan?modal_id=(남의 영상)으로 1회 튕긴다. 1회 재시도.
    // 1.9.16: 이전 실행(다른 날)에도 리다이렉트였던 게시물은 세션 초반이 아니면 재시도 생략(요청 절약 — 실행당 ~180건).
    const prev = summary.dyRedirects[pid];
    const knownBad = prev && prev.days && prev.days.length && prev.days[prev.days.length - 1] !== today;
    if (knownBad && (summary.dySessionReqs || 0) > 3) {
      summary.dyRetrySkipped++;
    } else {
      emit(`    ↻ [${hospName}] ${tab}!${rowNum} (${pid}) 도우인 리다이렉트 — 1회 재시도`);
      await C.humanSleep();
      summary.dySessionReqs++;
      result = await C.collectDouyinPost(wins.ensureDouyin(), url).catch(() => ({ kind: 'unknown' }));
    }
  }
  if (isDy && result.kind === 'redirected') {
    summary.dyRedirectCount = (summary.dyRedirectCount || 0) + 1;
    const rec = noteDyRedirect(summary, pid, today);
    if (rec.days.length >= 3) {
      summary.dyRedirectDeleted++;
      emit(`    [삭제판정] [${hospName}] ${tab}!${rowNum} (${pid}) 도우인 리다이렉트 ${rec.days.length}일 반복(${rec.days.slice(-3).join(',')}) → 삭제(수치 유지)`);
      await markDeleted({ sheets, spreadsheetId, tab, cols, rowNum, row, today, summary, emit, hospName, pid, inferred: true });
      return;
    }
    emit(`    [의심삭제] [${hospName}] ${tab}!${rowNum} (${pid}) 도우인이 다른 페이지로 이동(게시물 소실 추정, ${rec.days.length}일째) — 수치 기록 안 함`);
    await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `도우인 리다이렉트(삭제 추정 ${rec.days.length}일째)` });
    return;
  }

  // 1.9.14: 도우인 수집 실패 처리.
  //   퍼즐 → 자리에 있으면 바로 풀도록 1분 대기 → 풀리면 같은 URL 재수집.
  //          2.0.3: 풀릴 때까지 그 행에서 대기 후 같은 링크 재접속.
  //          (종전: 1분 뒤 세션 차단 처리 + 남은 도우인 행 전부 방문 없이 '차단' 스탬프 → 시트 오염)
  //   퍼즐 아님(unknown) → 같은 세션 1회 재시도 → 여전히 실패면 '확인불가' 스탬프(수치 유지). 차단 아님.
  if (isDy && result.kind !== 'ok') {
    if (await C.douyinPuzzlePresent(wins.ensureDouyin())) {
      emit(`    ⚠ [${hospName}] ${tab}!${rowNum} (${pid}) 도우인 퍼즐 (${douyinSessionTag(summary)})`);
      const solved = await waitDouyinPuzzleUntilSolved(wins, { emit, notify, control, summary, url });
      result = solved ? await douyinCollectThroughPuzzle(wins, url, { emit, notify, control, summary }) : { kind: 'puzzle' };
    }
    if (result.kind === 'puzzle') { // 2.0.9: 대기 상한을 넘김 → 이 행은 확인불가(수치 유지), 실행은 계속
      summary.dyUnverified++;
      emit(`    [확인불가] [${hospName}] ${tab}!${rowNum} (${pid}) 도우인 퍼즐 미해결 — 수치 유지`);
      await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: '도우인 퍼즐 미해결' });
      return;
    }
    if (result.kind === 'redirected') {
      // 퍼즐 해결 후 재수집이 남의 페이지로 튕김 → 위와 같은 의심삭제 처리(수치·삭제날짜 기록 없음).
      summary.dyRedirectCount = (summary.dyRedirectCount || 0) + 1;
      const rec2 = noteDyRedirect(summary, pid, today);
      emit(`    [의심삭제] [${hospName}] ${tab}!${rowNum} (${pid}) 퍼즐 해결 후 재수집이 다른 페이지로 이동(게시물 소실 추정, ${rec2.days.length}일째) — 수치 기록 안 함`);
      await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `도우인 리다이렉트(삭제 추정 ${rec2.days.length}일째)` });
      return;
    }
    if (result.kind !== 'ok') {
      emit(`    ↻ [${hospName}] ${tab}!${rowNum} (${pid}) 도우인 수치 못 읽음 — 1회 재시도`);
      await C.humanSleep();
      summary.dySessionReqs++;
      result = await douyinCollectThroughPuzzle(wins, url, { emit, notify, control, summary }); // 2.0.3: 퍼즐이면 대기 후 같은 링크
      if (result.kind !== 'ok') {
        summary.dyUnverified++;
        let where = '';
        try { where = result.finalUrl ? new URL(result.finalUrl).pathname.slice(0, 40) : ''; } catch (_) { where = ''; }
        await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `도우인 수치 못 읽음${where ? ' ' + where : ''}` });
        emit(`    [확인불가] [${hospName}] ${tab}!${rowNum} (${pid}) 도우인 수치 못 읽음(2회)${where ? ' 최종경로 ' + where : ''} — 수치 유지`);
        return;
      }
    }
  }
  // 도우인 수집 성공 — 다음 실행 프리플라이트용 마지막 성공 URL 기록. 1.9.16: 리다이렉트 이력도 삭제(재시도 경유 포함)
  if (isDy) { summary.lastDouyinUrl = url; forgetDyRedirect(summary, pid); if (result.id) forgetDyRedirect(summary, result.id); }

  // 1.9.13 판정 트리 — 샤오홍슈 비-ok 결과를 3층으로 분리. 세션 교체는 여기서 최대 1회(세션 한도 확정 시).
  //   dead      → 삭제(계정정지 포함). 재시도·교체 없음.
  //   exception → 같은 세션 카나리: 정상=이 게시물만 소실(삭제) / 카나리도 exception=상위 위험제어 → 즉시 종료
  //   login     → 같은 세션 카나리(최근 정상이면 생략): 정상=게시물 로그인벽('로그인필요') /
  //               카나리도 login=세션 한도 → 교체 1회 → 카나리 재확인 → 정상이면 재수집, 또 login이면 종료
  //   unknown   → 같은 세션 재시도 1회 → 모바일 삭제확정(별도 세션) → 확인불가 스탬프
  let res = result;
  if (!isDy && res.kind !== 'ok') {
    const tag = `[${hospName}] ${tab}!${rowNum} (${pid})`;

    // 1.9.15: 워밍업 튕김 — 새 세션 첫 WARMUP_GRACE건의 login/exception은 판정 전에 같은 게시물 1회 재시도.
    // 그 밖의 exception(300011)도 1회 재시도 후 판정한다: 잘못 판정하면 산 게시물에 삭제날짜를 찍는 최악의
    // 결과라, 요청 1건 값어치가 충분하다(실측 00:38: 워밍업 후 첫 게시물 300011 → 재시도 정상).
    if ((res.kind === 'login' && (summary.sessionReqs || 0) <= WARMUP_GRACE + 1) || res.kind === 'exception') {
      if (res.kind === 'login') summary.warmupRetries++; else summary.exceptionRetries = (summary.exceptionRetries || 0) + 1;
      emit(`    ↻ ${tag} ${res.kind === 'login' ? '/login' : 'website-login/error ' + (res.code || '')} (세션 ${summary.sessionReqs || 0}번째) — 판정 전 같은 세션 1회 재시도`);
      await C.humanSleep();
      const again = await C.collectPost(wins.ensureXhs(), url).catch(() => null);
      await bumpXhsRequest(wins, summary, emit, control);
      if (again) res = again;
      if (res.kind === 'ok') { summary.loginStreak = 0; summary.unknownStreak = 0; summary.homeBounceStreak = 0; summary.sessionCanaryOkAt = summary.sessionReqs || 0; } // 2.0.2: 정상 수집 = 세션 정상 증거
    }

    if (res.kind === 'redirected') {
      // 2.0.8: 요청한 글이 아닌 다른 글 페이지(위험제어 구간 실측) → 수치 기입 금지. 세션 교체 후 1회 재시도.
      summary.loginStreak = 0; summary.unknownStreak = 0;
      summary.xhsRedirects = (summary.xhsRedirects || 0) + 1;
      summary.xhsRedirectAt = Date.now();
      emit(`    [다른 게시물] ${tag} — ${res.detail || '다른 게시물 페이지로 이동'} → 수치 기입 안 함, 세션 교체 후 1회 재시도`);
      await rotateWithCap(wins, summary, emit, control, '다른 게시물로 이동');
      const again = await C.collectPost(wins.ensureXhs(), url).catch(() => null);
      await bumpXhsRequest(wins, summary, emit, control);
      if (again && again.kind === 'ok') {
        res = again; summary.sessionCanaryOkAt = summary.sessionReqs || 0;
      } else {
        summary.retryRows.push({ spreadsheetId, tab, r, hospName });
        emit(`    [확인불가] ${tag} 수치 유지 — 재시도에서도 ${again ? again.kind : '실패'}(다음 실행에서 재판정)`);
        await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `다른 게시물(${res.pageId || '?'})로 이동 위험제어 의심`, obsKind: 'unverified' });
        return;
      }
    }

    if (res.kind === 'token') {
      summary.loginStreak = 0; summary.unknownStreak = 0;
      summary.linkErrors++;
      emit(`    [링크오류] ${tag} — ${res.detail || 'xsec_token 없음/무효(300031)'} → 수치 유지, 공유 링크 재복사 필요`);
      await stampLinkError({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, reason: 'xsec_token 무효(300031, 공유 링크 재복사)' });
      return;
    }

    if (res.kind === 'dead') {
      summary.loginStreak = 0; summary.unknownStreak = 0;
      await deadVerdict({ res, where: '', wins, sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, summary, emit, hospName, pid, control, r });
      return;
    }

    if (res.kind === 'exception') {
      summary.loginStreak = 0; summary.unknownStreak = 0;
      const c = await checkCanary(wins, summary, emit, control);
      if (c.status === 'ok') {
        emit(`    [삭제판정] ${tag} — website-login/error ${res.code || ''}인데 카나리 정상 → 게시물 소실(계정정지) → 삭제`);
        await markDeleted({ sheets, spreadsheetId, tab, cols, rowNum, row, today, summary, emit, hospName, pid });
        return;
      }
      if (c.status === 'exception') {
        emit(`    ⛔ 상위 위험제어 — 카나리도 website-login/error ${c.code || ''}. 세션 교체로 풀리지 않음 → 작업 중단(수 시간 뒤 재실행). ${S.nowStamp()}`);
        summary.blocked = true; summary.riskControl = true;
        // 1.9.15: 판정 못 한 행에는 쓰지 않는다(빈칸=미수집 → 다음 실행이 재판정). 종전 '차단' 스탬프 제거.
        throw riskErr();
      }
      // login/none/unknown: 판정 보류 — 수치 유지, 확인불가
      summary.retryRows.push({ spreadsheetId, tab, r, hospName });
      emit(`    [확인불가] ${tag} 수치 유지 — website-login/error ${res.code || ''} + 카나리 ${c.status}`);
      await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `website-login/error ${res.code || ''} 카나리 ${c.status}`, obsKind: 'blocked' });
      return;
    }

    if (res.kind === 'login') {
      summary.unknownStreak = 0;
      summary.loginStreak = (summary.loginStreak || 0) + 1;
      let c = null;
      if (canaryRecentlyOk(summary) && summary.loginStreak < LOGIN_STREAK_FORCE_CANARY) {
        c = { status: 'ok', cached: true };
      } else {
        c = await checkCanary(wins, summary, emit, control);
      }
      if (c.status === 'ok') {
        summary.loginWalls = (summary.loginWalls || 0) + 1;
        emit(`    [로그인필요] ${tag} — 게시물 로그인벽(세션 정상${c.cached ? ', 카나리 캐시' : ''}), 수치 유지`);
        await stampLoginRequired({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode });
        return;
      }
      if (c.status === 'exception') {
        emit(`    ⛔ 상위 위험제어 — 카나리 website-login/error ${c.code || ''} → 작업 중단. ${S.nowStamp()}`);
        summary.blocked = true; summary.riskControl = true;
        throw riskErr();
      }
      if (c.status === 'login') {
        // 세션 한도(A층) — 쿠키 리셋 1회
        emit(`    ↻ 세션 한도 — 카나리도 /login. 새 세션(빈 쿠키)으로 교체 후 재확인`);
        await rotateWithCap(wins, summary, emit, control, '세션 한도');
        const c2 = await checkCanary(wins, summary, emit, control);
        if (c2.status === 'ok') {
          summary.loginStreak = 0;
          res = await C.collectPost(wins.ensureXhs(), url).catch(() => ({ kind: 'unknown', detail: '재시도 실패' }));
          await bumpXhsRequest(wins, summary, emit, control);
          if (res.kind !== 'ok') {
            if (res.kind === 'dead') {
              await deadVerdict({ res, where: '새 세션에서 ', wins, sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, summary, emit, hospName, pid, control, r });
              return;
            }
            if (res.kind === 'token') { // 1.9.15
              summary.linkErrors++;
              emit(`    [링크오류] ${tag} — 새 세션에서 300031(xsec_token 무효) → 공유 링크 재복사 필요`);
              await stampLinkError({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, reason: 'xsec_token 무효(300031, 공유 링크 재복사)' });
              return;
            }
            if (res.kind === 'exception' || res.kind === 'unknown') { // 1.9.15: 로그인벽 단정 금지 — 확인불가로 보류
              summary.retryRows.push({ spreadsheetId, tab, r, hospName });
              emit(`    [확인불가] ${tag} 수치 유지 — 새 세션(카나리 정상)에서 ${res.kind}${res.code ? ' ' + res.code : ''}(다음 실행에서 재판정)`);
              await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `새 세션 ${res.kind}${res.code ? ' ' + res.code : ''}` });
              return;
            }
            summary.loginWalls = (summary.loginWalls || 0) + 1;
            emit(`    [로그인필요] ${tag} — 새 세션도 ${res.kind}, 세션은 정상 → 게시물 로그인벽`);
            await stampLoginRequired({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode });
            return;
          }
          // ok → 아래 갱신 로직으로
        } else if (c2.status === 'login' || c2.status === 'exception') {
          emit(`    ⛔ 새 세션 카나리도 ${c2.status}${c2.code ? ' ' + c2.code : ''} — 세션 한도 아님(상위 차단) → 작업 중단. ${S.nowStamp()}`);
          summary.blocked = true;
          if (c2.status === 'exception') summary.riskControl = true;
          throw c2.status === 'exception' ? riskErr() : blockedErr();
        } else {
          // none/unknown — 카나리로 판정 불가. 중단하지 않고 확인불가로 종결.
          summary.retryRows.push({ spreadsheetId, tab, r, hospName });
          emit(`    [확인불가] ${tag} 수치 유지 — 새 세션 카나리 ${c2.status}(판정 불가)`);
          await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `/login 새 세션 카나리 ${c2.status}`, obsKind: 'blocked' });
          return;
        }
      } else {
        // none/unknown — 판정 보류
        summary.retryRows.push({ spreadsheetId, tab, r, hospName });
        emit(`    [확인불가] ${tag} 수치 유지 — /login + 카나리 ${c.status}(판정 불가)`);
        await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `/login 카나리 ${c.status}`, obsKind: 'blocked' });
        return;
      }
    }

    if (res.kind === 'unknown') {
      summary.loginStreak = 0;
      // 같은 세션 재시도 1회(교체 없음)
      emit(`    ↻ ${tag} 판정 불가(${res.detail || ''}) — 같은 세션에서 1회 재시도`);
      res = await C.collectPost(wins.ensureXhs(), url).catch(() => ({ kind: 'unknown', detail: '재시도 실패' }));
      await bumpXhsRequest(wins, summary, emit, control);
      if (res.kind === 'dead') {
        await deadVerdict({ res, where: '재시도에서 ', wins, sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, summary, emit, hospName, pid, control, r });
        return;
      }
      if (res.kind === 'token') {
        summary.linkErrors++;
        emit(`    [링크오류] ${tag} — 재시도에서 300031(xsec_token 무효) → 공유 링크 재복사 필요`);
        await stampLinkError({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, reason: 'xsec_token 무효(300031, 공유 링크 재복사)' });
        return;
      }
      if (res.kind === 'login' || res.kind === 'exception') {
        // 재시도에서 분류가 잡혔지만 여기서 트리를 다시 돌리진 않는다(1회 원칙) — 확인불가로 종결, 다음 실행에 재판정.
        summary.retryRows.push({ spreadsheetId, tab, r, hospName });
        emit(`    [확인불가] ${tag} 수치 유지 — 재시도 ${res.kind}(다음 실행에서 재판정)`);
        await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `재시도 ${res.kind}` });
        return;
      }
      if (res.kind === 'unknown') {
        summary.unknownStreak = (summary.unknownStreak || 0) + 1;
        if (summary.unknownStreak >= UNKNOWN_STREAK_STOP) {
          emit(`    ⛔ 판정 불가 연속 ${UNKNOWN_STREAK_STOP}건 — 네트워크/렌더러 문제 의심 → 작업 중단(헛 스탬프 방지)`);
          summary.blocked = true;
          throw blockedErr();
        }
        // 1.8.1 안전장치: 모바일 웹(별도 세션)으로 삭제 여부만 최종 확인.
        // 1.9.13: 모바일 세션도 같은 한도(~33)를 받으므로 25회마다 창을 새로 만든다.
        summary.mobileProbes = (summary.mobileProbes || 0) + 1;
        if (summary.mobileProbes > 25) { wins.closeMobile(); summary.mobileProbes = 1; }
        const verdict = await C.confirmDeletedMobile(wins.ensureMobile(), url);
        if (verdict === 'deleted') {
          emit(`    [삭제판정] ${tag} — 모바일 /404 확인 → 삭제`);
          await markDeleted({ sheets, spreadsheetId, tab, cols, rowNum, row, today, summary, emit, hospName, pid });
          return;
        }
        summary.retryRows.push({ spreadsheetId, tab, r, hospName });
        emit(`    [확인불가] ${tag} 수치 유지 — ${res.detail || '데이터 없음'}${verdict === 'alive' ? ' (모바일 정상 표출)' : ''}`);
        await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: `${res.detail || '데이터 없음'}${verdict === 'alive' ? ' 모바일정상' : ''}` });
        return;
      }
      // ok → 아래 갱신 로직으로
    }
  }
  if (res.kind === 'ok') { summary.loginStreak = 0; summary.unknownStreak = 0; forgetDyRedirect(summary, 'xhs:' + pid); }

  // 여기 도달하는 도우인은 항상 ok(비-ok는 위 도우인 퍼즐/차단 분기에서 이미 반환됨).
  // 샤오홍슈 unknown → 확인불가(자동 재시도 없음, unresolved 기록 + 차단 스탬프).
  if (res.kind === 'unknown') {
    const why = res.detail ? ` — ${res.detail}` : '';
    emit(`    [확인불가] [${hospName}] ${tab}!${rowNum} (${pid}) 수치 유지${why}`);
    summary.retryRows.push({ spreadsheetId, tab, r, hospName });
    await stampUnverified({ sheets, spreadsheetId, tab, cols, row, rowNum, today, mode, detail: res.detail || '' });
    return;
  }

  // 삭제 재검증(isRecheck)인데 살아있음(ok) → 오삭제였던 것 → 삭제날짜 지우고 아래에서 수치 갱신.
  if (isRecheck && cols.deleted !== -1) {
    await qWrite(sheets, spreadsheetId, tab, { col: cols.deleted, rowNum, value: '' });
    summary.undeleted = (summary.undeleted || 0) + 1;
    emit(`    [삭제복구] [${hospName}] ${tab}!${rowNum} (${pid}) 살아있음 → 삭제날짜 지움, 수치 갱신`);
  }

  // 이 행에서 기입할 셀들을 pending에 모아 행 끝에 1콜(writeCells)로 배치한다.
  const pending = [];

  // 규칙 4: 살아있음 → 라이브값으로 정정(감소 포함) (신원 교체로 얻은 res 사용)
  const live = { like: res.like, save: res.save, cmt: res.cmt };
  // 2.0.0: 서버 관측은 '변경된 셀'이 아니라 수집 결과 전체다 — 값이 같아도 새 관측이다.
  // 시트 쓰기(writeCells)보다 먼저 기록해, 시트 저장이 실패해도 수집 결과가 사라지지 않게 한다.
  noteObs('ok', { metrics: { likes: live.like, saves: live.save, comments: live.cmt } });
  const targets = [
    { col: cols.like, val: live.like, name: '좋아요' },
    { col: cols.save, val: live.save, name: '저장' },
    { col: cols.comment, val: live.cmt, name: '댓글' },
  ];
  const changed = [];
  for (const t of targets) {
    if (t.col === -1) continue;
    const existing = (row[t.col] && row[t.col].value) || '';
    const next = S.decideMetricUpdate(existing, t.val);
    if (next !== null && String(next) !== String(existing).replace(/,/g, '')) {
      pending.push({ col: t.col, rowNum, value: next });
      summary.updatedCells++;
      changed.push(`${t.name}=${next}`);
    }
  }

  // 규칙 5: 작성자 정보(아이디/팔로워/이름) — 열이 하나라도 있으면 채움.
  // 항상 최신값 덮어쓰기, 단 수집 실패/빈 값이면 기존 유지(절대 빈 값으로 덮지 않음).
  if (cols.authorId !== -1 || cols.follower !== -1 || cols.authorName !== -1) {
    try {
      await updateAuthorCells({
        wins, row, rowNum, cols, emit,
        author: res.author || null, url, control, summary, authorCache, changed, pending,
      });
    } catch (e) {
      if (isFatal(e)) throw e; // 정지 요청은 삼키지 않음
      // 프로필 수집 실패는 조용히 무시 — 이름 등 이미 기록된 것만 반영, 행 오류로 던지지 않음
    }
  }

  // 수집 성공 스탬프(수집상태). 수치 변화가 없어도 성공 방문이면 기입.
  if (cols.collectedAt !== -1) {
    pending.push({ col: cols.collectedAt, rowNum, value: S.nowStamp() });
  }

  // 2.0.2: 행 단위 즉시 쓰기 → 쓰기 큐(60셀≈10행마다·탭 끝·실행 끝 배치 1콜). 관측은 위에서 이미 기록됨.
  await qWrite(sheets, spreadsheetId, tab, pending);
  // 2.0.2: 방금 열린 게시물을 카나리로 시딩 — 하드코딩 카나리 토큰 만료와 무관하게 "지금 열리는 링크"를 확보.
  if (!isDy) { try { C.canarySeed(url); } catch (_) { /* 무시 */ } }

  if (changed.length) {
    emit(`    [갱신] [${hospName}] ${tab}!${rowNum} (${pid}) ${changed.join(', ')}`);
  } else {
    // 2.0.5: 읽은 값을 같이 남긴다 — "스탬프만 있고 수치 없음"이 0/0/0 게시물인지 미수집인지 로그로 구분되게.
    const fmt = (v) => (v === null || v === undefined ? '-' : v);
    emit(`    [유지] [${hospName}] ${tab}!${rowNum} (${pid}) 변화 없음 (좋아요 ${fmt(live.like)} · 저장 ${fmt(live.save)} · 댓글 ${fmt(live.cmt)})`);
  }
}

// 수집상태 오른쪽 칸에 안내문을 써도 되는지 — 헤더가 거기까지 있고(2.0.7), 그 칸이 계정명 열이 아닐 때(2.0.13: 기자단 탭은 계정명이 수집상태 바로 오른쪽).
function hasNoteCell(cols) {
  const right = cols.collectedAt + 1;
  return right < (cols.width || 0) && right !== cols.authorName;
}

// 작성자 열 한 칸 갱신 판정 후 pending에 push(직접 쓰기 대신 배치). 열 존재 && 수집값 있음 && 기존과 다를 때만.
// existingRaw는 호출부에서 (팔로워의 경우) 콤마 제거 후 넘긴다.
function pushAuthorCol(pending, colIdx, rowNum, existingRaw, next, label, changed, summary) {
  if (colIdx === -1) return;
  const decided = S.decideAuthorUpdate(existingRaw, next);
  if (decided === null) return;
  pending.push({ col: colIdx, rowNum, value: decided });
  summary.updatedCells++;
  changed.push(`${label}=${decided}`);
}

// 작성자 아이디/팔로워/이름 수집·기록(pending에 push). 프로필 방문은 run당 작성자별 1회(authorCache).
// 2.0.5: emit을 받는다. 1.9.12(9/3)부터 아래 bumpXhsRequest(…, emit, …)가 이 함수 밖의 emit을 참조해
//   ReferenceError → 호출부 try/catch가 삼킴 → 작성자별 첫 방문 행은 아이디·팔로워·이름이 전부 안 적혔다
//   (프로필은 캐시에 들어가므로 같은 작성자의 2번째 행부터만 기입됨 — 실측: 갱신 184행 중 아이디 23·이름 1).
async function updateAuthorCells({ wins, row, rowNum, cols, emit, author, url, control, summary, authorCache, changed, pending }) {
  if (!author) return; // dead/unknown은 애초에 여기 안 옴. author 없으면 기록 안 함.

  const isDy = C.isDouyin(url);
  let name = author.nickname || null;
  let id = null;
  let follower = null;

  // 아이디·팔로워가 이미 채워져 있으면 프로필 방문 생략(id/follower null 유지 → 기존값 보존).
  // 이름(nickname)은 게시물 페이지 값이라 프로필 방문과 무관하게 항상 반영.
  const idFilled = cols.authorId === -1 || String((row[cols.authorId] && row[cols.authorId].value) || '').trim() !== '';
  const fanFilled = cols.follower === -1 || String((row[cols.follower] && row[cols.follower].value) || '').trim() !== '';
  const skipProfile = idFilled && fanFilled;

  if (!skipProfile) {
    if (isDy) {
      follower = author.fans == null ? null : author.fans; // 게시물 페이지 값 우선
      // 2.0.9: 공유 페이지가 抖音号을 함께 준다 → 프로필 방문(수집 창) 불필요. 팔로워는 그 페이지에 없어 기존 값 유지.
      if (author.douyinId) {
        id = author.douyinId;
      } else if (cols.authorId !== -1 && author.profileUrl) { // 아이디 열이 있을 때만 프로필 방문(抖音号 수집)
        const key = `douyin:${author.profileUrl}`;
        let prof = authorCache.get(key);
        if (prof === undefined) {
          await gate(control); // 프로필 수집 직전
          prof = await C.collectDouyinAuthorProfile(wins.ensureDouyin(), author.profileUrl);
          // 일시 실패(null)는 캐시하지 않음 — 같은 작성자의 다음 행에서 재시도
          if (prof) authorCache.set(key, prof);
          await C.humanSleep();
        }
        if (prof) {
          id = prof.douyinId || null;
          if (follower == null && prof.fans != null) follower = prof.fans; // 게시물 값 없을 때만 보조
        }
      }
    } else {
      // 샤오홍슈: id/팔로워 열이 있을 때만 프로필 방문(redId/fans 수집).
      // 게스트 모드에서도 워밍업+페이싱하면 프로필이 redId/fans를 반환한다(실측 확인).
      // 프로필이 캡차/실패면 collectXhsAuthorProfile이 null 반환 → 기존값 유지(무해).
      if ((cols.authorId !== -1 || cols.follower !== -1) && author.userId) {
        const key = `xhs:${author.userId}`;
        let prof = authorCache.get(key);
        if (prof === undefined) {
          await gate(control); // 프로필 수집 직전
          prof = await C.collectXhsAuthorProfile(wins.ensureXhs(), author.userId, author.xsecToken);
          // 일시 실패(null)는 캐시하지 않음 — 같은 작성자의 다음 행에서 재시도
          if (prof) authorCache.set(key, prof);
          await C.humanSleep();
          await bumpXhsRequest(wins, summary, emit, control); // 1.9.12: 프로필도 세션 요청 한도에 계수
        }
        if (prof) {
          id = prof.redId || null;
          follower = prof.fans == null ? null : prof.fans;
        }
      }
    }
  }

  // 기록 순서: 아이디 → 팔로워 → 이름 (로그 표기 순서와 동일)
  pushAuthorCol(pending, cols.authorId, rowNum,
    (row[cols.authorId] && row[cols.authorId].value) || '', id, '아이디', changed, summary);
  pushAuthorCol(pending, cols.follower, rowNum,
    String((row[cols.follower] && row[cols.follower].value) || '').replace(/,/g, ''), follower, '팔로워', changed, summary);
  // 2.0.13: '계정명' 열은 빈칸만 채운다(담당자가 적은 값 보존). '이름' 열은 종전대로.
  const nameNow = String((row[cols.authorName] && row[cols.authorName].value) || '').trim();
  if (!(cols.authorNameFillOnly && nameNow !== '')) {
    pushAuthorCol(pending, cols.authorName, rowNum, nameNow, name, cols.authorNameFillOnly ? '계정명' : '이름', changed, summary);
  }
}

module.exports = { run, gate, stopErr };

// ---------- 셀프테스트 ----------
if (require.main === module) {
  // 2.0.9: 관측은 서버 연동(sink)과 분석용 기록(obsLog) 양쪽으로 나간다. 한쪽이 없거나 던져도 다른 쪽에는 남는다.
  (function(){
    const a = require('assert');
    const got = [];
    activeSink = null; activeObsLog = { observe: (o) => got.push(o) };
    setObsCtx({ runId: 'r', platform: 'douyin', postId: '1', tab: 't', hospital: 'H', month: 'M', source: { row: 2 } });
    noteObs('ok', { metrics: { likes: 1, saves: 0, comments: 0 } });
    a.deepStrictEqual([got.length, got[0].hospital, got[0].monthTab, got[0].kind, got[0].metrics.likes, got[0].sheetTitle], [1, 'H', 'M', 'ok', 1, 't']);
    activeSink = { observe: () => { throw new Error('x'); } };
    noteObs('deleted', {});
    a.strictEqual(got.length, 2, 'sink가 던져도 분석용 기록은 남는다');
    activeSink = null; activeObsLog = null;
    noteObs('ok', {}); // 둘 다 없으면 아무 일도 없다
    obsCtx = null;
  })();
  // 1.9.14: 도우인 최근수집 건너뛰기 판정
  (function(){
    const a = require('assert');
    const now = new Date(2026, 8, 4, 12, 0); // 2026-09-04 12:00
    const base = { refreshDays: 7, recentDays: 14, now };
    a.strictEqual(douyinSkipFresh({ ...base, prev: '2026-09-02 10:00', postedRaw: '2026-07-01' }), true);   // 2일 전 수집·오래된 글 → 생략
    a.strictEqual(douyinSkipFresh({ ...base, prev: '2026-09-02 10:00', postedRaw: '2026-08-28' }), false);  // 최근 글 → 방문
    a.strictEqual(douyinSkipFresh({ ...base, prev: '2026-08-20 10:00', postedRaw: '2026-07-01' }), false);  // 수집 15일 전 → 방문
    a.strictEqual(douyinSkipFresh({ ...base, prev: '차단 2026-09-02 10:00', postedRaw: '2026-07-01' }), false); // 실패 스탬프 → 방문
    a.strictEqual(douyinSkipFresh({ ...base, prev: '확인불가 2026-09-02 10:00', postedRaw: '2026-07-01' }), false);
    a.strictEqual(douyinSkipFresh({ ...base, prev: '', postedRaw: '2026-07-01' }), false);                  // 미수집 → 방문
    a.strictEqual(douyinSkipFresh({ ...base, prev: '2026-09-02 10:00', postedRaw: '' }), false);            // 게시일 없음 → 방문
    a.strictEqual(douyinSkipFresh({ ...base, prev: '2026-09-02 10:00', postedRaw: '8.4' }), true);          // 8.4 = 8월 4일(31일 전)
    a.strictEqual(douyinSkipFresh({ ...base, prev: '2026-09-02 10:00', postedRaw: '2026-07-01', refreshDays: 0 }), false); // 0 = 전량
  })();
  const assert = require('assert');
  (async () => {
    // 1) control 없음/무동작이면 즉시 통과(일시정지 제거 — stopped만 확인)
    await gate(null);
    await gate({ stopped: false });

    // 2) stopped면 STOPPED throw
    let threw = null;
    try {
      await gate({ stopped: true });
    } catch (e) {
      threw = e;
    }
    assert.ok(threw && threw.code === 'STOPPED', 'stopped은 STOPPED throw');

    // 5) only 필터: run 루프의 continue 조건과 동일한 술어 검증
    const excluded = (only, name) => Array.isArray(only) && only.length && !only.includes(name);
    assert.ok(excluded(['A', 'B'], 'C'), 'only 목록에 없으면 제외');
    assert.ok(!excluded(['A', 'B'], 'A'), 'only 목록에 있으면 처리');
    assert.ok(!excluded(null, 'A'), 'only=null이면 전체');
    assert.ok(!excluded([], 'A'), 'only=빈배열이면 전체');
    // onlyTabs 필터도 동일 술어(탭명 기준)
    assert.ok(excluded(['6.기자단'], '1.KOS'), 'onlyTabs에 없는 탭 제외');
    assert.ok(!excluded(['6.기자단'], '6.기자단'), 'onlyTabs에 있는 탭 처리');

    // 6) processRow의 supported 술어 검증(대상 외 패스 조건과 동일).
    const supported = (kind, managed) =>
      (kind === 'xhs' && managed.xhs) || (kind === 'douyin' && managed.douyin);
    const both = { xhs: true, douyin: true };
    assert.ok(supported(C.classifyUrl('https://xhslink.com/o/abc'), both), '샤오홍슈 관리 시 xhs 수집');
    assert.ok(supported(C.classifyUrl('https://www.douyin.com/video/1'), both), '도우인 관리 시 도우인 수집');
    assert.ok(!supported(C.classifyUrl('https://naver.com/x'), both), 'other는 항상 패스');
    assert.ok(!supported(C.classifyUrl('https://xhslink.com/o/abc'), { xhs: false, douyin: true }), '샤오홍슈 미관리면 패스');
    assert.ok(!supported(C.classifyUrl('https://www.douyin.com/v/1'), { xhs: true, douyin: false }), '도우인 미관리면 패스');

    // 7) 작성자 쓰기 판정: 빈값 유지 / 덮어쓰기 / 동일값 스킵 (sheets.decideAuthorUpdate 위임)
    assert.strictEqual(S.decideAuthorUpdate('米娅', ''), null, '빈 수집값이면 기존 유지');
    assert.strictEqual(S.decideAuthorUpdate('old', 'new'), 'new', '값 다르면 덮어씀');
    assert.strictEqual(S.decideAuthorUpdate('米娅', '米娅'), null, '동일값이면 스킵');
    // 팔로워는 콤마 제거 후 비교(호출부 정규화) → 낮아져도 기록
    assert.strictEqual(S.decideAuthorUpdate('1,175'.replace(/,/g, ''), 800), 800, '팔로워 낮아져도 기록');

    // 8) 튕긴 행 재시도 그룹핑: (시트,탭)별로 묶고 행 인덱스를 모은다.
    const grouped = groupRetryRows([
      { spreadsheetId: 'A', tab: 't1', hospName: 'H', r: 3 },
      { spreadsheetId: 'A', tab: 't1', hospName: 'H', r: 5 },
      { spreadsheetId: 'A', tab: 't2', hospName: 'H', r: 2 },
      { spreadsheetId: 'B', tab: 't1', hospName: 'G', r: 1 },
    ]);
    assert.strictEqual(grouped.length, 3, '(시트,탭) 3그룹');
    assert.deepStrictEqual(grouped[0].rows, [3, 5], '같은 시트·탭 행 병합');
    assert.deepStrictEqual(groupRetryRows([]), [], '빈 목록은 빈 그룹');

    // 9) 비게시물 URL은 삭제 대상 아님(규칙 C 사전 필터) — 프로필 링크 오삭제 방지.
    assert.ok(!C.isXhsPost('https://www.xiaohongshu.com/user/profile/69a6?x=1'), '프로필 URL은 게시물 아님');
    assert.ok(C.isXhsPost('https://www.xiaohongshu.com/explore/6a2b?x=1'), 'explore는 게시물');
    assert.ok(C.isXhsPost('https://www.xiaohongshu.com/discovery/item/6a2b?x=1'), 'discovery/item은 게시물');

    // 10) finalSweep 배치 스냅샷: 스냅샷 후 큐를 비워야 재튕김분만 다음 라운드로 흐른다.
    let sweepQ = [{ hospName: 'H', spreadsheetId: 'A', tab: 't1', r: 1 }];
    const batch = sweepQ;
    sweepQ = [];
    assert.strictEqual(batch.length, 1, '배치는 이번 라운드 전량 스냅샷');
    assert.strictEqual(sweepQ.length, 0, '스냅샷 후 큐는 비워짐(재튕김만 재적재)');

    // 11) 1.9.13 3층 분류: 최종 경로/차단 리다이렉트로 dead·exception·login·unknown을 가른다.
    assert.strictEqual(C.classifyXhsNoinfo({ status: 'noinfo', path: '/404?source=note&errorCode=-510001' }).kind, 'dead', '/404 errorCode → 삭제');
    assert.strictEqual(C.classifyXhsNoinfo({ status: 'noinfo', path: '/explore?source=404' }).kind, 'dead', 'explore?source=404 → 삭제');
    const ex = C.classifyXhsNoinfo({ status: 'noinfo', path: '/explore/6a1', blockedNav: 'https://www.xiaohongshu.com/website-login/error?error_code=300011&error_msg=x' });
    assert.strictEqual(ex.kind, 'exception', 'website-login/error → exception'); assert.strictEqual(ex.code, '300011', 'error_code 파싱');
    assert.strictEqual(C.classifyXhsNoinfo({ status: 'noinfo', path: '/explore/6a1', blockedNav: 'https://www.xiaohongshu.com/login?redirectPath=%2Fexplore%2F6a1' }).kind, 'login', '/login 리다이렉트 → login');
    assert.strictEqual(C.classifyXhsNoinfo({ status: 'noinfo', path: '/explore/6a1', blockedNav: null }).kind, 'unknown', '리다이렉트 없음 → unknown');
    assert.strictEqual(C.classifyXhsNoinfo({ status: 'err' }).kind, 'unknown', '스크립트 오류 → unknown');
    // 카나리 캐시 술어
    assert.ok(canaryRecentlyOk({ sessionReqs: 12, sessionCanaryOkAt: 5 }), '카나리 정상 뒤 7건 → 캐시 유효');
    assert.ok(!canaryRecentlyOk({ sessionReqs: 16, sessionCanaryOkAt: 5 }), '11건 지나면 재확인');
    assert.ok(!canaryRecentlyOk({ sessionReqs: 3, sessionCanaryOkAt: null }), '미확인 세션은 캐시 없음');
    // URL 표준화: 형식 무관하게 explore/<id>?xsec_token&xsec_source
    assert.strictEqual(C.normalizeXhsUrl('https://www.xiaohongshu.com/discovery/item/6a705e09000000003301fd30?source=webshare&xhsshare=pc_web&xsec_token=ABSG=&xsec_source=pc_share'),
      'https://www.xiaohongshu.com/explore/6a705e09000000003301fd30?xsec_token=ABSG=&xsec_source=pc_share', 'discovery/item → explore 표준형(토큰 원문 유지)');
    assert.strictEqual(C.xhsNoteId('https://www.xiaohongshu.com/user/profile/66aa6146000000001d021c0c/6a7ad0c8000000002800736f?x=1'), '6a7ad0c8000000002800736f', 'profile/<uid>/<noteId>');
    assert.ok(C.isXhsPost('https://www.xiaohongshu.com/user/profile/66aa6146000000001d021c0c/6a7ad0c8000000002800736f'), 'profile/<uid>/<noteId>는 게시물');
    assert.ok(C.normalizeXhsUrl('https://xhslink.com/o/abc').startsWith('https://xhslink.com/'), '단축 링크는 그대로');

    // 13) incomplete 모드 스킵 술어: 수집상태가 오늘 날짜로 시작하면 스킵(성공 스탬프),
    //     차단 스탬프('차단 ...')는 오늘로 시작하지 않아 재시도 대상으로 남는다.
    const todayStr = '2026-07-19';
    const startsToday = (stamp) => String(stamp).trim().startsWith(todayStr);
    assert.ok(startsToday(S.nowStamp(new Date(2026, 6, 19, 10, 5))), '오늘 성공 스탬프 → 스킵');
    assert.ok(!startsToday(`차단 ${S.nowStamp(new Date(2026, 6, 19, 10, 5))}`), '오늘 차단 스탬프 → 스킵 안 함(재시도)');
    assert.ok(!startsToday('2026-07-18 23:59'), '어제 스탬프 → 스킵 안 함');
    assert.ok(!startsToday(''), '빈 값 → 스킵 안 함');

    // 13b) 2.0.11 isFilledNormalRow: 정상 날짜 스탬프 + 수치 있음일 때만 true
    {
      const mk = (a, b, c) => [{ value: '' }, { value: a }, { value: b }, { value: c }];
      const cs = { like: 1, save: 2, comment: 3 };
      assert.ok(isFilledNormalRow('2026-07-18 09:00', mk('12', '3', '1'), cs), '정상 스탬프+수치 → 스킵');
      assert.ok(isFilledNormalRow('2026-07-18 09:00', mk('0', '', ''), cs), '수치 하나만 있어도(0 포함) 스킵');
      assert.ok(!isFilledNormalRow('2026-07-18 09:00', mk('', '', ''), cs), '수치 전부 빈칸 → 방문');
      assert.ok(!isFilledNormalRow('확인불가 2026-07-18 09:00 삭제 보류', mk('12', '3', '1'), cs), '확인불가 → 재시도');
      assert.ok(!isFilledNormalRow('로그인필요 2026-07-18 09:00', mk('12', '3', '1'), cs), '로그인필요 → 재시도');
      assert.ok(!isFilledNormalRow('링크 재확인 필요', mk('12', '3', '1'), cs), '링크 재확인 → 재시도');
      assert.ok(!isFilledNormalRow('', mk('12', '3', '1'), cs), '스탬프 빈칸 → 방문');
      assert.ok(!isFilledNormalRow('2026-07-18 09:00', mk('12', '3', '1'), { like: -1, save: -1, comment: -1 }), '수치 열 못 찾음 → 방문');
    }

    // 14) stampBlocked 재기입 생략 술어(재시도 경로): 이미 오늘 '차단' 스탬프면 재기입 생략.
    const skipBlocked = (existing, t) => {
      const v = String(existing).trim();
      return v.startsWith('차단') && v.includes(t);
    };
    assert.ok(skipBlocked('차단 2026-07-19 10:05', todayStr), '오늘 차단 스탬프면 재기입 생략');
    assert.ok(!skipBlocked('차단 2026-07-18 10:05', todayStr), '어제 차단 스탬프면 재기입');
    assert.ok(!skipBlocked('2026-07-19 10:05', todayStr), '성공 스탬프는 차단 아님 → 재기입');

        // 15) 마스터 탭 해석: 'all' → 전체 스캔, ''/'auto'/null → 현재 월, 그 외 → 지정 탭
    const resolveTab = (mt) => (mt === 'all' ? 'all' : (mt && mt !== 'auto' ? mt : S.currentMonthTabName()));
    assert.strictEqual(resolveTab('all'), 'all');
    assert.strictEqual(resolveTab('7월'), '7월');
    assert.strictEqual(resolveTab(''), S.currentMonthTabName());
    assert.strictEqual(resolveTab('auto'), S.currentMonthTabName());
    assert.strictEqual(resolveTab(null), S.currentMonthTabName());

    // 1.9.12: 예방적 회전 주기는 세션 한도(~33건)보다 낮아야 한다(워밍업 1건 여유 포함).
    assert.ok(XHS_ROTATE_EVERY < 33, '회전 주기는 세션 한도(~33)보다 낮아야 함');
    assert.ok(XHS_ROTATE_EVERY + 1 <= 30, '워밍업 포함 세션당 요청이 한도에 여유를 둬야 함');
    // 삭제(/404·errorCode) vs 차단(/login) 분리 — 삭제는 dead로, 차단은 dead 아님.
    assert.ok(C.isDeadNoinfo({ status: 'noinfo', path: '/404?source=note&errorCode=-510000' }), '/404 errorCode는 삭제');
    assert.ok(C.isDeadNoinfo({ status: 'noinfo', path: '/explore?source=404' }), 'explore 홈 튕김은 삭제');
    assert.ok(!C.isDeadNoinfo({ status: 'noinfo', path: '/login?redirectPath=x' }), '/login은 차단(삭제 아님)');
    assert.ok(!C.isDeadNoinfo({ status: 'noinfo', path: '/website-login/error' }), 'website-login은 차단(삭제 아님)');

    // 2.0.13: '계정명' 열은 빈칸만, '이름' 열은 종전대로 최신값
    const nameWrites = async (header, existing) => {
      const c = S.detectColumns(['NO.', '아이디', '팔로워수', header, '링크', '좋아요']);
      const row = ['1', '27007322041', '0', existing, '', ''].map((value) => ({ value }));
      const pending = [];
      await updateAuthorCells({ row, rowNum: 5, cols: c, emit: () => {}, author: { nickname: '椰椰ye' }, url: 'https://www.xiaohongshu.com/explore/6b0ea7d80000000001031400',
        summary: { updatedCells: 0 }, authorCache: new Map(), changed: [], pending });
      return pending;
    };
    assert.deepStrictEqual(await nameWrites('계정명', ''), [{ col: 3, rowNum: 5, value: '椰椰ye' }], '계정명 빈칸은 채움');
    assert.deepStrictEqual(await nameWrites('계정명', '담당자가 적은 이름'), [], '계정명에 적힌 값은 보존');
    assert.deepStrictEqual(await nameWrites('이름', '옛 이름'), [{ col: 3, rowNum: 5, value: '椰椰ye' }], '이름 열은 종전대로 갱신');
    assert.deepStrictEqual(await nameWrites('업로드 날짜', ''), [], '이름·계정명 열이 없으면 쓰지 않음');
    const press = ['NO.', '아이디', '팔로워수', '업로드 날짜', '삭제 날짜', '좋아요', '저장수', '댓글수', '링크', '수집상태'];
    assert.strictEqual(hasNoteCell(S.detectColumns(press)), false, '수집상태가 마지막이면 오른쪽 칸 없음');
    assert.strictEqual(hasNoteCell(S.detectColumns([...press, '계정명'])), false, '오른쪽이 계정명이면 안내문을 쓰지 않음');
    assert.strictEqual(hasNoteCell(S.detectColumns([...press, '비고'])), true, '오른쪽이 비고면 종전대로 씀');
    assert.strictEqual(S.detectColumns([...press, '계정명']).authorName, 10, '맨 오른쪽 계정명 열 인식');

    console.log('runner.js 셀프테스트 통과');
  })().catch((e) => {
    console.error('runner.js 셀프테스트 실패:', e);
    process.exit(1);
  });
}

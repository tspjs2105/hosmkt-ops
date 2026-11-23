'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, Notification, shell, session } = require('electron');
const cron = require('node-cron');

// GPU 가속 비활성화: 헤드리스 수집엔 불필요하고 GPU 헬퍼 프로세스 RAM을 아낀다.
app.disableHardwareAcceleration();

// 앱레벨 딥링크 차단: 모든 webContents(메인+iframe)에서 http(s)/about/data/blob 아닌 스킴
// 이동·팝업을 막는다. 도우인 페이지가 iframe/window.open으로 bitbrowser:// 등 앱 딥링크를
// 띄우면 Electron이 OS로 넘겨 외부 앱을 실행하므로 원천 봉쇄. 창 단위(collector) 핸들러는
// 메인 프레임만 커버해 iframe에서 새는 것을 여기서 막는다.
function isSafeScheme(url) {
  return /^(https?:|about:|data:|blob:)/i.test(String(url || ''));
}
app.on('web-contents-created', (_e, contents) => {
  try { contents.setWindowOpenHandler(() => ({ action: 'deny' })); } catch (_) {}
  const block = (ev, url) => { if (!isSafeScheme(url)) ev.preventDefault(); };
  contents.on('will-navigate', block);
  contents.on('will-redirect', block);
  try { contents.on('will-frame-navigate', (ev) => { if (!isSafeScheme(ev.url)) ev.preventDefault(); }); } catch (_) {}
});

const { loadConfig, saveConfig, PRESET_SITES } = require('./src/config');
const { readServiceEmail, makeSheetsClient, getSheetTabs, todayIso, getMasterHospitals, currentMonthTabName, currentYearMonthTab, scopeKey, journalScopeKey } = require('./src/sheets');
const runner = require('./src/runner');
const journal = require('./src/journal');
const updater = require('./src/updater');
const statusReporter = require('./src/status-reporter');
const slackNotifier = require('./src/slack-notifier');
// 2.0.0: DB 연동(테스트 단계) — 수집 결과를 영구 outbox에 남기고 수신 API로 배치 전송한다.
// 시트 쓰기 경로는 그대로 두고 완전히 분리 — 전송 실패가 기존 수집/시트 저장을 잃게 하지 않는다.
const outboxMod = require('./src/outbox');
const dbSink = require('./src/db-sink');
const ingestToken = require('./src/ingest-token');
// 2.0.9: 분석용 관측 기록 — 서버 연동과 무관하게 PC(userData/analysis)에 월별 파일로 남긴다.
const obsLogMod = require('./src/obs-log');
let obsLog = null;
function getObsLog() {
  if (obsLog) return obsLog;
  try { obsLog = obsLogMod.open({ dir: path.join(app.getPath('userData'), 'analysis'), version: app.getVersion() }); } catch (e) { obsLog = null; }
  return obsLog;
}

let mainWindow = null;
let cronJob = null;
let isRunning = false;
let currentControl = null;
let currentRunLogPath = null; // 실행 중 자동 로그 파일 경로(실행 밖에선 null)

// 2.0.0: outbox/sink는 앱 수명 전체에 하나만. 실행이 끝나도 미전송 이벤트는 남아 있어야 한다.
let outbox = null;
let sink = null;
function ensureSink() {
  if (sink) return sink;
  try {
    outbox = outboxMod.open({ dir: path.join(app.getPath('userData'), 'outbox') });
    sink = dbSink.createSink({
      outbox,
      getConfig: () => loadConfig(),
      getToken: () => ingestToken.getToken({ dir: app.getPath('userData') }),
      log: sendLog,
      version: app.getVersion(),
    });
  } catch (e) {
    sendLog(`[DB연동] 초기화 실패(무시, 기존 동작 유지): ${e && e.message ? e.message : e}`);
    if (outbox) { try { outbox.close(); } catch (_) { /* 무시 */ } }
    outbox = null; sink = null;
  }
  return sink;
}

// 실행 시작 전 준비: 꺼져 있으면 아무것도 안 한다(기본 false).
async function prepareSink() {
  const cfg = loadConfig();
  if (!cfg.dbSyncEnabled) return null;
  const sk = ensureSink();
  if (!sk) return null;
  if (!cfg.ingestBaseUrl) {
    sendLog('[DB연동] 켜져 있으나 수신 주소가 비어 있음 — outbox에만 쌓입니다(전송 안 함).');
    return sk;
  }
  try {
    const r = await sk.refreshJobs();
    if (!r.ok && r.reason !== 'disabled') sendLog(`[DB연동] 작업 목록 갱신 실패: ${r.reason} — outbox에 보관합니다.`);
  } catch (e) {
    sendLog(`[DB연동] 작업 목록 갱신 오류(무시): ${e && e.message ? e.message : e}`);
  }
  return sk;
}

// UI에 미전송/보류 건수를 밀어준다(실행 중/후).
function sendIngestState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const st = sink ? sink.status() : null;
    const tk = ingestToken.status({ dir: app.getPath('userData') });
    mainWindow.webContents.send('ingest-state', { ...(st || { enabled: false, counts: null }), token: tk });
  } catch (e) { /* 무시 */ }
}

function sendRunState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('run-state', { running: isRunning });
  }
}

// ---------- state.json (userData): 실행 간 유지되는 소량 상태 ----------
function statePath() {
  return path.join(app.getPath('userData'), 'state.json');
}

// 저장된 상태 로드. 없거나 파손이면 기본값 반환(무해).
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    return {
      lastDouyinUrl: s && s.lastDouyinUrl ? s.lastDouyinUrl : null,
      dyRedirects: (s && s.dyRedirects && typeof s.dyRedirects === 'object') ? s.dyRedirects : {}, // 1.9.16
    };
  } catch (e) {
    return { lastDouyinUrl: null, dyRedirects: {} };
  }
}

function saveState(patch) {
  try {
    const next = { ...loadState(), ...patch };
    fs.writeFileSync(statePath(), JSON.stringify(next, null, 2), 'utf8');
  } catch (e) {
    // 상태 저장 실패는 실행을 막지 않음
  }
}

// logs 디렉터리 보장 후 경로 반환.
function logsDir() {
  const dir = path.join(app.getPath('userData'), 'logs');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* 이미 있거나 무해 */ }
  return dir;
}

// 파일명용 타임스탬프: YYYYMMDD-HHMMSS
function fileStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
    '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
  );
}

// 로그 라인 접두어용 시각: HH:MM:SS
function hms(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function createWindow() {
  mainWindow = new BrowserWindow({
    // 1.9.1: 2단 레이아웃(설정 왼쪽 / 로그 오른쪽) 기본 크기. 760px 미만으로 줄이면 세로 배치로 전환.
    width: 1380,
    height: 900,
    minWidth: 760,
    minHeight: 640,
    title: 'HosMKT 수치 갱신기',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));
  // 2.0.9: 수집 중에 창을 닫으면 창만 사라지고 수집은 화면 없이 계속 돌았다(다시 켜면 이중 실행 위험).
  // 실행 중에는 닫기 전에 묻고, 종료를 고르면 정지 요청 → 현재 게시물까지 처리·기록한 뒤 앱을 끝낸다.
  let closingAfterStop = false;
  mainWindow.on('close', (ev) => {
    if (!isRunning || closingAfterStop) return;
    ev.preventDefault();
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      title: 'HosMKT 수치 갱신기',
      message: '지금 수집이 진행 중입니다.',
      detail: '창을 닫으면 수집을 멈추고 프로그램을 끝냅니다. 끝낸 병원은 기록되어 있어 다음 실행 때 이어서 진행합니다.',
      buttons: ['계속 수집하기', '수집을 멈추고 종료'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (choice !== 1) return;
    closingAfterStop = true;
    if (currentControl) currentControl.stopped = true;
    sendLog('창 닫기 — 정지 요청됨. 현재 게시물 처리 후 프로그램을 끝냅니다.');
    sendRunState();
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (isRunning && Date.now() - t0 < 60000) return;
      clearInterval(timer);
      app.quit();
      setTimeout(() => app.exit(0), 5000); // 수집 창이 남아 종료가 막히는 경우 대비
    }, 500);
  });
}

function sendLog(msg) {
  const line = `[${new Date().toLocaleTimeString('ko-KR')}] ${msg}`;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('log', line);
  journal.appendRunLog(line);
  // 실행 중이면 실행별 자동 로그 파일에도 [HH:MM:SS] 접두어로 append(오류 무시).
  if (currentRunLogPath) {
    try { fs.appendFileSync(currentRunLogPath, `[${hms()}] ${msg}\n`, 'utf8'); } catch (e) { /* 무시 */ }
  }
  // 1.9.0: 상태 리포터에 진행 마커 전달(활성 시). 예외는 절대 밖으로 안 나가게.
  if (statusRep) { try { statusRep.feedLine(msg); } catch (e) { /* 무시 */ } }
}

// 1.9.0: 실행 상태 리포터(외부 대시보드용). 실행/큐 시작 시 생성, 종료 시 finish.
let statusRep = null;
let slackRep = null;
// 1.9.4: deferSlackStart=true면 시작 알림을 미룬다 — 큐 실행에서 '큐 계획'을 먹인 뒤
// 보내야 작업 목록이 담긴 시작 메시지가 나간다. 호출부가 slackStartNow()를 부른다.
function startStatusReporter(cfg, modeLabel, deferSlackStart) {
  statusRep = null;
  slackRep = null;
  const wantSheet = !!(cfg.statusSheetId && cfg.serviceKeyPath);
  // 1.9.3: 슬랙 알림은 상태 시트와 독립적으로 동작(둘 중 하나만 설정해도 됨).
  const notifier = slackNotifier.makeNotifier({
    webhookUrl: cfg.slackWebhookUrl,
    hourStart: Number(cfg.slackHourStart) >= 0 ? Number(cfg.slackHourStart) : 9,
    hourEnd: Number(cfg.slackHourEnd) >= 0 ? Number(cfg.slackHourEnd) : 19,
    stepPct: Number(cfg.slackStepPct) > 0 ? Number(cfg.slackStepPct) : 10,
    dashboardUrl: cfg.dashboardUrl || '',
    log: sendLog,
  });
  if (!wantSheet && !notifier.enabled) return;
  slackRep = notifier.enabled ? notifier : null;
  try {
    let sheets = null;
    if (wantSheet) {
      // makeSheetsClient는 { sheets, clientEmail } 래퍼를 반환 — 반드시 구조분해(1.9.2 수정).
      sheets = makeSheetsClient(cfg.serviceKeyPath).sheets;
    }
    statusRep = statusReporter.makeReporter({
      sheets,
      spreadsheetId: wantSheet ? cfg.statusSheetId : '',
      version: app.getVersion(),
      log: sendLog,
      onUpdate: slackRep ? (st, frac) => slackRep.update(st, frac) : null,
    });
    statusRep.start(modeLabel);
    if (slackRep && !deferSlackStart) slackRep.start(statusRep._st);
  } catch (e) {
    statusRep = null;
    sendLog(`[상태공유] 시작 실패(무시): ${e && e.message ? e.message : e}`);
  }
}
function slackStartNow() {
  if (slackRep && statusRep) { try { slackRep.start(statusRep._st); } catch (e) { /* 무시 */ } }
}

async function finishStatusReporter(finalState, counters) {
  const rep = statusRep; const slk = slackRep;
  statusRep = null; slackRep = null;
  if (rep) { try { await rep.finish(finalState, counters); } catch (e) { /* 무시 */ } }
  if (slk && rep) { try { slk.finish(finalState, rep._st, counters || {}); } catch (e) { /* 무시 */ } }
}

function notify(title, body, opts) {
  try {
    new Notification({ title, body }).show();
  } catch (e) {
    // 알림 미지원 환경 무시
  }
  // 1.9.14: opts.slack이면 슬랙 웹훅으로도(시간대 무관). 퍼즐 대기처럼 사람이 봐야 하는 이벤트 전용 —
  // 완료/실패 알림은 slack finish()가 따로 보내므로 여기서 중복 전송하지 않는다.
  if (opts && opts.slack && slackRep) { try { slackRep.alert(title, body); } catch (e) { /* 무시 */ } }
}

// 스케줄 재등록
function rescheduleCron() {
  if (cronJob) {
    cronJob.stop();
    cronJob = null;
  }
  const cfg = loadConfig();
  if (!cfg.scheduleEnabled) {
    sendLog('스케줄 비활성화됨.');
    return;
  }
  const [h, m] = String(cfg.scheduleTime || '09:00').split(':');
  const expr = `${parseInt(m, 10)} ${parseInt(h, 10)} * * *`;
  if (!cron.validate(expr)) {
    sendLog(`잘못된 스케줄 시각: ${cfg.scheduleTime}`);
    return;
  }
  cronJob = cron.schedule(expr, () => executeRun('cron', null));
  sendLog(`스케줄 등록됨: 매일 ${cfg.scheduleTime}`);
}

// 이어하기 여부 결정. 반환: { resume:bool } 또는 null(사용자 취소).
async function decideResume(trigger) {
  const p = journal.loadProgress();
  if (!journal.isResumable(p, todayIso())) return { resume: false };

  // 저널이 다른 마스터 탭 기준이면 완료 목록을 신뢰할 수 없음 — 새로 시작.
  const cfg = loadConfig();
  const expectedTab = journalScopeKey(cfg);
  if (p.tab && p.tab !== expectedTab) {
    sendLog(`미완료 저널이 다른 탭(${p.tab}) 기준 — 새로 시작합니다.`);
    return { resume: false };
  }

  if (trigger === 'cron') {
    sendLog(`미완료 작업 발견 — 자동 이어서 진행(완료 ${p.completed.length}곳 건너뜀).`);
    return { resume: true };
  }

  const detail =
    `시작: ${p.startedAt}\n` +
    `완료된 병원(${p.completed.length}): ${p.completed.join(', ')}\n\n` +
    `이어서 진행하면 완료된 병원은 건너뜁니다.`;
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: ['이어서 진행', '새로 시작', '취소'],
    defaultId: 0,
    cancelId: 2,
    message: '미완료 작업이 있습니다',
    detail,
  });
  if (response === 2) return null; // 취소
  return { resume: response === 0 };
}

async function executeRun(trigger = 'manual', only = null, onlyTabs = null) {
  if (isRunning) {
    sendLog('이미 실행 중입니다.');
    return { ok: false, error: '이미 실행 중' };
  }
  // 락은 이어하기 다이얼로그(await) 전에 걸어야 함 — 대기 중 cron 트리거가
  // 끼어들면 동일 시트에 이중 실행이 발생한다.
  isRunning = true;

  // 탭 필터 부분 실행은 저널을 쓰지 않으므로 이어하기 판단도 건너뜀.
  const isPartial = Array.isArray(onlyTabs) && onlyTabs.length > 0;
  let decision;
  try {
    decision = isPartial ? { resume: false } : await decideResume(trigger);
  } catch (e) {
    isRunning = false;
    throw e;
  }
  if (!decision) {
    isRunning = false;
    sendLog('실행 취소됨.');
    return { ok: false, error: '취소됨' };
  }
  const { resume } = decision;

  currentControl = { stopped: false };
  currentRunLogPath = path.join(logsDir(), `run-${fileStamp()}.txt`);
  sendRunState();
  sendLog(resume ? '=== 실행 시작 (이어서 진행) ===' : '=== 실행 시작 ===');
  try {
    const cfg = loadConfig();
    const runMode = ['full', 'incompleteRecheck', 'incomplete', 'deletedRecheck'].includes(cfg.runMode) ? cfg.runMode : 'full';
    startStatusReporter(cfg, runMode); // 1.9.0: 외부 상태 공유(설정 시)
    const runSink = await prepareSink(); // 2.0.0: 꺼져 있으면 null — 기존 동작 그대로
    const summary = await runner.run({
      config: cfg, log: sendLog, resume, journal, control: currentControl, only, onlyTabs, runMode,
      notify, lastDouyinUrl: loadState().lastDouyinUrl, dyRedirects: loadState().dyRedirects || {},
      sink: runSink,
      obsLog: getObsLog(), // 2.0.9
    });
    // 도우인 마지막 URL을 상태에 반영(다음 실행에 재사용). 1.9.16: 리다이렉트 이력도 보존.
    if (summary.lastDouyinUrl) saveState({ lastDouyinUrl: summary.lastDouyinUrl });
    saveState({ dyRedirects: summary.dyRedirects || {} });
    const resumeTag = resume ? ' (이어서 진행)' : '';
    const stopTag = summary.stopped ? ' (정지됨)' : '';
    // 1.9.14: 도우인 퍼즐은 차단이 아님 — 퍼즐 횟수·이월(미처리)·확인불가·건너뜀을 표시.
    const douyinTag = (summary.dyPuzzles > 0 ? ` · 도우인 퍼즐 ${summary.dyPuzzles}회` : '')
      + (summary.douyinCarried > 0 ? ` · 도우인 이월 ${summary.douyinCarried}행` : '')
      + (summary.xhsCarried > 0 ? ` · 샤오홍슈 이월 ${summary.xhsCarried}행` : '') // 1.9.16
      + (summary.dyUnverified > 0 ? ` · 도우인 확인불가 ${summary.dyUnverified}` : '')
      + (summary.dySkippedFresh > 0 ? ` · 도우인 건너뜀 ${summary.dySkippedFresh}` : '');
    const offTag = summary.offTarget > 0 ? ` · 대상외 ${summary.offTarget}` : '';
    const undelTag = summary.undeleted > 0 ? ` · 삭제복구 ${summary.undeleted}` : '';
    const dyTag = (summary.dyRedirectCount > 0 ? ` · 도우인 의심삭제 ${summary.dyRedirectCount}` : '')
      + (summary.dyRedirectDeleted > 0 ? `(3일 반복 삭제 ${summary.dyRedirectDeleted})` : ''); // 1.9.16
    // 1.9.11: 차단 중단이면 완료로 위장하지 않는다 — 미수집 병원 수를 명시.
    const blockTag = summary.blocked ? ` · 미수집 병원 ${summary.unvisited || 0}곳` : '';
    const loginTag = (summary.loginWalls > 0 ? ` · 로그인필요 ${summary.loginWalls}` : '') // 1.9.13
      + (summary.linkErrors > 0 ? ` · 링크오류 ${summary.linkErrors}` : '') // 1.9.15
      + (summary.warmupRetries > 0 ? ` · 워밍업재시도 ${summary.warmupRetries}` : '')
      + (summary.exceptionRetries > 0 ? ` · 300011재시도 ${summary.exceptionRetries}` : '');
    const rotTag = summary.rotations > 0 ? ` · 세션교체 ${summary.rotations}` : ''; // 1.9.13
    const body = `갱신 셀 ${summary.updatedCells} · 신규 삭제 ${summary.newDeleted} · dead ${summary.deadRows}${undelTag} · 스킵 ${summary.skipped}${offTag}${resume ? ` · 이어스킵 ${summary.resumedSkip}` : ''}${loginTag}${rotTag}${douyinTag}${dyTag}${blockTag}`;
    const errTag = summary.errors.length ? ` (오류 ${summary.errors.length}건)` : '';
    // 1.9.13: 상위 위험제어(300011)는 세션 교체로 안 풀림 — '차단'과 구분해 표시(재실행은 수 시간 뒤).
    const stopLabel = summary.riskControl ? '위험제어 중단' : '차단 중단';
    notify((summary.blocked ? `HosMKT 갱신 중단(${summary.riskControl ? '위험제어' : '차단'})` : 'HosMKT 갱신 완료') + resumeTag + stopTag + errTag, body);
    sendLog(`=== ${summary.blocked ? stopLabel : '완료'}: ${body} ===`);
    if (summary.errors.length) {
      // 1.8.5: 오류를 끝에 한데 모아 로그에 남긴다(수천 줄에 묻히지 않게). UI 오류 패널도 이 목록을 표시.
      sendLog(`── 오류 ${summary.errors.length}건 ──`);
      summary.errors.forEach((e, i) => sendLog(`  ${i + 1}. ${e}`));
    }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('run-summary', summary);
    await finishStatusReporter(summary.stopped ? '정지' : (summary.blocked ? stopLabel : '완료'), { updatedCells: summary.updatedCells, undeleted: summary.undeleted || 0, errors: summary.errors.length, douyinCarried: summary.douyinCarried || 0, dyPuzzles: summary.dyPuzzles || 0 });
    return { ok: true, summary };
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (err && err.code === 'NO_SITES') {
      notify('관리 사이트 없음', msg);
      sendLog(`중단: ${msg}`);
    } else {
      notify('HosMKT 갱신 실패', msg);
      sendLog(`실패: ${msg}`);
    }
    await finishStatusReporter('실패', {});
    return { ok: false, error: msg };
  } finally {
    isRunning = false;
    currentControl = null;
    currentRunLogPath = null;
    sendRunState();
    sendIngestState(); // 2.0.0: 미전송/보류 건수 갱신
  }
}

// 1.8.8: 순차 작업 큐 — 등록된 작업(마스터·대상 탭/기간·실행 범위)을 위에서부터 한 개씩 실행.
// 동시 실행 없음: 기존 차단 회피 페이싱이 그대로 유지된다. 각 작업은 저널 없이(fresh) 돈다.
async function executeQueue() {
  if (isRunning) {
    sendLog('이미 실행 중입니다.');
    return { ok: false, error: '이미 실행 중' };
  }
  const base = loadConfig();
  const jobs = (Array.isArray(base.queue) ? base.queue : []).filter((j) => j && j.masterSheetId);
  if (!jobs.length) {
    sendLog('작업 큐가 비어 있습니다 — 설정에서 "현재 설정을 큐에 추가"로 등록하세요.');
    return { ok: false, error: '큐 비어 있음' };
  }
  isRunning = true;
  currentControl = { stopped: false };
  currentRunLogPath = path.join(logsDir(), `queue-${fileStamp()}.txt`);
  sendRunState();
  startStatusReporter(base, '작업 큐', true); // 1.9.0: 외부 상태 공유(설정 시)
  sendLog('=== 실행 시작 (작업 큐) ===');
  const queueSink = await prepareSink(); // 2.0.0
  sendLog(`▶ 큐 계획: [${jobs.map((j) => j.name || '작업').join(', ')}]`);
  slackStartNow(); // 1.9.4: 큐 목록이 반영된 뒤에 시작 알림 발송
  const results = [];
  try {
    for (let i = 0; i < jobs.length; i++) {
      if (currentControl.stopped) {
        sendLog(`큐 중단 — 남은 작업 ${jobs.length - i}개 건너뜀.`);
        break;
      }
      const job = jobs[i];
      const jobName = job.name || `작업 ${i + 1}`;
      // 1.9.11: 작업 사이 휴식 — 요청량을 시간으로 분산해 위험제어 문턱을 낮춘다(정지 시 즉시 탈출).
      const restMin = Math.max(0, Number(base.interRestMin != null ? base.interRestMin : 3));
      if (i > 0 && restMin > 0) {
        sendLog(`… 작업 간 휴식 ${restMin}분 (차단 회피)`);
        const until = Date.now() + restMin * 60000;
        while (Date.now() < until && !currentControl.stopped) {
          await new Promise((r) => setTimeout(r, 3000));
        }
        if (currentControl.stopped) {
          sendLog(`큐 중단 — 남은 작업 ${jobs.length - i}개 건너뜀.`);
          break;
        }
      }
      sendLog(`▶ 큐 작업: ${jobName} (${i + 1}/${jobs.length})`);
      const runMode = ['full', 'incompleteRecheck', 'incomplete', 'deletedRecheck'].includes(job.runMode) ? job.runMode : 'full';
      const cfg = {
        ...base,
        masterSheetId: job.masterSheetId,
        masterTab: job.masterTab != null ? job.masterTab : base.masterTab,
        rangeStartYear: job.rangeStartYear != null ? job.rangeStartYear : base.rangeStartYear,
        rangeStartMonth: job.rangeStartMonth != null ? job.rangeStartMonth : base.rangeStartMonth,
        rangeEndMode: job.rangeEndMode != null ? job.rangeEndMode : base.rangeEndMode,
        rangeEndYear: job.rangeEndYear != null ? job.rangeEndYear : base.rangeEndYear,
        rangeEndMonth: job.rangeEndMonth != null ? job.rangeEndMonth : base.rangeEndMonth,
        runMode,
      };
      try {
        const summary = await runner.run({
          config: cfg, log: sendLog, resume: false, journal: null, control: currentControl,
          only: null, onlyTabs: null, runMode, notify, lastDouyinUrl: loadState().lastDouyinUrl, // 1.9.14: 큐에서도 퍼즐 알림
          dyRedirects: loadState().dyRedirects || {},
          sink: queueSink, // 2.0.0
          obsLog: getObsLog(), // 2.0.9
        });
        if (summary.lastDouyinUrl) saveState({ lastDouyinUrl: summary.lastDouyinUrl });
        saveState({ dyRedirects: summary.dyRedirects || {} });
        const undelTag = summary.undeleted > 0 ? ` · 삭제복구 ${summary.undeleted}` : '';
        // 1.9.11: 차단으로 중단된 작업은 "완료"로 넘기지 않는다 — 미수집 명시 + 큐 보류.
        // (차단이 지속되는 상태에서 다음 작업을 이어봐야 또 막혀 헛돈다.)
        if (summary.blocked) {
          const kind = summary.riskControl ? '위험제어' : '차단';
          sendLog(`▶ 큐 작업 중단(${kind}): ${jobName} — 병원 ${summary.hospSeq || 0}/${summary.hospTotal || 0} · 미수집 ${summary.unvisited || 0}곳 · 갱신 ${summary.updatedCells}`);
          results.push({ name: jobName, summary, blocked: true, riskControl: !!summary.riskControl });
          sendLog(summary.riskControl
            ? `⛔ 상위 위험제어(300011) — 남은 큐 작업 ${jobs.length - i - 1}개 보류. 세션 교체로 풀리지 않으므로 수 시간 뒤 재실행하세요(미완성만 모드 권장).`
            : `⛔ 차단 지속 — 남은 큐 작업 ${jobs.length - i - 1}개 보류. 잠잠해지면 재실행하세요(미완성만 모드 권장).`);
          break;
        }
        sendLog(`▶ 큐 작업 완료: ${jobName} — 갱신 ${summary.updatedCells} · 신규 삭제 ${summary.newDeleted}${undelTag} · 오류 ${summary.errors.length}건`);
        results.push({ name: jobName, summary });
        if (summary.stopped) {
          sendLog('정지 요청 — 큐 종료.');
          break;
        }
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        sendLog(`▶ 큐 작업 실패: ${jobName} — ${msg}`);
        results.push({ name: jobName, error: msg });
        if (err && err.code === 'NO_SITES') break; // 전역 문제 — 다음 작업도 동일 실패
      }
    }
  } finally {
    const doneN = results.filter((r) => r.summary).length;
    const totalUpdated = results.reduce((n, r) => n + (r.summary ? r.summary.updatedCells : 0), 0);
    const totalUndel = results.reduce((n, r) => n + (r.summary ? (r.summary.undeleted || 0) : 0), 0);
    const allErrors = [];
    results.forEach((r) => {
      if (r.summary) r.summary.errors.forEach((e) => allErrors.push(`[${r.name}] ${e}`));
      else allErrors.push(`[${r.name}] ${r.error}`);
    });
    const undelTag = totalUndel > 0 ? ` · 삭제복구 ${totalUndel}` : '';
    notify('HosMKT 큐 완료', `작업 ${doneN}/${jobs.length} · 갱신 ${totalUpdated}${undelTag}${allErrors.length ? ` · 오류 ${allErrors.length}건` : ''}`);
    sendLog(`=== 큐 완료: 작업 ${doneN}/${jobs.length} · 갱신 셀 ${totalUpdated}${undelTag} ===`);
    if (allErrors.length) {
      sendLog(`── 오류 ${allErrors.length}건 ──`);
      allErrors.forEach((e, i) => sendLog(`  ${i + 1}. ${e}`));
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      const agg = (k) => results.reduce((n, r) => n + (r.summary ? (r.summary[k] || 0) : 0), 0);
      mainWindow.webContents.send('run-summary', {
        queue: true, jobsDone: doneN, jobsTotal: jobs.length,
        updatedCells: totalUpdated, undeleted: totalUndel, errors: allErrors,
        hospitals: agg('hospitals'), newDeleted: agg('newDeleted'), deadRows: agg('deadRows'), skipped: agg('skipped'),
      });
    }
    const qStopped = currentControl && currentControl.stopped;
    const qBlocked = results.some((r) => r.blocked); // 1.9.11: 차단 중단은 완료로 위장하지 않음
    const qRisk = results.some((r) => r.riskControl); // 1.9.13
    await finishStatusReporter(qStopped ? '정지' : (qBlocked ? (qRisk ? '위험제어 중단' : '차단 중단') : (doneN === jobs.length ? '완료' : '일부 완료')), { updatedCells: totalUpdated, undeleted: totalUndel, errors: allErrors.length });
    isRunning = false;
    currentControl = null;
    currentRunLogPath = null;
    sendRunState();
    sendIngestState(); // 2.0.0
  }
  return { ok: true };
}

// ---------- IPC ----------
ipcMain.handle('run-queue', () => executeQueue());

// 1.8.9: 수동 업데이트 확인(설정의 [지금 확인] 버튼). 실행 중에는 교체가 위험하므로 거부.
ipcMain.handle('check-update', async () => {
  const cfg = loadConfig();
  if (!cfg.updateRepo) return { ok: false, error: '저장소가 설정되지 않음' };
  if (isRunning) {
    sendLog('실행 중에는 업데이트할 수 없습니다 — 끝난 뒤 다시 확인하세요.');
    return { ok: false, error: '실행 중' };
  }
  try {
    const r = await updater.checkForUpdate({ repo: cfg.updateRepo, win: mainWindow, log: sendLog, interactive: true });
    return { ok: true, result: r };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// ---------- 2.0.0: DB 연동(테스트 단계) ----------
// 원칙: 토큰 원문은 renderer로 절대 내보내지 않는다(지문 8자만). 저장은 OS 보안 저장소만 사용.
ipcMain.handle('ingest-status', () => {
  const cfg = loadConfig();
  const st = sink ? sink.status() : { enabled: !!cfg.dbSyncEnabled, baseUrl: cfg.ingestBaseUrl || '', halted: null, jobs: 0, counts: null, stats: null };
  return { ok: true, status: st, token: ingestToken.status({ dir: app.getPath('userData') }) };
});

ipcMain.handle('ingest-set-token', (_e, token) => {
  const r = ingestToken.setToken(token, { dir: app.getPath('userData') });
  if (r.ok) sendLog(`[DB연동] 토큰 저장됨(지문 ${r.fingerprint}). 원문은 화면·로그에 남기지 않습니다.`);
  else sendLog(`[DB연동] 토큰 저장 거부: ${r.reason}`);
  sendIngestState();
  return r;
});

ipcMain.handle('ingest-clear-token', () => {
  const r = ingestToken.clearToken({ dir: app.getPath('userData') });
  sendLog('[DB연동] 저장된 토큰을 삭제했습니다.');
  sendIngestState();
  return r;
});

ipcMain.handle('ingest-refresh-jobs', async () => {
  const cfg = loadConfig();
  if (!cfg.dbSyncEnabled) return { ok: false, error: 'DB 연동이 꺼져 있습니다' };
  if (!cfg.ingestBaseUrl) return { ok: false, error: '수신 주소(LABL_INGEST_BASE_URL)가 비어 있습니다' };
  const sk = ensureSink();
  if (!sk) return { ok: false, error: 'DB 연동 초기화 실패' };
  try {
    const r = await sk.refreshJobs();
    sendIngestState();
    return r.ok ? { ok: true, size: r.size } : { ok: false, error: r.reason };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// 수동 전송: 실행이 끝난 뒤 남은 미전송 건을 밀어낸다.
ipcMain.handle('ingest-flush', async () => {
  const cfg = loadConfig();
  if (!cfg.dbSyncEnabled) return { ok: false, error: 'DB 연동이 꺼져 있습니다' };
  const sk = ensureSink();
  if (!sk) return { ok: false, error: 'DB 연동 초기화 실패' };
  try {
    const r = await sk.flush({ maxBatches: 50 });
    sendLog(`[DB연동] 수동 전송: ${r.sent}건 완료${r.halted ? ` · 중단(${r.halted})` : ''}`);
    sendIngestState();
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// 보류(영구 오류) 목록을 다시 대기로 되돌린다 — 서버 매칭이 확정된 뒤 사용.
ipcMain.handle('ingest-release-hold', async (_e, codes) => {
  const cfg = loadConfig();
  if (!cfg.dbSyncEnabled) return { ok: false, error: 'DB 연동이 꺼져 있습니다' };
  const sk = ensureSink();
  if (!sk || !outbox) return { ok: false, error: 'DB 연동 초기화 실패' };
  try {
    // 작업 목록을 다시 받아 매칭이 확정된 건만 record_id를 채워 대기로 되돌린다. 나머지는 보류 유지.
    const r = await sk.releaseHolds(Array.isArray(codes) && codes.length ? codes : null);
    sendLog(`[DB연동] 보류 재시도: ${r.released}건 대기로 복귀${r.stillUnmapped ? ` · 매칭 안 됨 ${r.stillUnmapped}건은 보류 유지` : ''}`);
    sendIngestState();
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// 보류 사유별 요약(원문 payload는 내보내지 않는다).
ipcMain.handle('ingest-holds', () => {
  if (!outbox) return { ok: true, holds: [] };
  const by = new Map();
  for (const rec of outbox.list('hold')) {
    const k = rec.hold_code || 'UNKNOWN';
    const cur = by.get(k) || { code: k, count: 0, sample: rec.hold_reason || '' };
    cur.count++;
    by.set(k, cur);
  }
  return { ok: true, holds: [...by.values()].sort((a, b) => b.count - a.count) };
});

ipcMain.handle('ingest-open-folder', () => {
  if (!outbox) return { ok: false, error: 'outbox 없음' };
  shell.openPath(outbox.dir);
  return { ok: true, dir: outbox.dir };
});

ipcMain.handle('get-config', () => {
  const cfg = loadConfig();
  return { ...cfg, appVersion: app.getVersion(), clientEmail: cfg.serviceKeyPath ? readServiceEmail(cfg.serviceKeyPath) : '' };
});

ipcMain.handle('save-config', (_e, patch) => {
  // 2.0.0: 수신 주소는 메인 프로세스에서도 검증 — https만(로컬 모의 서버는 http 허용). 거부되면 비운다.
  if (patch && typeof patch.ingestBaseUrl === 'string') {
    const v = dbSink.validateBaseUrl(patch.ingestBaseUrl);
    if (!v.ok && v.reason) sendLog(`[DB연동] 수신 주소 거부: ${v.reason}`);
    patch = { ...patch, ingestBaseUrl: v.ok ? v.url : '' };
  }
  const next = saveConfig(patch);
  // 스케줄 관련 변경이면 재등록
  if ('scheduleTime' in patch || 'scheduleEnabled' in patch) rescheduleCron();
  return { ...next, clientEmail: next.serviceKeyPath ? readServiceEmail(next.serviceKeyPath) : '' };
});

ipcMain.handle('pick-service-key', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '서비스 계정 키(JSON) 선택',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const p = res.filePaths[0];
  saveConfig({ serviceKeyPath: p });
  return { serviceKeyPath: p, clientEmail: readServiceEmail(p) };
});

function siteHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch (e) {
    return '';
  }
}

// url → id 슬러그(host 기반)
function slugFromUrl(url) {
  const host = siteHost(url);
  return host.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase();
}

// URL host가 프리셋 hosts에 매칭되면(서브도메인 포함) 프리셋 반환. 없으면 null.
function matchPreset(host) {
  if (!host) return null;
  return (
    PRESET_SITES.find((p) => p.hosts.some((h) => host === h || host.endsWith('.' + h))) || null
  );
}

ipcMain.handle('add-login-site', (_e, { name, url } = {}) => {
  const cleanName = String(name || '').trim();
  let cleanUrl = String(url || '').trim();
  if (!cleanUrl) return { error: 'URL을 입력하세요.' };
  // 프로토콜 없이 입력해도(www.foo.com) 허용 — new URL()이 프로토콜을 요구하므로 https:// 보정.
  if (!/^https?:\/\//i.test(cleanUrl)) cleanUrl = 'https://' + cleanUrl;
  const host = siteHost(cleanUrl);
  if (!host) return { error: '올바른 URL을 입력하세요.' };

  const sites = loadConfig().loginSites || [];
  const preset = matchPreset(host);

  // 프리셋 매칭: 수집 창과 같은 partition/cookieName 사용. 이름은 사용자 입력 우선.
  const entry = preset
    ? { id: preset.id, name: cleanName || preset.name, url: preset.url, partition: preset.partition, cookieName: preset.cookieName }
    : (() => {
        const id = slugFromUrl(cleanUrl);
        if (!cleanName) return null;
        return { id, name: cleanName, url: cleanUrl, partition: `persist:site-${id}` };
      })();

  if (!entry) return { error: '이름을 입력하세요.' };
  if (!entry.id) return { error: '올바른 URL을 입력하세요.' };
  if (sites.some((s) => s.id === entry.id)) return { error: '이미 등록된 사이트입니다.' };

  const next = [...sites, entry];
  saveConfig({ loginSites: next });
  return { ok: true, sites: next };
});

ipcMain.handle('remove-login-site', async (_e, id) => {
  const sites = loadConfig().loginSites || [];
  const site = sites.find((s) => s.id === id);
  const next = sites.filter((s) => s.id !== id);
  saveConfig({ loginSites: next });
  // 세션 정리: 삭제한 사이트의 로그인 저장소 제거.
  if (site) {
    try {
      await session.fromPartition(site.partition).clearStorageData();
    } catch (e) {
      // 세션 정리 실패는 삭제 자체를 막지 않음
    }
  }
  return { ok: true, sites: next };
});

ipcMain.handle('open-external', (_e, url) => {
  if (/^https:\/\//i.test(String(url || ''))) shell.openExternal(url);
  return true;
});

ipcMain.handle('list-master-tabs', async () => {
  const cfg = loadConfig();
  if (!cfg.serviceKeyPath) return { error: '서비스 계정 키 파일이 설정되지 않았습니다.' };
  if (!cfg.masterSheetId) return { error: '마스터 시트 ID가 설정되지 않았습니다.' };
  try {
    const { sheets } = makeSheetsClient(cfg.serviceKeyPath);
    const tabs = await getSheetTabs(sheets, cfg.masterSheetId);
    return { tabs };
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('list-hospitals', async () => {
  const cfg = loadConfig();
  if (!cfg.serviceKeyPath) return { error: '서비스 계정 키 파일이 설정되지 않았습니다.' };
  if (!cfg.masterSheetId) return { error: '마스터 시트 ID가 설정되지 않았습니다.' };
  try {
    const { sheets } = makeSheetsClient(cfg.serviceKeyPath);
    // 병원 선택 미리보기용 — 지정 탭이면 그 탭, 그 외(all/range/auto)는 현재 연·월 탭으로 미리보기.
    // 2.0.9: 마스터를 바꾸면 이전 마스터의 지정 탭('26년 10월')이 설정에 남아
    // 'Unable to parse range'로 실패하던 문제 — 탭이 실제로 있는지 먼저 확인하고 이유를 알려 준다.
    const allTabs = await getSheetTabs(sheets, cfg.masterSheetId);
    const lastMonthTab = allTabs.filter((t) => /\d+\s*월$/.test(String(t).trim())).pop();
    const latestHint = lastMonthTab ? ` (이 마스터의 가장 최근 월 탭: '${lastMonthTab}')` : '';
    let monthTab;
    if (cfg.masterTab && cfg.masterTab !== 'auto' && cfg.masterTab !== 'all' && cfg.masterTab !== 'range') {
      monthTab = cfg.masterTab;
      if (!allTabs.includes(monthTab)) {
        return { error: `이 마스터에는 '${monthTab}' 탭이 없습니다 — 대상 탭을 다시 고르세요${latestHint}` };
      }
    } else {
      monthTab = currentYearMonthTab(allTabs);
      if (!monthTab) {
        return { error: `이 마스터에 이번 달(${currentMonthTabName()}) 탭이 아직 없습니다 — 마스터 시트에 월 탭을 먼저 만들거나 대상 탭을 지정하세요${latestHint}` };
      }
    }
    const hospitals = await getMasterHospitals(sheets, cfg.masterSheetId, monthTab);
    return { hospitals: hospitals.map((h) => ({ name: h.name, note: h.note || '' })) };
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('run-now', (_e, { only = null, onlyTabs = null } = {}) => executeRun('manual', only, onlyTabs));

ipcMain.handle('stop-run', () => {
  if (!currentControl) return { ok: false };
  currentControl.stopped = true;
  sendLog('정지 요청됨 — 현재 게시물 처리 후 중단.');
  sendRunState();
  return { ok: true };
});

// 2.0.9: 실행별 기록 파일(run-*.txt)이 있는 폴더 열기.
ipcMain.handle('open-log-folder', () => {
  const dir = logsDir();
  shell.openPath(dir);
  return { ok: true, dir };
});

// 로그 지우기: 현재 로그 텍스트를 logs/log-cleared-*.txt로 백업 후 ok 반환.
// text가 비어있으면 백업 생략(지울 게 없음).
ipcMain.handle('clear-log', (_e, text) => {
  const content = String(text || '');
  if (!content.trim()) return { ok: true };
  try {
    const dest = path.join(logsDir(), `log-cleared-${fileStamp()}.txt`);
    fs.writeFileSync(dest, content, 'utf8');
    return { ok: true, path: dest };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// 앱 시작 시 사이트 세션 초기화 — 매 실행을 깨끗한 게스트 상태로 보장(잔존 쿠키 제거).
async function clearSiteSessions() {
  const sites = loadConfig().loginSites || [];
  for (const site of sites) {
    try {
      await session.fromPartition(site.partition).clearStorageData();
    } catch (e) {
      // 개별 세션 정리 실패는 무시하고 계속
    }
  }
  return sites.length;
}

// ---------- lifecycle ----------
app.whenReady().then(async () => {
  const clearedSites = await clearSiteSessions();
  createWindow();
  // 창 로드 후 이전 로그 복원 + 스케줄 등록
  mainWindow.webContents.once('did-finish-load', () => {
    const history = journal.readRunLogTail(300);
    if (history.length && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('log-history', history);
    }
    if (clearedSites) sendLog('앱 시작 — 사이트 세션 초기화(게스트 모드 보장).');
    rescheduleCron();
    // 2.0.9: --run-now 로 띄우면 창이 뜬 뒤 한 번 실행한다(무인 실행·점검용). 대화상자가 없는 자동 실행 경로를 쓴다.
    if (process.argv.includes('--run-now')) setTimeout(() => executeRun('cron', null), 4000);
    // 2.0.0: DB 연동이 켜져 있으면 outbox를 열어 남은 미전송 건수를 화면에 보여준다.
    try { if (loadConfig().dbSyncEnabled) ensureSink(); } catch (e) { /* 무시 */ }
    sendIngestState();
    // 1.8.9: 시작 시 업데이트 확인(설정에 저장소가 있을 때만). 실패해도 앱 사용에 영향 없음.
    setTimeout(() => {
      const cfg = loadConfig();
      if (cfg.updateRepo && !isRunning) {
        updater.checkForUpdate({ repo: cfg.updateRepo, win: mainWindow, log: sendLog, interactive: false })
          .catch((e) => sendLog(`업데이트 확인 오류: ${e && e.message ? e.message : e}`));
      }
    }, 2500);
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

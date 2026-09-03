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

let mainWindow = null;
let cronJob = null;
let isRunning = false;
let currentControl = null;
let currentRunLogPath = null; // 실행 중 자동 로그 파일 경로(실행 밖에선 null)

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
    return { lastDouyinUrl: s && s.lastDouyinUrl ? s.lastDouyinUrl : null };
  } catch (e) {
    return { lastDouyinUrl: null };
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
    width: 920,
    height: 900,
    minWidth: 760,
    minHeight: 700,
    title: 'HosMKT 수치 갱신기',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));
}

function sendLog(msg) {
  const line = `[${new Date().toLocaleTimeString('ko-KR')}] ${msg}`;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('log', line);
  journal.appendRunLog(line);
  // 실행 중이면 실행별 자동 로그 파일에도 [HH:MM:SS] 접두어로 append(오류 무시).
  if (currentRunLogPath) {
    try { fs.appendFileSync(currentRunLogPath, `[${hms()}] ${msg}\n`, 'utf8'); } catch (e) { /* 무시 */ }
  }
}

function notify(title, body) {
  try {
    new Notification({ title, body }).show();
  } catch (e) {
    // 알림 미지원 환경 무시
  }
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
    const summary = await runner.run({
      config: cfg, log: sendLog, resume, journal, control: currentControl, only, onlyTabs, runMode,
      notify, lastDouyinUrl: loadState().lastDouyinUrl,
    });
    // 도우인 마지막 URL을 상태에 반영(다음 실행에 재사용).
    if (summary.lastDouyinUrl) saveState({ lastDouyinUrl: summary.lastDouyinUrl });
    const resumeTag = resume ? ' (이어서 진행)' : '';
    const stopTag = summary.stopped ? ' (정지됨)' : '';
    const douyinTag = summary.douyinBlocked ? ' · 도우인 차단' : '';
    const offTag = summary.offTarget > 0 ? ` · 대상외 ${summary.offTarget}` : '';
    const undelTag = summary.undeleted > 0 ? ` · 삭제복구 ${summary.undeleted}` : '';
    const body = `갱신 셀 ${summary.updatedCells} · 신규 삭제 ${summary.newDeleted} · dead ${summary.deadRows}${undelTag} · 스킵 ${summary.skipped}${offTag}${resume ? ` · 이어스킵 ${summary.resumedSkip}` : ''}${douyinTag}`;
    const errTag = summary.errors.length ? ` (오류 ${summary.errors.length}건)` : '';
    notify('HosMKT 갱신 완료' + resumeTag + stopTag + errTag, body);
    sendLog(`=== 완료: ${body} ===`);
    if (summary.errors.length) {
      // 1.8.5: 오류를 끝에 한데 모아 로그에 남긴다(수천 줄에 묻히지 않게). UI 오류 패널도 이 목록을 표시.
      sendLog(`── 오류 ${summary.errors.length}건 ──`);
      summary.errors.forEach((e, i) => sendLog(`  ${i + 1}. ${e}`));
    }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('run-summary', summary);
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
    return { ok: false, error: msg };
  } finally {
    isRunning = false;
    currentControl = null;
    currentRunLogPath = null;
    sendRunState();
  }
}

// ---------- IPC ----------
ipcMain.handle('get-config', () => {
  const cfg = loadConfig();
  return { ...cfg, clientEmail: cfg.serviceKeyPath ? readServiceEmail(cfg.serviceKeyPath) : '' };
});

ipcMain.handle('save-config', (_e, patch) => {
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
    let monthTab;
    if (cfg.masterTab && cfg.masterTab !== 'auto' && cfg.masterTab !== 'all' && cfg.masterTab !== 'range') {
      monthTab = cfg.masterTab;
    } else {
      const allTabs = await getSheetTabs(sheets, cfg.masterSheetId);
      monthTab = currentYearMonthTab(allTabs) || currentMonthTabName();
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
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

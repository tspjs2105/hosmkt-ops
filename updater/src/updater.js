'use strict';

// 1.8.9: 자체 경량 업데이터 (포터블 배포 유지)
// - GitHub Releases의 latest 릴리스를 확인해 새 버전이 있으면 사용자에게 물어보고,
//   포터블 zip을 내려받아 임시 배치(cmd)로 폴더를 교체한 뒤 앱을 재실행한다.
// - 저장소는 config.updateRepo("owner/repo")로 지정 — 공개(public) 저장소여야 한다
//   (비공개는 토큰이 필요해 배포본에 넣을 수 없음 → 지원하지 않음).
// - 실패는 전부 조용히 로그로만 남긴다(업데이트 확인이 앱 사용을 막으면 안 됨).

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const { spawn } = require('child_process');

const UA = 'HosMKT-Updater'; // GitHub API는 User-Agent 필수

// 버전 비교: '1.8.9' vs '1.8.10' 숫자 단위. a>b → 1, a<b → -1, 같음 → 0.
function cmpVer(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

// 리다이렉트 따라가는 GET. JSON이면 파싱해 반환.
function fetchJson(url, timeoutMs = 10000, depth = 0) {
  return new Promise((resolve, reject) => {
    if (depth > 5) return reject(new Error('리다이렉트 과다'));
    const req = https.get(url, { headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(fetchJson(res.headers.location, timeoutMs, depth + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('JSON 파싱 실패')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('시간 초과')));
  });
}

// 파일 다운로드(리다이렉트 추적, 진행률 콜백 10%마다).
function download(url, dest, onProgress, depth = 0) {
  return new Promise((resolve, reject) => {
    if (depth > 5) return reject(new Error('리다이렉트 과다'));
    const req = https.get(url, { headers: { 'User-Agent': UA, Accept: 'application/octet-stream' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(download(res.headers.location, dest, onProgress, depth + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      let got = 0;
      let lastPct = -10;
      const out = fs.createWriteStream(dest);
      res.on('data', (chunk) => {
        got += chunk.length;
        if (total && onProgress) {
          const pct = Math.floor((got / total) * 100);
          if (pct >= lastPct + 10) { lastPct = pct; onProgress(pct, got, total); }
        }
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve({ bytes: got })));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('시간 초과')));
  });
}

// 최신 릴리스 조회 → { hasUpdate, latest, current, asset, notes } 또는 throw.
async function fetchLatest(repo) {
  const { app } = require('electron');
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo || ''))) throw new Error('저장소 형식이 잘못됨 (owner/repo)');
  const rel = await fetchJson(`https://api.github.com/repos/${repo}/releases/latest`);
  const latest = String(rel.tag_name || rel.name || '').replace(/^v/i, '').trim();
  if (!latest) throw new Error('릴리스에 버전 태그가 없음');
  const current = app.getVersion();
  const asset = (rel.assets || []).find((a) => /\.zip$/i.test(a.name || ''));
  return {
    hasUpdate: cmpVer(latest, current) > 0,
    latest, current,
    asset: asset ? { name: asset.name, url: asset.browser_download_url, size: asset.size } : null,
    notes: String(rel.body || '').slice(0, 600),
  };
}

// 다운로드한 zip으로 앱 폴더를 교체하는 배치를 만들어 실행하고 앱을 종료한다.
// 배치: 앱 종료 대기 → PowerShell Expand-Archive → robocopy로 덮어쓰기 → 재실행 → 청소.
// 1.9.8 재작성 — 실전 첫 가동(1.9.6→1.9.7)에서 두 가지로 깨진 것 수정:
//  ① 설치 경로에 한글이 있으면(예: Desktop\박제상 작업\...) UTF-8로 쓴 배치를 cmd(CP949)가
//     깨진 경로로 읽어 robocopy가 실패했다. → 경로를 배치 본문에 박지 않고 환경변수로 전달.
//     배치 본문은 100% ASCII, PowerShell은 $env:로 직접 읽어 cmd 인용 문제도 회피.
//  ② zip이 최상위 폴더 없이 평평하게 풀리는 구조면 for /d가 엉뚱한 하위폴더(locales 등)를
//     SRC로 잡았다. → exe가 실제로 있는 위치를 확인해 SRC 결정, 없으면 실패 처리.
//  ③ 실패 안내(수동으로 푸세요) 후 그 zip을 지워버리던 것 → 실패 시 zip 보존.
function applyAndRestart(zipPath, log) {
  const { app } = require('electron');
  const exe = process.execPath; // ...\HosMKT-Updater-X-portable\HosMKT Updater.exe
  const appDir = path.dirname(exe);
  const exeName = path.basename(exe);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hosmkt-upd-'));
  const extractDir = path.join(work, 'x');
  const bat = path.join(work, 'update.bat');
  const lines = [
    '@echo off',
    'setlocal',
    'echo HosMKT updating... do not close this window.',
    // 앱 프로세스 종료 대기(최대 ~30초)
    'set N=0',
    ':waitloop',
    'tasklist /FI "IMAGENAME eq %HOSMKT_EXE%" 2>nul | find /I "%HOSMKT_EXE%" >nul',
    'if errorlevel 1 goto extract',
    'set /a N+=1',
    'if %N% GEQ 30 goto extract',
    'timeout /t 1 /nobreak >nul',
    'goto waitloop',
    ':extract',
    'powershell -NoProfile -Command "Expand-Archive -LiteralPath $env:HOSMKT_ZIP -DestinationPath $env:HOSMKT_XDIR -Force"',
    'if errorlevel 1 goto fail',
    // exe가 있는 곳이 진짜 SRC: 평평한 zip이면 압축 폴더 자체, 상위 폴더가 있으면 그 폴더.
    'set "SRC=%HOSMKT_XDIR%"',
    'if exist "%SRC%\%HOSMKT_EXE%" goto docopy',
    'for /d %%D in ("%HOSMKT_XDIR%\*") do if exist "%%D\%HOSMKT_EXE%" set "SRC=%%D"',
    'if not exist "%SRC%\%HOSMKT_EXE%" goto fail',
    ':docopy',
    'robocopy "%SRC%" "%HOSMKT_APP%" /E /NFL /NDL /NJH /NJS /NP >nul',
    'if %ERRORLEVEL% GEQ 8 goto fail',
    'if not exist "%HOSMKT_APP%\%HOSMKT_EXE%" goto fail',
    'start "" "%HOSMKT_APP%\%HOSMKT_EXE%"',
    'rd /s /q "%HOSMKT_XDIR%" 2>nul',
    'del /q "%HOSMKT_ZIP%" 2>nul',
    'goto done',
    ':fail',
    'echo Update failed. Please extract this zip into the app folder manually:',
    'echo   %HOSMKT_ZIP%',
    'echo App folder:',
    'echo   %HOSMKT_APP%',
    'pause',
    'rd /s /q "%HOSMKT_XDIR%" 2>nul',
    ':done',
    '(goto) 2>nul & del "%~f0"',
  ];
  // ASCII 검증 — 여기 걸리면 인코딩 사고 재발이므로 빌드 단계에서 즉시 실패시키는 게 낫다.
  const body = lines.join('\r\n') + '\r\n';
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) > 126) throw new Error('update.bat에 비ASCII 문자가 섞임 — 경로는 환경변수로만 전달할 것');
  }
  fs.writeFileSync(bat, body, 'ascii');
  if (log) log('업데이트 적용 — 앱을 재시작합니다.');
  spawn('cmd.exe', ['/c', 'start', '/min', '', bat], {
    detached: true, stdio: 'ignore', windowsVerbatimArguments: false,
    env: { ...process.env, HOSMKT_EXE: exeName, HOSMKT_APP: appDir, HOSMKT_ZIP: zipPath, HOSMKT_XDIR: extractDir },
  }).unref();
  setTimeout(() => app.quit(), 300);
}

// 전체 흐름. interactive=false면 "새 버전 없음/오류"를 다이얼로그 없이 로그로만.
// 반환: 'updated'(재시작 예약) | 'latest' | 'declined' | 'error'
async function checkForUpdate({ repo, win, log = () => {}, interactive = false }) {
  const { dialog } = require('electron');
  let info;
  try {
    info = await fetchLatest(repo);
  } catch (e) {
    log(`업데이트 확인 실패: ${e.message}`);
    if (interactive) dialog.showMessageBox(win, { type: 'warning', message: '업데이트 확인 실패', detail: String(e.message) });
    return 'error';
  }
  if (!info.hasUpdate) {
    log(`업데이트 확인: 최신 버전 사용 중 (v${info.current})`);
    if (interactive) dialog.showMessageBox(win, { type: 'info', message: '최신 버전입니다', detail: `현재 v${info.current}` });
    return 'latest';
  }
  if (!info.asset) {
    log(`업데이트 확인: v${info.latest} 발견 — 그러나 릴리스에 zip 파일이 없음`);
    return 'error';
  }
  const mb = info.asset.size ? ` (${Math.round(info.asset.size / 1048576)}MB)` : '';
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['지금 업데이트', '나중에'],
    defaultId: 0, cancelId: 1,
    message: `새 버전 v${info.latest} 업데이트가 있습니다`,
    detail: `현재 v${info.current} → v${info.latest}${mb}\n\n"지금 업데이트"를 누르면 내려받은 뒤 앱이 자동으로 재시작됩니다.${info.notes ? '\n\n변경 사항:\n' + info.notes : ''}`,
  });
  if (response !== 0) {
    log(`업데이트 보류 — v${info.latest}는 다음에 다시 물어봅니다.`);
    return 'declined';
  }
  const tmpZip = path.join(os.tmpdir(), `hosmkt-update-${info.latest}.zip`);
  log(`업데이트 다운로드 시작: v${info.latest}${mb}`);
  try {
    await download(info.asset.url, tmpZip, (pct) => log(`업데이트 다운로드 ${pct}%`));
  } catch (e) {
    log(`업데이트 다운로드 실패: ${e.message}`);
    dialog.showMessageBox(win, { type: 'warning', message: '다운로드 실패', detail: String(e.message) });
    return 'error';
  }
  // 크기 검증(전송 절단 방지)
  try {
    const st = fs.statSync(tmpZip);
    if (info.asset.size && st.size !== info.asset.size) {
      log(`업데이트 파일 크기 불일치(${st.size} != ${info.asset.size}) — 중단`);
      dialog.showMessageBox(win, { type: 'warning', message: '다운로드가 손상됨', detail: '파일 크기가 릴리스와 다릅니다. 다시 시도해 주세요.' });
      return 'error';
    }
  } catch (e) { return 'error'; }
  log('업데이트 다운로드 완료 — 적용 후 재시작합니다.');
  if (process.platform !== 'win32') {
    // 개발(맥/리눅스): 자동 교체 미지원 — 파일 위치만 안내.
    dialog.showMessageBox(win, { type: 'info', message: '다운로드 완료', detail: `수동으로 교체하세요:\n${tmpZip}` });
    return 'updated';
  }
  applyAndRestart(tmpZip, log);
  return 'updated';
}

module.exports = { checkForUpdate, fetchLatest, cmpVer };

// ---------- 셀프테스트 ----------
if (require.main === module) {
  const assert = require('assert');
  assert.strictEqual(cmpVer('1.8.9', '1.8.8'), 1);
  assert.strictEqual(cmpVer('1.8.10', '1.8.9'), 1); // 숫자 비교(문자열이면 실패하는 케이스)
  assert.strictEqual(cmpVer('v1.9.0', '1.8.9'), 1);
  assert.strictEqual(cmpVer('1.8.8', '1.8.8'), 0);
  assert.strictEqual(cmpVer('1.8.8', '1.9.0'), -1);
  assert.strictEqual(cmpVer('2.0', '1.9.9'), 1);
  console.log('updater.js 셀프테스트 통과');
}

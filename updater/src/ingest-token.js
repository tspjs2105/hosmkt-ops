'use strict';

// 2.0.0: 수집 전용 토큰 보관.
//
// 원칙 (인수인계 문서)
//  · "Electron에서는 OS 보안 저장소 사용. renderer/소스/GitHub/로그에 비밀값을 노출하지 않는다."
//  · 그래서 토큰은 config.json에 넣지 않는다(설정 파일은 UI로 흘러가고 백업에도 남는다).
//  · UI로는 토큰 원문을 절대 돌려주지 않는다. 등록 여부와 지문(앞 8자 해시)만 보여준다.
//  · Supabase service_role 같은 관리자 키는 이 앱에 넣지 않는다 — 설치별 범위 제한 토큰만.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = 'ingest-token.bin';

// electron require는 함수 안으로 미룬다(plain node 테스트에서도 이 파일이 로드되게).
function electron() {
  try { return require('electron'); } catch (e) { return null; }
}

function baseDir(overrideDir) {
  if (overrideDir) return overrideDir;
  const e = electron();
  if (e && e.app) return e.app.getPath('userData');
  return path.join(require('os').tmpdir(), 'hosmkt-ingest-token');
}

function tokenPath(dir) { return path.join(baseDir(dir), FILE); }

function safeStorage() {
  const e = electron();
  const ss = e && e.safeStorage;
  if (ss && typeof ss.isEncryptionAvailable === 'function' && ss.isEncryptionAvailable()) return ss;
  return null;
}

// 토큰 저장. OS 보안 저장소를 쓸 수 없으면 저장을 거부한다(평문으로 남기지 않는다).
function setToken(token, opts) {
  const dir = opts && opts.dir;
  const t = String(token || '').trim();
  if (!t) return { ok: false, reason: '빈 토큰' };
  const ss = safeStorage();
  if (!ss) {
    return { ok: false, reason: 'OS 보안 저장소를 쓸 수 없어 저장하지 않았습니다(평문 보관 금지). 로그인 세션이 있는 계정에서 다시 시도하세요.' };
  }
  fs.mkdirSync(baseDir(dir), { recursive: true });
  const enc = ss.encryptString(t);
  fs.writeFileSync(tokenPath(dir), enc, { mode: 0o600 });
  return { ok: true, fingerprint: fingerprint(t) };
}

// 토큰 읽기 — 메모리로만 돌려준다. 호출부(db-sink)는 Authorization 헤더에만 쓴다.
// 테스트/모의 서버용으로 LABL_INGEST_TOKEN 환경변수를 허용한다(운영에서는 쓰지 않는다).
function getToken(opts) {
  const dir = opts && opts.dir;
  if (process.env.LABL_INGEST_TOKEN) return process.env.LABL_INGEST_TOKEN;
  try {
    const buf = fs.readFileSync(tokenPath(dir));
    const ss = safeStorage();
    if (!ss) return null;
    return ss.decryptString(buf);
  } catch (e) {
    return null;
  }
}

function clearToken(opts) {
  const dir = opts && opts.dir;
  try { fs.unlinkSync(tokenPath(dir)); } catch (e) { /* 없으면 그만 */ }
  return { ok: true };
}

// 사람이 "어떤 토큰이 들어 있는지" 확인할 수 있게 하는 지문. 원문 복원 불가.
function fingerprint(token) {
  if (!token) return null;
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 8);
}

// UI에 보여줄 상태 — 토큰 원문은 절대 포함하지 않는다.
function status(opts) {
  const dir = opts && opts.dir;
  const t = getToken({ dir });
  return {
    present: !!t,
    fingerprint: fingerprint(t),
    encryptionAvailable: !!safeStorage(),
    fromEnv: !!process.env.LABL_INGEST_TOKEN,
  };
}

module.exports = { setToken, getToken, clearToken, status, fingerprint, tokenPath };

// ---------- 셀프테스트 ----------
if (require.main === module) {
  const assert = require('assert');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tok-'));

  // Electron 없는 환경: 보안 저장소가 없으므로 저장을 거부해야 한다(평문 금지)
  const r = setToken('secret-abc', { dir });
  assert.strictEqual(r.ok, false, '보안 저장소 없으면 저장 거부');
  assert.ok(!fs.existsSync(tokenPath(dir)), '거부 시 파일을 만들지 않음');

  // 지문: 원문이 드러나지 않고, 값이 다르면 지문도 다르다
  assert.strictEqual(fingerprint('secret-abc').length, 8);
  assert.notStrictEqual(fingerprint('a'), fingerprint('b'));
  assert.ok(!fingerprint('secret-abc').includes('secret'));

  // 상태에 토큰 원문이 들어가지 않는다
  process.env.LABL_INGEST_TOKEN = 'env-test-token';
  const st = status({ dir });
  assert.strictEqual(st.present, true);
  assert.strictEqual(st.fromEnv, true);
  assert.ok(!JSON.stringify(st).includes('env-test-token'), '상태 객체에 토큰 원문 없음');
  assert.strictEqual(getToken({ dir }), 'env-test-token', '테스트용 환경변수 경로');
  delete process.env.LABL_INGEST_TOKEN;
  assert.strictEqual(getToken({ dir }), null);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('ingest-token.js 셀프테스트 통과');
}

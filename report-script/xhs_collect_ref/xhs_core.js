'use strict';
/**
 * xhs_core.js — 샤오홍슈/도우인 수집 핵심 로직 (브라우저 종속 없음, Electron·Playwright 공용)
 *
 * 수동 수집 채팅에서 실측(2026-09-02~03, 요청 133건)으로 확정한 규칙을 코드로 옮긴 것.
 *   - 세션당 ~33건 한도 → /login 리다이렉트. 쿠키 초기화로 즉시 해제. 25건마다 새 세션.
 *   - 게시물 단위 문제(삭제·계정정지·비공개)는 세션과 무관 → 카나리로 구분.
 *   - 짧은 시간에 새 세션을 너무 많이 만들면 error_code=300011 상위 제재 → 세션 교체로 안 풀림.
 */

// ── 1. URL 정규화 ───────────────────────────────────────────────
const NOTE_ID_RE = /([0-9a-f]{24})/g;

/** 링크에서 노트ID(24hex, 경로의 마지막 것)와 xsec_token/xsec_source를 뽑아 explore 형식으로 정규화 */
function normalizeXhsUrl(link) {
  if (!link) return null;
  let u;
  try { u = new URL(link.trim()); } catch { return null; }
  const host = u.hostname;
  if (!/xiaohongshu\.com$|rednote\.com$/.test(host)) return null;       // xhslink.cn 단축링크는 별도(리다이렉트 따라가야 함)
  if (/^\/(404|login|website-login)/.test(u.pathname)) return { bad: 'error_page_link' }; // 시트에 에러 페이지 주소가 붙은 경우
  const ids = u.pathname.match(NOTE_ID_RE);
  if (!ids) return { bad: 'no_note_id' };                                 // user/profile/<uid> 만 있는 프로필 링크 등
  const noteId = ids[ids.length - 1];
  if (/^\/user\/profile\/[0-9a-f]{24}\/?$/.test(u.pathname)) return { bad: 'profile_link' };
  let token = u.searchParams.get('xsec_token');
  if (token) token = token.replace(/%3D/gi, '=');   // 시트에 %3D 로 인코딩돼 들어온 링크 복원 (실측: 데이뷰명동2 KOS6, 데이뷰강남 기자단28)
  const source = u.searchParams.get('xsec_source') || 'pc_search';
  // 토큰은 인코딩하지 않고 그대로(끝의 '=' 포함) — 실측에서 이 형식으로 열림
  const q = (token ? `xsec_token=${token}&` : '') + `xsec_source=${source}`;
  return { noteId, url: `https://www.xiaohongshu.com/explore/${noteId}?${q}`, hasToken: !!token };
}

/** 도우인: user/self?modal_id=X, /note/X, /video/X → https://www.douyin.com/video/X (게스트 접근 가능 형식) */
function normalizeDouyinUrl(link) {
  if (!link) return null;
  let u;
  try { u = new URL(link.trim().split(/\s/)[0]); } catch { return null; }
  if (/v\.douyin\.com$/.test(u.hostname)) return { short: true, url: u.origin + u.pathname }; // 단축링크: 리다이렉트 후 ID 검증
  if (!/douyin\.com$/.test(u.hostname)) return null;
  const m = u.searchParams.get('modal_id') || (u.pathname.match(/\/(?:video|note)\/(\d{15,20})/) || [])[1];
  if (!m) return { bad: 'no_post_id' };
  return { postId: m, url: `https://www.douyin.com/video/${m}` };
}

// ── 2. 결과 분류 (최종 URL + 페이지 상태로 판정) ────────────────
/**
 * @param finalUrl  페이지 로드 후 location.href
 * @param probe     페이지 안에서 XHS_EXTRACT_SCRIPT 실행 결과
 * @returns {kind: 'ok'|'deleted'|'token_error'|'login'|'risk'|'unknown', ...}
 */
function classifyXhs(finalUrl, probe) {
  const u = finalUrl || '';
  if (probe && probe.r === 'OK') return { kind: 'ok', like: n(probe.like), comment: n(probe.comment), collect: n(probe.collect), title: probe.title };
  // 삭제: explore?source=404 또는 /404?source=note&errorCode=-51000x
  if (/explore\?source=404/.test(u) || /\/404\?source=note/.test(u)) return { kind: 'deleted', reason: (u.match(/errorCode=(-?\d+)/) || [])[1] || '404' };
  // 300031 = xsec_token 없음/무효 (2026-09-04 00:14 실측 확정).
  //   /404?source=/404/sec_XXXX?redirectPath=…&error_code=300031&error_msg=Sorry, This Page Isn't Available Right Now.&verifyMsg=
  //   근거: 토큰 포함으로 정상 열리던 게시물(비앤빛 기업24, 3/4/1)에서 토큰만 제거하면 동일 300031 재현.
  //   삭제도 차단도 아니다 → 카나리 볼 필요 없고 세션 교체도 하지 말 것. 링크를 고쳐야 하는 문제.
  if (/\/404\?source=\/404\/sec_/.test(u) || /error_code=300031/.test(u)) return { kind: 'token_error', code: '300031' };
  if (/\/website-login\/error/.test(u)) {
    const code = (u.match(/error_code=(\d+)/) || [])[1] || '';
    return { kind: 'risk', code };                     // 300011 등. 게시물 단위인지 세션/IP 단위인지는 카나리로 결정
  }
  if (/\/login\b/.test(u)) return { kind: 'login' };   // 세션 한도 또는 게시물 로그인벽 — 카나리로 결정
  return { kind: 'unknown', url: u.slice(0, 120) };
}
function n(v) { if (v === '' || v == null) return 0; const x = parseInt(String(v).replace(/[^\d]/g, ''), 10); return isNaN(x) ? 0 : x; }

/** 페이지 컨텍스트에서 실행할 스크립트(문자열). __INITIAL_STATE__ 에서 수치 추출. */
const XHS_EXTRACT_SCRIPT = `(()=>{
  const s=window.__INITIAL_STATE__; const nd=s&&s.note&&s.note.noteDetailMap;
  const ms=location.pathname.match(/[0-9a-f]{24}/g); const id=ms&&ms[ms.length-1];
  if(!nd) return {r:'NO_STATE', url:location.href};
  const e=id&&nd[id]; if(!e||!e.note) return {r:'NO_NOTE', url:location.href, keys:Object.keys(nd)};
  const note=e.note, i=note.interactInfo||{};
  return {r:'OK', id, title:(note.title||'').slice(0,40), user:(note.user||{}).nickname,
          like:i.likedCount, collect:i.collectedCount, comment:i.commentCount};
})()`;

/** 도우인 페이지 추출 스크립트. 라벨(赞/抢首评/收藏)만 있으면 0. */
const DOUYIN_EXTRACT_SCRIPT = `(()=>{
  const q=s=>{const e=document.querySelector('[data-e2e="'+s+'"]'); return e?e.innerText.trim():null};
  const num=v=>v==null?null:(/^\\d/.test(v)?parseInt(v.replace(/[^\\d]/g,''),10):0);
  const like=q('video-player-digg'), cmt=q('feed-comment-icon'), col=q('video-player-collect');
  if(like===null&&col===null) return {r:'NO_ELEM', url:location.href};
  return {r:'OK', url:location.href, like:num(like), comment:num(cmt), collect:num(col), pub:q('detail-video-publish-time')};
})()`;

/** 도우인: 최종 URL에 요청한 postId가 없으면 남의 영상(jingxuan 리다이렉트) → 수치 읽지 말 것 */
function classifyDouyin(finalUrl, probe, postId) {
  if (!finalUrl || (postId && !finalUrl.includes(postId))) return { kind: 'redirected', url: finalUrl };
  if (probe && probe.r === 'OK') return { kind: 'ok', like: probe.like, comment: probe.comment, collect: probe.collect };
  return { kind: 'unknown', url: finalUrl };
}

// ── 3. 세션/카나리 정책 ─────────────────────────────────────────
const POLICY = {
  ROTATE_EVERY: 25,          // 세션당 요청 수(워밍업·카나리 포함). 실측 한도 33.
  MAX_SESSIONS_PER_HOUR: 6,  // 세션 남발 → 300011 방지. 25건 주기면 시간당 3~4회면 충분.
  DELAY_MS: [3000, 6000],    // 게시물 간 간격(변수 아님이 확인됐지만 사람 속도 유지)
  CANARY_MIN_OK: 1,          // 카나리 1개라도 열리면 세션 정상
  WARMUP_GRACE: 2,           // 새 세션 첫 N건은 워밍업 튕김 가능 → 판정 전 1회 재시도 (실측 00:22 /login·website-login/error, 00:38 300011 이 재시도로 전부 정상화)
};

/**
 * 카나리: 게스트로 항상 열리는 게시물. 기업계정(병원 공식) 게시물 위주.
 * 404 가 나오는 카나리는 자동 제외. 전부 막혀야 "세션 차단".
 * (2026-09-03 게스트로 열림 확인. 토큰은 시트에 있는 값.)
 */
const CANARY_URLS = [
  'https://www.xiaohongshu.com/explore/6a912fc90000000010035c73?xsec_token=AB3l52CnNsnDYQ_5_3vvoM4WvQad7F_Tw-FwAD3dUn7UQ=&xsec_source=pc_search', // 온리프 기업
  'https://www.xiaohongshu.com/explore/6a70985e0000000002003c00?xsec_token=AB9x-2ups7jg1g33C805a2ZRAZ9qAJJemgQ_9YDUpppMs=&xsec_source=pc_search', // 벨리셀 기업
  'https://www.xiaohongshu.com/explore/6a7305cc0000000008009c00?xsec_token=AB8scOQk3EyXQdYQ6PXpMH6CpvDQX5QCBUDfyZAHTPB3I=&xsec_source=pc_search', // 벨리셀 기업
  'https://www.xiaohongshu.com/explore/6a745f93000000000c003000?xsec_token=ABJbDp58bLLyxXRPQ2_3lE2tR7ZPG2clw1ycXhe1tYIQU=&xsec_source=pc_search', // 벨리셀 기업
];

/**
 * 판정 트리. 호출자는 openAndProbe(url) => {finalUrl, probe} 를 제공.
 * 반환 action: 'write_ok' | 'write_deleted' | 'write_link_error' | 'write_login_required' | 'rotate' | 'stop_risk' | 'skip_unknown'
 */
async function decideXhs(target, openAndProbe, session) {
  let res = await openAndProbe(target.url); session.reqs++;
  let c = classifyXhs(res.finalUrl, res.probe);

  // 워밍업 튕김: 새 세션 첫 1~2건은 /login·website-login/error·300011 이 떠도 실제 차단이 아닌 경우가 있다.
  // 판정하기 전에 같은 게시물을 1회만 다시 열어본다. (실측 2026-09-04 00:22 / 00:38)
  if (session.reqs <= POLICY.WARMUP_GRACE && (c.kind === 'login' || c.kind === 'risk')) {
    res = await openAndProbe(target.url); session.reqs++;
    c = classifyXhs(res.finalUrl, res.probe);
  }

  if (c.kind === 'ok') return { action: 'write_ok', ...c };
  if (c.kind === 'deleted') return { action: 'write_deleted', ...c };
  if (c.kind === 'token_error') return { action: 'write_link_error', reason: 'xsec_token 없음/무효 (오류 300031)' }; // 카나리·교체 불필요
  if (c.kind === 'unknown') return { action: 'skip_unknown', ...c };

  // login / risk → 같은 세션에서 카나리로 세션 상태 확인 (교체 전에!)
  const canary = await checkCanary(openAndProbe, session);
  if (c.kind === 'login') {
    if (canary.ok) return { action: 'write_login_required' };          // 게시물 로그인벽 (비공개·제한)
    return { action: 'rotate', reason: 'session_limit' };               // 세션 한도 → 쿠키 초기화 후 재시도
  }
  // risk (website-login/error, 300011 등)
  if (canary.ok) return { action: 'write_deleted', reason: 'account_exception_' + c.code }; // 계정정지로 사라진 게시물
  return { action: 'stop_risk', code: c.code };                          // 카나리도 막힘 → 상위 제재. 교체 금지, 종료
}

async function checkCanary(openAndProbe, session) {
  let ok = 0, tried = 0;
  for (const url of session.canaries) {
    const r = await openAndProbe(url); session.reqs++; tried++;
    const c = classifyXhs(r.finalUrl, r.probe);
    if (c.kind === 'ok') { ok++; if (ok >= POLICY.CANARY_MIN_OK) break; }
    if (c.kind === 'deleted') session.canaries = session.canaries.filter(x => x !== url); // 죽은 카나리 제외
  }
  return { ok: ok >= POLICY.CANARY_MIN_OK, tried };
}

module.exports = { normalizeXhsUrl, normalizeDouyinUrl, classifyXhs, classifyDouyin, XHS_EXTRACT_SCRIPT, DOUYIN_EXTRACT_SCRIPT, POLICY, CANARY_URLS, decideXhs, checkCanary };

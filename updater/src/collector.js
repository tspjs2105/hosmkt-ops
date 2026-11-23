'use strict';

// 숨김 BrowserWindow로 샤오홍슈 게시물 라이브 수치 수집 + dead 판정.
// electron은 창 생성 함수 안에서만 lazy-require → 순수 함수 셀프테스트를 plain node로 실행 가능.

const PARTITION = 'persist:xhs';
const DOUYIN_PARTITION = 'persist:douyin';
const POLL_INTERVAL_MS = 400;
const POLL_MAX = 12;
const BETWEEN_POSTS_MS = 1500;

const DOUYIN_POLL_INTERVAL_MS = 500;
const DOUYIN_POLL_MAX = 16;

const DOUYIN_HOSTS = ['douyin.com', 'v.douyin.com'];
const XHS_HOSTS = ['xiaohongshu.com', 'xhslink.com', 'xhslink.cn', 'rednote.com']; // 1.9.6: .cn 단축 도메인 추가

// 페이지에서 interactInfo + 작성자(user) 추출하는 스크립트 (브리프의 검증된 스크립트).
// interactInfo를 찾은 동일 note 객체의 .user에서 author를 뽑는다. user 없으면 author:null.
// 2.0.5: 요청한 게시물 ID(경로 끝)와 같은 note만 읽는다. 종전에는 noteDetailMap에 그 ID가 없으면
//   "아무 note나" 첫 항목을 읽었다 — 튕김/피드 페이지에서 남의 게시물 수치가 기입될 수 있는 구멍(도우인 1.9.5와 같은 부류).
//   ID가 다르면 noinfo(otherNotes=맵에 있던 다른 note 수)로 돌려 상위가 튕김/삭제 판정을 하게 한다.
const EXTRACT_SCRIPT = `(function(){try{var want='__WANT__';if(want==='__WANT__')want='';var id=location.pathname.split('/').filter(Boolean).pop();var st=window.__INITIAL_STATE__,nd=st&&st.note&&st.note.noteDetailMap;var key=want||id;var note=null,others=0,pageNote=null;if(nd){if(nd[key]&&nd[key].note){note=nd[key].note;}else{for(var k in nd){var n=nd[k]&&nd[k].note;if(!n)continue;if(String(n.noteId||'')===key){note=n;break;}others++;}}if(!note&&want&&id&&id!==want&&nd[id]&&nd[id].note&&nd[id].note.interactInfo){pageNote=nd[id].note;}}if(pageNote)return {status:'mismatch',pageId:String(pageNote.noteId||id),host:location.hostname,path:location.pathname+location.search};var info=note&&note.interactInfo,usr=note&&note.user;if(!info)return {status:'noinfo',host:location.hostname,path:location.pathname+location.search,otherNotes:others};return {status:'ok',likeRaw:(info.likedCount==null?null:String(info.likedCount)),saveRaw:(info.collectedCount==null?null:String(info.collectedCount)),cmtRaw:(info.commentCount==null?null:String(info.commentCount)),author:usr?{userId:usr.userId,nickname:usr.nickname,xsecToken:usr.xsecToken}:null};}catch(e){return {status:'err',msg:String(e&&e.message)};}})()`;

// 2.0.8: 요청한 노트ID를 스크립트에 박아 넣는다. 종전(2.0.5)은 "경로 끝 ID"와 맞추기만 해서, 샤오홍슈가
//   요청한 글 대신 다른 글로 이동시키면(위험제어 구간 실측 10/28·10/30 닥터스 동대문: 29000·7175·9122 같은
//   남의 수치가 6행에 기입) 경로도 맵도 그 다른 글이라 'ok'로 통과했다. 이제 페이지 노트 ≠ 요청 노트면
//   mismatch(pageId)로 돌려 상위가 수치를 쓰지 않게 한다.
function extractScriptFor(noteId) {
  return EXTRACT_SCRIPT.replace('__WANT__', String(noteId || '').replace(/[^0-9a-fA-F]/g, ''));
}

// 샤오홍슈 프로필 페이지 — 小红书号(redId)/팔로워 추출.
// userPageData / interactions가 Vue ref일 수 있어 _rawValue||value||자기자신 언랩 필수.
const XHS_PROFILE_SCRIPT = `(function(){try{var u=window.__INITIAL_STATE__&&window.__INITIAL_STATE__.user;var pd=u&&u.userPageData;pd=pd&&(pd._rawValue||pd.value||pd);if(!pd||!pd.basicInfo)return {status:'pending'};var it=pd.interactions||[];it=it._rawValue||it.value||it;var fans=null;for(var i=0;i<it.length;i++){if(it[i]&&it[i].type==='fans'){fans=it[i].count;break;}}return {status:'ok',redId:String(pd.basicInfo.redId||''),fans:fans==null?null:String(fans)};}catch(e){return {status:'err',msg:String(e&&e.message)};}})()`;

// 도우인 게시물 페이지 — 작성자 닉네임/팔로워/프로필링크(DOM).
// user-info 텍스트 "米娅粉丝1175获赞2.6万关注" → nick=米娅, fans=1175. href는 프로토콜 상대(//) → https: 접두 필요.
const DOUYIN_AUTHOR_SCRIPT = `(function(){try{var ui=document.querySelector('[data-e2e="user-info"]');var a=ui?ui.querySelector('a[href*="/user/"]'):null;if(!a)a=document.querySelector('a[href*="/user/MS4"]');var txt=ui?(ui.textContent||''):'';var m=txt.match(/^(.*?)粉丝([0-9.,\\u4e07\\u4ebf\\uB9CC\\uC5B5wWkKmM]+)/);return {nick:m?m[1].trim():null,fans:m?m[2]:null,href:a?a.getAttribute('href'):null};}catch(e){return null;}})()`;

// 도우인 프로필 페이지 — 抖音号/팔로워 추출.
const DOUYIN_PROFILE_SCRIPT = `(function(){try{var t=document.body?document.body.innerText:'';var m=t.match(/\\u6296\\u97f3\\u53f7[:\\uff1a]?\\s*([A-Za-z0-9_.\\-]+)/);var f=document.querySelector('[data-e2e="user-fans-count"]');return {status:m?'ok':'pending',douyinId:m?m[1]:null,fans:f?(f.textContent||'').replace(/\\u7c89\\u4e1d/,'').trim():null};}catch(e){return {status:'err'};}})()`;

// 도우인 수치 파싱: "1.2万"→12000, "3457"→3457, "1,234"→1234, 비숫자 라벨→0.
// 팔로워/좋아요 등 카운트 문자열 → 정수.
// 사이트 UI 언어(계정 로케일)에 따라 단위 문자가 달라짐:
//  중국어 万/亿/千, 한국어 만/억/천, 영어 K/M/B, w/W(만) 모두 처리.
function parseCount(raw) {
  if (raw == null) return 0;
  const s = String(raw).trim().replace(/,/g, '');
  const m = s.match(/^([\d.]+)\s*([万亿千만억천kKmMbBwW]?)/);
  if (!m || m[1] === '' || m[1] === '.') return 0;
  const n = parseFloat(m[1]);
  if (!isFinite(n)) return 0;
  const unit = m[2];
  if (unit === '千' || unit === '천' || unit === 'k' || unit === 'K') return Math.round(n * 1000);
  if (unit === '万' || unit === '만' || unit === 'w' || unit === 'W') return Math.round(n * 10000);
  if (unit === 'm' || unit === 'M') return Math.round(n * 1000000);
  if (unit === '亿' || unit === '억') return Math.round(n * 100000000);
  if (unit === 'b' || unit === 'B') return Math.round(n * 1000000000);
  return Math.round(n);
}

// 2.0.0: 수치 원문 → 정수 또는 null.
// parseCount와 다른 점은 '값이 없음'을 0으로 뭉개지 않는다는 것뿐이다.
// null·undefined·빈 문자열 → null(미수집). 그 외에는 parseCount와 동일(만/억/k 환산).
function parseCountOrNull(raw) {
  if (raw === null || raw === undefined) return null;
  if (String(raw).trim() === '') return null;
  return parseCount(raw);
}

// 2.0.5: 샤오홍슈 게시물 수치 — 게시물(interactInfo)이 정상 로드된 상태에서의 빈 값은 '미수집'이 아니라 0이다.
// 실측: 샤오홍슈는 좋아요·저장·댓글이 0이면 값을 빈 문자열로 내려준다. 1.9.x(parseCount)는 0으로 적었고,
// 2.0.0이 DB 규칙(null≠0)을 따르며 빈 값을 null로 바꾸자 0이 전부 '빈칸 유지'가 됐다(2.0.x 갱신 304건 중 0 기입 0건,
// 1.9.x는 37건 중 5건). 이 함수는 interactInfo가 있는 ok 응답에만 쓴다 — 게시물이 안 열린 경우는 status가 ok가 아니다.
function parseCountEmptyZero(raw) {
  const v = parseCountOrNull(raw);
  return v === null ? 0 : v;
}

// 도우인 페이지에서 좋아요/저장/댓글 raw textContent 추출.
// digg 셀렉터 자체가 없으면 present:false → 아직 로딩 중 or noinfo 판정용.
const DOUYIN_EXTRACT_SCRIPT = `(function(){try{function t(sel){var el=document.querySelector(sel);return el?el.textContent:null;}var digg=t('[data-e2e="video-player-digg"]');return {present:digg!==null,like:digg,save:t('[data-e2e="video-player-collect"]'),cmt:t('[data-e2e="feed-comment-icon"]')};}catch(e){return {present:false,err:String(e&&e.message)};}})()`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------- 차단(위험제어) 회피: 사람스러운 랜덤 페이싱 ----------
// 고정 간격은 봇 신호. 게시물 사이 지연을 넓게 흔들고, 주기적으로 긴 휴식을 넣는다.
// 1.9.9: 페이싱을 UI에서 4단계(빠름/보통/느림/매우느림) 선택 — config.pacingProfile.
//  · 값은 경험적 튜닝 노브. 여전히 차단되면 한 단계 더 느리게 고른다.
//  · 페이싱은 게시물 간 지연 + 긴 휴식만 제어한다. 신원 rotation(runner)은 별개로 둔다 —
//    과도한 rotation은 오히려 새 세션 압력을 키워 역효과(실측, 2026-07-18)이므로 페이싱으로만 조절.
//  · '빠름'은 종전 기본값(1.5~3.5s / 25개마다 10~18s)을 그대로 보존.
const PACING_PROFILES = {
  fast:     { label: '빠름',     humanMin: 1500, humanMax: 3500,  breakEvery: 25, breakMin: 10000, breakMax: 18000 },
  normal:   { label: '보통',     humanMin: 3000, humanMax: 6000,  breakEvery: 20, breakMin: 20000, breakMax: 40000 },
  slow:     { label: '느림',     humanMin: 5000, humanMax: 10000, breakEvery: 15, breakMin: 40000, breakMax: 70000 },
  veryslow: { label: '매우 느림', humanMin: 8000, humanMax: 15000, breakEvery: 12, breakMin: 60000, breakMax: 120000 },
};
const DEFAULT_PACING = 'normal';
// 빠름→매우 느림 순서. 적응형 다운시프트(차단 클러스터 발생 시 한 단계 느리게)에 사용.
const PACING_ORDER = ['fast', 'normal', 'slow', 'veryslow'];
// 현재 페이싱(가변). setPacing으로 교체 — humanSleep/longBreak/LONG_BREAK_EVERY가 이 객체를 읽는다.
const PACE = { ...PACING_PROFILES[DEFAULT_PACING], profile: DEFAULT_PACING };
// 실행 시작 시 runner가 config.pacingProfile로 호출. 알 수 없는 값이면 기본(normal)으로 폴백.
function setPacing(name) {
  const key = Object.prototype.hasOwnProperty.call(PACING_PROFILES, name) ? name : DEFAULT_PACING;
  Object.assign(PACE, PACING_PROFILES[key], { profile: key });
  return key;
}
// 적응형 다운시프트: 현재 프로필을 한 단계 느리게 내린다(veryslow에서 멈춤). 새 프로필 key 반환.
// 차단 클러스터가 터질 때마다 runner가 호출 — 고정 속도로 갈아 조기 종료되는 대신 남은 구간을
// 점점 부드럽게 해 완주 확률을 높인다. 사용자가 고른 tier보다 빨라지는 일은 없다(느려지기만).
function downshiftPacing() {
  const i = PACING_ORDER.indexOf(PACE.profile);
  if (i < 0 || i >= PACING_ORDER.length - 1) return PACE.profile; // 알 수 없음/이미 최저 속도
  return setPacing(PACING_ORDER[i + 1]);
}
const XHS_RECYCLE_EVERY = 15; // 게스트 xhs N게시물마다 수집창 재생성(렌더러 힙 누수 상한)
// (참고) 게스트 신원 교체 주기는 runner.js XHS_ROTATE_EVERY(1.9.12: 25건, 세션당 ~33건 한도 대응)가 단일 기준.
const DOUYIN_RECYCLE_EVERY = 8; // 도우인 영상 페이지는 더 무거워 더 자주 재생성

function rand(min, max) {
  return Math.floor(min + Math.random() * (max - min));
}
function humanSleep() {
  return sleep(rand(PACE.humanMin, PACE.humanMax));
}
function longBreak() {
  return sleep(rand(PACE.breakMin, PACE.breakMax));
}

// 렌더러 스크립트 실행. 반드시 이 헬퍼를 쓴다 — 생 executeJavaScript는 렌더러가 먹통이거나
// 사용자가 창을 닫으면 Promise가 resolve/reject 둘 다 안 되어 실행 전체가 영구 정지한다
// (실측: 도우인 프리플라이트에서 창 닫자 무한 대기). 파괴된 창은 즉시 null, 타임아웃도 null.
const EXEC_TIMEOUT_MS = 5000;
async function execJs(win, script, timeoutMs = EXEC_TIMEOUT_MS) {
  if (!win || win.isDestroyed()) return null;
  try {
    const TIMED_OUT = Symbol('timeout');
    const r = await Promise.race([
      win.webContents.executeJavaScript(script, true),
      sleep(timeoutMs).then(() => TIMED_OUT),
    ]);
    return r === TIMED_OUT ? null : r;
  } catch (e) {
    return null; // 창 파괴·스크립트 오류는 판정 불가로 취급
  }
}

// 샤오홍슈 워밍업: 게시물 직행 대신 홈(/explore)을 먼저 열고 잠깐 머무른다.
// 사람이 피드를 보다 게시물로 들어가는 흐름을 흉내내 위험제어를 낮춘다.
async function warmupXhs(win) {
  await loadWithTimeout(win, 'https://www.xiaohongshu.com/explore');
  await sleep(rand(3000, 6000));
  try {
    // 스크롤은 위험제어용 부수효과일 뿐 — 실패해도 워밍업 계속.
    await execJs(win, 'window.scrollTo(0, 400 + Math.random()*800)', 3000);
  } catch (e) {
    /* 스크롤 실패는 무시 */
  }
  await sleep(rand(1500, 3500));
  // 2.0.2: 피드에 뜬 노트 링크(토큰 포함)를 카나리 풀에 수확 — 추가 요청 없음(이미 열린 페이지에서 DOM만 읽음).
  try { await harvestCanaries(win); } catch (_) { /* 수확 실패는 무시 */ }
}

// 도우인 봇 퍼즐/캡차 벽 감지: DOM에 captcha 요소(id/class에 'captcha' 또는 captcha iframe)가
// 있으면 true. 감지만 한다 — 자동 풀이/우회 없음. 해결은 사용자가 직접.
// 도우인은 퍼즐이 없어도 빈 captcha 컨테이너를 DOM에 상시 심어둔다(SDK 사전 로드) →
// 존재 여부가 아니라 "화면에 보이는지"(크기 + display/visibility/opacity)로 판정해야 오탐이 없다.
const DOUYIN_PUZZLE_SCRIPT =
  `(function(){try{var els=document.querySelectorAll('[id*="captcha" i],[class*="captcha" i],iframe[src*="captcha"]');for(var i=0;i<els.length;i++){var el=els[i],r=el.getBoundingClientRect();if(r.width>10&&r.height>10){var s=getComputedStyle(el);if(s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0')return true;}}return false;}catch(e){return false;}})()`;

async function douyinPuzzlePresent(win) {
  return !!(await execJs(win, DOUYIN_PUZZLE_SCRIPT, 3000));
}

// 게스트 신원 교체용 새 인메모리 파티션 이름. persist: 접두 없음 → 창 파괴 시 세션 폐기
// (디스크 증가 0, 매번 완전 새 게스트). clearStorageData는 직후 워밍업을 멈추게 해 쓰지 않는다.
let xhsPartitionSeq = 0;
function nextXhsPartition() {
  xhsPartitionSeq += 1;
  return `xhs-guest-${xhsPartitionSeq}`;
}
// 1.9.13: 도우인 수집창도 게스트 인메모리 파티션. persist:douyin(관리 사이트·로그인용)에 남은
// 캡차/상태가 수집을 통째로 막던 문제(프리플라이트 퍼즐 → 전 행 '방문 생략') 회피 — 실측: 새 세션
// 게스트로 /video/<id> 11/11 정상.
let douyinPartitionSeq = 0;
function nextDouyinPartition() {
  douyinPartitionSeq += 1;
  return `douyin-guest-${douyinPartitionSeq}`;
}

// 카나리: 살아있음이 확인된 링크들. 연속 튕김이 위험제어(throttle)인지 죽은 링크
// 클러스터인지 구분한다. 카나리가 열리면 IP는 정상 → 튕김은 죽은 링크(중단 불필요).
// 하나가 삭제될 수 있으니 여러 개 두고 하나라도 성공하면 정상으로 본다.
// 1.9.13: 종전 카나리 2개는 게스트로 안 열리는 상태였음(실측: "카나리도 막힘" 직후 다음 게시물 정상
// 수집이 하루 20건+). 병원 공식(기업계정) 게시물처럼 오래 남는 글로 교체. 9/3 게스트 열림 확인분.
const CANARY_URLS = [
  'https://www.xiaohongshu.com/explore/6a912fc90000000010035c73?xsec_token=AB3l52CnNsnDYQ_5_3vvoM4WvQad7F_Tw-FwAD3dUn7UQ=&xsec_source=pc_search',
  'https://www.xiaohongshu.com/explore/6a70985e0000000002003c00?xsec_token=AB9x-2ups7jg1g33C805a2ZRAZ9qAJJemgQ_9YDUpppMs=&xsec_source=pc_search',
  // 1.9.15: 벨리셀 기업 2건 추가(9/4 야간 수동수집에서 게스트 열림 확인, 토큰은 시트 값)
  'https://www.xiaohongshu.com/explore/6a7305cc0000000008009c00?xsec_token=AB8scOQk3EyXQdYQ6PXpMH6CpvDQX5QCBUDfyZAHTPB3I=&xsec_source=pc_search',
  'https://www.xiaohongshu.com/explore/6a745f93000000000c003000?xsec_token=ABJbDp58bLLyxXRPQ2_3lE2tR7ZPG2clw1ycXhe1tYIQU=&xsec_source=pc_search',
];
// 실행 중 삭제(/404)로 판명된 정적 카나리는 자동 제외(경고 로그). 프로세스 수명 동안 유지.
const canaryDead = new Set();

// 2.0.2: 동적 카나리 풀 — 하드코딩 URL의 xsec_token은 열흘 남짓이면 만료돼 "전부 삭제"로 오판되던 문제
// (1.9.13·1.9.15·9/15 세 번째 재발). 이제 카나리는 실행 중에 스스로 채운다:
//   1) 워밍업 때 /explore 피드에서 토큰 붙은 노트 링크를 수확(harvestCanaries)
//   2) 방금 정상 수집된 게시물을 시딩(canarySeed) — 가장 신뢰할 수 있는 "지금 열리는 링크"
// 정적 CANARY_URLS는 풀이 비었을 때의 폴백. 토큰 만료(token)는 '삭제'가 아니라 '후보 소진'으로 센다.
const CANARY_POOL_MAX = 12;
const CANARY_CHECK_MAX_REQ = 3; // 한 번의 판정에 쓰는 요청 상한(카나리 열기도 세션 한도에 계수됨)
const canaryPool = []; // [{ url, id, from:'seed'|'feed' }] 최신 우선
const canaryStats = { seeded: 0, harvested: 0, expired: 0, dead: 0 };

function canarySeed(url, from = 'seed') {
  try {
    const u = normalizeXhsUrl(url);
    if (!/xsec_token=/.test(u)) return false; // 토큰 없는 링크는 카나리로 못 씀(300031)
    const id = xhsNoteId(u);
    if (!id) return false;
    const i = canaryPool.findIndex((c) => c.id === id);
    if (i !== -1) canaryPool.splice(i, 1);
    canaryPool.unshift({ url: u, id, from });
    if (canaryPool.length > CANARY_POOL_MAX) canaryPool.length = CANARY_POOL_MAX;
    if (from === 'seed') canaryStats.seeded += 1; else canaryStats.harvested += 1;
    return true;
  } catch (_) { return false; }
}
function canaryDrop(id) {
  const i = canaryPool.findIndex((c) => c.id === id);
  if (i !== -1) canaryPool.splice(i, 1);
}

// 현재 페이지(/explore 피드)에서 토큰 붙은 노트 링크를 긁는다. 페이지 로드는 호출자가 이미 했다고 가정.
const HARVEST_SCRIPT = `(function(){try{var out=[],seen={};var as=document.querySelectorAll('a[href*="/explore/"]');for(var i=0;i<as.length;i++){var h=as[i].href||'';if(h.indexOf('xsec_token=')===-1)continue;var m=h.match(/\\/explore\\/([0-9a-f]{24})/);if(!m||seen[m[1]])continue;seen[m[1]]=1;out.push(h);if(out.length>=8)break;}return out;}catch(e){return [];}})()`;
async function harvestCanaries(win) {
  const hrefs = await execJs(win, HARVEST_SCRIPT, 4000);
  let n = 0;
  for (const h of (Array.isArray(hrefs) ? hrefs : [])) if (canarySeed(h, 'feed')) n += 1;
  return n;
}

// 판정에 쓸 후보 목록: 동적 풀(최신 우선) → 정적 폴백(죽지 않은 것). 반환 [{url,id,static}]
function canaryCandidates() {
  const out = canaryPool.map((c) => ({ url: c.url, id: c.id, static: false }));
  for (const u of CANARY_URLS) if (!canaryDead.has(u)) out.push({ url: u, id: xhsNoteId(u), static: true });
  return out;
}

// 1.9.13/2.0.2: 카나리 판정 — 같은 세션에서(교체 없이) 살아있는 기준 게시물을 연다.
//  반환 { status:'ok'|'exception'|'login'|'none'|'unknown', requests, code, expired, dead, candidates }
//   ok        : 하나라도 정상 → 세션 정상(튕김은 그 게시물만의 문제)
//   exception : 카나리마저 website-login/error(300011 등) → 상위 위험제어(세션 교체로 안 풀림)
//   login     : 카나리가 /login → 세션 한도(쿠키 리셋으로 해제)
//   none      : 시도할 후보가 없음(풀 비었고 정적도 소진) → 판정 불가. 워밍업 재수확 필요
//   unknown   : 타임아웃 등
async function canaryCheck(win) {
  let requests = 0, sawLogin = 0, sawUnknown = 0, expired = 0, dead = 0, code = '';
  const cands = canaryCandidates();
  if (!cands.length) return { status: 'none', requests, code, expired, dead, candidates: 0 };
  for (const c of cands) {
    if (requests >= CANARY_CHECK_MAX_REQ) break;
    requests += 1;
    let r = null;
    try { r = await collectPost(win, c.url); } catch (e) { r = { kind: 'unknown' }; }
    if (!r) { sawUnknown += 1; continue; }
    if (r.kind === 'ok') return { status: 'ok', requests, code: '', expired, dead, candidates: cands.length };
    if (r.kind === 'exception') return { status: 'exception', requests, code: r.code || '', expired, dead, candidates: cands.length };
    if (r.kind === 'token') { expired += 1; canaryStats.expired += 1; if (c.static) canaryDead.add(c.url); else canaryDrop(c.id); continue; }
    if (r.kind === 'dead') {
      if (r.explicit === false) { sawUnknown += 1; continue; } // 홈 튕김은 세션 신호 — 후보를 버리지 않는다
      dead += 1; canaryStats.dead += 1; if (c.static) canaryDead.add(c.url); else canaryDrop(c.id); continue;
    }
    if (r.kind === 'login') { sawLogin += 1; continue; }
    sawUnknown += 1;
  }
  const left = canaryCandidates().length;
  if (sawLogin > 0) return { status: 'login', requests, code, expired, dead, candidates: left };
  if (left === 0) return { status: 'none', requests, code, expired, dead, candidates: 0 };
  return { status: 'unknown', requests, code, expired, dead, candidates: left };
}
function canaryAliveCount() { return canaryCandidates().length; }
function canaryInfo() { return { pool: canaryPool.length, static: CANARY_URLS.filter((u) => !canaryDead.has(u)).length, ...canaryStats }; }

// 하위 호환: 하나라도 열리면 true.
async function canaryAlive(win) {
  return (await canaryCheck(win)).status === 'ok';
}

function isDouyin(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return DOUYIN_HOSTS.some((h) => host === h || host.endsWith('.' + h));
  } catch (e) {
    return /douyin\.com/i.test(url);
  }
}

function isXhs(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return XHS_HOSTS.some((h) => host === h || host.endsWith('.' + h));
  } catch (e) {
    return /xiaohongshu\.com|xhslink\.(com|cn)/i.test(url);
  }
}

// xhs '게시물' 링크 여부(/explore/<id>, /discovery/item/<id>, xhslink 단축).
// /user/profile/ 같은 프로필 링크는 게시물이 아님 → 삭제 판정 대상에서 제외(오삭제 방지).
function isXhsPost(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '');
    if (/^(.+\.)?xhslink\.(com|cn)$/.test(host)) return true;
    if (/\/(explore|discovery\/item)\/[A-Za-z0-9]+/.test(u.pathname)) return true;
    // 1.9.13: /user/profile/<uid>/<noteId> 형식도 게시물(noteId = 마지막 24자리 hex, 실측 게스트 열림)
    return /\/user\/profile\/[A-Za-z0-9]+\/[0-9a-f]{24}/.test(u.pathname);
  } catch (e) {
    return false;
  }
}

// URL을 수집 대상 종류로 분류 → 'xhs' | 'douyin' | 'other'.
function classifyUrl(url) {
  if (isDouyin(url)) return 'douyin';
  if (isXhs(url)) return 'xhs';
  return 'other';
}

// 도우인 URL 정규화: 시트 링크가 /user/self?...modal_id=<영상ID> 형식이면
// (self = 로그인 계정 자신 → 게스트 접근 불가) modal_id를 뽑아 표준 /video/<id>로 변환.
// 표준 영상 URL(/video/<id> 또는 v.douyin.com 단축)은 그대로 둔다.
function normalizeDouyinUrl(url) {
  try {
    // 2.0.8: 공유 문구가 붙은 셀("https://v.douyin.com/xxx/ :3pm E@h.Bg foD:/ 08/10")은 첫 토큰만 주소다.
    //   그대로 열면 끝 조각 '10'이 ID로 찍히고 피드로 풀려 남의 수치가 기입됐다(10/30 데이뷰 명동 2 기자단 183행 194000).
    url = String(url || '').trim().split(/\s/)[0];
    const u = new URL(url);
    const modalId = u.searchParams.get('modal_id');
    if (modalId && /^\d+$/.test(modalId)) {
      return `https://www.douyin.com/video/${modalId}`;
    }
    return url;
  } catch (e) {
    return url;
  }
}

// 1.9.5: 도우인 게시물 ID 추출 — /note/<id>·/video/<id>·modal_id.
// v.douyin.com 단축 링크는 최종 ID를 알 수 없으므로 null(리다이렉트 검증 생략).
function douyinPostId(url) {
  try {
    const u = new URL(url);
    // 1.9.16: 도우인 게시물 ID는 19자리 내외 — '30' 같은 값은 ID가 아니다(실측: 확인불가로 헛방문 2회)
    const m = u.pathname.match(/\/(?:note|video)\/(\d{15,20})(?:\/|$)/);
    if (m) return m[1];
    const mid = u.searchParams.get('modal_id');
    if (mid && /^\d{15,20}$/.test(mid)) return mid;
  } catch (e) { /* 무시 */ }
  return null;
}

// 2.0.8: 단축 링크가 풀린 URL 판정. {id} = 게시물 페이지(/video|/note/<id>, modal_id 포함) / {foreign:true} = 피드 등 다른 페이지 /
//   {} = 아직 단축 주소·about:blank(대기).
function douyinResolvedId(href) {
  const h = String(href || '');
  if (!h || /about:blank/.test(h) || /v\.douyin\.com/i.test(h)) return {};
  const id = douyinPostId(h);
  if (id && /\/(?:video|note)\/\d{15,20}/.test(h)) return { id };
  return { foreign: true };
}

// 1.9.16: 방문 전에 판정 가능한 도우인 링크 문제. null이면 정상 후보.
//  'no_post_id' — /user/<sec_uid>(프로필)만 있거나 modal_id가 게시물 ID 형식이 아님. v.douyin.com 단축은 제외.
function douyinLinkProblem(url) {
  try {
    const u = new URL(String(url || '').trim().split(/\s/)[0]);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'v.douyin.com') return null;
    if (!/(^|\.)douyin\.com$/.test(host)) return null;
    if (douyinPostId(u.href)) return null;
    return 'no_post_id';
  } catch (e) {
    return null;
  }
}

// 1.9.16: 방문 전에 판정 가능한 샤오홍슈 링크 문제(사유 문자열). null이면 게시물 링크.
//  'error_page' — /404·/login·/website-login 주소가 시트에 붙음(에러 페이지를 복사한 것)
//  'profile'    — /user/profile/<uid> 프로필 링크
//  'no_note_id' — 노트 ID를 못 뽑는 그 밖의 주소
function xhsLinkProblem(url) {
  try {
    const u = new URL(String(url || ''));
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (/^(.+\.)?xhslink\.(com|cn)$/.test(host)) return null;
    if (!/xiaohongshu\.com$|rednote\.com$/.test(host)) return null;
    if (/^\/(404|login|website-login)(\/|$|\?)/.test(u.pathname)) return 'error_page';
    if (xhsNoteId(u.href)) return null;
    if (/^\/user\/profile\//.test(u.pathname)) return 'profile';
    return 'no_note_id';
  } catch (e) {
    return null;
  }
}

// rednote.com은 샤오홍슈 해외 도메인 — 같은 백엔드·같은 게시물 ID·같은 xsec_token(실측 확인:
// 동일 토큰으로 양쪽 도메인에서 interactInfo 수치·작성자가 완전히 일치).
// 워밍업·레퍼러·카나리·모바일 삭제판정이 모두 xiaohongshu.com 기준이므로 여기서 도메인을 통일해
// 기존에 검증된 수집 경로를 그대로 재사용한다(도메인별 분기 불필요).
// search/hash는 문자열 그대로 이어붙인다 — searchParams를 거치면 xsec_token의 '='가 재인코딩된다.
function normalizeXhsUrl(url) {
  const s = String(url || '');
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (/^(.+\.)?xhslink\.(com|cn)$/.test(host)) return s; // 단축 링크는 리다이렉트로 풀림
    // 1.9.13: 게시물 URL을 explore/<noteId>?xsec_token&xsec_source 표준형으로 통일.
    // 실측: 같은 노트가 discovery/item 형식에선 website-login/error(300011), explore 형식에선
    // /404(삭제)로 응답 — 형식이 판정을 흔들므로 하나로 고정한다. 토큰 값은 재인코딩 없이 원문 유지.
    const id = xhsNoteId(s);
    if (id) {
      const q = (u.search || '').replace(/^\?/, '');
      // 1.9.15: 시트 링크 토큰 끝이 '='가 아니라 '%3D'로 들어온 경우 복원(실측: 그대로 열면 404).
      const keep = q.split('&').filter((kv) => /^(xsec_token|xsec_source)=/.test(kv))
        .map((kv) => (kv.startsWith('xsec_token=') ? kv.replace(/%3D/gi, '=') : kv));
      return 'https://www.xiaohongshu.com/explore/' + id + (keep.length ? '?' + keep.join('&') : '');
    }
    if (host === 'rednote.com') {
      return 'https://www.xiaohongshu.com' + u.pathname + u.search + u.hash;
    }
    return s;
  } catch (e) {
    return s;
  }
}

// 1.9.15: 토큰 없는 게시물 링크 판정 — 실측(9/4 00:13~00:14): xsec_token이 없거나 무효하면 어떤 세션에서도
// /404?source=/404/sec_…&error_code=300031. 방문해봐야 요청만 소모하므로 방문 전에 '링크오류'로 종결.
// 단축링크(xhslink)는 리다이렉트로 토큰이 붙으므로 대상 아님. 노트ID를 못 뽑는 링크도 여기서 판정 안 함(기존 경로).
function xhsTokenMissing(url) {
  const s = String(url || '');
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (/^(.+\.)?xhslink\.(com|cn)$/.test(host)) return false;
    if (!xhsNoteId(s)) return false;
    // 실측 근거가 있는 explore/discovery 형식만. user/profile/<uid>/<noteId> 형식은 방문해서 결과로 판정.
    if (!/\/(?:explore|discovery\/item)\/[0-9a-f]{24}/.test(u.pathname)) return false;
    const t = u.searchParams.get('xsec_token');
    return !t || !t.trim();
  } catch (e) {
    return false;
  }
}

// 1.9.13: 샤오홍슈 노트 ID(24자리 hex) 추출 — /explore/<id>, /discovery/item/<id>, /user/profile/<uid>/<id>.
function xhsNoteId(url) {
  try {
    const u = new URL(String(url || ''));
    const m = u.pathname.match(/\/(?:explore|discovery\/item)\/([0-9a-f]{24})(?:\/|$)/)
      || u.pathname.match(/\/user\/profile\/[A-Za-z0-9]+\/([0-9a-f]{24})(?:\/|$)/);
    return m ? m[1] : null;
  } catch (e) {
    return null;
  }
}

// 게시물 ID (로그용, URL 전체 대신)
function postId(url) {
  try {
    // 1.9.14: 도우인은 modal_id 형식(/user/self?modal_id=…)이 많아 마지막 경로 조각('self')이
    // 게시물 ID로 찍히던 로그 혼동 제거 — 실제 방문 ID를 라벨로.
    if (isDouyin(url)) {
      const d = douyinPostId(url);
      if (d) return d;
    }
    const p = new URL(url).pathname.split('/').filter(Boolean);
    return p[p.length - 1] || url;
  } catch (e) {
    return url;
  }
}

// noinfo 상태에서 dead 여부 판정.
// /explore?source=404 또는 게시물 id 없는 /explore 홈 → dead
function isDeadNoinfo(lastResult) {
  if (!lastResult || lastResult.status !== 'noinfo') return false;
  const rawPath = String(lastResult.path || '');
  const path = rawPath.split('?')[0];
  const query = rawPath.indexOf('?') !== -1 ? rawPath.slice(rawPath.indexOf('?') + 1) : '';
  const segs = path.split('/').filter(Boolean);
  // 1.9.12: 삭제 게시물의 명시 신호 — 삭제와 차단을 반드시 분리한다(실측: 크롤러가 삭제를
  // 차단으로 오기록). 삭제는 최종 URL이 /404 이거나 errorCode 쿼리를 달고 오고(예:
  // /404?source=note&errorCode=-510000), 홈(/explore)으로 튕기기도 한다. 차단은 /login·
  // /website-login/error 로 튕긴다(→ isDeadNoinfo=false, 상위에서 세션 스로틀로 처리).
  if (segs[0] === '404') return true;
  if (/(?:^|&)errorCode=/.test(query)) return true;
  // /explore 경로인데 뒤에 게시물 id가 없음 = 홈으로 튕김
  if (segs.length === 0) return true;
  if (segs[0] === 'explore' && segs.length === 1) return true;
  return false;
}

// 1.9.13: 비-ok 결과의 3층 분류. 최종 경로(쿼리 포함)와 차단된 리다이렉트 URL(blockedNav)을 함께 본다.
//  'dead'      — /404?errorCode= · explore?source=404 · 홈 튕김 → 삭제(계정정지 포함). 세션과 무관.
//  'exception' — website-login/error(error_code=300011 등) → 게시물 소실 or 상위 위험제어. 카나리로 분기.
//  'login'     — /login?redirectPath= → 게시물 로그인벽 or 세션 한도. 카나리로 분기.
//  'unknown'   — 그 외(타임아웃·스크립트 오류·데이터 없음).
function classifyXhsNoinfo(res) {
  if (!res) return { kind: 'unknown', detail: '' };
  if (res.status === 'err') return { kind: 'unknown', detail: '스크립트 오류' };
  const cand = [String(res.blockedNav || ''), String(res.path || '')];
  // 1.9.15: error_code=300031 = xsec_token 없음/무효(실측 확정: 토큰 포함으로 열리던 게시물에서 토큰만 빼면 재현).
  //   /404?source=/404/sec_XXXX?redirectPath=…&error_code=300031 — 경로가 /404라 종전엔 '삭제'로 오판했다.
  //   삭제도 차단도 아님 → 'token'. 카나리·세션 교체 불필요, 링크를 고쳐야 하는 문제.
  for (const c of cand) {
    if (c && (/error_code=300031/.test(c) || /source=(?:\/|%2F)404(?:\/|%2F)sec_/i.test(c))) {
      return { kind: 'token', code: '300031', detail: 'xsec_token 없음/무효(300031)' };
    }
  }
  if (isDeadNoinfo(res)) {
    // 2.0.2: 명시 신호(/404 경로·errorCode 쿼리)와 홈 튕김(/, /explore)을 구분한다. 홈 튕김은 세션이
    // 흔들릴 때도 나오므로(9/15 실측: 카나리 전멸 상태에서 402행 탭이 줄줄이 '명시 404(/)') 단독으로는
    // 삭제 근거가 약하다 → runner가 카나리 정상일 때만 삭제로 확정한다.
    const rawPath = String(res.path || '');
    const path0 = rawPath.split('?')[0];
    const explicit = /^\/404(\/|$)/.test(path0) || /(?:^|[?&])errorCode=/.test(rawPath) || /(?:^|[?&])source=404(?:&|$)/.test(rawPath.split('?')[1] || '');
    return { kind: 'dead', explicit, detail: explicit ? rawPath : `홈 튕김(${path0 || '/'})` };
  }
  for (const c of cand) {
    if (!c) continue;
    if (/website-login\/error/i.test(c)) {
      const m = c.match(/error_code=(\d+)/);
      return { kind: 'exception', code: m ? m[1] : '', detail: `website-login/error${m ? ' ' + m[1] : ''}` };
    }
    if (/captcha|verify/i.test(c)) return { kind: 'exception', code: 'captcha', detail: '보안 검증 페이지' };
  }
  for (const c of cand) {
    if (c && /(^|\/)login(\?|\/|$)/i.test(c.replace(/^https?:\/\/[^/]+/, ''))) {
      return { kind: 'login', detail: '로그인 리다이렉트' };
    }
  }
  return { kind: 'unknown', detail: `데이터 없음(${res.host || ''}${String(res.path || '').split('?')[0]})` };
}

// Electron 기본 UA에는 'Electron/…' 문자열이 박혀 있어 샤오홍슈가 자동화로 탐지하고
// website-login/error로 튕긴다(실측). 실제 Chrome UA로 위장하면 게스트로 정상 수집된다.
// 풀에서 하나를 골라 게스트 신원마다 다른 UA를 쓴다(UA만으로 IP 차단이 풀리진 않지만,
// 신원 리셋 때 쿠키와 함께 UA도 바꿔 지문 일관성을 유지 — 쿠키 유지한 채 UA만 바꾸면 부자연).
const CHROME_UAS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
];
const CHROME_UA = CHROME_UAS[0]; // 회전 미지정 시 기본(도우인·초기 등)

function pickChromeUa() {
  return CHROME_UAS[Math.floor(Math.random() * CHROME_UAS.length)];
}

function makeCollectorWindow(opts) {
  const show = !!(opts && opts.show);
  const partition = (opts && opts.partition) || PARTITION;
  const ua = (opts && opts.ua) || CHROME_UA;
  const title = /douyin/.test(partition) ? '수집 모니터(도우인)' : '수집 모니터(샤오홍슈)';
  const { BrowserWindow, session } = require('electron');
  // 세션·윈도우 양쪽에 Chrome UA 설정(요청 헤더 + navigator.userAgent 모두 위장).
  try { session.fromPartition(partition).setUserAgent(ua); } catch (e) { /* UA 설정 실패는 무시 */ }
  const win = show
    ? new BrowserWindow({ show: true, width: 520, height: 720, title, webPreferences: { partition, offscreen: false } })
    : new BrowserWindow({ show: false, webPreferences: { partition, offscreen: false } });
  try { win.webContents.setUserAgent(ua); } catch (e) { /* UA 설정 실패는 무시 */ }
  // 수집엔 오디오 불필요 — 음소거(특히 도우인 영상 자동재생 소리 차단).
  try { win.webContents.setAudioMuted(true); } catch (e) { /* 무시 */ }
  // 두 종류의 이동을 차단:
  //  ① 앱 딥링크(bitbrowser://·xhslink앱열기 등 http 아닌 스킴) → OS가 외부 앱 실행 → 차단.
  //  ② 로그인 리다이렉트(website-login/error·/login) → 게시물이 로드된 뒤 로그인월로 튕기는데,
  //     이 리다이렉트를 막으면 이미 채워진 __INITIAL_STATE__(수치)가 남아 그대로 수집된다(실측:
  //     튕기던 살아있는 글들이 수집됨). 삭제된 글은 데이터가 애초에 없어 막아도 noinfo → 정상 판정.
  const isLoginRedirect = (url) => /\/(website-login|login)\b/i.test(String(url || ''));
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const blockNav = (e, url) => {
      if (!/^(https?:|about:)/i.test(url) || isLoginRedirect(url)) {
        if (isLoginRedirect(url)) win.lastBlockedNav = url; // 1.9.13: 판정용으로 리다이렉트 목적지 기록
        e.preventDefault();
      }
    };
    win.webContents.on('will-navigate', blockNav);
    win.webContents.on('will-redirect', blockNav);
  } catch (e) {
    /* 핸들러 등록 실패는 무시 */
  }
  return win;
}

const LOAD_TIMEOUT_MS = 15000;

// loadURL이 영원히 안 끝나는 페이지(도우인 로그인월 등) 대비 타임아웃.
// 타임아웃돼도 실패 아님 — 이어지는 폴링이 실제 상태를 판정한다.
async function loadWithTimeout(win, url, opts) {
  if (!win || win.isDestroyed()) return; // 사용자가 창을 닫은 뒤 로드 시도 → 조용히 통과
  try {
    await Promise.race([win.loadURL(url, opts || {}), sleep(LOAD_TIMEOUT_MS)]);
  } catch (e) {
    // 리다이렉트 중단(ERR_ABORTED 등)은 치명 아님 — 폴링으로 실제 상태 판정
  }
}

// 2.0.10: 앞 페이지를 "실제로" 비운다.
//  · 실측(11/19): 게스트로 연 게시물 페이지는 로드 뒤 1초쯤 /login 이동을 여러 번 시도한다(우리가 막는 그 이동).
//    그 시도가 진행 중일 때 다음 주소를 열면 페이지의 시도가 우리 이동을 취소시키고(ERR_ABORTED), 그 시도는 다시
//    우리가 막으므로 창이 앞 게시물에 그대로 남는다 → 다음 행이 "다른 게시물로 이동"으로 판정됐다.
//  · loadURL 약속은 페이지의 같은-문서 이동(떠날 때의 replaceState)에도 풀리므로 about:blank가 실제로 자리 잡았는지는
//    주소로 확인해야 한다. 종전 코드는 약속만 믿어 about:blank가 한 번도 자리 잡지 않았다.
//  · 비운 뒤에는 방해할 페이지가 없으므로 다음 이동이 취소되지 않는다. 끝내 못 비우면 그대로 진행(판정은 mismatch가 지킨다).
const BLANK_TRIES = 5;
const BLANK_CHECKS = 6;
const BLANK_CHECK_MS = 100;
function isBlankNow(win) {
  try { return !!win && !win.isDestroyed() && win.webContents.getURL() === 'about:blank'; } catch (_) { return false; }
}
async function blankPage(win, opts) {
  const o = opts || {};
  const load = o.load || ((w) => loadWithTimeout(w, 'about:blank'));
  const isBlank = o.isBlank || isBlankNow;
  const wait = o.wait || sleep;
  if (!win || (win.isDestroyed && win.isDestroyed())) return false;
  for (let i = 0; i < BLANK_TRIES; i++) {
    await load(win);
    for (let j = 0; j < BLANK_CHECKS; j++) {
      if (isBlank(win)) return true;
      await wait(BLANK_CHECK_MS);
    }
  }
  return isBlank(win);
}

async function loadAndExtract(win, url) {
  const want = xhsNoteId(url);
  // 창 재사용 대비: 이전 게시물 페이지를 비워 nav 실패 시
  // 이전 글 수치가 현재 행으로 오염되는 것을 차단.
  // 타임아웃 필수: 렌더러가 먹통이면 about:blank도 무한 대기 → 워커 프리즈.
  // 2.0.10: 약속이 아니라 주소로 비워졌는지 확인(blankPage 설명 참고).
  await blankPage(win);
  try { win.lastBlockedNav = null; } catch (_) { /* 무시 */ }
  // referer를 피드로 지정 — 게시물 직행(referer 없음)은 위험제어 신호가 됨.
  await loadWithTimeout(win, normalizeXhsUrl(url), { httpReferrer: 'https://www.xiaohongshu.com/explore' });
  let last = null;
  for (let i = 0; i < POLL_MAX; i++) {
    await sleep(POLL_INTERVAL_MS);
    try {
      last = await execJs(win, extractScriptFor(want));
    } catch (e) {
      last = { status: 'err', msg: String(e && e.message) };
    }
    if (last && (last.status === 'ok' || last.status === 'mismatch')) return last;
    // 로그인 리다이렉트가 차단돼 기록됐으면 더 기다릴 필요 없음(페이지는 원 URL에 머묾)
    if (win && !win.isDestroyed() && win.lastBlockedNav && i >= 2) break;
  }
  const out = last || { status: 'noinfo', path: '' };
  if (out.status !== 'ok') out.blockedNav = (win && !win.isDestroyed() && win.lastBlockedNav) || null;
  return out;
}

// 확인불가 사유 요약 (로그 표시용). 로그인월/보안검증 = 세션·위험제어 문제이지 삭제 아님.
function unknownDetail(res) {
  if (!res) return '';
  if (res.status === 'err') return '스크립트 오류';
  const p = String(res.path || '');
  // /login(삭제 글·세션만료)과 /website-login/error(봇 탐지)는 둘 다 세션/위험제어 튕김 →
  // 동일 메시지로 통일해 상위(runner)가 '로그인' 문자열로 튕김을 일관되게 잡게 한다.
  if (/^\/(website-)?login/.test(p)) return '로그인 페이지로 튕김(세션 만료/차단 의심)';
  if (/captcha|verify/i.test(p)) return '보안 검증 페이지(위험제어)';
  return `데이터 없음(${res.host || ''}${p})`;
}

// 단일 게시물 수집. 반환:
//  { kind:'ok', like, save, cmt }
//  { kind:'dead' }
//  { kind:'unknown', detail }  (수치 유지, 로그만)
async function collectPost(win, url) {
  const res = await loadAndExtract(win, url);
  if (res && res.status === 'ok') {
    // 2.0.0: 페이지에서 받은 원문 문자열을 여기서 환산한다.
    //  · 종전 parseInt는 '1.2만'을 1로 만들었다(실측 위험). parseCount가 万/亿/k 단위를 제대로 환산.
    // 2.0.5: ok = 요청한 게시물의 interactInfo를 읽은 상태. 여기서 빈 값은 샤오홍슈가 0을 빈 문자열로 주는 것이므로
    //    0으로 기입한다(시트·DB 모두). '미수집(null)'은 게시물이 안 열린 경우(ok 아님)에만 해당한다.
    return {
      kind: 'ok',
      like: parseCountEmptyZero(res.likeRaw),
      save: parseCountEmptyZero(res.saveRaw),
      cmt: parseCountEmptyZero(res.cmtRaw),
      author: res.author || null,
    };
  }
  // 2.0.8: 요청한 글이 아닌 다른 글 페이지 → 수치 신뢰 불가(도우인 'redirected'와 같은 부류). 삭제 아님.
  if (res && res.status === 'mismatch') {
    return { kind: 'redirected', pageId: res.pageId || '', detail: `다른 게시물 페이지(${res.pageId || '?'})로 이동` };
  }
  // 1.9.13: 'dead' | 'exception'(code) | 'login' | 'unknown'
  return classifyXhsNoinfo(res);
}

// 프로토콜 상대(//host/...) 링크를 https 절대 URL로. 이미 절대면 그대로.
function toHttps(href) {
  if (!href) return null;
  const s = String(href).trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return 'https:' + s;
  return s;
}

// 도우인 단일 게시물 수집. 반환:
//  { kind:'ok', like, save, cmt }
//  { kind:'redirected', finalUrl }  — 요청한 게시물이 아닌 페이지로 이동됨(삭제 추정). 수치 신뢰 불가.
//  { kind:'unknown' }
// 도우인은 삭제/live 판정이 신뢰 불가라 절대 'dead' 반환 안 함(삭제날짜 오기입 방지).
async function collectDouyinPost(win, url) {
  await loadWithTimeout(win, 'about:blank'); // 이전 페이지 잔존 오염 차단(타임아웃 필수: 먹통 렌더러 프리즈 방지)
  const target = normalizeDouyinUrl(url);
  let expectId = douyinPostId(target);
  await loadWithTimeout(win, target); // self URL → /video/<modal_id> (게스트 접근용)
  for (let i = 0; i < DOUYIN_POLL_MAX; i++) {
    await sleep(DOUYIN_POLL_INTERVAL_MS);
    // 2.0.8: 단축 링크(v.douyin.com)는 ID를 모른 채 연다 → 풀린 첫 URL이 /video|/note/<id>일 때만 그 ID를
    //   기대값으로 삼는다. 피드(jingxuan 등)로 바로 풀리면 원 영상이 없는 것 → redirected(남의 수치 금지).
    if (!expectId) {
      let href0 = '';
      try { href0 = win.webContents.getURL() || ''; } catch (e) { /* 무시 */ }
      const r = douyinResolvedId(href0);
      if (r.id) expectId = r.id;
      else if (r.foreign) return { kind: 'redirected', finalUrl: href0 };
      else continue; // 아직 단축 주소/빈 페이지 — 리다이렉트 대기
    }
    // 1.9.5: 삭제된 게시물은 도우인이 추천 피드(/jingxuan?modal_id=<남의 영상>)로 리다이렉트하고,
    // 거기서 남의 영상 digg가 잡혀 허위 수치가 기입되던 문제(실측 확인). 현재 URL에 요청한
    // 게시물 ID가 없으면 남의 페이지 — 수치를 읽지 않고 redirected로 반환한다.
    if (expectId) {
      let href = '';
      try { href = win.webContents.getURL() || ''; } catch (e) { /* 무시 */ }
      if (href && href.indexOf('about:blank') === -1 && href.indexOf(expectId) === -1) {
        return { kind: 'redirected', finalUrl: href };
      }
    }
    let res = null;
    try {
      res = await execJs(win, DOUYIN_EXTRACT_SCRIPT);
    } catch (e) {
      continue;
    }
    if (res && res.present) {
      // 최종 방어: 수치를 읽은 시점에도 반드시 요청한 게시물 페이지여야 한다.
      if (expectId) {
        let href2 = '';
        try { href2 = win.webContents.getURL() || ''; } catch (e) { /* 무시 */ }
        if (href2 && href2.indexOf(expectId) === -1) {
          return { kind: 'redirected', finalUrl: href2 };
        }
      }
      // 게시물 페이지에서 작성자 기본정보도 함께 추출(프로필 방문 불필요).
      let author = null;
      try {
        const a = await execJs(win, DOUYIN_AUTHOR_SCRIPT);
        if (a) {
          author = {
            nickname: a.nick || null,
            fans: a.fans == null ? null : String(a.fans).trim(), // 사이트 표시 그대로(라벨/근사치 보존)
            profileUrl: toHttps(a.href),
          };
        }
      } catch (e) {
        // 작성자 추출 실패는 수치 수집에 영향 없음 — author:null 유지
      }
      // 2.0.0: 셀렉터가 아예 없어(null) 못 읽은 항목은 null — 0으로 만들지 않는다.
      // 라벨만 있는 경우("赞"·"收藏" 등 숫자 없음)는 실측상 0이 맞으므로 parseCount가 0을 준다.
      return {
        kind: 'ok',
        like: res.like == null ? null : parseCount(res.like),
        save: res.save == null ? null : parseCount(res.save),
        cmt: res.cmt == null ? null : parseCount(res.cmt),
        author,
      };
    }
  }
  // digg 셀렉터가 끝까지 안 나타남 → 판정 불가. 1.9.16: 진단용 최종 경로 동봉
  let fin = '';
  try { fin = win.webContents.getURL() || ''; } catch (e) { /* 무시 */ }
  return { kind: 'unknown', finalUrl: fin };
}

// 샤오홍슈 작성자 프로필 방문 → {redId, fans} 또는 null.
// pending 지속/err → null(조용히 무시). 프로필 URL은 note에서 얻은 xsecToken 필요.
async function collectXhsAuthorProfile(win, userId, xsecToken) {
  if (!userId) return null;
  const token = xsecToken ? encodeURIComponent(xsecToken) : '';
  const url =
    `https://www.xiaohongshu.com/user/profile/${encodeURIComponent(userId)}` +
    `?xsec_token=${token}&xsec_source=pc_note`;
  await loadWithTimeout(win, url);
  for (let i = 0; i < 8; i++) {
    await sleep(600);
    let r = null;
    try {
      r = await execJs(win, XHS_PROFILE_SCRIPT);
    } catch (e) {
      continue;
    }
    if (r && r.status === 'ok') {
      return { redId: r.redId || null, fans: r.fans == null ? null : String(r.fans).trim() }; // 라벨 원문 보존("1만+","10+")
    }
    if (r && r.status === 'err') return null;
  }
  return null;
}

// 도우인 작성자 프로필 방문 → {douyinId, fans} 또는 null.
async function collectDouyinAuthorProfile(win, profileUrl) {
  if (!profileUrl) return null;
  await loadWithTimeout(win, profileUrl);
  for (let i = 0; i < 8; i++) {
    await sleep(600);
    let r = null;
    try {
      r = await execJs(win, DOUYIN_PROFILE_SCRIPT);
    } catch (e) {
      continue;
    }
    if (r && r.status === 'ok') {
      return { douyinId: r.douyinId || null, fans: r.fans == null ? null : String(r.fans).trim() }; // 원문 보존
    }
    if (r && r.status === 'err') return null;
  }
  return null;
}

// 삭제 확정용 모바일 UA 재확인. 데스크톱 게스트는 삭제 글과 스로틀 모두 /login으로 튕겨
// 구분이 안 되지만, 모바일 웹은 삭제 글을 /404("currently unavailable")로 명확히 보여준다(실측).
// 카나리 정상 + 모바일 /404 → 삭제 확정. 콘텐츠가 보이면 살아있음(삭제 아님).
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const MOBILE_PARTITION = 'xhs-mobile'; // persist 아님 — 상태 없는 일회성 확인용

function makeMobileWindow() {
  const { BrowserWindow, session } = require('electron');
  try { session.fromPartition(MOBILE_PARTITION).setUserAgent(MOBILE_UA); } catch (e) { /* 무시 */ }
  const win = new BrowserWindow({ show: false, webPreferences: { partition: MOBILE_PARTITION, offscreen: false } });
  try { win.webContents.setUserAgent(MOBILE_UA); } catch (e) { /* 무시 */ }
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const blockNonHttp = (e, url) => {
      if (!/^(https?:|about:)/i.test(url)) e.preventDefault();
    };
    win.webContents.on('will-navigate', blockNonHttp);
    win.webContents.on('will-redirect', blockNonHttp);
  } catch (e) { /* 무시 */ }
  return win;
}

// 모바일 웹에서 한 URL의 상태를 원시 판독. 반환: 'post'(게시물 정상) | 'gone'(사라짐:
// /404·"unavailable"·홈 피드로 리다이렉트) | 'ambiguous'(로그인월 등 판정 불가).
// 실측: 삭제된 글은 모바일에서 /404 또는 홈(xiaohongshu.com/ 热门笔记 피드)으로 튕긴다.
async function probeMobile(win, url) {
  try {
    await loadWithTimeout(win, 'about:blank');
    await loadWithTimeout(win, normalizeXhsUrl(url)); // 1.9.15: %3D 복원·rednote 통일된 표준형으로(원문은 300031 유발 가능)
    await sleep(4000);
    const info = await execJs(win,
      `({url:location.href, body:(document.body&&document.body.innerText||'').slice(0,300)})`);
    if (!info) return 'ambiguous';
    const finalUrl = String(info.url || '');
    const body = String(info.body || '');
    // 1.9.15: 토큰 오류(300031)는 삭제 표식이 아니다 — /404 판정보다 먼저 걸러 오삭제 방지.
    if (/error_code=300031/.test(finalUrl) || /source=(?:\/|%2F)404(?:\/|%2F)sec_/i.test(finalUrl)) return 'ambiguous';
    // 게시물 정상 표출.
    if (/discovery\/item|explore\/|\/item\//.test(finalUrl) && body.length > 50) return 'post';
    // 명시적 삭제 표식.
    if (/\/404\b/.test(finalUrl) || /currently unavailable|无法浏览|不存在|页面不存在/.test(body)) return 'gone';
    // 게시물 경로를 벗어나 홈 루트로 리다이렉트(삭제 글의 모바일 대체 동작).
    if (/^https?:\/\/(www\.)?xiaohongshu\.com\/?(\?|#|$)/.test(finalUrl)) return 'gone';
    return 'ambiguous';
  } catch (e) {
    return 'ambiguous';
  }
}

// 모바일 카나리 건강 캐시: 삭제 클러스터를 처리할 때 gone 행마다 카나리를 재probe하면
// 모바일 로드가 폭증(행당 최대 3회)해 모바일 자체가 스로틀된다. 최근 카나리 정상 결과를
// 짧게 캐시해 gone 행 확정을 1 probe(대상)만으로 끝낸다.
let mobileCanaryOkUntil = 0;
const MOBILE_CANARY_TTL_MS = 60000;

async function mobileHealthy(win) {
  if (Date.now() < mobileCanaryOkUntil) return true;
  for (const c of CANARY_URLS) {
    if ((await probeMobile(win, c)) === 'post') {
      mobileCanaryOkUntil = Date.now() + MOBILE_CANARY_TTL_MS;
      return true;
    }
  }
  mobileCanaryOkUntil = 0;
  return false;
}

// 삭제 확정: 모바일이 신뢰 권위자다(데스크톱 게스트는 삭제/스로틀 모두 /login으로 튕겨 구분 불가).
// 대상이 모바일에서 사라졌고(gone) + 모바일이 정상(카나리 post, 캐시됨)이면 →
// 모바일 자체는 멀쩡한데 이 글만 없어진 것 → 삭제 확정. 모바일도 막히면 스로틀 → 판정 불가.
// 반환: 'deleted' | 'alive' | 'unknown'
async function confirmDeletedMobile(win, url) {
  const target = await probeMobile(win, url);
  if (target === 'post') return 'alive';
  if (target === 'ambiguous') return 'unknown';
  // target === 'gone' → 모바일 건강(캐시된 카나리)으로 삭제 vs 모바일-스로틀 구분.
  return (await mobileHealthy(win)) ? 'deleted' : 'unknown';
}

// ---------- 2.0.9: 도우인 공유 페이지 ----------
// 앱 밖으로 공유한 링크가 열리는 공개 페이지(www.iesdouyin.com/share/video/<id>/). 로그인·서명 없이 서버가
// 좋아요·댓글·저장 수를 HTML 안 window._ROUTER_DATA에 넣어 주고, 삭제된 게시물은 filter_list에 사유
// (status_deleted)를 명시한다. 실측(11/17): 수집 창이 퍼즐에 5시간 막혀 있는 동안 같은 PC에서 5/5 정상,
// 값은 수집 창이 적은 것과 일치, 3일 규칙으로 삭제 처리한 2건 모두 status_deleted, '의심삭제 1일째' 1건은 살아 있었음.
// 첫 요청은 익명 방문자 쿠키(ttwid)만 내려오고 본문이 비어 있다 → 그 쿠키로 한 번 더 요청한다(브라우저와 같은 흐름).
// 시트 링크는 건드리지 않는다 — 링크에서 뽑은 게시물 ID로 주소를 만든다. 조회수는 이 페이지에서 0으로만 온다(미사용).
const DOUYIN_SHARE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const DOUYIN_SHARE_TIMEOUT_MS = 20000;
let douyinShareCookie = ''; // 'ttwid=…' — 프로세스 동안만 보관(파일에 쓰지 않음)

function douyinShareUrl(id) {
  return `https://www.iesdouyin.com/share/video/${id}/`;
}

// HTML에서 window._ROUTER_DATA = {...} 를 괄호 짝 맞춰 잘라 JSON으로 읽는다. 실패하면 null.
function extractRouterData(html) {
  const h = String(html || '');
  const i = h.indexOf('window._ROUTER_DATA');
  if (i < 0) return null;
  const j = h.indexOf('{', i);
  if (j < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let k = j; k < h.length; k++) {
    const c = h.charCodeAt(k);
    if (inStr) {
      if (esc) esc = false;
      else if (c === 92) esc = true; // 역슬래시
      else if (c === 34) inStr = false; // "
    } else if (c === 34) inStr = true;
    else if (c === 123) depth++; // {
    else if (c === 125) { // }
      depth--;
      if (depth === 0) {
        try { return JSON.parse(h.slice(j, k + 1)); } catch (e) { return null; }
      }
    }
  }
  return null;
}

// 공유 페이지 HTML 판정(순수 함수). expectId = 요청한 게시물 ID — 다른 게시물의 수치는 절대 돌려주지 않는다.
//  { kind:'ok', id, like, save, cmt, author }   author.fans는 이 페이지에 없어 null(기존 값 유지)
//  { kind:'deleted', id, reason }               filter_reason에 status_deleted 명시
//  { kind:'hidden', id, reason }                그 밖의 사유(비공개·심사 중·계정 제재 등) — 삭제로 보지 않는다
//  { kind:'empty' }                             본문 없음(익명 쿠키 필요) → 호출부가 1회 재요청
//  { kind:'unknown', detail }
function parseDouyinShare(html, expectId) {
  const data = extractRouterData(html);
  if (!data || !data.loaderData || typeof data.loaderData !== 'object') return { kind: 'unknown', detail: '공유 페이지 형식 다름' };
  let info = null, sawPage = false;
  for (const v of Object.values(data.loaderData)) {
    if (!v || typeof v !== 'object') continue;
    if ('itemId' in v || 'videoInfoRes' in v) sawPage = true;
    if (v.videoInfoRes && typeof v.videoInfoRes === 'object') { info = v.videoInfoRes; break; }
  }
  if (!info) return sawPage ? { kind: 'empty' } : { kind: 'unknown', detail: '공유 페이지 형식 다름' };
  const items = Array.isArray(info.item_list) ? info.item_list : [];
  const filters = Array.isArray(info.filter_list) ? info.filter_list : [];
  const want = expectId ? String(expectId) : null;
  const item = want ? items.find((x) => x && String(x.aweme_id) === want) : items[0];
  if (item) {
    const st = item.statistics || {};
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
    if (num(st.digg_count) === null) return { kind: 'unknown', detail: '공유 페이지 수치 없음' };
    const a = item.author || {};
    const shortId = a.short_id && String(a.short_id) !== '0' ? String(a.short_id) : null;
    return {
      kind: 'ok',
      id: String(item.aweme_id),
      like: num(st.digg_count),
      save: num(st.collect_count),
      cmt: num(st.comment_count),
      author: { nickname: a.nickname || null, fans: null, profileUrl: null, douyinId: a.unique_id ? String(a.unique_id) : shortId },
    };
  }
  const f = want ? filters.find((x) => x && String(x.aweme_id) === want) : filters[0];
  if (f) {
    const reason = String(f.filter_reason || '');
    return { kind: /status_deleted/.test(reason) ? 'deleted' : 'hidden', id: String(f.aweme_id), reason };
  }
  return { kind: 'unknown', detail: '공유 페이지에 해당 게시물 없음' };
}

// 공유 페이지 1건 요청. 창을 열지 않는 단순 GET(영상·스크립트를 받지 않아 가볍다). 실패는 전부 unknown —
// 호출부(runner)가 기존 수집 창 경로로 넘긴다. fetchImpl은 테스트용 주입.
async function fetchDouyinShare(url, { fetchImpl, emptyWaitMs } = {}) {
  const f = fetchImpl || globalThis.fetch;
  if (typeof f !== 'function') return { kind: 'unknown', detail: 'fetch 없음' };
  const target = normalizeDouyinUrl(url);
  let id = douyinPostId(target);
  const get = async (u) => {
    const headers = {
      'User-Agent': DOUYIN_SHARE_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: 'https://www.iesdouyin.com/',
    };
    if (douyinShareCookie) headers.Cookie = douyinShareCookie;
    const res = await f(u, { headers, redirect: 'follow', signal: AbortSignal.timeout(DOUYIN_SHARE_TIMEOUT_MS) });
    try {
      const sc = res.headers && typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const c of sc) {
        const m = /^ttwid=([^;]+)/.exec(c);
        if (m) douyinShareCookie = `ttwid=${m[1]}`;
      }
    } catch (e) { /* 쿠키 없음 — 무시 */ }
    return { status: res.status, finalUrl: res.url || u, html: res.status === 200 ? await res.text() : '' };
  };
  try {
    let r;
    if (id) {
      r = await get(douyinShareUrl(id));
    } else {
      // v.douyin.com 단축 링크: 따라가서 풀린 주소에서 ID를 얻는다(그 응답이 곧 공유 페이지).
      if (!/^https?:\/\/v\.douyin\.com\//i.test(target)) return { kind: 'unknown', detail: '게시물 ID 없음' };
      r = await get(target);
      const m = /\/share\/(?:video|note|slides)\/(\d{15,20})/.exec(r.finalUrl);
      id = m ? m[1] : douyinPostId(r.finalUrl);
      if (!id) return { kind: 'unknown', detail: '단축 링크가 게시물로 풀리지 않음' };
    }
    if (r.status !== 200) return { kind: 'unknown', id, detail: `공유 페이지 HTTP ${r.status}` };
    let out = parseDouyinShare(r.html, id);
    // 첫 응답은 본문 없이 익명 쿠키(ttwid)만 주는데, 그 쿠키조차 두세 번째 응답에야 올 때가 있다(2026-11-17 첫 실행에서 확인).
    // 본문이 비면 쿠키를 받았든 아니든 최대 3회 더 요청한다.
    for (let i = 0; i < 3 && out.kind === 'empty'; i++) {
      await sleep(emptyWaitMs == null ? 700 + i * 500 : emptyWaitMs);
      r = await get(douyinShareUrl(id));
      if (r.status !== 200) return { kind: 'unknown', id, detail: `공유 페이지 HTTP ${r.status}` };
      out = parseDouyinShare(r.html, id);
    }
    if (out.kind === 'empty') return { kind: 'unknown', id, detail: '공유 페이지 본문 비어 있음' };
    return { ...out, id: out.id || id };
  } catch (e) {
    return { kind: 'unknown', id, detail: `공유 페이지 요청 실패(${String((e && (e.name || e.message)) || e).slice(0, 30)})` };
  }
}

module.exports = {
  fetchDouyinShare,
  parseDouyinShare,
  extractRouterData,
  PARTITION,
  DOUYIN_PARTITION,
  BETWEEN_POSTS_MS,
  EXTRACT_SCRIPT,
  extractScriptFor,
  DOUYIN_EXTRACT_SCRIPT,
  DOUYIN_AUTHOR_SCRIPT,
  XHS_PROFILE_SCRIPT,
  DOUYIN_PROFILE_SCRIPT,
  toHttps,
  sleep,
  humanSleep,
  longBreak,
  warmupXhs,
  canaryAlive,
  canaryCheck,
  canaryAliveCount,
  canarySeed,
  harvestCanaries,
  canaryInfo,
  CANARY_URLS,
  classifyXhsNoinfo,
  xhsTokenMissing,
  xhsLinkProblem,
  douyinLinkProblem,
  xhsNoteId,
  rand,
  setPacing,
  downshiftPacing,
  PACING_PROFILES,
  PACING_ORDER,
  PACE,
  XHS_RECYCLE_EVERY,
  DOUYIN_RECYCLE_EVERY,
  isDouyin,
  isXhs,
  isXhsPost,
  douyinPuzzlePresent,
  classifyUrl,
  normalizeDouyinUrl,
  douyinPostId,
  normalizeXhsUrl,
  postId,
  isDeadNoinfo,
  unknownDetail,
  parseCount,
  parseCountOrNull,
  parseCountEmptyZero,
  pickChromeUa,
  nextXhsPartition,
  nextDouyinPartition,
  makeCollectorWindow,
  blankPage,
  makeMobileWindow,
  confirmDeletedMobile,
  collectPost,
  collectDouyinPost,
  collectXhsAuthorProfile,
  collectDouyinAuthorProfile,
};

// LONG_BREAK_EVERY: 페이싱 프로필에 따라 바뀌므로 값이 아닌 getter로 노출한다.
// (runner가 매 방문 C.LONG_BREAK_EVERY를 읽어 긴 휴식 주기를 판단 — 실행 중 프로필 값 반영)
Object.defineProperty(module.exports, 'LONG_BREAK_EVERY', { enumerable: true, get: () => PACE.breakEvery });

// ---------- 셀프테스트 ----------
if (require.main === module) {
  const assert = require('assert');

  assert.strictEqual(isDouyin('https://v.douyin.com/abc'), true);
  assert.strictEqual(isDouyin('https://www.douyin.com/video/1'), true);
  assert.strictEqual(isDouyin('https://www.xiaohongshu.com/explore/xyz'), false);

  assert.strictEqual(isXhs('https://xhslink.com/o/23xFKpikwsu'), true);
  assert.strictEqual(isXhs('https://www.xiaohongshu.com/explore/64abc'), true);
  assert.strictEqual(isXhs('https://www.douyin.com/video/1'), false);
  assert.strictEqual(isXhs('https://naver.com/x'), false);

  assert.strictEqual(classifyUrl('https://www.douyin.com/video/1'), 'douyin');
  assert.strictEqual(classifyUrl('https://xhslink.com/o/abc'), 'xhs');
  // 1.9.6: xhslink.cn(신형 단축 도메인) — 미인식으로 행이 통째로 스킵되던 문제
  assert.strictEqual(isXhs('http://xhslink.cn/o/46yjWZ7q13o'), true);
  assert.strictEqual(classifyUrl('http://xhslink.cn/o/46yjWZ7q13o'), 'xhs');
  assert.strictEqual(isXhsPost('http://xhslink.cn/o/46yjWZ7q13o'), true);
  assert.strictEqual(classifyUrl('https://www.xiaohongshu.com/explore/64abc'), 'xhs');
  assert.strictEqual(classifyUrl('https://blog.naver.com/x'), 'other');

  // douyinPostId: note/video/modal_id에서 ID 추출, 단축링크는 null
  assert.strictEqual(douyinPostId('https://www.douyin.com/note/7669771935747790278'), '7669771935747790278');
  assert.strictEqual(douyinPostId('https://www.douyin.com/video/7649290952070478543'), '7649290952070478543');
  assert.strictEqual(douyinPostId('https://www.douyin.com/user/self?modal_id=7649290952070478543&showTab=post'), '7649290952070478543');
  assert.strictEqual(douyinPostId('https://www.douyin.com/user/self?modal_id=30'), null); // 1.9.16
  assert.strictEqual(douyinLinkProblem('https://www.douyin.com/user/MS4wLjABAAAAozGiRpCWSmdXNXt6YbveMDaIOOGq'), 'no_post_id');
  assert.strictEqual(douyinLinkProblem('https://www.douyin.com/user/self?modal_id=30'), 'no_post_id');
  assert.strictEqual(douyinLinkProblem('https://www.douyin.com/video/7649290952070478543'), null);
  assert.strictEqual(douyinLinkProblem('https://v.douyin.com/abc123/'), null);
  assert.strictEqual(xhsLinkProblem('https://www.xiaohongshu.com/404?source=note&errorCode=-510001'), 'error_page');
  assert.strictEqual(xhsLinkProblem('https://www.xiaohongshu.com/user/profile/5ae5b0a74eacab2e4c991e95'), 'profile');
  assert.strictEqual(xhsLinkProblem('https://www.xiaohongshu.com/explore/6a73020a0000000028000911?xsec_token=a=&xsec_source=x'), null);
  assert.strictEqual(xhsLinkProblem('http://xhslink.cn/o/abc'), null);
  assert.strictEqual(douyinPostId('https://v.douyin.com/iAbCdEf/'), null);
  assert.strictEqual(douyinPostId('not a url'), null);

  // 1.9.14: postId 라벨 — 도우인 modal_id 형식은 'self'가 아니라 실제 ID
  assert.strictEqual(postId('https://www.douyin.com/user/self?from_tab_name=main&modal_id=7669736545633373541'), '7669736545633373541');
  assert.strictEqual(postId('https://www.douyin.com/video/123'), '123');
  // normalizeDouyinUrl: self+modal_id → /video/<id>, 표준은 그대로
  assert.strictEqual(
    normalizeDouyinUrl('https://www.douyin.com/user/self?from_tab_name=main&modal_id=7649290952070478543&showTab=post'),
    'https://www.douyin.com/video/7649290952070478543'
  );
  assert.strictEqual(
    normalizeDouyinUrl('https://www.douyin.com/user/self/search/x?aid=1&modal_id=7647437510062327525&type=general'),
    'https://www.douyin.com/video/7647437510062327525'
  );
  assert.strictEqual(
    normalizeDouyinUrl('https://www.douyin.com/video/123'),
    'https://www.douyin.com/video/123'
  );

  // rednote.com(샤오홍슈 해외 도메인) 인식 + 정규화
  assert.strictEqual(isXhs('https://www.rednote.com/explore/6a6c7'), true);
  assert.strictEqual(classifyUrl('https://www.rednote.com/explore/6a6c7'), 'xhs');
  assert.strictEqual(isXhsPost('https://www.rednote.com/explore/6a6c7?xsec_token=A='), true);
  // xsec_token의 '='가 재인코딩되지 않고 그대로 보존돼야 한다
  assert.strictEqual(
    normalizeXhsUrl('https://www.rednote.com/explore/6a6c7?xsec_token=ABfvZ=&xsec_source=pc_user'),
    'https://www.xiaohongshu.com/explore/6a6c7?xsec_token=ABfvZ=&xsec_source=pc_user'
  );
  assert.strictEqual(normalizeXhsUrl('https://rednote.com/explore/abc?x=1'), 'https://www.xiaohongshu.com/explore/abc?x=1');
  assert.strictEqual(normalizeXhsUrl('https://www.xiaohongshu.com/explore/abc'), 'https://www.xiaohongshu.com/explore/abc');
  assert.strictEqual(normalizeXhsUrl('https://www.douyin.com/video/1'), 'https://www.douyin.com/video/1');
  assert.strictEqual(normalizeXhsUrl('https://notrednote.com/explore/abc'), 'https://notrednote.com/explore/abc');
  assert.strictEqual(normalizeXhsUrl(null), '');
  
  assert.strictEqual(postId('https://www.xiaohongshu.com/explore/64abc?x=1'), '64abc');

  // 1.9.9 페이싱 프로필: setPacing이 PACE와 LONG_BREAK_EVERY getter를 함께 바꾼다
  assert.strictEqual(module.exports.LONG_BREAK_EVERY, 20, '기본 normal → 20개마다');
  assert.strictEqual(setPacing('veryslow'), 'veryslow');
  assert.strictEqual(PACE.humanMin, 8000);
  assert.strictEqual(PACE.humanMax, 15000);
  assert.strictEqual(module.exports.LONG_BREAK_EVERY, 12, 'veryslow 반영');
  assert.strictEqual(setPacing('fast'), 'fast');
  assert.strictEqual(PACE.humanMin, 1500);
  assert.strictEqual(module.exports.LONG_BREAK_EVERY, 25, 'fast는 종전 기본값 보존');
  assert.strictEqual(setPacing('없는값'), 'normal', '알 수 없는 프로필 → normal 폴백');
  assert.strictEqual(PACE.humanMin, 3000);
  assert.ok(PACE.humanMax > PACE.humanMin, 'max>min');

  // 적응형 다운시프트: 한 단계씩 느려지고 veryslow에서 멈춘다(그보다 빨라지지 않음)
  setPacing('fast');
  assert.strictEqual(downshiftPacing(), 'normal', 'fast → normal');
  assert.strictEqual(downshiftPacing(), 'slow', 'normal → slow');
  assert.strictEqual(module.exports.LONG_BREAK_EVERY, 15, 'slow 반영');
  assert.strictEqual(downshiftPacing(), 'veryslow', 'slow → veryslow');
  assert.strictEqual(downshiftPacing(), 'veryslow', 'veryslow에서 더 안 내려감(최저 속도 유지)');
  assert.strictEqual(PACE.humanMin, 8000, 'veryslow 값 유지');
  setPacing('slow');
  assert.strictEqual(downshiftPacing(), 'veryslow', '중간 tier에서도 한 단계만');
  setPacing('normal'); // 셀프테스트 후 기본 복구

  // 2.0.0: 수치 파싱 — '1.2만'을 1로 만들지 않고, 미수집을 0으로 만들지 않는다
  assert.strictEqual(parseCountOrNull('231'), 231);
  assert.strictEqual(parseCountOrNull('1.2万'), 12000, '만 단위 환산(parseInt였다면 1)');
  assert.strictEqual(parseCountOrNull('1.2만'), 12000);
  assert.strictEqual(parseCountOrNull('0'), 0, '0은 유효한 값');
  assert.strictEqual(parseCountOrNull(null), null, '미수집은 null');
  assert.strictEqual(parseCountOrNull(''), null, '빈 값은 null');
  assert.strictEqual(parseCountOrNull(undefined), null);
  assert.strictEqual(parseCount(null), 0, '기존 parseCount는 그대로(도우인 라벨=0 규칙 유지)');
  assert.ok(EXTRACT_SCRIPT.includes('likeRaw'), 'EXTRACT_SCRIPT가 원문을 반환');
  assert.ok(!EXTRACT_SCRIPT.includes('parseInt(info.likedCount'), '페이지 안에서 parseInt로 뭉개지 않음');

  // 2.0.5: 게시물이 열린 상태(ok)의 빈 값은 0 — 샤오홍슈는 0을 ''로 준다. 단위 환산은 그대로.
  assert.strictEqual(parseCountEmptyZero(''), 0, '빈 문자열 → 0');
  assert.strictEqual(parseCountEmptyZero(null), 0, 'null(키 없음) → 0');
  assert.strictEqual(parseCountEmptyZero('7'), 7);
  assert.strictEqual(parseCountEmptyZero('1.2万'), 12000);
  assert.strictEqual(parseCountOrNull(''), null, 'parseCountOrNull은 그대로(다른 호출부 규칙 유지)');
  // 2.0.5: EXTRACT_SCRIPT는 요청한 ID의 note만 읽는다 — 다른 note로 폴백하는 코드가 없어야 한다.
  {
    const vm = require('vm');
    const run = (path, map) => vm.runInNewContext(EXTRACT_SCRIPT, { location: { pathname: path, search: '', hostname: 'www.xiaohongshu.com' }, window: { __INITIAL_STATE__: { note: { noteDetailMap: map } } } });
    const mine = { note: { noteId: 'aaa', interactInfo: { likedCount: '', collectedCount: '3', commentCount: '' }, user: { userId: 'u1' } } };
    const theirs = { note: { noteId: 'bbb', interactInfo: { likedCount: '999', collectedCount: '999', commentCount: '999' }, user: { userId: 'u2' } } };
    const r1 = run('/explore/aaa', { aaa: mine, bbb: theirs });
    assert.strictEqual(r1.status, 'ok'); assert.strictEqual(r1.likeRaw, ''); assert.strictEqual(r1.saveRaw, '3'); assert.strictEqual(r1.author.userId, 'u1');
    const r2 = run('/explore/aaa', { bbb: theirs });
    assert.strictEqual(r2.status, 'noinfo', '요청 ID가 맵에 없으면 남의 note를 읽지 않는다'); assert.strictEqual(r2.otherNotes, 1);
    const r3 = run('/explore/aaa', { xkey: mine });
    assert.strictEqual(r3.status, 'ok', '키가 달라도 noteId가 같으면 내 note'); assert.strictEqual(r3.author.userId, 'u1');
    const r4 = run('/explore', null);
    assert.strictEqual(r4.status, 'noinfo'); assert.strictEqual(r4.otherNotes, 0);
    // 2.0.8: 요청 ID를 박아 넣으면 경로가 다른 글로 바뀌어도 그 글을 'ok'로 읽지 않는다(10/30 닥터스 동대문 7175 사고).
    const runFor = (want, path, map) => vm.runInNewContext(extractScriptFor(want), { location: { pathname: path, search: '', hostname: 'www.xiaohongshu.com' }, window: { __INITIAL_STATE__: { note: { noteDetailMap: map } } } });
    const r5 = runFor('aaa', '/explore/bbb', { bbb: theirs });
    assert.strictEqual(r5.status, 'mismatch', '페이지가 다른 글이면 mismatch'); assert.strictEqual(r5.pageId, 'bbb');
    const r6 = runFor('aaa', '/explore/bbb', { aaa: mine, bbb: theirs });
    assert.strictEqual(r6.status, 'ok', '경로가 달라도 요청한 note가 맵에 있으면 그 값'); assert.strictEqual(r6.author.userId, 'u1');
    const r7 = runFor('aaa', '/explore', {});
    assert.strictEqual(r7.status, 'noinfo', '홈 튕김은 종전대로 noinfo');
    const r8 = runFor('aaa', '/explore/aaa', { aaa: mine });
    assert.strictEqual(r8.status, 'ok'); assert.strictEqual(r8.saveRaw, '3');
    assert.ok(!extractScriptFor("x';alert(1);//").includes('alert'), '노트ID는 16진수만 통과');
  }

  // 1.9.15: 300031 토큰 오류는 삭제가 아니다
  assert.strictEqual(classifyXhsNoinfo({ status: 'noinfo', path: '/404?source=/404/sec_UbKmhtnn?redirectPath=https%3A%2F%2Fwww.xiaohongshu.com%2Fexplore%2F6a1&error_code=300031&error_msg=Sorry' }).kind, 'token');
  assert.strictEqual(classifyXhsNoinfo({ status: 'noinfo', path: '/404?source=%2F404%2Fsec_abc&error_code=300031' }).kind, 'token');
  assert.strictEqual(classifyXhsNoinfo({ status: 'noinfo', path: '/404?source=note&errorCode=-510001' }).kind, 'dead');
  assert.strictEqual(classifyXhsNoinfo({ status: 'noinfo', path: '/explore/6a1', blockedNav: 'https://www.xiaohongshu.com/404?source=/404/sec_x&error_code=300031' }).kind, 'token');
  assert.strictEqual(xhsTokenMissing('https://www.xiaohongshu.com/explore/6a73020a0000000028000911?xsec_source=pc_search'), true);
  assert.strictEqual(xhsTokenMissing('https://www.xiaohongshu.com/explore/6a73020a0000000028000911?xsec_token=ABc=&xsec_source=pc_search'), false);
  assert.strictEqual(xhsTokenMissing('http://xhslink.cn/o/abc'), false);
  assert.strictEqual(xhsTokenMissing('https://www.xiaohongshu.com/user/profile/5f1'), false);
  assert.strictEqual(xhsTokenMissing('https://www.xiaohongshu.com/user/profile/5f1abc/6a73020a0000000028000911?xsec_source=pc_user'), false);
  assert.ok(normalizeXhsUrl('https://www.xiaohongshu.com/explore/6a73020a0000000028000911?xsec_token=ABc%3D&xsec_source=app_share').includes('xsec_token=ABc=&'), '%3D 복원');
  assert.strictEqual(isDeadNoinfo({ status: 'noinfo', path: '/explore' }), true);
  assert.strictEqual(isDeadNoinfo({ status: 'noinfo', path: '/explore?source=404' }), true);
  assert.strictEqual(isDeadNoinfo({ status: 'noinfo', path: '/explore/64abc' }), false);
  assert.strictEqual(isDeadNoinfo({ status: 'ok' }), false);
  assert.strictEqual(isDeadNoinfo(null), false);
  // 1.9.12: /404·errorCode = 삭제, /login·website-login = 차단(삭제 아님)
  assert.strictEqual(isDeadNoinfo({ status: 'noinfo', path: '/404?source=note&errorCode=-510000' }), true);
  assert.strictEqual(isDeadNoinfo({ status: 'noinfo', path: '/login?redirectPath=x' }), false);
  assert.strictEqual(isDeadNoinfo({ status: 'noinfo', path: '/website-login/error' }), false);

  assert.ok(unknownDetail({ status: 'noinfo', path: '/login?redirectPath=x' }).includes('로그인'));
  assert.ok(unknownDetail({ status: 'noinfo', path: '/web-login/captcha' }).includes('보안 검증'));
  assert.ok(unknownDetail({ status: 'noinfo', host: 'www.xiaohongshu.com', path: '/verify' }).includes('보안 검증'));
  assert.ok(unknownDetail({ status: 'err', msg: 'x' }).includes('스크립트'));
  assert.ok(unknownDetail({ status: 'noinfo', host: 'a.com', path: '/x' }).includes('a.com/x'));

  assert.strictEqual(parseCount('1.2万'), 12000);
  assert.strictEqual(parseCount('3457'), 3457);
  assert.strictEqual(parseCount('1,234'), 1234);
  assert.strictEqual(parseCount('12.3万'), 123000);
  assert.strictEqual(parseCount('1亿'), 100000000);
  // 한국어 로케일 단위 — 이 버그가 팔로워 이상값 원인이었음
  assert.strictEqual(parseCount('1.2만'), 12000);
  assert.strictEqual(parseCount('10만'), 100000);
  assert.strictEqual(parseCount('1억'), 100000000);
  assert.strictEqual(parseCount('3천'), 3000);
  assert.strictEqual(parseCount('1만+'), 10000); // 반올림 라벨의 접미 + 무시
  // 영어 로케일 단위
  assert.strictEqual(parseCount('1.5K'), 1500);
  assert.strictEqual(parseCount('2.6M'), 2600000);
  assert.strictEqual(parseCount('1B'), 1000000000);
  assert.strictEqual(parseCount('点赞'), 0);
  assert.strictEqual(parseCount('收藏'), 0);
  assert.strictEqual(parseCount('抢首评'), 0);
  assert.strictEqual(parseCount(''), 0);
  assert.strictEqual(parseCount(null), 0);
  assert.strictEqual(parseCount('0'), 0);

  // 작성자 추출 스크립트 문자열 sanity: 인코딩된 중국어 키가 살아있는지
  assert.ok(DOUYIN_PROFILE_SCRIPT.includes('\\u6296\\u97f3\\u53f7'), 'DOUYIN_PROFILE_SCRIPT에 抖音号 매칭');
  assert.ok(DOUYIN_AUTHOR_SCRIPT.includes('粉丝'), 'DOUYIN_AUTHOR_SCRIPT에 粉丝 매칭');
  assert.ok(EXTRACT_SCRIPT.includes('author'), 'EXTRACT_SCRIPT ok 반환에 author 포함');
  assert.ok(XHS_PROFILE_SCRIPT.includes('redId'), 'XHS_PROFILE_SCRIPT에 redId 추출');
  assert.ok(DOUYIN_PUZZLE_SCRIPT.includes('captcha'), 'DOUYIN_PUZZLE_SCRIPT에 captcha 감지');

  // toHttps: 프로토콜 상대 → https 절대화
  assert.strictEqual(toHttps('//www.douyin.com/user/MS4wx'), 'https://www.douyin.com/user/MS4wx');
  assert.strictEqual(toHttps('https://a.com/x'), 'https://a.com/x');
  assert.strictEqual(toHttps(null), null);
  assert.strictEqual(toHttps(''), null);

  // execJs: 렌더러가 응답 없으면(Promise 영구 미해결) 타임아웃으로 null — 무한 정지 방지.
  // 창이 파괴됐으면 실행 시도조차 안 함.
  (async () => {
    const hangWin = { isDestroyed: () => false, webContents: { executeJavaScript: () => new Promise(() => {}) } };
    assert.strictEqual(await execJs(hangWin, '1', 50), null, '응답 없는 렌더러는 타임아웃 → null');
    const goneWin = { isDestroyed: () => true, webContents: { executeJavaScript: () => { throw new Error('destroyed'); } } };
    assert.strictEqual(await execJs(goneWin, '1', 50), null, '파괴된 창은 null');
    const okWin = { isDestroyed: () => false, webContents: { executeJavaScript: async () => 42 } };
    assert.strictEqual(await execJs(okWin, '1', 1000), 42, '정상 실행은 결과 반환');
    // 2.0.2: 카나리 풀·명시/홈튕김 분리
    {
      const tok = 'xsec_token=ABCDEFG=&xsec_source=pc_feed';
      const a = `https://www.xiaohongshu.com/explore/aaaaaaaaaaaaaaaaaaaaaaaa?${tok}`;
      const b = `https://www.xiaohongshu.com/explore/bbbbbbbbbbbbbbbbbbbbbbbb?${tok}`;
      assert.strictEqual(canarySeed('https://www.xiaohongshu.com/explore/cccccccccccccccccccccccc'), false, '토큰 없는 링크는 카나리 불가');
      assert.strictEqual(canarySeed(a), true);
      assert.strictEqual(canarySeed(b), true);
      assert.strictEqual(canarySeed(a), true, '재시딩은 앞으로 이동(중복 없음)');
      const cands = canaryCandidates();
      assert.strictEqual(cands[0].id, 'aaaaaaaaaaaaaaaaaaaaaaaa', '최근 시딩이 첫 후보');
      assert.strictEqual(cands[1].id, 'bbbbbbbbbbbbbbbbbbbbbbbb');
      assert.ok(cands.length >= 2 + CANARY_URLS.length - canaryDead.size, '정적 폴백이 뒤에 붙음');
      assert.strictEqual(cands.filter((c) => !c.static).length, 2, '풀에 중복 없음');
      for (let i = 0; i < CANARY_POOL_MAX + 5; i++) canarySeed(`https://www.xiaohongshu.com/explore/${String(i).padStart(24, '0')}?${tok}`);
      assert.strictEqual(canaryPool.length, CANARY_POOL_MAX, '풀 상한');
      // 명시 404 vs 홈 튕김
      const d1 = classifyXhsNoinfo({ status: 'noinfo', host: 'www.xiaohongshu.com', path: '/404?source=note&errorCode=-510001' });
      assert.strictEqual(d1.kind, 'dead'); assert.strictEqual(d1.explicit, true, '/404+errorCode는 명시');
      const d2 = classifyXhsNoinfo({ status: 'noinfo', host: 'www.xiaohongshu.com', path: '/' });
      assert.strictEqual(d2.kind, 'dead'); assert.strictEqual(d2.explicit, false, '홈(/) 튕김은 비명시');
      assert.ok(/홈 튕김/.test(d2.detail));
      const d3 = classifyXhsNoinfo({ status: 'noinfo', host: 'www.xiaohongshu.com', path: '/explore' });
      assert.strictEqual(d3.explicit, false, '/explore 홈 튕김은 비명시');
      const d4 = classifyXhsNoinfo({ status: 'noinfo', host: 'www.xiaohongshu.com', path: '/404' });
      assert.strictEqual(d4.explicit, true, '/404 경로는 명시');
      const d5 = classifyXhsNoinfo({ status: 'noinfo', host: 'www.xiaohongshu.com', path: '/explore?source=404' });
      assert.strictEqual(d5.explicit, true, 'explore?source=404는 명시(1.9.12 규칙 유지)');
      const t1 = classifyXhsNoinfo({ status: 'noinfo', host: 'www.xiaohongshu.com', path: '/404?source=/404/sec_x?redirectPath=y&error_code=300031' });
      assert.strictEqual(t1.kind, 'token', '300031은 여전히 token');
    }
    // 2.0.8 도우인: 공유 문구 섞인 셀 → 첫 토큰만, 단축 링크 풀림 판정
  assert.strictEqual(normalizeDouyinUrl('https://v.douyin.com/hvE_8jpIPeY/ :3pm E@h.Bg foD:/ 08/10'), 'https://v.douyin.com/hvE_8jpIPeY/');
  assert.strictEqual(douyinResolvedId('https://v.douyin.com/hvE_8jpIPeY/').id, undefined);
  assert.deepStrictEqual(douyinResolvedId('https://www.douyin.com/video/7697190272745176394?prev=1'), { id: '7697190272745176394' });
  assert.deepStrictEqual(douyinResolvedId('https://www.douyin.com/jingxuan?modal_id=7671955390250745723'), { foreign: true }, '피드 modal_id는 원 영상이 아니다');
  assert.deepStrictEqual(douyinResolvedId('about:blank'), {});

  // 2.0.9: 도우인 공유 페이지 판정
  {
    const page = (inner) => `<html><script>window._ROUTER_DATA = ${JSON.stringify({ loaderData: { video_layout: null, 'video_(id)/page': inner } })}</script></html>`;
    const item = (id, st, author) => ({ aweme_id: id, desc: '제목 "따옴표" {중괄호} \\ 역슬래시', statistics: st, author: author || { nickname: '닉', unique_id: 'derna_01', short_id: '65420944235' } });
    const A = '7706842192447194850', B = '7703566199463906600';
    const ok = parseDouyinShare(page({ itemId: A, videoInfoRes: { status_code: 0, filter_list: [], item_list: [item(A, { digg_count: 2, comment_count: 0, collect_count: 5, share_count: 1, play_count: 0 })] } }), A);
    assert.deepStrictEqual({ kind: ok.kind, id: ok.id, like: ok.like, save: ok.save, cmt: ok.cmt }, { kind: 'ok', id: A, like: 2, save: 5, cmt: 0 });
    assert.deepStrictEqual(ok.author, { nickname: '닉', fans: null, profileUrl: null, douyinId: 'derna_01' });
    // 抖音号이 비면 short_id, short_id '0'은 아이디가 아니다
    assert.strictEqual(parseDouyinShare(page({ itemId: A, videoInfoRes: { item_list: [item(A, { digg_count: 1 }, { nickname: 'x', unique_id: '', short_id: '0' })] } }), A).author.douyinId, null);
    // 저장·댓글 키가 없으면 0이 아니라 null(없는 값을 만들지 않는다)
    const part = parseDouyinShare(page({ itemId: A, videoInfoRes: { item_list: [item(A, { digg_count: 7 })] } }), A);
    assert.deepStrictEqual([part.like, part.save, part.cmt], [7, null, null]);
    // 다른 게시물의 수치는 돌려주지 않는다
    assert.strictEqual(parseDouyinShare(page({ itemId: A, videoInfoRes: { item_list: [item(B, { digg_count: 99 })] } }), A).kind, 'unknown');
    // 삭제 명시 / 그 밖의 사유는 삭제가 아니다
    const del = parseDouyinShare(page({ itemId: B, videoInfoRes: { filter_list: [{ aweme_id: B, filter_reason: 'author_level_ban&status_deleted' }], item_list: [] } }), B);
    assert.deepStrictEqual(del, { kind: 'deleted', id: B, reason: 'author_level_ban&status_deleted' });
    assert.strictEqual(parseDouyinShare(page({ itemId: B, videoInfoRes: { filter_list: [{ aweme_id: B, filter_reason: 'status_self_see' }], item_list: [] } }), B).kind, 'hidden');
    assert.strictEqual(parseDouyinShare(page({ itemId: B, videoInfoRes: { filter_list: [{ aweme_id: A, filter_reason: 'status_deleted' }], item_list: [] } }), B).kind, 'unknown', '남의 삭제 사유로 판정하지 않는다');
    // 익명 쿠키 전: 본문 없음 → empty / 형식이 다르면 unknown
    assert.strictEqual(parseDouyinShare(page({ itemId: A, webId: '1' }), A).kind, 'empty');
    assert.strictEqual(parseDouyinShare('<html>验证码</html>', A).kind, 'unknown');
    assert.strictEqual(parseDouyinShare('window._ROUTER_DATA = {"loaderData":{', A).kind, 'unknown');
    assert.strictEqual(parseDouyinShare(page({ itemId: A, videoInfoRes: { item_list: [item(A, { digg_count: '2' })] } }), A).kind, 'unknown', '숫자가 아닌 수치는 쓰지 않는다');

    // fetchDouyinShare: 첫 응답 빈 본문+쿠키 → 쿠키로 재요청 / 단축 링크는 풀린 주소에서 ID / HTTP 오류·예외는 unknown
    const calls = [];
    const mkRes = (status, url, html, cookies) => ({ status, url, headers: { getSetCookie: () => cookies || [] }, text: async () => html });
    const live = page({ itemId: A, videoInfoRes: { filter_list: [], item_list: [item(A, { digg_count: 3, comment_count: 1, collect_count: 0 })] } });
    const fake = async (u, o) => {
      calls.push({ u, cookie: o.headers.Cookie || '' });
      if (/v\.douyin\.com/.test(u)) return mkRes(200, `https://www.iesdouyin.com/share/video/${A}/?region=KR`, o.headers.Cookie ? live : page({ itemId: A }), ['ttwid=abc123; Path=/; HttpOnly']);
      if (u.includes(B)) return mkRes(403, u, '');
      return mkRes(200, u, o.headers.Cookie ? live : page({ itemId: A }), ['ttwid=abc123; Path=/; HttpOnly']);
    };
    douyinShareCookie = '';
    const r1 = await fetchDouyinShare(`https://www.douyin.com/user/self?modal_id=${A}`, { fetchImpl: fake });
    assert.deepStrictEqual([r1.kind, r1.like, r1.cmt, r1.save, r1.id], ['ok', 3, 1, 0, A]);
    assert.deepStrictEqual(calls.map((c) => c.cookie), ['', 'ttwid=abc123'], '빈 본문이면 받은 쿠키로 재요청(본문이 오면 멈춘다)');
    assert.ok(calls.every((c) => c.u === `https://www.iesdouyin.com/share/video/${A}/`));
    douyinShareCookie = '';
    const r2 = await fetchDouyinShare('https://v.douyin.com/AbCdEf/ 复制此链接', { fetchImpl: fake });
    assert.deepStrictEqual([r2.kind, r2.id, r2.like], ['ok', A, 3], '단축 링크');
    assert.strictEqual((await fetchDouyinShare(`https://www.douyin.com/video/${B}`, { fetchImpl: fake })).kind, 'unknown');
    assert.strictEqual((await fetchDouyinShare(`https://www.douyin.com/video/${A}`, { fetchImpl: async () => { throw new Error('net'); } })).kind, 'unknown');
    assert.strictEqual((await fetchDouyinShare('https://www.douyin.com/user/MS4wLjAB', { fetchImpl: fake })).kind, 'unknown', '게시물 ID 없는 링크는 요청하지 않는다');
    // 쿠키가 세 번째 응답에야 오는 경우(실측): 빈 본문이면 쿠키 없이도 다시 요청해 네 번째에 수치를 얻는다. 끝내 비면 unknown.
    douyinShareCookie = '';
    let n = 0;
    const late = async (u, o) => { n++; return mkRes(200, u, o.headers.Cookie ? live : page({ itemId: A }), n >= 3 ? ['ttwid=late1; Path=/'] : []); };
    const r3 = await fetchDouyinShare(`https://www.douyin.com/video/${A}`, { fetchImpl: late, emptyWaitMs: 0 });
    assert.deepStrictEqual([r3.kind, r3.like, n], ['ok', 3, 4], '쿠키가 늦게 와도 재요청으로 수치를 얻는다');
    douyinShareCookie = '';
    n = 0;
    const never = async (u) => { n++; return mkRes(200, u, page({ itemId: A }), []); };
    assert.strictEqual((await fetchDouyinShare(`https://www.douyin.com/video/${A}`, { fetchImpl: never, emptyWaitMs: 0 })).kind, 'unknown');
    assert.strictEqual(n, 4, '빈 본문 재요청은 3회까지만');
    douyinShareCookie = '';
  }
  // blankPage(2.0.10): 약속이 풀려도 주소가 about:blank가 아니면 다시 비운다(실제 창 없이 가짜로 검사).
  {
    const mk = (blankAfterLoads) => {
      const w = { loads: 0, isDestroyed: () => false };
      return { w, opts: { load: async (x) => { x.loads++; }, isBlank: (x) => x.loads >= blankAfterLoads, wait: async () => {} } };
    };
    const a = mk(1);
    assert.strictEqual(await blankPage(a.w, a.opts), true);
    assert.strictEqual(a.w.loads, 1, '바로 비워지면 한 번만 연다');
    const b = mk(3);
    assert.strictEqual(await blankPage(b.w, b.opts), true);
    assert.strictEqual(b.w.loads, 3, '안 비워졌으면 다시 비운다');
    const c = mk(99);
    assert.strictEqual(await blankPage(c.w, c.opts), false);
    assert.strictEqual(c.w.loads, BLANK_TRIES, '끝내 못 비우면 상한에서 멈춘다(무한 반복 없음)');
    assert.strictEqual(await blankPage(null), false);
    assert.strictEqual(await blankPage({ isDestroyed: () => true }), false);
    let checks = 0;
    const d = { loads: 0, isDestroyed: () => false };
    assert.strictEqual(await blankPage(d, { load: async (x) => { x.loads++; }, isBlank: () => ++checks >= 3, wait: async () => {} }), true);
    assert.strictEqual(d.loads, 1, '주소가 조금 늦게 바뀌면 다시 열지 않고 기다린다');
  }
  console.log('collector.js 셀프테스트 통과');
  })();
}

const C = require('./xhs_core');
const T = [];
const eq = (a, b, m) => T.push([JSON.stringify(a) === JSON.stringify(b), m, a, b]);
// normalize
eq(C.normalizeXhsUrl('https://www.xiaohongshu.com/discovery/item/6a86dcc00000000002003c00?source=webshare&xhsshare=pc_web&xsec_token=CBaWly2Mi8c8lySO-gyld1a6V5nr9FcCfzebSwSGxidDw=&xsec_source=pc_share').url,
   'https://www.xiaohongshu.com/explore/6a86dcc00000000002003c00?xsec_token=CBaWly2Mi8c8lySO-gyld1a6V5nr9FcCfzebSwSGxidDw=&xsec_source=pc_share', 'discovery/item → explore');
eq(C.normalizeXhsUrl('https://www.xiaohongshu.com/user/profile/69549b95000000003202539b/6a9141210000000011022c8c?xsec_token=AB3l&xsec_source=pc_user').noteId, '6a9141210000000011022c8c', 'user/profile/<uid>/<note> → 마지막 id');
eq(C.normalizeXhsUrl('https://www.xiaohongshu.com/user/profile/5f2803ce000000000100750b').bad, 'profile_link', '프로필 링크');
eq(C.normalizeXhsUrl('https://www.xiaohongshu.com/404?source=note&noteId=6a87105d0000000008011822&errorCode=-510001').bad, 'error_page_link', '404 주소');
eq(C.normalizeXhsUrl('https://www.rednote.com/explore/6a7467eb0000000008009c01?xsec_token=ABG&xsec_source=pc_search').noteId, '6a7467eb0000000008009c01', 'rednote');
eq(C.normalizeXhsUrl('https://www.xiaohongshu.com/explore/6a311660000000000702913a').hasToken, false, '토큰 없는 링크');
eq(C.normalizeDouyinUrl('https://www.douyin.com/user/self?from_tab_name=main&modal_id=7669709133017282747').url, 'https://www.douyin.com/video/7669709133017282747', 'douyin user/self');
eq(C.normalizeDouyinUrl('https://www.douyin.com/note/7672689950660761275').url, 'https://www.douyin.com/video/7672689950660761275', 'douyin note');
eq(C.normalizeDouyinUrl('https://v.douyin.com/ntKMFEcqXG4/ :2pm 07/12 mqE:/').short, true, 'douyin 단축');
// classify (실측 URL)
eq(C.classifyXhs('https://www.xiaohongshu.com/explore/6a912fc90000000010035c73?xsec_token=x', {r:'OK',like:'5',comment:'',collect:'5'}), {kind:'ok',like:5,comment:0,collect:5,title:undefined}, 'OK 빈문자열=0');
eq(C.classifyXhs('https://www.xiaohongshu.com/explore?source=404', {r:'NO_NOTE'}).kind, 'deleted', 'explore?source=404');
eq(C.classifyXhs('https://www.xiaohongshu.com/404?source=note&noteId=6a884cf10000000033009775&errorCode=-510000&xsec_token=CB', {r:'NO_STATE'}), {kind:'deleted',reason:'-510000'}, '/404 errorCode');
eq(C.classifyXhs('https://www.xiaohongshu.com/login?redirectPath=http%3A%2F%2Fwww.xiaohongshu.com%2Fexplore%2F6a882641', {r:'NO_NOTE'}).kind, 'login', '/login');
eq(C.classifyXhs('https://www.xiaohongshu.com/website-login/error?redirectPath=https://www.xiaohongshu.com/explore?source=webshare&uuid=9b67&error_code=300011&error_msg=Account%20exception&rejectUrl=edith', {r:'NO_STATE'}), {kind:'risk',code:'300011'}, 'website-login/error 300011');
eq(C.classifyDouyin('https://www.douyin.com/jingxuan?modal_id=7680882940624112923', {r:'OK',like:44600}, '7669709133017282747').kind, 'redirected', 'douyin 남의 영상 리다이렉트');
eq(C.classifyDouyin('https://www.douyin.com/note/7670474068029880825', {r:'OK',like:0,comment:0,collect:0}, '7670474068029880825').kind, 'ok', 'douyin note 리다이렉트는 정상');
// decideXhs 판정 트리 (모의 openAndProbe)
(async () => {
  const mk = map => async url => map[url] || map.default;
  const OKP = { finalUrl: 'https://www.xiaohongshu.com/explore/x', probe: { r: 'OK', like: '1', comment: '', collect: '' } };
  const LOGIN = { finalUrl: 'https://www.xiaohongshu.com/login?redirectPath=x', probe: { r: 'NO_NOTE' } };
  const RISK = { finalUrl: 'https://www.xiaohongshu.com/website-login/error?error_code=300011', probe: { r: 'NO_STATE' } };
  const cn = C.CANARY_URLS[0];
  let s = { reqs: 0, canaries: [...C.CANARY_URLS] };
  eq((await C.decideXhs({ url: 'T' }, mk({ T: LOGIN, default: OKP }), s)).action, 'write_login_required', '게시물 로그인벽(카나리 정상)');
  s = { reqs: 0, canaries: [...C.CANARY_URLS] };
  eq((await C.decideXhs({ url: 'T' }, mk({ default: LOGIN }), s)).action, 'rotate', '세션 한도(카나리도 /login)');
  s = { reqs: 0, canaries: [...C.CANARY_URLS] };
  eq((await C.decideXhs({ url: 'T' }, mk({ T: RISK, default: OKP }), s)).action, 'write_deleted', '300011 게시물 단위 → 삭제');
  s = { reqs: 0, canaries: [...C.CANARY_URLS] };
  eq((await C.decideXhs({ url: 'T' }, mk({ default: RISK }), s)).action, 'stop_risk', '300011 카나리도 → 종료');
  s = { reqs: 0, canaries: [...C.CANARY_URLS] };
  const DEL = { finalUrl: 'https://www.xiaohongshu.com/explore?source=404', probe: { r: 'NO_NOTE' } };
  await C.decideXhs({ url: 'T' }, mk({ T: LOGIN, [cn]: DEL, default: OKP }), s);
  eq(s.canaries.includes(cn), false, '404 카나리 자동 제외');
  // ── 2026-09-04 야간 실측 반영분 ──────────────────────────────
  eq(C.classifyXhs("https://www.xiaohongshu.com/404?source=/404/sec_UbKmhtnn?redirectPath=x&error_code=300031&error_msg=Sorry&verifyMsg=", { r: 'NO_STATE' }),
     { kind: 'token_error', code: '300031' }, '300031 → 토큰오류(삭제 아님)');
  eq(C.normalizeXhsUrl('https://www.xiaohongshu.com/explore/67c52c6a000000000e01d880?xsec_token=YBiD%3D&xsec_source=app_share').url,
     'https://www.xiaohongshu.com/explore/67c52c6a000000000e01d880?xsec_token=YBiD=&xsec_source=app_search'.replace('app_search','app_share'), '토큰 %3D 복원');
  s = { reqs: 0, canaries: [...C.CANARY_URLS] };
  const SEC = { finalUrl: 'https://www.xiaohongshu.com/404?source=/404/sec_ab?error_code=300031', probe: { r: 'NO_STATE' } };
  eq((await C.decideXhs({ url: 'T' }, mk({ T: SEC, default: OKP }), s)).action, 'write_link_error', '토큰오류 → 링크오류(카나리 안 봄)');
  eq(s.reqs, 1, '토큰오류는 요청 1건만 소모');
  // 워밍업 튕김: 새 세션 첫 건이 /login 이어도 재시도해서 정상이면 OK
  s = { reqs: 0, canaries: [...C.CANARY_URLS] };
  let nth = 0;
  const warm = async () => (++nth === 1 ? LOGIN : OKP);
  eq((await C.decideXhs({ url: 'T' }, warm, s)).action, 'write_ok', '워밍업 튕김 → 재시도 후 정상');

  let fail = 0; for (const [ok, m, a, b] of T) { console.log((ok ? 'PASS ' : 'FAIL ') + m); if (!ok) { fail++; console.log('  got', JSON.stringify(a), 'want', JSON.stringify(b)); } }
  console.log(`${T.length - fail}/${T.length} passed`); process.exit(fail ? 1 : 0);
})();

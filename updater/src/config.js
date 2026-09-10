'use strict';

const fs = require('fs');
const path = require('path');

// 빠른 추가용 프리셋. 이 host에 매칭되는 URL로 관리 대상 사이트를 추가하면 수집 창과
// 같은 partition을 쓰도록 고정 — partition이 관리 대상 판정(managedXhs/managedDouyin) 기준.
const PRESET_SITES = [
  { id: 'xhs', name: '샤오홍슈', url: 'https://www.xiaohongshu.com', partition: 'persist:xhs', cookieName: 'web_session', hosts: ['xiaohongshu.com', 'xhslink.com', 'xhslink.cn', 'rednote.com'] },
  { id: 'douyin', name: '도우인', url: 'https://www.douyin.com', partition: 'persist:douyin', cookieName: 'sessionid', hosts: ['douyin.com'] },
];

const DEFAULTS = {
  scheduleTime: '09:00',
  scheduleEnabled: true,
  masterSheetId: '17kM5Y8pDEsbfOfx_06labexKV2-13CzhrF2FKfAsjYk',
  // 1.8.3: 마스터 시트 프리셋 목록 [{name, id}] — UI 드롭다운으로 선택. masterSheetId가 활성 마스터.
  masters: [],
  // 1.8.8: 순차 작업 큐 [{name, masterSheetId, masterTab, rangeStartYear, rangeStartMonth,
  //         rangeEndMode, rangeEndYear, rangeEndMonth, runMode}] — 위에서부터 한 작업씩 순차 실행.
  //         동시 실행 없음(차단 회피 페이싱 유지). 병원 선택은 저장하지 않음(전체 대상).
  queue: [],
  // 1.8.9: 업데이트 확인용 GitHub 공개 저장소 "owner/repo". 빈 값이면 확인 안 함.
  updateRepo: '',
  // 1.9.0: 실행 상태 공유용 시트 ID. 빈 값이면 상태 공유 안 함(기존과 동일 동작).
  statusSheetId: '',
  // 1.9.3: 슬랙 진행 알림(Incoming Webhook). URL이 비면 알림 안 함.
  //  - 진행 알림은 slackHourStart~slackHourEnd(KST) 사이에서만, slackStepPct(%) 단위로.
  //  - 시작/완료/실패는 시간대와 무관하게 항상 1회.
  slackWebhookUrl: '',
  slackHourStart: 9,
  slackHourEnd: 19,
  slackStepPct: 10,
  // 1.9.4: 슬랙 알림 끝에 붙일 대시보드 주소(Vercel). 비면 링크 줄 생략.
  dashboardUrl: '',
  // 2.0.0: LABL DB 연동(테스트 단계). 기본 꺼짐 — 켜기 전까지 1.9.16과 동작이 완전히 같다.
  //  · dbSyncEnabled: 관측 이벤트를 만들고 서버로 보낼지. false면 outbox조차 만들지 않는다.
  //  · ingestBaseUrl: 서버 담당자가 확정해 주는 수신 API 주소(LABL_INGEST_BASE_URL).
  //    Vercel Preview처럼 접근 보호가 걸린 주소를 그대로 넣으면 안 된다 — 수집 전용 경로를 받아 넣는다.
  //  · ingestDryRun: true면 관측을 outbox에 쌓기만 하고 실제 전송은 하지 않는다(연결 전 리허설용).
  //  · 토큰은 여기 두지 않는다. OS 보안 저장소(src/ingest-token.js)에 따로 보관한다.
  dbSyncEnabled: false,
  ingestBaseUrl: '',
  ingestDryRun: false,
  // 1.9.14: 도우인 재방문 간격. 전체 실행에서 도우인 행은 (a) 수집상태가 비었거나 실패 표시이거나
  //  (b) 게시일이 douyinRecentDays일 이내이거나 (c) 마지막 성공 수집이 douyinRefreshDays일 이전일 때만
  //  방문한다. 그 외(최근에 성공 수집한 오래된 게시물)는 이전 스탬프를 유지하고 건너뛴다 → 요청량·퍼즐 감소.
  //  douyinRefreshDays=0 이면 종전처럼 매번 전량 방문.
  douyinRefreshDays: 7,
  douyinRecentDays: 14,
  masterTab: '', // 빈 값 = 현재 월 탭 자동
  rangeStartYear: null,   // 기간 시작 연도(예: 2026). null → 현재 연도
  rangeStartMonth: 1,     // 기간 시작 월(1~12)
  rangeEndMode: 'current',// 'current'(이번 연·월까지 자동) | 'fixed'
  rangeEndYear: null,     // rangeEndMode='fixed'일 때 끝 연도
  rangeEndMonth: null,    // rangeEndMode='fixed'일 때 끝 월(1~12)
  // 맥: 개발용 하드코딩 경로. 윈도우: 빈 값 → 사용자가 UI 파일선택으로 지정.
  serviceKeyPath: process.platform === 'darwin' ? '/Users/user/Workspace/HosMKT/hosmkt-updater/hosmkt-service.json' : '',
  showBrowser: true,
  // 1.9.9: 차단 회피 페이싱 구간 — 'fast'(1.5~3.5s) | 'normal'(3~6s, 기본) | 'slow'(5~10s) | 'veryslow'(8~15s).
  //  값 상세는 collector.js PACING_PROFILES. 자주 차단되면 한 단계 느리게.
  pacingProfile: 'normal',
  // 1.9.11: 월 작업/큐 작업 사이 휴식(분) — IP 요청량을 시간으로 분산해 위험제어 문턱을 낮춤. 0=휴식 없음.
  interRestMin: 3,
  // 1.9.13: 게스트 세션 생성 상한(시간당). 짧은 시간에 새 세션을 너무 만들면 상위 위험제어(300011).
  sessionCapPerHour: 6,
  runMode: 'full', // 실행 스코프: 'full'(전체) | 'incompleteRecheck'(미완+삭제재검) | 'incomplete'(미완성만) | 'deletedRecheck'(삭제 전수 재검)
  loginSites: [], // 관리 대상 사이트(키명은 저장 파일 호환 위해 유지). 비어 있으면 수집할 대상이 없음.
};

// ponytail: electron require를 함수 안으로 미뤄 plain node에서도 로드 가능
function configPath() {
  const { app } = require('electron');
  return path.join(app.getPath('userData'), 'config.json');
}

// DEFAULTS 병합: 저장 config에 falsy serviceKeyPath가 있으면 기본 경로로 폴백.
function mergeDefaults(saved) {
  const merged = { ...DEFAULTS, ...saved };
  if (!merged.serviceKeyPath) merged.serviceKeyPath = DEFAULTS.serviceKeyPath;
  if (!Array.isArray(merged.loginSites)) merged.loginSites = [];
  if (!Array.isArray(merged.masters)) merged.masters = [];
  if (!Array.isArray(merged.queue)) merged.queue = [];
  return merged;
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    return mergeDefaults(JSON.parse(raw));
  } catch (e) {
    // 파일 없음/파손 → 기본값. 손상 시 다음 저장에서 덮어씀.
    return { ...DEFAULTS };
  }
}

function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch };
  // 원자적 쓰기: 도중 크래시로 config.json이 잘려 loginSites 등이 통째로 초기화되는 것 방지
  const p = configPath();
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, p);
  return next;
}

module.exports = { DEFAULTS, PRESET_SITES, loadConfig, saveConfig, configPath, mergeDefaults };

// ---------- 셀프테스트 ----------
if (require.main === module) {
  const assert = require('assert');

  // loginSites 없음 → 빈 목록(복원 없음)
  const a = mergeDefaults({});
  assert.deepStrictEqual(a.loginSites, []);

  // 저장본 그대로 유지, 보충/복원 없음
  const b = mergeDefaults({ loginSites: [{ id: 'foo', name: 'Foo', url: 'https://foo.com', partition: 'persist:site-foo' }] });
  assert.deepStrictEqual(b.loginSites.map((s) => s.id), ['foo']);

  // loginSites가 배열이 아니면 빈 배열로 정규화
  const c = mergeDefaults({ loginSites: null });
  assert.deepStrictEqual(c.loginSites, []);

  console.log('config.js 셀프테스트 통과');
}

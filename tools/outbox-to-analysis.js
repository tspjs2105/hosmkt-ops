'use strict';
// 일회성 변환: DB 연동 보관함(outbox/events.jsonl + archive/sent-*.jsonl)의 관측 이력을
// 분석용 기록(analysis/observations-YYYY-MM.jsonl, src/obs-log.js 와 같은 모양)으로 옮긴다.
// 원본은 읽기만 한다. 다시 돌려도 중복되지 않는다(변환분은 src:'outbox' 표시 — 매번 그 줄만 새로 쓴다).
//
// 사용: node tools/outbox-to-analysis.js <userData 폴더> [병원 대응표.json] [출력 폴더]
//   병원 대응표: { "<spreadsheet_id>": { "hospital": "더나", "month_tab": "26년 11월" }, ... } (없으면 병원명 빈칸)
//   출력 폴더 기본값: <userData>/analysis
// 갱신기가 수집 중일 때는 돌리지 말 것(보관함이 쓰이는 중).

const fs = require('fs');
const path = require('path');

const [userData, mapPath, outArg] = process.argv.slice(2);
if (!userData) { console.error('사용: node tools/outbox-to-analysis.js <userData 폴더> [병원 대응표.json] [출력 폴더]'); process.exit(1); }
const outDir = outArg || path.join(userData, 'analysis');
const hospMap = mapPath && fs.existsSync(mapPath) ? JSON.parse(fs.readFileSync(mapPath, 'utf8')) : {};

const KST = 9 * 60 * 60 * 1000;
const KIND_FROM_STATUS = { success: 'ok', partial: 'ok', not_found: 'deleted', login_required: 'login_required', blocked: 'blocked', error: 'unverified' };
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null);

// 보관함 복원: add 줄에 state 줄을 덮어 최종 상태를 만든다(outbox.js 와 같은 방식).
const recs = new Map();
function readJsonl(file, onLine) {
  if (!fs.existsSync(file)) return 0;
  let n = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch (err) { continue; } // 잘린 줄은 건너뛴다
    onLine(e); n++;
  }
  return n;
}
const mainLines = readJsonl(path.join(userData, 'outbox', 'events.jsonl'), (e) => {
  if (e.t === 'add' && e.rec && e.rec.event_id) recs.set(e.rec.event_id, e.rec);
  else if (e.t === 'state' && recs.has(e.event_id)) Object.assign(recs.get(e.event_id), e.patch || {});
});
let archLines = 0;
const archDir = path.join(userData, 'outbox', 'archive');
if (fs.existsSync(archDir)) {
  for (const f of fs.readdirSync(archDir).filter((x) => /^sent-.*\.jsonl$/.test(x)).sort()) {
    archLines += readJsonl(path.join(archDir, f), (e) => {
      const rec = e.rec || e;
      if (rec && rec.event_id && rec.payload && !recs.has(rec.event_id)) recs.set(rec.event_id, rec);
    });
  }
}

const byMonth = new Map();
let named = 0;
for (const r of recs.values()) {
  const p = r.payload || {};
  if (!p.observed_at || !p.platform) continue;
  const t = new Date(p.observed_at);
  if (Number.isNaN(t.getTime())) continue;
  const date = new Date(t.getTime() + KST).toISOString().slice(0, 10);
  const src = p.source || {};
  const meta = r.meta || {};
  const kind = meta.kind || KIND_FROM_STATUS[p.status] || null;
  const m = p.metrics || {};
  const h = hospMap[src.spreadsheet_id] || null;
  if (h) named++;
  const out = {
    at: t.toISOString(), date, run_id: p.run_id || null,
    month_tab: h ? h.month_tab || null : null, hospital: h ? h.hospital || null : null,
    tab: meta.sheet_title || null, row: src.row != null ? src.row : null,
    platform: p.platform, post_id: p.platform_post_id != null ? String(p.platform_post_id) : null,
    kind, likes: kind === 'ok' ? num(m.likes) : null, saves: kind === 'ok' ? num(m.saves) : null, comments: kind === 'ok' ? num(m.comments) : null,
    detail: meta.detail || null, spreadsheet_id: src.spreadsheet_id || null, sheet_gid: src.sheet_id != null ? src.sheet_id : null,
    v: p.collector_version || null, src: 'outbox',
  };
  const key = date.slice(0, 7);
  if (!byMonth.has(key)) byMonth.set(key, []);
  byMonth.get(key).push(out);
}

fs.mkdirSync(outDir, { recursive: true });
let total = 0;
for (const [month, list] of [...byMonth.entries()].sort()) {
  list.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const file = path.join(outDir, `observations-${month}.jsonl`);
  // 이미 있는 파일에서는 갱신기가 직접 남긴 줄(src 없음)만 살리고, 변환분은 새로 쓴다.
  const keep = [];
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { if (JSON.parse(line).src !== 'outbox') keep.push(line); } catch (e) { keep.push(line); }
    }
  }
  const body = list.map((x) => JSON.stringify(x)).concat(keep).join('\n') + '\n';
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, body, 'utf8');
  fs.renameSync(tmp, file);
  total += list.length;
  console.log(`${path.basename(file)}: 변환 ${list.length}줄 · 기존 유지 ${keep.length}줄`);
}
console.log(`보관함 ${mainLines}줄 + 보관 완료 ${archLines}줄 → 관측 ${recs.size}건 → 변환 ${total}건 (병원명 채움 ${named}건) → ${outDir}`);

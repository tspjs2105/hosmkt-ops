'use strict';

// 진행 저널(progress.json) + 영구 로그(run.log).
// 실행이 중간에 끊겨도 다음 실행에서 완료된 병원을 건너뛰고 이어할 수 있게 함.

const fs = require('fs');
const path = require('path');

const LOG_MAX_BYTES = 5 * 1024 * 1024; // 5MB 넘으면 뒤 절반만 유지
const DEFAULT_TAIL_LINES = 300;

// ponytail: config.js와 동일 패턴 — electron require를 함수 안으로 미뤄 plain node에서도 로드 가능
function userDataDir() {
  const { app } = require('electron');
  return app.getPath('userData');
}

function progressPath() {
  return path.join(userDataDir(), 'progress.json');
}

function runLogPath() {
  return path.join(userDataDir(), 'run.log');
}

// ---------- progress ----------
function loadProgress() {
  try {
    return JSON.parse(fs.readFileSync(progressPath(), 'utf8'));
  } catch (e) {
    return null;
  }
}

function saveProgress(p) {
  // 원자적 쓰기: 병원마다 저장되므로 크래시 타이밍과 겹치면 파손 → 이어하기 무효화 방지
  const dest = progressPath();
  const tmp = dest + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2), 'utf8');
  fs.renameSync(tmp, dest);
  return p;
}

function clearProgress() {
  try {
    fs.unlinkSync(progressPath());
  } catch (e) {
    // 없으면 무시
  }
}

// 이어하기 가능 여부: 저널 존재 && 미완료 && 같은 날짜.
function isResumable(p, todayStr) {
  return !!p && !p.finished && p.date === todayStr;
}

// ---------- run.log ----------
function appendRunLog(line) {
  try {
    fs.appendFileSync(runLogPath(), line + '\n', 'utf8');
    truncateIfLarge();
  } catch (e) {
    // 로그 실패는 실행을 막지 않음
  }
}

// 5MB 초과 시 뒤 절반만 남김(오래된 앞부분 버림).
function truncateIfLarge() {
  const p = runLogPath();
  let size;
  try {
    size = fs.statSync(p).size;
  } catch (e) {
    return;
  }
  if (size <= LOG_MAX_BYTES) return;
  const content = fs.readFileSync(p, 'utf8');
  fs.writeFileSync(p, tailHalf(content), 'utf8');
}

// 순수 함수: 문자열의 뒤 절반(라인 경계 정렬)을 반환.
function tailHalf(content) {
  const cut = Math.floor(content.length / 2);
  const nl = content.indexOf('\n', cut);
  return nl === -1 ? content.slice(cut) : content.slice(nl + 1);
}

function readRunLogTail(maxLines = DEFAULT_TAIL_LINES) {
  let content;
  try {
    content = fs.readFileSync(runLogPath(), 'utf8');
  } catch (e) {
    return [];
  }
  return tailLines(content, maxLines);
}

// 순수 함수: 마지막 빈 줄 제거 후 뒤에서 maxLines개 라인 반환.
function tailLines(content, maxLines) {
  const lines = content.split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-maxLines);
}

module.exports = {
  progressPath,
  runLogPath,
  loadProgress,
  saveProgress,
  clearProgress,
  isResumable,
  appendRunLog,
  readRunLogTail,
  tailHalf,
  tailLines,
};

// ---------- 셀프테스트 ----------
if (require.main === module) {
  const assert = require('assert');

  // isResumable
  const today = '2026-07-06';
  assert.strictEqual(isResumable(null, today), false);
  assert.strictEqual(isResumable({ date: today, finished: false }, today), true);
  assert.strictEqual(isResumable({ date: today, finished: true }, today), false);
  assert.strictEqual(isResumable({ date: '2026-07-05', finished: false }, today), false);

  // tailLines: 뒤에서 N개, 마지막 빈 줄 무시
  assert.deepStrictEqual(tailLines('a\nb\nc\n', 2), ['b', 'c']);
  assert.deepStrictEqual(tailLines('a\nb\nc', 5), ['a', 'b', 'c']);
  assert.deepStrictEqual(tailLines('', 3), []);

  // tailHalf: 라인 경계에서 자르고 뒤 절반
  const half = tailHalf('line1\nline2\nline3\nline4\n');
  assert.ok(!half.includes('line1'), 'tailHalf drops early lines');
  assert.ok(half.endsWith('line4\n'), 'tailHalf keeps tail');
  assert.ok(half.split('\n')[0].length > 0, 'tailHalf starts at a line boundary');

  console.log('journal.js 셀프테스트 통과');
}

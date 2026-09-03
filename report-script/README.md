# report-script — 수집상태 자동집계 (Google Apps Script)

보고서 시트 `수집상태_상세보고서_26년 버전`(1fzhxEn7-5R3_Ck60OYhH6Uv2aCeVNGQTjQ5i1OqxtJA)에 컨테이너 바인딩된 스크립트.
스크립트 ID `1PyYFbQwea4LqQ6LOGljtSyKt7FXBCKHhbxSf1hz9ciWzYyttV61ioTR6`.

## 최초 1회 (사용자 PC)
1. Node LTS 설치 → `npm i -g @google/clasp`
2. https://script.google.com/home/usersettings 에서 "Google Apps Script API" 켜기
3. `clasp login` (tspjs21@gmail.com)
4. 이 폴더에서 `clasp clone 1PyYFbQwea4LqQ6LOGljtSyKt7FXBCKHhbxSf1hz9ciWzYyttV61ioTR6 --rootDir .` → `Code.js`, `appsscript.json` 생성
5. 비밀값 점검: `grep -n "hooks.slack.com" Code.js` — 실제 웹훅 URL이 코드에 있으면 PropertiesService로 옮긴 뒤 커밋

## 이후
- 수정 → `git commit` → `clasp push` → 시트 메뉴 `🔄 수집상태 > 전체 새로고침`(분류 규칙 변경은 전체 새로고침 필요, 약 8분)
- `.clasp.json`(스크립트ID)은 커밋, `~/.clasprc.json`(토큰)은 절대 커밋 금지

## 대기 중 패치 — v3.5 `로그인필요` 상태 (2026-09-03)
HosMKT 1.9.13이 수집상태에 `로그인필요 YYYY-MM-DD HH:mm`을 쓴다. 현재 스크립트는 접두어 목록에 없어 **수집됨으로 오집계**하고 최신 수집시각을 오염시킨다(코드 확인: splitDeleted_ 669행, collected 507행, done++ 748행, tsKey_ 1185행). 패치 내용은 `patches/v3.5-login-required.md` 참고.

@echo off
setlocal
cd /d "%~dp0"
where git >nul 2>&1 || (echo git not found. Install Git for Windows: https://git-scm.com/download/win & pause & exit /b 1)
if exist hosmkt-ops\.git (
  echo [1/2] updating existing repo from bundle...
  cd hosmkt-ops
  git fetch "%~dp0hosmkt-ops.bundle" main --tags || (echo fetch failed & pause & exit /b 1)
  git merge --ff-only FETCH_HEAD || (echo merge failed - tell Claude & pause & exit /b 1)
) else (
  echo [1/2] restoring repo from bundle...
  git clone hosmkt-ops.bundle hosmkt-ops || (echo clone failed & pause & exit /b 1)
  cd hosmkt-ops
)
git remote set-url origin https://github.com/tspjs2105/hosmkt-ops.git
echo [2/2] pushing to GitHub...
git push -u origin main --tags || (echo PUSH FAILED. Tell Claude what the message above says. & pause & exit /b 1)
echo.
echo DONE. https://github.com/tspjs2105/hosmkt-ops
git log --oneline -1
pause

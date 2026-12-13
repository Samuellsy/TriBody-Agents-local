@echo off
rem Project entry for Antigravity/Neon -> DSH dispatches.
rem It always records the canonical antigravity origin; "neon" is an alias.
setlocal
set PYTHONUTF8=1
set DOTNET_EnableDiagnostics=0
pushd "%~dp0.."
set "PY=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe"
if not exist "%PY%" set "PY=python"
"%PY%" -m tribody dispatch --exec dsh --initiator antigravity --run --wait %*
set "RC=%ERRORLEVEL%"
popd
exit /b %RC%
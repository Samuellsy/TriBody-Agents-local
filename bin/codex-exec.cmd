@echo off
rem Local launcher for the TriBody "codex" executor template.
rem Resolves the Codex CLI from the npm global prefix so no personal path is baked in.
setlocal
set PYTHONUTF8=1
set "CODEX_CMD=%APPDATA%\npm\codex.cmd"
if not exist "%CODEX_CMD%" set "CODEX_CMD=codex"
"%CODEX_CMD%" %*
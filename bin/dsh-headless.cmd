@echo off
rem Local launcher for the TriBody "executor" role -> DeepSeek Harness headless.
rem The model route and credentials come from the DSH headless profile
rem (deepseek-official / DEEPSEEK_API_KEY from the shared credentials store);
rem data\dsh-env.cmd is optional and holds local environment overrides.
rem Paths are derived from the environment so this file carries no personal path.
setlocal
set PYTHONUTF8=1
if exist "%~dp0..\data\dsh-env.cmd" call "%~dp0..\data\dsh-env.cmd"
set "DSH_NODE=%ProgramFiles%\nodejs\node.exe"
if not exist "%DSH_NODE%" set "DSH_NODE=node.exe"
set "DSH_BIN=%APPDATA%\npm\node_modules\@deepseek-ai\dsh\lib\bin.js"
"%DSH_NODE%" "%DSH_BIN%" headless %*
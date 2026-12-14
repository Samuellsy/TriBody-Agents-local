@echo off
rem Local launcher for the TriBody "executor" role -> DeepSeek Harness headless.
rem Loads XTHK_API_KEY from data\dsh-env.cmd (gitignored, machine-local) so the
rem headless profile can reach provider route "xthk" (company key pool), the same
rem route the DSH desktop profile uses.
rem Paths are derived from the environment so this file carries no personal path.
setlocal
set PYTHONUTF8=1
if exist "%~dp0..\data\dsh-env.cmd" call "%~dp0..\data\dsh-env.cmd"
set "DSH_NODE=%ProgramFiles%\nodejs\node.exe"
if not exist "%DSH_NODE%" set "DSH_NODE=node.exe"
set "DSH_BIN=%APPDATA%\npm\node_modules\@deepseek-ai\dsh\lib\bin.js"
"%DSH_NODE%" "%DSH_BIN%" headless %*
@echo off
rem TriBody local launcher: runs the zero-dependency Python server, logs to logs\serve.log
cd /d "%~dp0"
set PYTHONUTF8=1
if not exist "logs" mkdir "logs"
where python >nul 2>nul && ( python -m tribody serve >> "logs\serve.log" 2>&1 ) || ( py -3 -m tribody serve >> "logs\serve.log" 2>&1 )
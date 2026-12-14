@echo off
rem Double-click entry point: start TriBody if needed, then open the cockpit.
cd /d "%~dp0"
set PYTHONUTF8=1
where python >nul 2>nul
if not errorlevel 1 (
    python scripts\launch_gui.py
    goto :done
)
where py >nul 2>nul
if not errorlevel 1 (
    py -3 scripts\launch_gui.py
    goto :done
)
echo Python 3.10+ not found. Install Python, then run this file again.
pause
:done
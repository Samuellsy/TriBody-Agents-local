@echo off
setlocal
set ELECTRON_RUN_AS_NODE=1
set PYTHONUTF8=1
"E:\DSH\DeepSeek Harness.exe" "E:\DSH\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js" headless %*

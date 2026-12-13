param(
    [int]$Port = 0,
    [switch]$NoOpen
)
# Double-click launcher: starts the TriBody server in the background and lets
# the server itself open the dashboard as soon as it is listening.
# Running it again while the server is up just brings the page forward.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

# Port used for the readiness probe (the server reads data/config.json itself).
$httpPort = $Port
if ($httpPort -le 0) {
    $httpPort = 8765
    $configPath = Join-Path $root 'data\config.json'
    if (Test-Path $configPath) {
        try {
            $config = Get-Content $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($config.server -and $config.server.port) { $httpPort = [int]$config.server.port }
        } catch { }
    }
}

function Show-Failure([string]$Text) {
    try {
        Add-Type -AssemblyName PresentationFramework
        [System.Windows.MessageBox]::Show($Text, 'TriBody 三体监工台') | Out-Null
    } catch { }
}

try {
    $candidates = @()
    if ($env:TRIBODY_PYTHON) { $candidates += $env:TRIBODY_PYTHON }
    $candidates += "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
    $candidates += "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\pythonw.exe"
    $candidates += "$env:USERPROFILE\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe"
    $candidates += "$env:USERPROFILE\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\pythonw.exe"
    foreach ($name in @('python', 'pythonw', 'py')) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source -notmatch 'WindowsApps') { $candidates += $cmd.Source }
    }
    $python = $null
    foreach ($candidate in $candidates) {
        if (-not $candidate -or -not (Test-Path $candidate)) { continue }
        & $candidate -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" 2>$null
        if ($LASTEXITCODE -eq 0) { $python = $candidate; break }
    }
    if (-not $python) {
        Show-Failure "没有找到 Python 3.10+。请把 TRIBODY_PYTHON 环境变量指向 python.exe 后重试。"
        exit 1
    }

    $arguments = @('-m', 'tribody', 'serve')
    if ($Port -gt 0) { $arguments += @('--port', "$Port") }
    if (-not $NoOpen) { $arguments += '--open' }

    $logDir = Join-Path $env:LOCALAPPDATA 'TriBody'
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $outLog = Join-Path $logDir 'serve.log'
    $errLog = Join-Path $logDir 'serve.err.log'

    Start-Process -FilePath $python -ArgumentList $arguments `
        -WorkingDirectory $root -WindowStyle Hidden `
        -RedirectStandardOutput $outLog -RedirectStandardError $errLog | Out-Null

    # The server opens the page by itself; this probe only decides whether a
    # failure dialog is warranted, so it never delays the browser.
    $ready = $false
    for ($i = 0; $i -lt 24; $i++) {
        Start-Sleep -Milliseconds 250
        try {
            $health = Invoke-RestMethod ("http://127.0.0.1:" + $httpPort + "/api/health") -TimeoutSec 1
            if ($health.ok) { $ready = $true; break }
        } catch { }
    }
    if (-not $ready) {
        Show-Failure "服务没有起来。`n日志：$outLog`n$errLog"
        exit 1
    }
} catch {
    Show-Failure ("启动失败：" + $_.Exception.Message)
    exit 1
}
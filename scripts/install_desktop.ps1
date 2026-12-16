<#
.SYNOPSIS
Install (or remove) a desktop shortcut for the TriBody cockpit.

.DESCRIPTION
Creates a .lnk on the current user's Desktop that runs scripts\launch_gui.py
with pythonw.exe (no console window). The launcher starts the local server if
needed and opens the cockpit in the default browser, so the shortcut is safe
to click repeatedly.

.PARAMETER Uninstall
Remove the desktop shortcut instead of creating it.

.PARAMETER Name
Shortcut name without the .lnk suffix (default: 三体工作台).

.PARAMETER StartMenu
Also install the shortcut in the user's Start Menu Programs folder.
#>
param(
    [switch]$Uninstall,
    [string]$Name = '三体工作台',
    [switch]$StartMenu
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $root 'scripts\launch_gui.py'
$icon = Join-Path $root 'assets\tribody-app.ico'

$desktop = [Environment]::GetFolderPath('Desktop')
$targets = @((Join-Path $desktop ($Name + '.lnk')))
if ($StartMenu) {
    $programs = [Environment]::GetFolderPath('Programs')
    $targets += (Join-Path $programs ($Name + '.lnk'))
}

if ($Uninstall) {
    foreach ($target in $targets) {
        if (Test-Path -LiteralPath $target) {
            Remove-Item -LiteralPath $target -Force
            Write-Host "removed: $target"
        }
    }
    exit 0
}

if (-not (Test-Path -LiteralPath $launcher)) {
    throw "launcher not found: $launcher"
}

$python = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $python) {
    throw 'python was not found on PATH'
}
$pythonw = Join-Path (Split-Path -Parent $python) 'pythonw.exe'
if (-not (Test-Path -LiteralPath $pythonw)) {
    $pythonw = $python
}

$shell = New-Object -ComObject WScript.Shell
foreach ($target in $targets) {
    $shortcut = $shell.CreateShortcut($target)
    $shortcut.TargetPath = $pythonw
    $shortcut.Arguments = '"' + $launcher + '"'
    $shortcut.WorkingDirectory = $root
    $shortcut.Description = 'TriBody 三体工作台'
    if (Test-Path -LiteralPath $icon) {
        $shortcut.IconLocation = ($icon + ',0')
    }
    $shortcut.WindowStyle = 1
    $shortcut.Save()
    Write-Host "installed: $target"
}

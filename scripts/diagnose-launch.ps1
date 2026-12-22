# Launch diagnostics.
#
#   powershell -ExecutionPolicy Bypass -File scripts\diagnose-launch.ps1
#
# Runs the packaged app the way a double-click does, then reports everything needed
# to tell a product bug from an environment problem: the exit code, the startup log,
# and the Windows application error event.
#
# Exit codes are the most informative part:
#   0xC0000005  access violation      (graphics/driver or a corrupted runtime)
#   0x80000003  STATUS_BREAKPOINT     (a Chromium CHECK failed; usually the sandbox)
#   0xC0000135  DLL not found         (a missing dependency)
#   0xC0000142  DLL init failed       (an incompatible injected DLL)
param(
    [string]$ExePath = "",
    [int]$WaitSeconds = 10
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

if (-not $ExePath) {
    $candidates = @(
        (Join-Path $root 'release\win-unpacked\Looma Desk.exe'),
        (Join-Path $root 'release\Looma Desk-0.5.5-portable.exe')
    )
    $ExePath = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}

Write-Host "Looma Desk launch diagnostics" -ForegroundColor Cyan
Write-Host ("=" * 60)

if (-not $ExePath -or -not (Test-Path $ExePath)) {
    Write-Host "Could not find a built executable. Run 'pnpm run dist:dir' first." -ForegroundColor Red
    exit 2
}

Write-Host "executable : $ExePath"
Write-Host "size       : $([math]::Round((Get-Item $ExePath).Length / 1MB, 1)) MB"
Write-Host "version    : $((Get-Item $ExePath).VersionInfo.FileVersion)"
Write-Host "OS         : $([System.Environment]::OSVersion.VersionString)"
Write-Host "session    : $env:SESSIONNAME (id $((Get-Process -Id $PID).SessionId))"

# A downloaded file carries a zone marker that makes SmartScreen and Defender stricter.
$motw = Get-Item $ExePath -Stream Zone.Identifier -ErrorAction SilentlyContinue
if ($motw) {
    Write-Host "mark of the web: PRESENT (this is what triggers SmartScreen)" -ForegroundColor Yellow
    Write-Host "  clear it with: Unblock-File '$ExePath'"
} else {
    Write-Host "mark of the web: absent"
}

# Kill leftovers so the single-instance lock does not confuse the result.
Get-Process -Name 'Looma Desk' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 800

$logPaths = @(
    (Join-Path $env:APPDATA 'looma-desk\startup.log'),
    (Join-Path $root 'release\win-unpacked\startup.log'),
    (Join-Path $env:TEMP 'looma-desk\startup.log')
)
foreach ($p in $logPaths) { Remove-Item $p -Force -ErrorAction SilentlyContinue }

$started = Get-Date
Write-Host ""
Write-Host "launching..." -ForegroundColor Cyan
$proc = Start-Process -FilePath $ExePath -PassThru
Start-Sleep -Seconds $WaitSeconds

$alive = -not $proc.HasExited
if ($alive) {
    $p = Get-Process -Id $proc.Id
    Write-Host "RESULT: still running after ${WaitSeconds}s" -ForegroundColor Green
    Write-Host "  window title : '$($p.MainWindowTitle)'"
    Write-Host "  responding   : $($p.Responding)"
    Write-Host "  windows      : $($p.MainWindowHandle -ne 0)"
    $proc.Kill()
    Write-Host ""
    Write-Host "The app started. If you still see no window, it may be off-screen:" -ForegroundColor Yellow
    Write-Host "  press Win+Shift+Left/Right, or check the system tray."
    exit 0
}

$code = $proc.ExitCode
$hex = '0x{0:X8}' -f ([int64]$code -band 0xFFFFFFFF)
Write-Host "RESULT: exited after < ${WaitSeconds}s with code $code ($hex)" -ForegroundColor Red
switch ($hex) {
    '0x80000003' { Write-Host "  STATUS_BREAKPOINT — a Chromium CHECK failed. Usually the sandbox; try '--no-sandbox'." }
    '0xC0000005' { Write-Host "  ACCESS_VIOLATION — graphics driver or a corrupted runtime. Try updating the GPU driver." }
    '0xC0000135' { Write-Host "  DLL_NOT_FOUND — a dependency is missing from the package." }
    '0xC0000142' { Write-Host "  DLL_INIT_FAILED — an incompatible DLL is being injected (security software, input methods)." }
    '0x00000000' { Write-Host "  Clean exit with no window: the app quit itself. The startup log below says why." }
    default { Write-Host "  Unknown code; the startup log below is the best evidence." }
}

Write-Host ""
Write-Host "--- startup log ---" -ForegroundColor Cyan
$found = $false
foreach ($p in $logPaths) {
    if (Test-Path $p) {
        $found = $true
        Write-Host "[$p]"
        Get-Content $p | Select-Object -Last 25 | ForEach-Object { "  $_" }
    }
}
if (-not $found) {
    Write-Host "  none written — the process died before our code ran." -ForegroundColor Yellow
    Write-Host "  That points at the runtime, not the application." -ForegroundColor Yellow
}

Write-Host ""
Write-Host "--- Windows application errors (last 5 minutes) ---" -ForegroundColor Cyan
Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Id = 1000; StartTime = $started.AddMinutes(-5) } -MaxEvents 3 -ErrorAction SilentlyContinue |
    ForEach-Object {
        Write-Host ("  {0}: {1}" -f $_.TimeCreated, (($_.Message -split "`r?`n")[0..3] -join ' | '))
    }

Write-Host ""
Write-Host "--- is Electron itself healthy? ---" -ForegroundColor Cyan
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (Test-Path $electron) {
    $env:ELECTRON_RUN_AS_NODE = '1'
    $v = & $electron -e "console.log(process.versions.electron + ' / node ' + process.versions.node)" 2>&1
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    Write-Host "  runtime as node: $v"
    Write-Host "  (if this prints, the binary is fine and the failure is in GUI initialisation)"
}

Write-Host ""
Write-Host "Share this report to diagnose further." -ForegroundColor Cyan
exit 1

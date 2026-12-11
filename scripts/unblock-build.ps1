# Clears the Mark of the Web so SmartScreen stops blocking a local build.
#   powershell -ExecutionPolicy Bypass -File scripts\unblock-build.ps1
$root = Split-Path -Parent $PSScriptRoot
$targets = Get-ChildItem $root -Recurse -Include *.exe,*.zip -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match '\\release\\' }
if (-not $targets) { Write-Host "Nothing to unblock; build first with 'pnpm run dist'."; exit 0 }
foreach ($t in $targets) {
    $before = Get-Item $t.FullName -Stream Zone.Identifier -ErrorAction SilentlyContinue
    Unblock-File -Path $t.FullName -ErrorAction SilentlyContinue
    $state = if ($before) { 'unblocked' } else { 'already clean' }
    Write-Host "  $state : $($t.Name)"
}
Write-Host ""
Write-Host "SmartScreen may still warn until the build is code-signed; see docs/SIGNING.md." -ForegroundColor Yellow

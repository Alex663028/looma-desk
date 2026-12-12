<#
  .SYNOPSIS
    Sign a *copy* of a built exe with a self-signed certificate, for internal testing.

  .DESCRIPTION
    This does not make a build distributable. A self-signed certificate chains to a root
    that exists only on machines where you import it. Microsoft's own comparison table
    puts self-signed certificates in the "development and local testing" column: for
    public distribution they stop users from installing the app.

    So this script has two honest uses:
      1. internal testers, where you also import the root certificate on their machines
      2. proving the signing step of the pipeline works before a real certificate exists

    It refuses to sign anything inside release/. A published artifact's SHA-256 in
    SHA256SUMS.txt has to keep matching the bytes that were shipped; signing in place
    would silently invalidate every published checksum.

  .PARAMETER Source
    Path to the exe to sign. Defaults to the packaged app from `pnpm run dist:dir`.

  .PARAMETER Output
    Where the signed copy is written. Defaults to .smoke\sign-test\.

  .EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\sign-local.ps1
#>
[CmdletBinding()]
param(
  [string]$Source = "release\win-unpacked\Looma Desk.exe",
  [string]$Output = ".smoke\sign-test\signed-copy.exe",
  [string]$Subject = "CN=Looma Desk (self-signed test)",
  [switch]$ImportRoot
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$sourcePath = if ([System.IO.Path]::IsPathRooted($Source)) { $Source } else { Join-Path $root $Source }
$outputPath = if ([System.IO.Path]::IsPathRooted($Output)) { $Output } else { Join-Path $root $Output }

if (-not (Test-Path $sourcePath)) {
  throw "Not found: $sourcePath`nBuild the packaged app first: pnpm run dist:dir"
}

$releaseDir = (Join-Path $root "release") + [System.IO.Path]::DirectorySeparatorChar
if ($outputPath.StartsWith($releaseDir, [StringComparison]::OrdinalIgnoreCase)) {
  throw "Refusing to write into release/. Published artifacts must keep matching release/SHA256SUMS.txt."
}

Write-Host "Creating self-signed code-signing certificate..."
$cert = New-SelfSignedCertificate `
  -Type CodeSigningCert `
  -Subject $Subject `
  -KeyUsage DigitalSignature `
  -FriendlyName "LoomaDeskSelfSignedTest" `
  -CertStoreLocation "Cert:\CurrentUser\My" `
  -NotAfter (Get-Date).AddYears(1) `
  -TextExtension @("2.5.29.37={text}1.3.6.1.5.5.7.3.3")

Write-Host "  thumbprint $($cert.Thumbprint)"
Write-Host "  expires    $($cert.NotAfter)"

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $outputPath) | Out-Null
Copy-Item $sourcePath $outputPath -Force

Write-Host "Signing copy: $outputPath"
$result = Set-AuthenticodeSignature -FilePath $outputPath -Certificate $cert -HashAlgorithm SHA256
Write-Host "  sign status: $($result.Status)"

$check = Get-AuthenticodeSignature $outputPath
Write-Host "  verify     : $($check.Status) — $($check.StatusMessage)"

if ($check.Status -ne "Valid") {
  Write-Host ""
  Write-Host "Expected: the chain ends at an untrusted root. That is what a self-signed" -ForegroundColor Yellow
  Write-Host "certificate means on every machine that has not imported it." -ForegroundColor Yellow

  if ($ImportRoot) {
    Write-Host ""
    Write-Host "Importing the certificate root for THIS user, so local verification passes..." -ForegroundColor Yellow
    $store = New-Object System.Security.Cryptography.X509Certificates.X509Store("Root", "CurrentUser")
    $store.Open("ReadWrite")
    $store.Add($cert)
    $store.Close()
    $again = Get-AuthenticodeSignature $outputPath
    Write-Host "  after import: $($again.Status)"
    Write-Host "  (this trusts it for this Windows account only — not for your users)"
  } else {
    Write-Host "Pass -ImportRoot to trust it on this account and watch the status flip to Valid."
  }
}

Write-Host ""
Write-Host "Reminder: this build is not distributable. See docs/SIGNING.md for the routes" -ForegroundColor Yellow
Write-Host "that produce a publicly-trusted signature (SignPath Foundation is free for OSS)." -ForegroundColor Yellow

# Return the certificate so a caller can remove it from the store afterwards.
$cert

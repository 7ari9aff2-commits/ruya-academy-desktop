# Ruya Academy update helper. Waits for the app to exit, then either
# applies a staged delta (copy changed files, remove deletions) or runs
# the full installer silently, then optionally relaunches the app.
param(
  [Parameter(Mandatory = $true)][ValidateSet('delta', 'full')][string]$Mode,
  [Parameter(Mandatory = $true)][string]$StagingDir,
  [Parameter(Mandatory = $true)][string]$InstallDir,
  [string]$ExePath = '',
  [string]$Installer = '',
  [int]$WaitPid = 0,
  [switch]$Relaunch
)
$ErrorActionPreference = 'Stop'
$logDir = Join-Path $env:LOCALAPPDATA 'RuyaAcademy\updates'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir 'apply-update.log'
function Log([string]$msg) {
  "$(Get-Date -Format o) $msg" | Out-File $log -Append -Encoding utf8
}

try {
  # Wait for the app process (and any sibling processes from the install
  # dir) to exit so files are not locked. Cap at 24h for "apply on close".
  $deadline = (Get-Date).AddHours(24)
  while ((Get-Date) -lt $deadline) {
    $alive = $false
    if ($WaitPid -gt 0 -and (Get-Process -Id $WaitPid -ErrorAction SilentlyContinue)) { $alive = $true }
    $siblings = Get-Process -ErrorAction SilentlyContinue | Where-Object {
      $_.Path -and $_.Path.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase)
    }
    if ($siblings) { $alive = $true }
    if (-not $alive) { break }
    Start-Sleep -Seconds 2
  }
  Start-Sleep -Seconds 1

  if ($Mode -eq 'delta') {
    $meta = Get-Content (Join-Path $StagingDir 'delta.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Log "Applying delta $($meta.fromCommit) -> $($meta.toCommit): $(@($meta.files).Count) files, $(@($meta.deletions).Count) deletions"
    foreach ($file in @($meta.files)) {
      $src = Join-Path (Join-Path $StagingDir 'files') $file.path
      $dst = Join-Path $InstallDir $file.path
      $dstDir = Split-Path $dst -Parent
      New-Item -ItemType Directory -Force $dstDir | Out-Null
      Copy-Item -LiteralPath $src -Destination $dst -Force
      $actual = (Get-FileHash $dst -Algorithm SHA256).Hash.ToLower()
      if ($actual -ne ([string]$file.sha256).ToLower()) { throw "Hash mismatch after copy: $($file.path)" }
    }
    foreach ($deletion in @($meta.deletions)) {
      $target = Join-Path $InstallDir $deletion
      if (Test-Path $target) { Remove-Item -LiteralPath $target -Force }
    }
    # Keep ALL APPLICATION PACKAGES read/execute so sandboxed processes start.
    & icacls.exe $InstallDir /grant '*S-1-15-2-1:(OI)(CI)(RX)' /T /C /Q | Out-Null
    Log 'Delta applied.'
  } else {
    Log "Running full installer: $Installer"
    $proc = Start-Process -FilePath $Installer -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-') -Wait -PassThru
    if ($proc.ExitCode -ne 0) { throw "Installer exit code $($proc.ExitCode)" }
    Log 'Full installer finished.'
  }

  if ($Relaunch -and $ExePath -and (Test-Path $ExePath)) {
    Start-Process -FilePath $ExePath -ArgumentList '--ruya-shell'
    Log 'Relaunched.'
  }
} catch {
  Log "FAILED: $($_.Exception.Message)"
  exit 1
}

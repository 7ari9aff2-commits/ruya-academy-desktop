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
# Machine-readable outcome for the shell: a failed apply must be shown
# in the update banner on next launch, never swallowed. On success the
# persisted pending record is cleared here (the new build also drops it
# when it sees its own commit).
function Write-Result([string]$status, [string]$errorMessage) {
  try {
    $result = [ordered]@{
      status = $status; mode = $Mode; error = $errorMessage
      at = (Get-Date -Format o)
    }
    $result | ConvertTo-Json | Out-File (Join-Path $logDir 'apply-result.json') -Encoding utf8
    if ($status -eq 'success') {
      Remove-Item (Join-Path $logDir 'pending.json') -Force -ErrorAction SilentlyContinue
    }
  } catch { Log "Write-Result failed: $($_.Exception.Message)" }
}

function Repair-Shortcuts {
  # Old shortcuts may point at the exe with no arguments (or stale ones).
  # The shell is the default launch now, but repair every رؤيا أكاديمي
  # shortcut to launch it explicitly so no entry point can strand the
  # user in the bare editor section again. Also ensure a Start Menu
  # shortcut exists.
  if (-not $ExePath -or -not (Test-Path $ExePath)) {
    $candidate = Get-ChildItem $InstallDir -File -Filter *.exe -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -notlike 'unins*' } | Sort-Object Length -Descending | Select-Object -First 1
    if ($candidate) { $script:ExePath = $candidate.FullName }
  }
  if (-not $ExePath -or -not (Test-Path $ExePath)) { Log 'Shortcut repair skipped: exe not found'; return }
  $shell = New-Object -ComObject WScript.Shell
  $roots = @(
    [Environment]::GetFolderPath('Desktop'),
    [Environment]::GetFolderPath('CommonDesktopDirectory'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) ''),
    (Join-Path ([Environment]::GetFolderPath('CommonPrograms')) '')
  ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
  $script:repaired = 0
  $script:foundStartMenu = $false
  foreach ($root in $roots) {
    Get-ChildItem $root -Recurse -File -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
      try {
        $lnk = $shell.CreateShortcut($_.FullName)
        $target = [string]$lnk.TargetPath
        if (-not $target) { return }
        $isOurs = $target.Equals($ExePath, [StringComparison]::OrdinalIgnoreCase) -or
          ($target.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase) -and $target -like '*.exe')
        if (-not $isOurs) { return }
        if ($_.FullName -like '*Programs*') { $script:foundStartMenu = $true }
        if ($lnk.Arguments -ne '--ruya-shell' -or $lnk.WorkingDirectory -ne $InstallDir) {
          $lnk.Arguments = '--ruya-shell'
          $lnk.WorkingDirectory = $InstallDir
          $lnk.Save()
          $script:repaired++
          Log "Repaired shortcut: $($_.FullName)"
        }
      } catch { Log "Shortcut repair failed for $($_.FullName): $($_.Exception.Message)" }
    }
  }
  if (-not $script:foundStartMenu) {
    try {
      $programs = [Environment]::GetFolderPath('Programs')
      $lnkPath = Join-Path $programs 'رؤيا أكاديمي.lnk'
      $lnk = $shell.CreateShortcut($lnkPath)
      $lnk.TargetPath = $ExePath
      $lnk.Arguments = '--ruya-shell'
      $lnk.WorkingDirectory = $InstallDir
      $lnk.Save()
      Log "Created Start Menu shortcut: $lnkPath"
    } catch { Log "Start Menu shortcut creation failed: $($_.Exception.Message)" }
  }
  Log "Shortcut repair done: $script:repaired repaired."
}

try {
  Log "Helper started: mode=$Mode waitPid=$WaitPid relaunch=$Relaunch staging=$StagingDir"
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

  Repair-Shortcuts
  Write-Result 'success' ''

  if ($Relaunch -and $ExePath -and (Test-Path $ExePath)) {
    Start-Process -FilePath $ExePath -ArgumentList '--ruya-shell'
    Log 'Relaunched.'
  }
} catch {
  Log "FAILED: $($_.Exception.Message)"
  Write-Result 'failed' $_.Exception.Message
  # Relaunch the (still old) app so the user sees the failure banner
  # and can retry, instead of the app simply never coming back.
  if ($Relaunch -and $ExePath -and (Test-Path $ExePath)) {
    try { Start-Process -FilePath $ExePath -ArgumentList '--ruya-shell'; Log 'Relaunched after failure.' } catch { }
  }
  exit 1
}

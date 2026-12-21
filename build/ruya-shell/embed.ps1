# Persistent Win32 helper: embeds the editor window inside the shell
# window (SetParent) and keeps it fitted to the dashboard content area.
# Protocol (stdin, one command per line):
#   embed <editorPid> <parentHwnd> <x> <y> <w> <h>
#   move <x> <y> <w> <h>
#   hide | show | focus | parent | quit
# Replies on stdout: OK <detail> / ERR <detail>
$ErrorActionPreference = 'Continue'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class RuyaWin32 {
  [DllImport("user32.dll")] public static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int W, int H, bool repaint);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetFocus(IntPtr hWnd);
  [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int X, int Y, int W, int H, uint flags);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
}
"@
$script:editorHwnd = [IntPtr]::Zero
$script:parentHwnd = [IntPtr]::Zero
$GWL_STYLE = -16
$WS_CHILD = 0x40000000L
$WS_POPUP = 0x80000000L
$WS_CAPTION = 0x00C00000L
$WS_THICKFRAME = 0x00040000L
$WS_SYSMENU = 0x00080000L
$WS_MINIMIZEBOX = 0x00020000L
$WS_MAXIMIZEBOX = 0x00010000L

function Find-EditorWindow([int]$rootPid) {
  # The editor main process spawns the window; search the process tree.
  for ($i = 0; $i -lt 120; $i++) {
    $pids = @($rootPid)
    $all = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Select-Object ProcessId, ParentProcessId
    $frontier = @($rootPid)
    while ($frontier.Count -gt 0) {
      $next = @()
      foreach ($p in $all) {
        if ($frontier -contains [int]$p.ParentProcessId) { $next += [int]$p.ProcessId }
      }
      $pids += $next
      $frontier = $next
    }
    foreach ($pid2 in $pids) {
      $proc = Get-Process -Id $pid2 -ErrorAction SilentlyContinue
      if ($proc -and $proc.MainWindowHandle -ne 0) { return $proc.MainWindowHandle }
    }
    Start-Sleep -Milliseconds 500
  }
  return [IntPtr]::Zero
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $parts = $line.Trim() -split '\s+'
  try {
    switch ($parts[0]) {
      'embed' {
        $editorPid = [int]$parts[1]
        $script:parentHwnd = [IntPtr][long]$parts[2]
        $x = [int]$parts[3]; $y = [int]$parts[4]; $w = [int]$parts[5]; $h = [int]$parts[6]
        $hwnd = Find-EditorWindow $editorPid
        if ($hwnd -eq [IntPtr]::Zero) { Write-Output 'ERR editor window not found'; break }
        $script:editorHwnd = $hwnd
        $style = [RuyaWin32]::GetWindowLongPtr($hwnd, $GWL_STYLE).ToInt64()
        $style = ($style -bor $WS_CHILD) -band (-bnot ($WS_POPUP -bor $WS_CAPTION -bor $WS_THICKFRAME -bor $WS_SYSMENU -bor $WS_MINIMIZEBOX -bor $WS_MAXIMIZEBOX))
        [void][RuyaWin32]::SetWindowLongPtr($hwnd, $GWL_STYLE, [IntPtr]$style)
        [void][RuyaWin32]::SetParent($hwnd, $script:parentHwnd)
        [void][RuyaWin32]::MoveWindow($hwnd, $x, $y, $w, $h, $true)
        [void][RuyaWin32]::ShowWindow($hwnd, 5)
        [void][RuyaWin32]::SetForegroundWindow($hwnd)
        $parent = [RuyaWin32]::GetParent($hwnd)
        Write-Output "OK embedded hwnd=$($hwnd.ToInt64()) parent=$($parent.ToInt64())"
      }
      'move' {
        if ($script:editorHwnd -ne [IntPtr]::Zero -and [RuyaWin32]::IsWindow($script:editorHwnd)) {
          [void][RuyaWin32]::MoveWindow($script:editorHwnd, [int]$parts[1], [int]$parts[2], [int]$parts[3], [int]$parts[4], $true)
        }
        Write-Output 'OK moved'
      }
      'hide' {
        if ($script:editorHwnd -ne [IntPtr]::Zero) { [void][RuyaWin32]::ShowWindow($script:editorHwnd, 0) }
        Write-Output 'OK hidden'
      }
      'show' {
        if ($script:editorHwnd -ne [IntPtr]::Zero) {
          [void][RuyaWin32]::ShowWindow($script:editorHwnd, 5)
          [void][RuyaWin32]::SetForegroundWindow($script:editorHwnd)
        }
        Write-Output 'OK shown'
      }
      'focus' {
        if ($script:editorHwnd -ne [IntPtr]::Zero) { [void][RuyaWin32]::SetForegroundWindow($script:editorHwnd) }
        Write-Output 'OK focused'
      }
      'parent' {
        $parent = if ($script:editorHwnd -ne [IntPtr]::Zero) { [RuyaWin32]::GetParent($script:editorHwnd) } else { [IntPtr]::Zero }
        Write-Output "OK parent=$($parent.ToInt64()) shell=$($script:parentHwnd.ToInt64())"
      }
      'quit' { Write-Output 'OK bye'; exit 0 }
      default { Write-Output "ERR unknown command $($parts[0])" }
    }
  } catch {
    Write-Output "ERR $($_.Exception.Message)"
  }
  [Console]::Out.Flush()
}

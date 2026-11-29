param([Parameter(Mandatory=$true)][string]$Job)
# win-helper.ps1 — dsh-hakimi-bridge 的 Win32 手脚
# 只做「人能做到的」：找窗口、激活、点一下、按组合键、剪贴板放文本/图片/文件、抓屏。
# 入参是一个 JSON 文件（避免中文引号在命令行里被吞），结果以 JSON 打到 stdout。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
if (-not ('HakimiWin' -as [type])) {
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class HakimiWin {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public static int[] Rect(IntPtr h) {
    RECT r; if (!GetWindowRect(h, out r)) return new int[] {0,0,0,0};
    return new int[] { r.Left, r.Top, r.Right, r.Bottom };
  }
  public static string ForegroundTitle() {
    StringBuilder sb = new StringBuilder(512);
    GetWindowText(GetForegroundWindow(), sb, 512);
    return sb.ToString();
  }
}
"@
}
$j = Get-Content -LiteralPath $Job -Raw -Encoding UTF8 | ConvertFrom-Json

function RectOf([IntPtr]$h) {
  $a = [HakimiWin]::Rect($h)
  @{ left=$a[0]; top=$a[1]; right=$a[2]; bottom=$a[3]; width=($a[2]-$a[0]); height=($a[3]-$a[1]) }
}
function FindWin($titleLike, $processId) {
  $procs = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 })
  if ($processId) { $procs = @($procs | Where-Object { $_.Id -eq [int]$processId }) }
  elseif ($titleLike) { $procs = @($procs | Where-Object { $_.MainWindowTitle -like "*$titleLike*" }) }
  else { throw 'need title or pid' }
  $p = $procs | Select-Object -First 1
  if (-not $p) { return $null }
  @{ pid=$p.Id; title=$p.MainWindowTitle; handle=$p.MainWindowHandle; rect=(RectOf $p.MainWindowHandle) }
}
function KeyPress([byte]$vk) { [HakimiWin]::keybd_event($vk,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 30; [HakimiWin]::keybd_event($vk,0,2,[UIntPtr]::Zero) }
function CtrlKey([byte]$vk) { [HakimiWin]::keybd_event(0x11,0,0,[UIntPtr]::Zero); KeyPress $vk; [HakimiWin]::keybd_event(0x11,0,2,[UIntPtr]::Zero) }
function IntOr($v, $d) { if ($null -ne $v) { return [int]$v } return $d }

$result = @{ ok = $false }
try {
  switch ($j.command) {
    'windows' {
      $result.windows = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object {
        @{ pid=$_.Id; title=$_.MainWindowTitle; handle=[int64]$_.MainWindowHandle; rect=(RectOf $_.MainWindowHandle) }
      })
      $result.ok = $true
    }
    'activate' {
      $w = FindWin $j.title $j.pid
      if (-not $w) { throw 'window not found' }
      [void][HakimiWin]::ShowWindow($w.handle, 9)
      [void][HakimiWin]::SetForegroundWindow($w.handle)
      Start-Sleep -Milliseconds (IntOr $j.settleMs 400)
      $result.ok = $true
      $result.window = @{ pid=$w.pid; title=$w.title; rect=(RectOf $w.handle); foreground=([HakimiWin]::ForegroundTitle()) }
    }
    'click' {
      [void][HakimiWin]::SetCursorPos([int]$j.x, [int]$j.y)
      [HakimiWin]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
      [HakimiWin]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
      Start-Sleep -Milliseconds 120
      $result.ok = $true
      $result.clicked = @{ x=[int]$j.x; y=[int]$j.y }
    }
    'keys' {
      foreach ($k in @($j.keys)) {
        switch ([string]$k) {
          'ctrl+v' { CtrlKey 0x56 }
          'ctrl+a' { CtrlKey 0x41 }
          'ctrl+c' { CtrlKey 0x43 }
          'enter' { KeyPress 0x0D }
          'esc' { KeyPress 0x1B }
          'end' { KeyPress 0x23 }
          'pagedown' { KeyPress 0x22 }
          default { throw "unknown key $k" }
        }
        Start-Sleep -Milliseconds (IntOr $j.gapMs 120)
      }
      $result.ok = $true
    }
    'clip-text' {
      Set-Clipboard -Value ([string]$j.text)
      $result.ok = $true
      $result.chars = ([string]$j.text).Length
    }
    'clip-get' {
      $c = Get-Clipboard -Raw
      $result.ok = $true
      $result.text = "$c"
      $result.chars = ("$c").Length
    }
    'clip-image' {
      $img = [System.Drawing.Image]::FromFile([string]$j.path)
      try { [System.Windows.Forms.Clipboard]::SetImage($img) } finally { $img.Dispose() }
      $result.ok = $true
      $result.path = [string]$j.path
    }
    'screen' {
      $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($b.X, $b.Y, 0, 0, (New-Object System.Drawing.Size $b.Width, $b.Height))
      $g.Dispose()
      $bmp.Save([string]$j.out, [System.Drawing.Imaging.ImageFormat]::Png)
      $bmp.Dispose()
      $result.ok = $true; $result.out = [string]$j.out
    }
    'window-shot' {
      $w = FindWin $j.title $j.pid
      if (-not $w) { throw 'window not found' }
      $r = $w.rect
      if ($r.width -le 10 -or $r.height -le 10) { throw "window too small ($($r.width)x$($r.height))" }
      $bmp = New-Object System.Drawing.Bitmap $r.width, $r.height
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($r.left, $r.top, 0, 0, (New-Object System.Drawing.Size $r.width, $r.height))
      $g.Dispose()
      $bmp.Save([string]$j.out, [System.Drawing.Imaging.ImageFormat]::Png)
      $bmp.Dispose()
      $result.ok = $true; $result.out = [string]$j.out; $result.rect = $r
    }
    'copy-page' {
      $w = FindWin $j.title $j.pid
      if (-not $w) { throw 'window not found' }
      [void][HakimiWin]::ShowWindow($w.handle, 9); [void][HakimiWin]::SetForegroundWindow($w.handle)
      Start-Sleep -Milliseconds 500
      $r = $w.rect
      [void][HakimiWin]::SetCursorPos([int]($r.left + $r.width * 0.55), [int]($r.top + $r.height * 0.45))
      [HakimiWin]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero); [HakimiWin]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
      Start-Sleep -Milliseconds 250
      CtrlKey 0x41; Start-Sleep -Milliseconds 250; CtrlKey 0x43; Start-Sleep -Milliseconds 700
      $txt = Get-Clipboard -Raw
      $result.ok = $true
      $result.text = $txt
      $result.chars = ("$txt").Length
    }
    default { throw "unknown command $($j.command)" }
  }
} catch {
  $result.ok = $false
  $result.error = $_.Exception.Message
}
$result | ConvertTo-Json -Depth 8 -Compress
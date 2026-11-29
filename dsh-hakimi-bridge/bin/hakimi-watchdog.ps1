# hakimi-watchdog.ps1 — dsh-hakimi-bridge 的看护脚本
# 由计划任务 Hakimi-Bridge-Watchdog 每 2 分钟跑一次：
#   ① bridge.py 没了就拉起（UTF-8 模式，否则 GBK 下 print emoji 会崩）
#   ② 监听进程没了就拉起（daemon 自己写 pid）
# 计划任务跑在用户会话里、不在 DSH 的作业对象下，拉起的进程不会随命令结束被收走。
$ErrorActionPreference = 'SilentlyContinue'

$root = Split-Path -Parent $PSScriptRoot
$chan = 'D:\gemini-bridge'
$py = (Get-Command python.exe -ErrorAction SilentlyContinue).Source
if (-not $py) { $py = 'python.exe' }
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'node.exe' }
$log = Join-Path $root 'state\watchdog.log'

function L([string]$m) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
  Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}

# 日志超过 1MB 就换一份
if ((Test-Path $log) -and ((Get-Item $log).Length -gt 1MB)) {
  Move-Item -LiteralPath $log -Destination ($log + '.1') -Force
}

try {
  # ① 桥接
  $bridge = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'bridge\.py' -and $_.Name -match 'python' }
  if (-not $bridge) {
    $env:PYTHONIOENCODING = 'utf-8'
    $env:PYTHONUTF8 = '1'
    Start-Process -FilePath $py -ArgumentList '-X', 'utf8', 'bridge.py' -WorkingDirectory $chan -WindowStyle Hidden
    L 'bridge.py 不在，已拉起'
  }

  # ② 监听
  $pidFile = Join-Path $root 'state\listener.pid'
  $alive = $false
  if (Test-Path $pidFile) {
    $lp = 0
    [void][int]::TryParse(((Get-Content -LiteralPath $pidFile -Raw) -replace '\s', ''), [ref]$lp)
    if ($lp -gt 0) {
      $p = Get-Process -Id $lp -ErrorAction SilentlyContinue
      if ($p -and $p.ProcessName -match 'node') { $alive = $true }
    }
  }
  if (-not $alive) {
    Start-Process -FilePath $node -ArgumentList (Join-Path $root 'bin\listen-daemon.mjs') -WorkingDirectory $root -WindowStyle Hidden
    L '监听不在，已拉起'
  }

  # ③ 看护自己的脉搏（给体检脚本读）
  Set-Content -LiteralPath (Join-Path $root 'state\watchdog.last') -Value (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') -Encoding UTF8
} catch {
  L ("看护出错: " + $_.Exception.Message)
}

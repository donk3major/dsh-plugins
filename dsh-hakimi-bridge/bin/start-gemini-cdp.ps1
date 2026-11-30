# start-gemini-cdp.ps1 — 让 Gemini 网页带上 CDP 调试端口（9222）起来
#
# 为什么需要：Chrome 默认不允许外部程序读 DOM。没有 --remote-debugging-port，
# 控制页面只能靠「剪贴板 + 模拟按键」，粘贴会掉进地址栏（实测把标签页导航成必应搜索）。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File start-gemini-cdp.ps1
#   powershell -ExecutionPolicy Bypass -File start-gemini-cdp.ps1 -Url "https://gemini.google.com/app/xxxx"
#
# 行为：
#   ① 9222 已经通 → 只在现有 Chrome 里开一个该 URL 的标签，不重启浏览器
#   ② 9222 不通 → 关掉 Chrome（要完全退出才能复用 Default profile）→ 带调试口重启
#
param(
  [string]$Url = "https://gemini.google.com/app",
  [int]$Port = 9222
)

$ErrorActionPreference = 'Stop'
$chromeCandidates = @(
  (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Bin\Google Chrome.exe'),
  (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe'),
  (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
  (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe')
)
$chrome = $chromeCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $chrome) { throw '找不到 Chrome，请装 Chrome 或改本脚本的 $chromeCandidates。' }

function Test-Cdp {
  param([int]$p)
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$p/json/version" -TimeoutSec 3 -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

if (Test-Cdp -p $Port) {
  Write-Output "CDP 端点已在 ($Port) 存活，只开标签，不动浏览器。"
  Start-Process -FilePath $chrome -ArgumentList @($Url)
  Start-Sleep -Seconds 3
  try {
    $v = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 5 -UseBasicParsing
    Write-Output ("浏览器：" + ($v.Content | ConvertFrom-Json).Browser)
  } catch {
    Write-Output "警告：开标签后端点读不到，可能 Chrome 用了别的实例。"
  }
  exit 0
}

Write-Output "9222 不通，需要重启 Chrome 才能挂调试口。"
$alive = Get-Process -Name 'Google Chrome' -ErrorAction SilentlyContinue
if ($alive) {
  Write-Output ("正在关闭 Chrome 进程数：" + ($alive | Measure-Object).Count)
  $alive | Stop-Process -Force
  Start-Sleep -Seconds 2
  $left = (Get-Process -Name 'Google Chrome' -ErrorAction SilentlyContinue | Measure-Object).Count
  if ($left -gt 0) {
    Write-Output "还有 Chrome 进程没退出，请手动结束后重跑本脚本。"
    exit 1
  }
}

Start-Process -FilePath $chrome -ArgumentList @(
  "--profile-directory=Default",
  "--remote-debugging-port=$Port",
  "--remote-allow-origins=*",
  $Url
)

for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 700
  if (Test-Cdp -p $Port) {
    $v = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 5 -UseBasicParsing
    $b = ($v.Content | ConvertFrom-Json).Browser
    Write-Output ("OK · CDP 就绪 (" + $Port + ") · " + $b)
    $list = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 5 -UseBasicParsing
    $tabs = $list.Content | ConvertFrom-Json | Where-Object { $_.type -eq 'page' }
    foreach ($t in $tabs) { Write-Output ("  [" + $t.id.Substring(0, [Math]::Min(12, $t.id.Length)) + "] " + $t.title) }
    exit 0
  }
}

Write-Output "启动后 14 秒仍读不到 CDP 端点，检查 Chrome 是否被别的 profile 接管。"
exit 1
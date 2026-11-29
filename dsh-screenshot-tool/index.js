/**
 * Host half of the screenshot bundle.
 *
 * The connected page cannot capture the Windows desktop on its own: the desktop
 * shell denies display capture to the packaged app, so the still is taken here
 * on the Host and handed back over a same-origin route. The page owns the
 * overlay, the region selection and the pen marks.
 *
 * Hiding is deliberately defensive: the window is put back inside the capture
 * script's own `finally`, verified, and then verified again by a separate
 * restore pass, because a stranded hidden window is far worse than a slow shot.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROUTE_PATH = '/dsh-screenshot/capture';

const CAPTURE_SCRIPT = String.raw`param(
  [string]$Out = '',
  [Parameter(Mandatory = $true)][int]$HostPid,
  [int]$Hide = 0,
  [switch]$RestoreOnly
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -Namespace DshShot -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
[DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
[DllImport("gdi32.dll", SetLastError = true)] public static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int width, int height, IntPtr hdcSrc, int xSrc, int ySrc, uint rop);
'@

try {
  [void][DshShot.Native]::SetProcessDpiAwarenessContext([IntPtr](-4))
} catch {
  try { [void][DshShot.Native]::SetProcessDPIAware() } catch { }
}

function Show-AppWindow([IntPtr]$handle) {
  if ($handle -eq [IntPtr]::Zero) { return }
  for ($attempt = 0; $attempt -lt 3; $attempt++) {
    if ([DshShot.Native]::IsWindowVisible($handle)) { return }
    if ($attempt -eq 0) {
      [void][DshShot.Native]::ShowWindow($handle, 5)
    } elseif ($attempt -eq 1) {
      [void][DshShot.Native]::ShowWindow($handle, 9)
    } else {
      # SWP_SHOWWINDOW | SWP_NOSIZE | SWP_NOZORDER
      [void][DshShot.Native]::SetWindowPos($handle, [IntPtr]::Zero, 0, 0, 0, 0, 0x0041 -bor 0x0002)
    }
    Start-Sleep -Milliseconds 70
  }
}

# Walk the caller's process ancestry so only our own app windows are touched.
$ancestors = New-Object 'System.Collections.Generic.HashSet[int]'
$cursor = $HostPid
while ($cursor -gt 0 -and -not $ancestors.Contains($cursor)) {
  [void]$ancestors.Add($cursor)
  $record = Get-CimInstance Win32_Process -Filter "ProcessId=$cursor" -ErrorAction SilentlyContinue
  if ($null -eq $record) { break }
  $next = [int]$record.ParentProcessId
  if ($next -eq $cursor) { break }
  $cursor = $next
}

$targets = New-Object 'System.Collections.Generic.List[System.IntPtr]'
foreach ($proc in Get-Process -ErrorAction SilentlyContinue) {
  if ($ancestors.Contains([int]$proc.Id) -and $proc.MainWindowHandle -ne [IntPtr]::Zero) {
    [void]$targets.Add([IntPtr]$proc.MainWindowHandle)
  }
}

if ($RestoreOnly) {
  foreach ($handle in $targets) { Show-AppWindow $handle }
  exit 0
}

if ($Hide -eq 1) {
  if ($targets.Count -eq 0) {
    $foreground = [DshShot.Native]::GetForegroundWindow()
    if ($foreground -ne [IntPtr]::Zero) { [void]$targets.Add($foreground) }
  }
  foreach ($handle in $targets) { [void][DshShot.Native]::ShowWindow($handle, 0) }
  Start-Sleep -Milliseconds 240
}

try {
  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $screenDc = [DshShot.Native]::GetDC([IntPtr]::Zero)
  $targetDc = $graphics.GetHdc()
  try {
    # SRCCOPY | CAPTUREBLT: composite the desktop including layered windows.
    $ok = [DshShot.Native]::BitBlt($targetDc, 0, 0, $bounds.Width, $bounds.Height, $screenDc, $bounds.Left, $bounds.Top, [uint32]1087111200)
    if (-not $ok) { throw 'BitBlt failed' }
  } finally {
    $graphics.ReleaseHdc($targetDc)
    [void][DshShot.Native]::ReleaseDC([IntPtr]::Zero, $screenDc)
  }
  $bitmap.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
  $graphics.Dispose()
  $bitmap.Dispose()
} finally {
  foreach ($handle in $targets) { Show-AppWindow $handle }
}
`;

function runPowerShell(scriptPath, args) {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
      { windowsHide: true, timeout: 20000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          rejectRun(new Error(`${error.message}\n${String(stderr || '').trim()}`.trim()));
          return;
        }
        resolveRun(String(stdout || ''));
      }
    );
  });
}

async function captureStill(scriptPath, hide) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-shot-'));
  const target = join(directory, 'still.png');
  try {
    await runPowerShell(scriptPath, ['-Out', target, '-HostPid', String(process.pid), '-Hide', hide ? '1' : '0']);
    return await readFile(target);
  } finally {
    if (hide) {
      // Second, independent pass: a window left hidden is never acceptable.
      await runPowerShell(scriptPath, ['-HostPid', String(process.pid), '-RestoreOnly']).catch(() => {});
    }
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

export const inject = ['webServer'];

export function apply(ctx) {
  if (process.platform !== 'win32') return;

  let ready = null;

  const ensureScript = () => {
    if (ready === null) {
      ready = (async () => {
        const directory = await mkdtemp(join(tmpdir(), 'dsh-shot-script-'));
        const file = join(directory, 'capture.ps1');
        await writeFile(file, CAPTURE_SCRIPT, 'utf8');
        return file;
      })();
    }
    return ready;
  };

  ctx.effect(() => {
    const disposeRoute = ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      handler: async (request, response) => {
        try {
          const url = new URL(request.url ?? ROUTE_PATH, 'http://127.0.0.1');
          const hide = url.searchParams.get('hide') === '1';
          const script = await ensureScript();
          const png = await captureStill(script, hide);
          response.writeHead(200, {
            'content-type': 'image/png',
            'content-length': String(png.length),
            'cache-control': 'no-store',
          });
          response.end(png);
        } catch (error) {
          const message = String((error && error.message) || error);
          response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          response.end(message);
        }
      },
    });
    return () => { disposeRoute(); };
  });
}
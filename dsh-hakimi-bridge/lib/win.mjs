/**
 * win.mjs — Node ⇄ PowerShell/Win32 的桥（模拟人工用）
 * 每个动作都落到 bin/win-helper.ps1：找窗口 / 激活 / 点击 / 组合键 / 剪贴板 / 抓屏。
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PLUGIN_DIR } from './config.mjs';

const execFileP = promisify(execFile);
export const HELPER = path.join(PLUGIN_DIR, 'bin', 'win-helper.ps1');

export async function win(job) {
  const dir = path.join(os.tmpdir(), 'hakimi-win');
  await fsp.mkdir(dir, { recursive: true });
  const jobFile = path.join(dir, `job-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.json`);
  await fsp.writeFile(jobFile, JSON.stringify(job), 'utf8');
  try {
    const { stdout } = await execFileP(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', HELPER, '-Job', jobFile],
      { timeout: 45000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
    );
    const line = String(stdout).trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) return { ok: false, error: 'empty helper output' };
    return JSON.parse(line);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    fsp.unlink(jobFile).catch(() => {});
  }
}

export async function listWindows() {
  const r = await win({ command: 'windows' });
  return r.ok ? r.windows : [];
}

export async function activateWindow(title, pid) {
  return await win({ command: 'activate', title, pid, settleMs: 500 });
}

export async function clickAt(x, y) {
  return await win({ command: 'click', x, y });
}

export async function pressKeys(keys, gapMs = 120) {
  return await win({ command: 'keys', keys, gapMs });
}

export async function setClipboardText(text) {
  return await win({ command: 'clip-text', text });
}

export async function getClipboardText() {
  return await win({ command: 'clip-get' });
}

export async function setClipboardImage(file) {
  return await win({ command: 'clip-image', path: file });
}

export async function copyPage(title, pid) {
  return await win({ command: 'copy-page', title, pid });
}

export async function shotScreen(out) {
  return await win({ command: 'screen', out });
}

export async function shotWindow(title, out, pid) {
  return await win({ command: 'window-shot', title, out, pid });
}
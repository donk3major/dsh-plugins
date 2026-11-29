/**
 * listen.mjs — 后台监听（换窗口/换会话都能接手外脑的消息）
 *
 * 两种模式：
 *   ① clipboard（默认，零打扰）：每 3 秒看一次剪贴板，只要里面出现 TO_DSH 块就落进 inbox。
 *      不抢焦点、不动窗口；bridge.py 也在做同样的事，两条保险。
 *   ② page（可选，会抢焦点）：定时把 Gemini 页面文本抄回来做增量比对。用于「没人复制」时兜底，
 *      代价是每抓一次都会把 Gemini 窗口切到前台一下。
 *
 * 监听进程是 detached 的 node，DSH 重启/换窗口都不影响它。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { PLUGIN_DIR } from './config.mjs';
import { copyPage, getClipboardText, setClipboardText } from './win.mjs';
import { parseReply } from './protocol.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PID_FILE = (cfg) => path.join(cfg.state_dir, 'listener.pid');
const SNAP_FILE = (cfg) => path.join(cfg.state_dir, 'listen-snapshot.json');
const LOG_FILE = (cfg) => path.join(cfg.state_dir, 'listener.log');

function logLine(cfg, msg) {
  const line = `[${new Date().toISOString().slice(0, 19).replace('T', ' ')}] ${msg}\n`;
  try {
    fs.appendFileSync(LOG_FILE(cfg), line, 'utf8');
  } catch {
    /* ignore */
  }
}

export function readListenerState(cfg) {
  try {
    const pid = Number(fs.readFileSync(PID_FILE(cfg), 'utf8').trim());
    if (pid > 0) {
      try {
        process.kill(pid, 0);
        return { running: true, pid };
      } catch {
        return { running: false, pid, stale: true };
      }
    }
  } catch {
    /* no pid file */
  }
  return { running: false, pid: 0 };
}

export async function startListener(cfg) {
  const st = readListenerState(cfg);
  if (st.running) return { ok: true, already: true, pid: st.pid };
  const entry = path.join(PLUGIN_DIR, 'bin', 'listen-daemon.mjs');
  const node = resolveNode(cfg);
  const out = fs.openSync(LOG_FILE(cfg), 'a');
  const child = spawn(node, [entry], {
    cwd: PLUGIN_DIR,
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
    env: { ...process.env, HAKIMI_LISTEN_CHILD: '1' },
  });
  child.unref();
  await fsp.writeFile(PID_FILE(cfg), String(child.pid), 'utf8');
  logLine(cfg, `listener started pid=${child.pid} node=${node} mode=${cfg.listen_mode || 'clipboard'}`);
  return { ok: true, pid: child.pid, node };
}

/**
 * 在 DSH 宿主里 process.execPath 是 "DeepSeek Harness.exe"，拿它 spawn 只会再起一个
 * DSH 实例（2026-11-29 实测：界面按钮点了「没效果」就是这个）。这里显式找真 node。
 */
function resolveNode(cfg) {
  const candidates = [
    process.env.HAKIMI_NODE,
    cfg.node_path,
    'C:\\Users\\<user>\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin\\node.exe',
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\Program Files (x86)\\nodejs\\node.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  if (/^node(\.exe)?$/i.test(path.basename(process.execPath))) return process.execPath;
  throw new Error('找不到 node 可执行文件：请在 config.json 的 node_path 指定（CLI 里跑过说明本机有 node）。');
}

export async function stopListener(cfg) {
  const st = readListenerState(cfg);
  if (!st.running) {
    try {
      fs.unlinkSync(PID_FILE(cfg));
    } catch {
      /* ignore */
    }
    return { ok: true, already: true, pid: 0 };
  }
  try {
    process.kill(st.pid, 'SIGTERM');
  } catch {
    /* ignore */
  }
  await sleep(300);
  try {
    fs.unlinkSync(PID_FILE(cfg));
  } catch {
    /* ignore */
  }
  logLine(cfg, `listener stopped pid=${st.pid}`);
  return { ok: true, pid: st.pid, stopped: true };
}

async function remember(cfg, key) {
  const file = path.join(cfg.state_dir, 'listen-seen.json');
  let seen = [];
  try {
    seen = JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    seen = [];
  }
  if (seen.includes(key)) return false;
  seen.push(key);
  await fsp.writeFile(file, JSON.stringify(seen.slice(-80)), 'utf8');
  return true;
}

/** 剪贴板模式：不抢焦点，见到 TO_DSH 就落盘。 */
async function listenClipboard(cfg, channel) {
  const clip = await getClipboardText();
  if (!clip.ok) return { ok: false, reason: 'clipboard-failed', error: clip.error, mode: 'clipboard' };
  const text = String(clip.text || '');
  const parsed = parseReply(text);
  if (!parsed.hasWorkOrder) {
    return { ok: true, mode: 'clipboard', clip_chars: text.length, appended: 0, has_work_order: false };
  }
  const digest = crypto.createHash('sha1').update(parsed.workOrder).digest('hex');
  if (!(await remember(cfg, digest))) {
    return { ok: true, mode: 'clipboard', clip_chars: text.length, appended: 0, has_work_order: true, duplicate: true };
  }
  const stamp = new Date().toTimeString().slice(0, 8);
  await fsp.appendFile(channel.inboxPath, `\n----- ${stamp} 监听器抓取（剪贴板）-----\n${text.trim()}\n`, 'utf8');
  logLine(cfg, `clipboard captured ${text.length} chars -> inbox`);
  return { ok: true, mode: 'clipboard', clip_chars: text.length, appended: text.length, has_work_order: true };
}

/** 页面模式：抢焦点，抓页面文本做增量。 */
async function listenPage(cfg, channel, opts = {}) {
  const windowTitle = String(opts.window || cfg.media_window || 'Google Gemini');
  const cp = await copyPage(windowTitle);
  await setClipboardText(' ');
  if (!cp.ok || !cp.text) return { ok: false, reason: 'copy-failed', error: cp.error, mode: 'page' };

  const text = String(cp.text);
  let prev = '';
  try {
    prev = JSON.parse(await fsp.readFile(SNAP_FILE(cfg), 'utf8')).text || '';
  } catch {
    prev = '';
  }

  if (!prev) {
    await fsp.writeFile(SNAP_FILE(cfg), JSON.stringify({ at: new Date().toISOString(), chars: text.length, text }), 'utf8');
    logLine(cfg, `baseline snapshot ${text.length} chars`);
    return { ok: true, mode: 'page', baseline: true, page_chars: text.length, delta_chars: 0, appended: 0, has_work_order: false };
  }

  let delta = '';
  if (text.startsWith(prev)) delta = text.slice(prev.length);
  else {
    const idx = text.lastIndexOf('===FROM_DSH===');
    delta = idx >= 0 ? text.slice(idx) : text;
  }

  const parsed = parseReply(delta);
  const looksReply = parsed.hasWorkOrder || /外脑|收到|用户|助手/u.test(delta);
  let appended = 0;
  if (delta.trim() && looksReply) {
    const digest = crypto.createHash('sha1').update(delta).digest('hex');
    if (await remember(cfg, digest)) {
      const stamp = new Date().toTimeString().slice(0, 8);
      await fsp.appendFile(channel.inboxPath, `\n----- ${stamp} 监听器抓取（页面）-----\n${delta.trim()}\n`, 'utf8');
      appended = delta.length;
      logLine(cfg, `page captured ${delta.length} chars -> inbox`);
    }
  }
  await fsp.writeFile(SNAP_FILE(cfg), JSON.stringify({ at: new Date().toISOString(), chars: text.length, text }), 'utf8');
  return { ok: true, mode: 'page', page_chars: text.length, delta_chars: delta.length, appended, has_work_order: parsed.hasWorkOrder };
}

export async function listenOnce(cfg, channel, opts = {}) {
  const mode = String(opts.mode || cfg.listen_mode || 'clipboard');
  return mode === 'page' ? await listenPage(cfg, channel, opts) : await listenClipboard(cfg, channel);
}
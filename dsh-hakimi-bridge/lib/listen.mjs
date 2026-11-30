/**
 * listen.mjs — 后台监听（换窗口/换会话都能接手丛雨的消息）
 *
 * 三种模式：
 *   ⓪ cdp（默认）：走 CDP 主动读页面 —— 不碰剪贴板、不抢焦点，每拍把「新的、已写完的」
 *      回答抄进 inbox。这是唯一能「及时主动读」的模式：你只要在 Gemini 里说话，
 *      inbox 里自动就有，DSH 那边 poll 一下就能接着干活。
 *   ① clipboard（兼容）：每 3 秒看一次剪贴板，只认里面出现 TO_DSH 块；只在你手动复制时才有效。
 *   ② page（兼容，会抢焦点）：选中整页复制再比对增量；每抓一次都会把窗口切前台。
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
  logLine(cfg, `listener started pid=${child.pid} node=${node} mode=${cfg.listen_mode || 'cdp'}`);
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
    path.join(process.env.USERPROFILE || '', '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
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

export async function remember(cfg, key) {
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
  const looksReply = parsed.hasWorkOrder || /丛雨|收到/u.test(delta);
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

const CDP_BASE_FILE = (cfg) => path.join(cfg.state_dir, 'listen-cdp-baseline.json');

/**
 * CDP 模式（默认）：主动读页面 —— 这就是「及时主动读」。
 *
 * 关键设计：
 *   · 首次运行只建基线（把当前所有回答的指纹记下来、**不写 inbox**），
 *     否则一开监听会把历史 9 条全部灌进去。
 *   · 页面还在生成（generating=true）时整拍跳过，绝不用半截回答污染 inbox。
 *   · 每条回答单独一段落盘，格式与 bridge.py 一致（`----- HH:MM:SS 监听器抓取（CDP）-----`），
 *     protocol 的 parseReply 能直接认。
 */
async function listenCdp(cfg, channel) {
  const { cdpAvailable, cdpRead } = await import('./cdp-bridge.mjs');
  const cdp = await cdpAvailable();
  if (!cdp.ok) return { ok: false, reason: 'cdp-unavailable', mode: 'cdp', error: cdp.reason };
  // v1.3.0：只读尾部 6 条（tail），不再整段 innerText —— 长对话下每拍的排版开销从 O(整段) 降到 O(6)
  const r = await cdpRead({ mode: 'tail' });
  if (!r.ok || !r.conv) return { ok: false, reason: 'read-failed', mode: 'cdp' };

  const conv = r.conv;
  // 只排除空回答：短回复（ok / 好 / 数字）也是有效回答，不能因为 <20 字就丢
  const tail = Array.isArray(conv.tail) ? conv.tail.filter((m) => m && m.len > 0) : [];
  const assistant = Number(conv.counts?.assistant) || tail.length;
  const lastLen = tail.length ? tail[tail.length - 1].len : 0;
  const baseFile = CDP_BASE_FILE(cfg);

  let base = null;
  try {
    base = JSON.parse(await fsp.readFile(baseFile, 'utf8'));
  } catch {
    base = null;
  }

  const hash = (text) => crypto.createHash('sha1').update(String(text || '')).digest('hex');
  const rememberTail = async () => {
    for (const m of tail) await remember(cfg, hash(m.text));
  };
  const writeBase = async () => fsp.writeFile(
    baseFile,
    JSON.stringify({ at: new Date().toISOString(), assistant, lastLen, url: conv.url }),
    'utf8',
  );

  // ① 换了对话（URL 变了）：重建基线，绝不把另一个会话的历史灌进来
  if (base && base.url && conv.url && base.url !== conv.url) {
    await rememberTail();
    await writeBase();
    logLine(cfg, `cdp re-baseline (会话切换) ${assistant} answers @ ${conv.url}`);
    return { ok: true, mode: 'cdp', rebaseline: true, counts: conv.counts, appended: 0 };
  }

  // ② 首次：只建基线，不写 inbox
  if (!base) {
    await rememberTail();
    await writeBase();
    logLine(cfg, `cdp baseline ${assistant} answers (tail ${tail.length}) @ ${conv.url}`);
    return { ok: true, mode: 'cdp', baseline: true, counts: conv.counts, appended: 0 };
  }

  // ③ 还在生成，或条数/末条字数还在变 —— 整拍跳过；等下一拍稳定后再抓。
  //    用「条数 + 末条字数」双判据：新回答刚开始（条数 +1、字数很短）也不会被当成完整的抓走。
  const grew = lastLen !== Number(base.lastLen || 0) || assistant !== Number(base.assistant || 0);
  if (conv.generating || grew) {
    await writeBase();
    return {
      ok: true,
      mode: 'cdp',
      skipped: conv.generating ? 'generating' : 'still-growing',
      counts: conv.counts,
      appended: 0,
    };
  }

  // ④ 稳定：只抓尾部里没见过的回答（尾部 6 条足够覆盖一次连发）
  let appended = 0;
  const captured = [];
  for (const m of tail) {
    const digest = hash(m.text);
    if (!(await remember(cfg, digest))) continue;
    const parsed = parseReply(m.text);
    const stamp = new Date().toTimeString().slice(0, 8);
    await fsp.appendFile(channel.inboxPath, `\n----- ${stamp} 监听器抓取（CDP）-----\n${m.text.trim()}\n`, 'utf8');
    appended += m.text.length;
    captured.push({ len: m.len, hasWorkOrder: parsed.hasWorkOrder });
    logLine(cfg, `cdp captured ${m.len} chars -> inbox${parsed.hasWorkOrder ? ' [TO_DSH]' : ''}`);
  }
  await writeBase();
  return { ok: true, mode: 'cdp', counts: conv.counts, appended, captured };
}

export async function listenOnce(cfg, channel, opts = {}) {
  const mode = String(opts.mode || cfg.listen_mode || 'cdp');
  if (mode === 'page') return await listenPage(cfg, channel, opts);
  if (mode === 'clipboard') return await listenClipboard(cfg, channel);
  return await listenCdp(cfg, channel);
}
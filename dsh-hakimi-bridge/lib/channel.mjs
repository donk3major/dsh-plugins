/**
 * channel.mjs — 传话筒读写通道（发送 / 稳定轮询 / 归档 / 进程探活）
 *
 * 协议事实（来自 D:\gemini-bridge\bridge.py）：
 *   ① 小鱼写 dsh_outbox.txt，bridge.py 只在 **mtime 变化** 时重读，并且永远只取
 *      文件里**第一段** ===FROM_DSH=== 块 ⇒ 每次发送必须整文件替换，不能追加。
 *   ② Gemini 的回信由 bridge.py **追加**到 dsh_inbox.txt（含 `----- HH:MM:SS Gemini 的指令 -----`），
 *      文件只增不减 ⇒ 用字节偏移量做增量读取，避免把历史工单反复拉回来。
 *   ③ 回信可能正在被写入 ⇒ 必须等「大小连续 stable_ms 不变」才算写完。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildOutgoing, parseReply } from './protocol.mjs';

const execFileP = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ────────────────────────── 基础 IO ────────────────────────── */

export async function fileSize(p) {
  try {
    const st = await fsp.stat(p);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

export async function atomicWrite(p, text) {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, text, 'utf8');
  await fsp.rename(tmp, p);
}

/** 读取 [offset, EOF) 的文本；文件被截断时自动从 0 重读。 */
export async function readDelta(p, offset) {
  let st;
  try {
    st = await fsp.stat(p);
  } catch {
    return { text: '', size: 0, reset: false };
  }
  let from = offset;
  let reset = false;
  if (st.size < from) {
    from = 0;
    reset = true;
  }
  if (st.size === from) return { text: '', size: st.size, reset };
  const fh = await fsp.open(p, 'r');
  try {
    const len = st.size - from;
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, from);
    return { text: buf.toString('utf8'), size: st.size, reset };
  } finally {
    await fh.close();
  }
}

/* ────────────────────────── 状态账本 ────────────────────────── */

export function statePath(cfg) {
  return path.join(cfg.state_dir, 'hakimi-state.json');
}

export async function readState(cfg) {
  try {
    const raw = await fsp.readFile(statePath(cfg), 'utf8');
    const parsed = JSON.parse(raw);
    return { inbox_offset: 0, pending: null, last_send: null, last_reply: null, ...parsed };
  } catch {
    return { inbox_offset: 0, pending: null, last_send: null, last_reply: null };
  }
}

export async function writeState(cfg, state) {
  await atomicWrite(statePath(cfg), `${JSON.stringify(state, null, 2)}\n`);
}

/* ────────────────────────── 进程探活 ────────────────────────── */

let probeCache = { at: 0, value: null };

/**
 * 找正在跑的 bridge.py（python 进程）。用 PowerShell CIM 探一次，5 秒内复用结果。
 * 探不到不等于通道死了，所以只作为提示依据；发送永远先写盘。
 */
export async function probeBridge(cfg = {}) {
  const now = Date.now();
  if (probeCache.value && now - probeCache.at < 5000) return probeCache.value;
  const ps = [
    "$ErrorActionPreference='SilentlyContinue';",
    // 用 -Filter 先把候选收窄到 python 进程，别全量枚举：进程一多，5 秒内跑不完就会误报「未运行」。
    "Get-CimInstance Win32_Process -Filter \"Name like 'python%'\"",
    "| Where-Object { $_.CommandLine -match 'bridge\\.py' }",
    '| Select-Object -First 1 -ExpandProperty ProcessId',
  ].join(' ');
  let value = { alive: false, pid: 0, detail: 'bridge.py not running' };
  try {
    const { stdout } = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      timeout: 8000,
      windowsHide: true,
    });
    const pid = Number.parseInt(String(stdout).trim(), 10);
    if (Number.isFinite(pid) && pid > 0) value = { alive: true, pid, detail: `python bridge.py pid=${pid}` };
  } catch (err) {
    value = { alive: false, pid: 0, detail: `probe failed: ${err?.message || err}` };
  }
  probeCache = { at: now, value };
  return value;
}

/* ────────────────────────── 发送 ────────────────────────── */

/**
 * 把消息整文件写进 outbox（bridge.py 只认第一段 FROM 块），并把本次基线偏移记进账本。
 * @returns {{digest:string, offset:number, sentAt:string, archive:string, bytes:number}}
 */
export async function send(cfg, channel, message) {
  const text = String(message ?? '').trim();
  if (!text) throw new Error('message 不能为空');
  if (!channel.dirExists) {
    throw new Error(`桥接目录不存在：${channel.dir}（检查 config.json 的 dir / fallback_dirs）`);
  }

  const state = await readState(cfg);
  const offset = await fileSize(channel.inboxPath);
  const payload = buildOutgoing(text);
  const digest = crypto.createHash('sha1').update(text).digest('hex');

  await atomicWrite(channel.outboxPath, payload);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archive = path.join(cfg.state_dir, 'outbox', `${stamp}-${digest.slice(0, 8)}.md`);
  await atomicWrite(archive, payload);

  const pending = { at: new Date().toISOString(), digest, offset, chars: text.length, archive };
  state.pending = pending;
  state.last_send = pending;
  await writeState(cfg, state);

  return { digest, offset, sentAt: pending.at, archive, bytes: Buffer.byteLength(payload, 'utf8') };
}

/* ────────────────────────── 轮询 ────────────────────────── */

/**
 * 等 inbox 增量写完。返回原文与新的读指针；不负责解析（见 commit）。
 * @param {{timeoutSec?:number, pollIntervalMs?:number, stableMs?:number, offset?:number, signal?:AbortSignal}} opts
 */
export async function waitForReply(cfg, channel, opts = {}) {
  const timeoutSec = Number.isFinite(opts.timeoutSec) ? opts.timeoutSec : cfg.timeout_sec;
  const pollMs = Number.isFinite(opts.pollIntervalMs) ? opts.pollIntervalMs : cfg.poll_interval_ms;
  const stableMs = Number.isFinite(opts.stableMs) ? opts.stableMs : cfg.stable_ms;
  const state = await readState(cfg);
  let cursor = Number.isFinite(opts.offset) ? opts.offset : state.pending?.offset ?? state.inbox_offset ?? 0;

  const started = Date.now();
  const deadline = started + Math.max(1, timeoutSec) * 1000;
  let collected = '';
  let lastGrowth = 0;
  let sawGrowth = false;

  while (Date.now() < deadline) {
    if (opts.signal?.aborted) {
      return { ok: false, reason: 'aborted', raw: collected, cursor, elapsedMs: Date.now() - started };
    }
    await sleep(Math.min(pollMs, Math.max(50, deadline - Date.now())));
    const delta = await readDelta(channel.inboxPath, cursor);
    if (delta.reset) cursor = 0;
    if (delta.text) {
      collected += delta.text;
      cursor = delta.size;
      lastGrowth = Date.now();
      sawGrowth = true;
      continue;
    }
    if (sawGrowth && Date.now() - lastGrowth >= stableMs) {
      return { ok: true, reason: 'reply', raw: collected, cursor, elapsedMs: Date.now() - started, settled: true };
    }
  }

  if (collected) {
    // 到点但已经收到内容：先交付，标记可能未写完
    return { ok: true, reason: 'reply-partial', raw: collected, cursor, elapsedMs: Date.now() - started, settled: false };
  }
  return { ok: false, reason: 'timeout', raw: '', cursor, elapsedMs: Date.now() - started, settled: false };
}

/* ────────────────────────── 归档 / 提交 ────────────────────────── */

/**
 * 解析回信、写归档、推进读指针、清 pending。
 * @returns {{parsed:ReturnType<typeof parseReply>, replyArchive:string, workOrderArchive:string|null}}
 */
export async function commit(cfg, { raw, cursor }) {
  const parsed = parseReply(raw);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const replyArchive = path.join(cfg.state_dir, 'replies', `${stamp}.md`);
  await atomicWrite(replyArchive, parsed.clean);

  let workOrderArchive = null;
  if (parsed.hasWorkOrder) {
    workOrderArchive = path.join(cfg.state_dir, 'work-orders', `${stamp}.md`);
    await atomicWrite(workOrderArchive, parsed.workOrder);
  }

  const state = await readState(cfg);
  state.inbox_offset = cursor;
  state.pending = null;
  state.last_reply = {
    at: new Date().toISOString(),
    chars: parsed.clean.length,
    hasWorkOrder: parsed.hasWorkOrder,
    archive: replyArchive,
    workOrderArchive,
  };
  await writeState(cfg, state);

  return { parsed, replyArchive, workOrderArchive };
}

/* ────────────────────────── 状态摘要 ────────────────────────── */

export async function describe(cfg, channel) {
  const state = await readState(cfg);
  const bridge = await probeBridge(cfg);
  return {
    config: {
      dir: cfg.dir,
      fallback_dirs: cfg.fallback_dirs,
      poll_interval_ms: cfg.poll_interval_ms,
      timeout_sec: cfg.timeout_sec,
      stable_ms: cfg.stable_ms,
      max_reply_chars: cfg.max_reply_chars,
      state_dir: cfg.state_dir,
    },
    channel: {
      resolved: channel.dir,
      resolved_from: channel.resolvedFrom,
      dir_exists: channel.dirExists,
      inbox_path: channel.inboxPath,
      outbox_path: channel.outboxPath,
      inbox_bytes: await fileSize(channel.inboxPath),
      outbox_bytes: await fileSize(channel.outboxPath),
      bridge_script: channel.bridgeScript,
      bridge_script_exists: fs.existsSync(channel.bridgeScript),
    },
    bridge,
    state: {
      inbox_offset: state.inbox_offset,
      pending: state.pending,
      last_send: state.last_send,
      last_reply: state.last_reply,
    },
  };
}
#!/usr/bin/env node
/**
 * listen-daemon.mjs — 监听循环本体（由 lib/listen.mjs 以 detached 方式拉起）
 * 每 listen_interval_ms 主动读一次 Gemini 页面（CDP，不碰剪贴板不抢焦点），有新回答就落 inbox。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, resolveChannel, PLUGIN_DIR } from '../lib/config.mjs';
import { listenOnce } from '../lib/listen.mjs';

const cfg = loadConfig({}, PLUGIN_DIR);
const channel = resolveChannel(cfg);

/* 自己登记 pid：用 WMI / 计划任务从外部拉起时，账本也能认对进程 */
try {
  fs.mkdirSync(cfg.state_dir, { recursive: true });
  fs.writeFileSync(path.join(cfg.state_dir, 'listener.pid'), String(process.pid), 'utf8');
} catch {
  /* ignore */
}

function alive() {
  try {
    const pid = Number(fs.readFileSync(path.join(cfg.state_dir, 'listener.pid'), 'utf8').trim());
    return process.pid === pid;
  } catch {
    return false;
  }
}

// v1.3.0：自适应频率 —— 空闲 10s，最近 30s 内往 outbox 写过东西（正在对话）就 3s。
// 原来固定 3s：即使没人说话也每 3 秒起一个 node 进程读页面，Gemini 会周期性卡。
const idleMs = Math.max(2000, Number(process.env.HAKIMI_LISTEN_INTERVAL_MS) || Number(cfg.listen_interval_ms) || 10000);
const activeMs = Math.max(1500, Number(cfg.listen_active_interval_ms) || 3000);
const activeWindowMs = Math.max(5000, Number(cfg.listen_active_window_ms) || 30000);
const mode = process.env.HAKIMI_LISTEN_MODE || cfg.listen_mode || 'cdp';
const started = Date.now();

console.error(`[listen] start pid=${process.pid} mode=${mode} idle=${idleMs}ms active=${activeMs}ms window=${activeWindowMs}ms`);

/* 第一次先等一拍，别和开机/重启抢 */
await new Promise((r) => setTimeout(r, 3000));

for (;;) {
  if (!alive()) process.exit(0);
  try {
    const r = await listenOnce(cfg, channel, { mode });
    if (!r.ok) console.error(`[listen] ${r.reason} ${r.error || ''}`);
  } catch (err) {
    console.error(`[listen] ${err?.message || err}`);
  }
  // 最近在说话（outbox 被写过）就走 active 频率，否则空闲频率
  let interval = idleMs;
  try {
    const st = fs.statSync(channel.outboxPath);
    if (Date.now() - st.mtimeMs < activeWindowMs) interval = activeMs;
  } catch {
    /* 没有 outbox 就按空闲 */
  }
  await new Promise((r) => setTimeout(r, interval));
}
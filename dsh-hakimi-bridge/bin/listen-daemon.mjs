#!/usr/bin/env node
/**
 * listen-daemon.mjs — 监听循环本体（由 lib/listen.mjs 以 detached 方式拉起）
 * 每 listen_interval_ms 抓一次 Gemini 页面文本，有新内容就落 inbox。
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

const interval = Math.max(1500, Number(process.env.HAKIMI_LISTEN_INTERVAL_MS) || cfg.listen_interval_ms || 3000);
const mode = process.env.HAKIMI_LISTEN_MODE || cfg.listen_mode || 'clipboard';
const started = Date.now();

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
  await new Promise((r) => setTimeout(r, interval));
}
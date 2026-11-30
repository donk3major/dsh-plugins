/**
 * config.mjs — 插件配置与桥接目录解析
 *
 * 规格要求默认指向桌面通道 `%SYSTEMDRIVE%\gemini-bridge\`；
 * 但 2026-11-27 起桌面入口已拆除，真身在工作区 `D:\gemini-bridge\`。
 * 所以这里做「配置写桌面、运行时自动回退」：桌面目录存在就用桌面，
 * 不存在就按 fallback_dirs 顺序找第一个真存在的，并把实际用到的路径回报给调用方。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_DIR = path.dirname(HERE);

export const DEFAULT_CONFIG = {
  // 规格里的默认通道（历史路径）
  dir: '%SYSTEMDRIVE%\\gemini-bridge',
  // 桌面入口已拆；真通道在工作区
  fallback_dirs: ['D:\\gemini-bridge'],
  // 显式覆盖（留空则按 dir/fallback_dirs 拼文件名）
  inbox_path: '',
  outbox_path: '',
  log_path: '',
  bridge_script: '',
  // 轮询
  poll_interval_ms: 1500,
  stable_ms: 1200,
  timeout_sec: 120,
  // 输出与行为
  max_reply_chars: 24000,
  fast_fail_when_bridge_down: true,
  // 模拟人工 / 多图发送
  media_window: 'Google Gemini',
  input_point_x: 0.55,
  input_point_y: 0.93,
  media_max_images: 8,
  // 后台监听（v1.3.0：CDP 只读尾部 + 自适应频率）
  listen_interval_ms: 10000,        // 空闲频率
  listen_active_interval_ms: 3000,  // 最近 listen_active_window_ms 内写过 outbox 时的快速频率
  listen_active_window_ms: 30000,
  listen_mode: 'cdp',               // cdp（主动读尾部，不抢焦点）| clipboard | page（会抢焦点）
  listen_auto: true,
  attach_delay_ms: 900,
  text_settle_ms: 900,
  send_settle_ms: 1600,
  shot_interval_ms: 600,
  python_path: 'C:\\Users\\<user>\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe',
  state_dir: path.join(PLUGIN_DIR, 'state'),
};

function dirExists(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readConfigFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * 合并顺序：DEFAULT_CONFIG < config.json < cordis entry 传入的 config < 环境变量。
 * 环境变量 HAKIMI_DIR / HAKIMI_INBOX / HAKIMI_OUTBOX 便于 CLI 用临时目录自测。
 */
export function loadConfig(overrides = {}, pluginDir = PLUGIN_DIR) {
  const fileCfg = readConfigFile(path.join(pluginDir, 'config.json'));
  const cfg = { ...DEFAULT_CONFIG, ...fileCfg, ...(overrides || {}) };
  cfg.state_dir = cfg.state_dir && path.isAbsolute(cfg.state_dir) ? cfg.state_dir : path.join(pluginDir, 'state');
  if (process.env.HAKIMI_DIR) cfg.dir = process.env.HAKIMI_DIR;
  if (process.env.HAKIMI_INBOX) cfg.inbox_path = process.env.HAKIMI_INBOX;
  if (process.env.HAKIMI_OUTBOX) cfg.outbox_path = process.env.HAKIMI_OUTBOX;
  cfg.poll_interval_ms = clampInt(cfg.poll_interval_ms, 100, 60000, DEFAULT_CONFIG.poll_interval_ms);
  cfg.stable_ms = clampInt(cfg.stable_ms, 100, 60000, DEFAULT_CONFIG.stable_ms);
  cfg.timeout_sec = clampInt(cfg.timeout_sec, 1, 1800, DEFAULT_CONFIG.timeout_sec);
  cfg.max_reply_chars = clampInt(cfg.max_reply_chars, 1000, 400000, DEFAULT_CONFIG.max_reply_chars);
  return cfg;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * 计算实际使用的通道文件路径。
 * @returns {{dir:string, inboxPath:string, outboxPath:string, logPath:string, bridgeScript:string,
 *            resolvedFrom:'explicit'|'primary'|'fallback'|'missing', dirExists:boolean,
 *            candidates:string[]}}
 */
export function resolveChannel(cfg) {
  const candidates = [];
  if (cfg.dir) candidates.push(String(cfg.dir));
  for (const d of cfg.fallback_dirs || []) if (d && !candidates.includes(String(d))) candidates.push(String(d));

  // 1) 显式 inbox_path 优先（只要它的所在目录真存在）
  if (cfg.inbox_path && path.isAbsolute(cfg.inbox_path)) {
    const dir = path.dirname(cfg.inbox_path);
    if (dirExists(dir)) {
      return channelFromDir(dir, cfg, 'explicit');
    }
  }

  // 2) 候选目录，取第一个存在的
  for (const dir of candidates) {
    if (dirExists(dir)) return channelFromDir(dir, cfg, dir === String(cfg.dir) ? 'primary' : 'fallback');
  }

  // 3) 都不存在：报第一个候选（调用方会给出清晰提示）
  const dir = candidates[0] || DEFAULT_CONFIG.dir;
  const ch = channelFromDir(dir, cfg, 'missing');
  ch.dirExists = false;
  ch.candidates = candidates;
  return ch;
}

function channelFromDir(dir, cfg, resolvedFrom) {
  const inboxPath = cfg.inbox_path && path.dirname(cfg.inbox_path) === dir ? cfg.inbox_path : path.join(dir, 'dsh_inbox.txt');
  const outboxPath = cfg.outbox_path && path.dirname(cfg.outbox_path) === dir ? cfg.outbox_path : path.join(dir, 'dsh_outbox.txt');
  return {
    dir,
    inboxPath,
    outboxPath,
    logPath: cfg.log_path && path.dirname(cfg.log_path) === dir ? cfg.log_path : path.join(dir, 'bridge.log'),
    bridgeScript: cfg.bridge_script || path.join(dir, 'bridge.py'),
    resolvedFrom,
    dirExists: true,
    candidates: [String(cfg.dir), ...(cfg.fallback_dirs || [])].filter(Boolean),
  };
}
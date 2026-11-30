#!/usr/bin/env node
/**
 * hakimi — dsh-hakimi-bridge 的命令行入口（不依赖 DSH 宿主，可直接跑）
 *
 *   node bin/hakimi.mjs status
 *   node bin/hakimi.mjs ask "内容" [--timeout 120] [--interval 1500] [--no-wait]
 *   node bin/hakimi.mjs poll [--timeout 60]
 *   node bin/hakimi.mjs send "内容"
 *   node bin/hakimi.mjs report [--wait]      # 重建完成后的第一条汇报（闭环联调）
 *   node bin/hakimi.mjs selftest
 *   node bin/hakimi.mjs simulate "回信正文" --yes   # 往真 inbox 塞一条假回信（联调/排障）
 *
 * 环境变量：HAKIMI_DIR / HAKIMI_INBOX / HAKIMI_OUTBOX（临时目录自测用）
 */
import { loadConfig, resolveChannel, PLUGIN_DIR } from '../lib/config.mjs';
import { runAsk, renderText, buildReconnectReport } from '../lib/ask.mjs';
import { runSelftest, appendFakeReply } from '../lib/selftest.mjs';
import { verifyPersistence } from '../lib/verify.mjs';
import { probeBridge } from '../lib/channel.mjs';

const BOOL_FLAGS = new Set(['text', 'no-wait', 'wait-new', 'wait', 'verify', 'yes', 'with-images']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) flags[k] = v;
      else if (!BOOL_FLAGS.has(k) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
        flags[k] = argv[i + 1];
        i += 1;
      } else flags[k] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

const { positional, flags } = parseArgs(process.argv.slice(2));
const command = (positional.shift() || 'status').toLowerCase();
const cfg = loadConfig({}, PLUGIN_DIR);
const channel = resolveChannel(cfg);
const asText = flags.text === true;

function emit(value) {
  if (asText && value && typeof value === 'object' && 'action' in value) {
    console.log(renderText(value));
    return;
  }
  console.log(JSON.stringify(value, null, 2));
}

function buildArgs(message) {
  const args = { message };
  if (flags.timeout !== undefined) args.timeout_sec = Number(flags.timeout);
  if (flags.interval !== undefined) args.poll_interval_ms = Number(flags.interval);
  if (flags['no-wait'] === true) args.wait = false;
  if (flags['wait-new'] === true || (message === undefined && flags.timeout !== undefined)) args.wait_for_new = true;
  if (flags.images) args.images = String(flags.images).split(';').map((s) => s.trim()).filter(Boolean);
  if (flags.shots !== undefined) args.shots = Number(flags.shots);
  if (flags.target) args.shot_target = String(flags.target);
  if (flags.verify === true) args.verify = true;
  if (flags['with-images'] === true) args.shots = args.shots ?? 2;
  return args;
}

try {
  switch (command) {
    case 'status': {
      emit(await runAsk(cfg, channel, { action: 'status' }, {}));
      break;
    }
    case 'ask': {
      const msg = positional.join(' ').trim();
      emit(await runAsk(cfg, channel, { action: 'ask', ...buildArgs(msg) }, {}));
      break;
    }
    case 'poll': {
      emit(await runAsk(cfg, channel, { action: 'poll', ...buildArgs(undefined) }, {}));
      break;
    }
    case 'send': {
      const msg = positional.join(' ').trim();
      emit(await runAsk(cfg, channel, { action: 'send', ...buildArgs(msg) }, {}));
      break;
    }
    case 'read': {
      // 读网页上这整段对话（含 user 侧）—— v1.2.0 新增
      const mode = (positional.shift() || 'full').toLowerCase();
      emit(await runAsk(cfg, channel, { action: 'read', read_mode: ['full', 'round', 'last'].includes(mode) ? mode : 'full' }, {}));
      break;
    }
    case 'send-media':
    case 'shot': {
      const msg = positional.join(' ').trim();
      const args = { action: 'send', ...buildArgs(msg) };
      if (!args.images && flags.shots === undefined) args.shots = 2;
      emit(await runAsk(cfg, channel, args, {}));
      break;
    }
    case 'listen': {
      const sub = (positional.shift() || 'status').toLowerCase();
      const args = { action: 'listen', listen_action: sub, shot_target: flags.target };
      if (flags.page === true) args.listen_mode = 'page';
      emit(await runAsk(cfg, channel, args, {}));
      break;
    }
    case 'report': {
      const bridge = await probeBridge(cfg);
      const msg = buildReconnectReport({ bridgeAlive: bridge.alive, bridgePid: bridge.pid });
      const args = { action: 'ask', ...buildArgs(msg) };
      if (flags.wait !== true) args.wait = false;
      emit(await runAsk(cfg, channel, args, {}));
      break;
    }
    case 'simulate': {
      if (flags.yes !== true) {
        console.error('simulate 会往真 inbox 追加一条假回信；确认请加 --yes');
        process.exit(2);
      }
      const text = positional.join(' ').trim() || '===TO_DSH===\n【模拟施工单】联调占位\n===END_DSH===';
      await appendFakeReply(channel.inboxPath, text);
      emit({ ok: true, appended_to: channel.inboxPath, chars: text.length });
      break;
    }
    case 'verify': {
      const result = await verifyPersistence({ profileDir: flags.profile });
      if (asText) {
        for (const c of result.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}  ${c.detail || ''}`);
        console.log(`\n${result.passed}/${result.total} ${result.ok ? '持久化链全绿' : '有失败'}`);
      } else {
        emit(result);
      }
      process.exit(result.ok ? 0 : 1);
      break;
    }
    case 'selftest': {
      const result = await runSelftest();
      if (asText) {
        for (const c of result.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}  ${c.detail || ''}`);
        console.log(`\n${result.passed}/${result.total} ${result.ok ? '全绿' : '有失败'}`);
      } else {
        emit(result);
      }
      process.exit(result.ok ? 0 : 1);
      break;
    }
    default:
      console.error(`未知命令：${command}\n可用：status | read | ask | poll | send | shot | listen | report | simulate | verify | selftest`);
      process.exit(2);
  }
} catch (err) {
  console.error(`hakimi 失败：${err?.message || err}`);
  process.exit(1);
}
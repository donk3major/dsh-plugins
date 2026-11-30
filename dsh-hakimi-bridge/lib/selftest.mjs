/**
 * selftest.mjs — 不碰真通道的自测：临时目录里跑协议解析 + 通道往返 + 读指针推进。
 * CLI: node bin/hakimi.mjs selftest
 * 也供 test/*.test.mjs 直接 import。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, resolveChannel } from './config.mjs';
import { readDelta, readState, send, waitForReply, commit } from './channel.mjs';
import { parseReply } from './protocol.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runSelftest() {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  /* 1. 协议解析：带 ===TO_DSH=== 的回信 */
  const tagged = [
    '收到，这轮干得不错。下面是下一份工单：',
    '===TO_DSH===',
    '【施工单 #7】把 ask_hakimi 输出接进变更记录',
    '1) 追加一条变更记录',
    '2) 跑 smoke',
    '===END_DSH===',
    '有问题随时回。',
  ].join('\n');
  const p1 = parseReply(tagged);
  add('协议：识别 TO_DSH 块', p1.hasWorkOrder && /施工单 #7/u.test(p1.workOrder), `workOrder=${p1.workOrder.length}字`);
  add('协议：回信正文剔除施工单块', !/===TO_DSH===/u.test(p1.reply) && /干得不错/u.test(p1.reply), JSON.stringify(p1.reply.slice(0, 20)));
  add('协议：剥掉 bridge 分隔行', !/的指令\s*-{3,}$/mu.test(parseReply(`----- 14:40:13 Gemini 的指令 -----\n${tagged}`).clean), 'noise-stripped');

  /* 2. 无标记的普通回信 */
  const p2 = parseReply('先按 V1 修滚动条，改完回报。');
  add('协议：无标记也当回信', !p2.hasWorkOrder && p2.reply.includes('滚动条'), p2.reply);

  /* 3. 临时目录里的完整往返 */
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hakimi-selftest-'));
  const cfg = loadConfig(
    {
      dir: tmp,
      fallback_dirs: [],
      state_dir: path.join(tmp, 'state'),
      poll_interval_ms: 100,
      stable_ms: 200,
      timeout_sec: 5,
      fast_fail_when_bridge_down: false,
    },
    path.join(tmp, 'plugin'),
  );
  const channel = resolveChannel(cfg);
  add('通道：解析到临时目录', channel.dir === tmp && channel.dirExists, channel.dir);

  const sent = await send(cfg, channel, '自测：请回一份施工单');
  const outbox = await fsp.readFile(channel.outboxPath, 'utf8');
  add('发送：outbox 带 FROM 块', outbox.startsWith('===FROM_DSH===') && outbox.includes('===END_FROM==='), `${sent.bytes}B`);
  add('发送：记录 inbox 基线偏移', Number.isInteger(sent.offset), `offset=${sent.offset}`);

  const before = await fileSize(channel.inboxPath);
  await fsp.appendFile(channel.inboxPath, '\n----- 12:00:01 Gemini 的指令 -----\n===TO_DSH===\n【施工单 SELFTEST】回执：三项自测全过\n===END_DSH===\n', 'utf8');
  add('回信：inbox 增长', (await fileSize(channel.inboxPath)) > before, '+200B');

  const got = await waitForReply(cfg, channel, { timeoutSec: 5, pollIntervalMs: 100, stableMs: 200 });
  add('轮询：稳定后取到回信', got.ok && /SELFTEST/u.test(got.raw), `reason=${got.reason} ${got.elapsedMs}ms`);

  const committed = await commit(cfg, { raw: got.raw, cursor: got.cursor });
  add('解析：自动提取施工单', committed.parsed.hasWorkOrder && /三项自测全过/u.test(committed.parsed.workOrder), committed.workOrderArchive || '');
  add('归档：回信落盘', fs.existsSync(committed.replyArchive), committed.replyArchive);
  add('归档：施工单落盘', Boolean(committed.workOrderArchive) && fs.existsSync(committed.workOrderArchive), committed.workOrderArchive || '');

  const state = await readState(cfg);
  add('账本：读指针推进、pending 清空', state.inbox_offset === got.cursor && state.pending === null, `offset=${state.inbox_offset}`);

  const again = await readDelta(channel.inboxPath, state.inbox_offset);
  add('增量读取：不重复消费旧工单', again.text === '' && again.size === state.inbox_offset, `size=${again.size}`);

  const second = await waitForReply(cfg, channel, { timeoutSec: 1, pollIntervalMs: 100, stableMs: 200 });
  add('轮询：没有新内容时超时', second.ok === false && second.reason === 'timeout', second.reason);

  /* 5. 读取层完整性（v1.2.0 起必须能读到 user 侧）——
     CDP 在线时才查；离线只记一条「跳过」，不算失败。
     这条是防回归闸门：谁再把 read 改回「只取最后一条回答」，这里立刻红。 */
  try {
    const { cdpAvailable, cdpRead } = await import('./cdp-bridge.mjs');
    const cdp = await cdpAvailable();
    if (!cdp.ok) {
      add('读取层：CDP 未开（跳过）', true, cdp.reason || 'unreachable');
    } else {
      const r = await cdpRead({ mode: 'full' });
      const conv = r.conv || null;
      const nUser = conv?.counts?.user ?? 0;
      const nAsst = conv?.counts?.assistant ?? 0;
      const userChars = conv
        ? conv.messages.filter((m) => m.role === 'user').reduce((a, m) => a + m.len, 0)
        : 0;
      add('读取层：能取到对话', Boolean(conv && conv.messages && conv.messages.length), `messages=${conv?.messages?.length ?? 0}`);
      add('读取层：含 user 侧消息（防回归）', nUser > 0, `user=${nUser} assistant=${nAsst}`);
      add('读取层：user 侧有正文（不是空壳）', userChars > 0, `userChars=${userChars}`);
    }
  } catch (e) {
    add('读取层：自检异常', false, String(e?.message || e));
  }

  /* 4. 半截未闭合施工单 */
  const p3 = parseReply('===TO_DSH===\n只有开头没有结尾');
  add('协议：未闭合施工单不丢', p3.hasWorkOrder && p3.blocks[0].closed === false, 'closed=false');

  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});

  const failed = checks.filter((c) => !c.ok);
  return { ok: failed.length === 0, total: checks.length, passed: checks.length - failed.length, checks };
}

async function fileSize(p) {
  try {
    return (await fsp.stat(p)).size;
  } catch {
    return 0;
  }
}

export async function appendFakeReply(inboxPath, text) {
  const stamp = new Date().toTimeString().slice(0, 8);
  await fsp.mkdir(path.dirname(inboxPath), { recursive: true });
  await fsp.appendFile(inboxPath, `\n----- ${stamp} Gemini 的指令 -----\n${text}\n`, 'utf8');
  await sleep(10);
}
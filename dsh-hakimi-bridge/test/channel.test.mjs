import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, resolveChannel } from '../lib/config.mjs';
import { commit, readState, send, waitForReply } from '../lib/channel.mjs';
import { runAsk } from '../lib/ask.mjs';

async function makeChannel() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hakimi-test-'));
  const cfg = loadConfig(
    {
      dir: tmp,
      fallback_dirs: [],
      state_dir: path.join(tmp, 'state'),
      poll_interval_ms: 80,
      stable_ms: 150,
      timeout_sec: 4,
      fast_fail_when_bridge_down: false,
    },
    path.join(tmp, 'plugin'),
  );
  return { tmp, cfg, channel: resolveChannel(cfg) };
}

test('send 整文件替换 outbox 并记录基线偏移', async () => {
  const { tmp, cfg, channel } = await makeChannel();
  await fs.writeFile(channel.inboxPath, '历史内容\n', 'utf8');
  const first = await send(cfg, channel, '第一条');
  assert.ok(first.offset > 0);
  const out1 = await fs.readFile(channel.outboxPath, 'utf8');
  assert.ok(out1.startsWith('===FROM_DSH==='));

  const second = await send(cfg, channel, '第二条');
  const out2 = await fs.readFile(channel.outboxPath, 'utf8');
  assert.ok(out2.includes('第二条'));
  assert.ok(!out2.includes('第一条'), '必须整文件替换，bridge.py 只认第一段 FROM 块');
  assert.ok(second.offset >= first.offset);
  await fs.rm(tmp, { recursive: true, force: true });
});

test('wait + commit 收信、提取施工单、推进指针', async () => {
  const { tmp, cfg, channel } = await makeChannel();
  await send(cfg, channel, '请派单');
  await fs.appendFile(
    channel.inboxPath,
    '\n----- 12:00:00 Gemini 的指令 -----\n先说一句\n===TO_DSH===\n【工单】做 A\n===END_DSH===\n',
    'utf8',
  );

  const got = await waitForReply(cfg, channel, { timeoutSec: 4, pollIntervalMs: 80, stableMs: 150 });
  assert.equal(got.ok, true);

  const committed = await commit(cfg, { raw: got.raw, cursor: got.cursor });
  assert.equal(committed.parsed.hasWorkOrder, true);
  assert.ok(committed.parsed.workOrder.includes('做 A'));
  assert.ok(committed.replyArchive);

  const state = await readState(cfg);
  assert.equal(state.pending, null);
  assert.equal(state.inbox_offset, got.cursor);
  assert.equal(state.last_reply.hasWorkOrder, true);
  await fs.rm(tmp, { recursive: true, force: true });
});

test('timeout 时保留读指针，第二次能续收', async () => {
  const { tmp, cfg, channel } = await makeChannel();
  await send(cfg, channel, '请派单');
  const miss = await waitForReply(cfg, channel, { timeoutSec: 0.3, pollIntervalMs: 80, stableMs: 150 });
  assert.equal(miss.ok, false);
  assert.equal(miss.reason, 'timeout');

  await fs.appendFile(channel.inboxPath, '\n来晚了\n', 'utf8');
  const hit = await waitForReply(cfg, channel, { timeoutSec: 3, pollIntervalMs: 80, stableMs: 150 });
  assert.equal(hit.ok, true);
  assert.ok(hit.raw.includes('来晚了'));
  await fs.rm(tmp, { recursive: true, force: true });
});

test('poll wait_for_new=true 会等到并交付新回信', async () => {
  const { tmp, cfg, channel } = await makeChannel();
  const pending = runAsk(cfg, channel, { action: 'poll', wait_for_new: true, timeout_sec: 3, poll_interval_ms: 80 }, {});
  await new Promise((r) => setTimeout(r, 200));
  await fs.appendFile(channel.inboxPath, '\n===TO_DSH===\n【新工单】把 wait_for_new 写进文档\n===END_DSH===\n', 'utf8');
  const res = await pending;
  assert.equal(res.ok, true);
  assert.equal(res.has_work_order, true);
  assert.ok(res.work_order.includes('wait_for_new'));
  await fs.rm(tmp, { recursive: true, force: true });
});

test('inbox 被截断时自动从 0 重读', async () => {
  const { tmp, cfg, channel } = await makeChannel();
  await fs.writeFile(channel.inboxPath, 'A'.repeat(500), 'utf8');
  await send(cfg, channel, 'x');
  await fs.writeFile(channel.inboxPath, '重新开始\n', 'utf8');
  const got = await waitForReply(cfg, channel, { timeoutSec: 3, pollIntervalMs: 80, stableMs: 150 });
  assert.equal(got.ok, true);
  assert.ok(got.raw.includes('重新开始'));
  await fs.rm(tmp, { recursive: true, force: true });
});
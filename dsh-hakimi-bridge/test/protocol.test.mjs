import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOutgoing,
  findMarkedBlocks,
  formatWorkOrderBlock,
  parseReply,
  shorten,
  stripBridgeNoise,
} from '../lib/protocol.mjs';

test('findMarkedBlocks 找出多个块', () => {
  const text = 'a===TO_DSH===one===END_DSH===b===TO_DSH===two===END_DSH===c';
  const blocks = findMarkedBlocks(text);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].body, 'one');
  assert.equal(blocks[1].body, 'two');
});

test('findMarkedBlocks 认带空格的标记（=== TO_DSH ===）', () => {
  const text = '前言\n=== TO_DSH ===\n工单A\n=== END_DSH ===\n后记';
  const blocks = findMarkedBlocks(text);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].body, '工单A');
  const parsed = parseReply(text);
  assert.equal(parsed.hasWorkOrder, true);
  assert.ok(!parsed.reply.includes('工单A'));
});

test('parseReply 提取施工单并从正文剔除', () => {
  const raw = ['前面的话', '===TO_DSH===', '工单正文', '===END_DSH===', '后面的话'].join('\n');
  const parsed = parseReply(raw);
  assert.equal(parsed.hasWorkOrder, true);
  assert.equal(parsed.workOrder, '工单正文');
  assert.ok(parsed.reply.includes('前面的话'));
  assert.ok(parsed.reply.includes('后面的话'));
  assert.ok(!parsed.reply.includes('===TO_DSH==='));
});

test('parseReply 无标记时整段当回信', () => {
  const parsed = parseReply('先修滚动条。');
  assert.equal(parsed.hasWorkOrder, false);
  assert.equal(parsed.reply, '先修滚动条。');
});

test('parseReply 未闭合施工单不丢', () => {
  const parsed = parseReply('===TO_DSH===\n只有开头');
  assert.equal(parsed.hasWorkOrder, true);
  assert.equal(parsed.blocks[0].closed, false);
});

test('stripBridgeNoise 去掉 bridge.py 分隔行', () => {
  const raw = '===== bridge 启动 2026-11-25 19:46:06 =====\n----- 14:40:13 Gemini 的指令 -----\n----- 14:40:20 监听器抓取（CDP）-----\n正文';
  assert.equal(stripBridgeNoise(raw).trim(), '正文');
});

test('stripBridgeNoise 名字无关：任何「XXX 的指令」分隔行都剥掉', () => {
  const raw = '----- 09:01:02 另一个名字 的指令 -----\n正文\n----- 09:01:03 任何名字 的指令 -----';
  assert.equal(stripBridgeNoise(raw).trim(), '正文');
});

test('buildOutgoing 只产出一段 FROM 块', () => {
  const out = buildOutgoing('  hello  ');
  assert.equal(out, '===FROM_DSH===\nhello\n===END_FROM===\n');
});

test('buildOutgoing 拆掉正文里的 TO 标记（防 bridge.py 剪贴板回声）', () => {
  const out = buildOutgoing('请用 ===TO_DSH=== 工单 ===END_DSH=== 回我');
  assert.ok(!/===TO_DSH===/u.test(out.slice('===FROM_DSH==='.length)), '正文不得再出现完整 TO 标记');
  assert.ok(out.includes('=== TO_DSH ==='));
  assert.ok(out.includes('=== END_DSH ==='));
});

test('formatWorkOrderBlock 带高亮标题与接收时间', () => {
  const text = formatWorkOrderBlock('单子', { receivedAt: '2026-11-29T06:00:00.000Z', seq: 3 });
  assert.ok(text.startsWith('【待执行施工单】'));
  assert.ok(text.includes('===TO_DSH===\n单子\n===END_DSH==='));
  assert.ok(text.includes('#3'));
});

test('shorten 超长截断并保留标记', () => {
  const out = shorten('x'.repeat(50), 10);
  assert.equal(out.truncated, true);
  assert.ok(out.text.includes('已截断'));
  assert.ok(out.text.startsWith('x'.repeat(10)));
});
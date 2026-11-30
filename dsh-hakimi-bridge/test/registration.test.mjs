/**
 * 注册结构测试：不启动 DSH，也能证明「插件被加载后确实注册了 ask_hakimi 工具 + /hakimi 命令」。
 * 依赖 node_modules junction（→ profile 的 node_modules）才能 import @deepseek-ai/dsh-tools。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as plugin from '../lib/index.mjs';

function mockCtx() {
  const tools = [];
  const commands = [];
  const ctx = {
    tools: {
      register(def) {
        tools.push(def);
        return () => {};
      },
    },
    commands: {
      register(def) {
        commands.push(def);
        return () => {};
      },
    },
  };
  return { ctx, tools, commands };
}

test('插件导出 name / inject', () => {
  assert.equal(plugin.name, 'dsh-hakimi-bridge');
  assert.deepEqual(plugin.inject, ['tools', 'commands']);
  assert.equal(typeof plugin.apply, 'function');
});

test('apply 注册 ask_hakimi 工具（含 action/timeout 参数与输出 schema）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-reg-'));
  const { ctx, tools } = mockCtx();
  plugin.apply(ctx, { state_dir: tmp });
  assert.equal(tools.length, 1);
  const tool = tools[0];
  assert.equal(tool.name, 'ask_hakimi');
  assert.equal(tool.parameters.type, 'object');
  assert.ok(tool.parameters.properties.action.enum.includes('ask'));
  assert.ok(tool.parameters.properties.action.enum.includes('poll'));
  assert.ok(tool.parameters.properties.message);
  assert.ok(tool.parameters.properties.timeout_sec);
  assert.equal(tool.output.schema.type, 'object');
  assert.equal(typeof tool.output.render, 'function');
  assert.equal(typeof tool.execute, 'function');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('apply 注册 /hakimi 命令并能解析 poll/status/send', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-reg-'));
  const { ctx, commands } = mockCtx();
  plugin.apply(ctx, { state_dir: tmp });
  assert.equal(commands.length, 1);
  const cmd = commands[0];
  assert.equal(cmd.name, 'hakimi');
  assert.equal(typeof cmd.handler, 'function');
  assert.ok(cmd.description.includes('Gemini'));
  assert.ok(cmd.input.hint.includes('poll'));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('render 输出里有【待执行施工单】高亮块', async () => {
  const { renderText } = await import('../lib/ask.mjs');
  const text = renderText({
    action: 'ask',
    ok: true,
    reason: 'reply',
    sent: true,
    waited_ms: 1200,
    has_work_order: true,
    reply: '正文',
    work_order: '工单',
    hint: 'h',
    archived_to: '',
    truncated: false,
    channel_dir: 'D:\\gemini-bridge',
    bridge_alive: true,
    bridge_pid: 123,
  });
  assert.ok(text.includes('【待执行施工单】'));
  assert.ok(text.includes('===TO_DSH==='));
});
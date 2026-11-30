/**
 * dsh-hakimi-bridge — DSH ⇄ 桌面 Gemini Pro（丛雨）本地桥接
 *
 * 零 API 成本：借 bridge.py 把消息贴进桌面 Gemini 网页窗口，再把回信从
 * dsh_inbox.txt 捞回来。注册一个模型可调的工具 `ask_hakimi` 和一条人用命令 `/hakimi`。
 *
 * 落盘位置（持久化，重启不丢）：
 *   %USERPROFILE%\.dsh\plugins\dsh-hakimi-bridge\
 *   profile 侧：dependencies 里 link: 本目录 + dsh.profile.bundles 里列本包 + cordis entry
 *
 * 刻意做到「零外部依赖」：不 import @deepseek-ai/*，工具定义自己按 JSON Schema 写，
 * 这样升级/搬迁 DSH 安装目录时不会因为解析不到 dsh-tools 而整套加载失败。
 */
import { loadConfig, resolveChannel, PLUGIN_DIR } from './config.mjs';
import { runAsk, renderText } from './ask.mjs';
import { readListenerState, startListener, stopListener } from './listen.mjs';
import { probeBridge } from './channel.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const name = 'dsh-hakimi-bridge';
export const inject = ['tools', 'commands'];

const DESCRIPTION = [
  '把一条消息发给桌面 Gemini Pro 窗口里的「丛雨」（外脑/施工单发包方），并等她把回信写回 dsh_inbox.txt。',
  '零 API 成本通道：写 dsh_outbox.txt → bridge.py 粘贴 → 轮询 dsh_inbox.txt（默认 120 秒超时、1.5 秒间隔、1.2 秒稳定判定写完）。',
  '回信里若含 ===TO_DSH=== ... ===END_DSH=== 块，会自动提取并在 work_order 字段标成【待执行施工单】，可直接按它开工。',
  '用法：action="read" 读网页上这整段对话（含你贴进去的 user 原话）；action="ask" 发+等；action="poll" 只续收上一次的回信（不会重复发送）；action="send" 只投递；action="status" 看通道与 bridge.py 进程。',
  'v1.2.0 起 read 走 CDP 读「user-query + message-content」交错全量，不再只取最后一条回答；ask 的回答判定改成「条数增加 + 字数连续相等 + 无停止按钮」，不再把流式半截当写完。',
  'bridge.py 未运行时会立刻返回 bridge-not-running 提示（消息已落盘），按提示起进程并让 Gemini 窗口到前台后，再用 poll 收。',
].join(' ');

/** 参数用标准 JSON Schema（等价于 defineTool 的 spec 转换结果）。 */
const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['ask', 'poll', 'send', 'status', 'listen', 'read'],
      description: 'ask=发+等（默认）；poll=只续收；send=只投递；status=看通道状态；listen=后台监听开关；read=读网页上这整段对话（含 user 侧，不需要先发消息）。',
    },
    read_mode: {
      type: 'string',
      enum: ['full', 'round', 'last'],
      description: 'action=read 时用：full=整段对话（默认，user+回答交错）；round=只看最新一轮（最后一条 user + 其后的回答）；last=只取最后一条回答（旧行为）。',
    },
    listen_action: {
      type: 'string',
      enum: ['start', 'stop', 'status', 'once', 'toggle'],
      description: 'action=listen 时用：start 常驻监听（定时把 Gemini 页面新内容抄进 inbox，换窗口也不影响）；stop 停；status 看；once 只抓一次。',
    },
    listen_mode: {
      type: 'string',
      enum: ['cdp', 'clipboard', 'page'],
      description: '监听取数方式：cdp（默认，主动读页面，不碰剪贴板不抢焦点，这才是「及时主动读」）；clipboard（只看剪贴板里的 TO 块）；page（会抢焦点，整页复制兜底）。',
    },
    message: {
      type: 'string',
      description: 'action=ask/send 时必填：要发给丛雨的正文（别自己包 ===FROM_DSH=== 标记，插件会包）。',
    },
    timeout_sec: {
      type: 'number',
      description: '等待回信的秒数，默认取 config.json 的 timeout_sec（120）。',
    },
    poll_interval_ms: {
      type: 'number',
      description: '轮询间隔毫秒，默认取 config.json 的 poll_interval_ms（1500）。',
    },
    wait: {
      type: 'boolean',
      description: 'ask 时是否等回复；false 等于只投递。默认 true。',
    },
    wait_for_new: {
      type: 'boolean',
      description: 'poll 时即使当前没有 pending 也继续等 inbox 出现新内容（默认 false，立即返回 no-pending）。',
    },
    images: {
      type: 'array',
      items: { type: 'string' },
      description: '要一起发给丛雨的图片绝对路径；和 shots 可叠加。走「模拟人工」直连窗口，不走 outbox。',
    },
    shots: {
      type: 'integer',
      description: '现截几张图一起发（1~8，默认 0 张）。配合 shot_target 指定截屏幕还是某个窗口。',
    },
    shot_target: {
      type: 'string',
      description: '截图目标："screen"（默认，整块屏幕）或窗口标题片段（如 "DeepSeek Harness"）。',
    },
    verify: {
      type: 'boolean',
      description: '发完是否复制页面文本核对（会短暂占用剪贴板；默认 false，只留证据截图）。',
    },
  },
};

const OUTPUT_PROPS = {
  action: { type: 'string', enum: ['ask', 'poll', 'send', 'status', 'listen', 'read'] },
  ok: { type: 'boolean' },
  reason: { type: 'string' },
  sent: { type: 'boolean' },
  waited_ms: { type: 'integer' },
  has_work_order: { type: 'boolean' },
  reply: { type: 'string' },
  work_order: { type: 'string' },
  hint: { type: 'string' },
  archived_to: { type: 'string' },
  truncated: { type: 'boolean' },
  channel_dir: { type: 'string' },
  bridge_alive: { type: 'boolean' },
  bridge_pid: { type: 'integer' },
  attachments: { type: 'integer' },
  media_files: { type: 'array', items: { type: 'string' } },
  evidence: { type: 'string' },
  window_title: { type: 'string' },
  verified: { type: 'boolean' },
  listener_running: { type: 'boolean' },
  listener_pid: { type: 'integer' },
  transport: { type: 'string' },
  cdp_port: { type: 'integer' },
  cdp_browser: { type: 'string' },
  cdp_available: { type: 'boolean' },
  complete: { type: 'boolean' },
  user_delta: { type: 'integer' },
  page_title: { type: 'string' },
  page_url: { type: 'string' },
  generating: { type: 'boolean' },
  last_user_len: { type: 'integer' },
  last_user_head: { type: 'string' },
  counts: { type: 'object', additionalProperties: true },
};

const OUTPUT = {
  schema: { type: 'object', additionalProperties: false, properties: OUTPUT_PROPS },
  render: (_args, value) => [{ type: 'text', text: renderText(value) }],
};

function parseCommandLine(rawInput) {
  const input = String(rawInput ?? '').trim();
  const lower = input.toLowerCase();
  if (!input) return { args: { action: 'status' } };
  if (lower === 'poll') return { args: { action: 'poll' } };
  if (lower === 'status') return { args: { action: 'status' } };
  if (lower === 'read') return { args: { action: 'read' } };
  const rm = /^read\s+(full|round|last)$/iu.exec(input);
  if (rm) return { args: { action: 'read', read_mode: rm[1].toLowerCase() } };
  const m = /^send\s+([\s\S]+)$/iu.exec(input);
  if (m) return { args: { action: 'send', message: m[1] } };
  return { args: { action: 'ask', message: input } };
}

export function apply(ctx, entryConfig = {}) {
  const cfg = loadConfig(entryConfig, PLUGIN_DIR);
  const channel = resolveChannel(cfg);

  const toolDefinition = {
    name: 'ask_hakimi',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: OUTPUT,
    timeoutMs: 180000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const clean = args && typeof args === 'object' ? args : {};
      const action = String(clean.action || 'ask').toLowerCase();
      if (!['ask', 'poll', 'send', 'status', 'listen', 'read'].includes(action)) {
        throw new Error(`未知 action: ${action}（可用 ask / poll / send / status / listen / read）`);
      }
      if (action === 'ask' || action === 'send') {
        if (!String(clean.message ?? '').trim()) throw new Error('action=ask/send 需要非空 message');
      }
      return await runAsk(cfg, channel, clean, { signal: exec?.signal });
    },
  };

  ctx.tools.register(toolDefinition);

  if (cfg.listen_auto === true) {
    startListener(cfg).catch(() => {});
  }

  ctx.commands.register({
    name: 'hakimi',
    description: '给桌面 Gemini Pro（丛雨/外脑）发消息并等回复；自动识别 ===TO_DSH=== 施工单',
    input: { hint: '<消息内容> | poll | send <内容> | status' },
    handler: async ({ rawInput }) => {
      const { args } = parseCommandLine(rawInput);
      try {
        const value = await runAsk(cfg, channel, args, {});
        return { kind: value.ok ? 'success' : 'error', text: renderText(value) };
      } catch (err) {
        return { kind: 'error', text: `hakimi 失败：${err?.message || err}` };
      }
    },
  });

  /* DSH 界面里的「监听」按钮走这两个同源路由（client.js 调用，无 CORS 问题） */
  if (typeof ctx.inject === 'function') ctx.inject(['webServer'], (host) => {
    host.effect(() => {
      const json = (res, status, payload) => {
        res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      };
      const snapshot = async () => {
        const st = readListenerState(cfg);
        const bridge = await probeBridge(cfg);
        return {
          ok: true,
          listening: st.running,
          pid: st.pid,
          bridge_alive: bridge.alive,
          bridge_pid: bridge.pid,
          mode: cfg.listen_mode || 'clipboard',
          interval_ms: cfg.listen_interval_ms || 3000,
          hint: st.running ? `监听中 pid=${st.pid}` : '监听未开',
        };
      };

      host.webServer.register({
        kind: 'exact',
        path: '/dsh-hakimi-bridge/listen/status',
        handler: async (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
          try { json(res, 200, await snapshot()); } catch (err) { json(res, 500, { ok: false, error: String(err) }); }
        },
      }, 'dsh-hakimi-bridge: listen status');

      host.webServer.register({
        kind: 'exact',
        path: '/dsh-hakimi-bridge/listen/toggle',
        handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const st = readListenerState(cfg);
            if (st.running) await stopListener(cfg); else await startListener(cfg);
            json(res, 200, await snapshot());
          } catch (err) { json(res, 500, { ok: false, error: String(err) }); }
        },
      }, 'dsh-hakimi-bridge: listen toggle');

      /* ── 「Gemini」按钮：一键把带调试口的 Gemini 网页开出来（可登录） ──
         ① 9222 已活 → 找到 Gemini 标签就切到前台；没有就新开一个，不重启浏览器
         ② 9222 不通 → spawn start-gemini-cdp.ps1（会关 Chrome 再带 --remote-debugging-port 起来）
         两条路都不改 profile，登录态照旧；没登录过的话开出来自己登一次即可。 */
      const cdpPort = Number(cfg.cdp_port) || 9222;
      const geminiUrl = cfg.gemini_url || 'https://gemini.google.com/app/b119abfdb3af2931';
      const launcher = (() => {
        const configured = cfg.gemini_launcher || '';
        const local = path.join(PLUGIN_DIR, 'bin', 'start-gemini-cdp.ps1');
        if (configured && fs.existsSync(configured)) return configured;
        if (fs.existsSync(local)) return local; // 包自带一份，换机器不用改配置
        return configured || local;
      })();

      const probeCdp = async () => {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 2000);
          const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: ctrl.signal });
          clearTimeout(t);
          if (!r.ok) return { alive: false };
          const v = await r.json();
          return { alive: true, browser: v.Browser || '' };
        } catch {
          return { alive: false };
        }
      };

      const openGemini = async () => {
        const cdp = await probeCdp();
        if (cdp.alive) {
          const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
          const tab = (list || []).find((t) => t.type === 'page' && /gemini\.google\.com/.test(t.url || ''));
          if (tab) {
            await fetch(`http://127.0.0.1:${cdpPort}/json/activate/${tab.id}`).catch(() => {});
            return { ok: true, action: 'activated', port: cdpPort, browser: cdp.browser, url: tab.url };
          }
          const created = await fetch(
            `http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(geminiUrl)}`,
            { method: 'PUT' },
          );
          const t = created.ok ? await created.json().catch(() => ({})) : {};
          return { ok: true, action: 'opened', port: cdpPort, browser: cdp.browser, url: t.url || geminiUrl };
        }
        // 没调试口：交给启动脚本（它会先完全关掉 Chrome 再带端口起来）
        execFile(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher, '-Url', geminiUrl, '-Port', String(cdpPort)],
          { windowsHide: true, timeout: 60000 },
          () => {},
        );
        return {
          ok: true,
          action: 'launching',
          port: cdpPort,
          url: geminiUrl,
          hint: 'Chrome 正在带调试口重启，约 5–10 秒。窗口出来后没登录就在里面登一次，之后登录态会一直保留。',
        };
      };

      host.webServer.register({
        kind: 'exact',
        path: '/dsh-hakimi-bridge/open/gemini',
        handler: async (req, res) => {
          if (req.method !== 'POST' && req.method !== 'GET') {
            res.writeHead(405, { allow: 'POST, GET' });
            res.end();
            return;
          }
          try {
            const cdp = await probeCdp();
            if (req.method === 'GET') {
              json(res, 200, {
                ok: true,
                cdp_alive: cdp.alive,
                browser: cdp.browser || '',
                port: cdpPort,
                url: geminiUrl,
                launcher_exists: true,
              });
              return;
            }
            json(res, 200, await openGemini());
          } catch (err) {
            json(res, 500, { ok: false, error: String(err) });
          }
        },
      }, 'dsh-hakimi-bridge: open gemini');
    });
  });
}
/**
 * cdp-bridge.mjs — 把「CDP 直连 Gemini 页面」接进 ask_hakimi 的编排层
 *
 * v1.2.0：改成 JSON 协议
 *   - 老版靠字符串找 `=== Gemini 回信 ===` 标记来切回答，格式一动就崩；
 *   - 现在 CLI 用 `--json` 输出一行结构化结果，这里 JSON.parse，解析不再靠猜。
 *
 * 新增 cdpRead()：把整段对话（含 user 侧）读回来 —— 老版只读最后一条回答，
 * 因此「人贴进网页的那份工单」永远读不到，这次补上。
 *
 * 不碰剪贴板、不抢焦点、不需要窗口在前台。
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { PLUGIN_DIR } from './config.mjs';

const execFileP = promisify(execFile);
const SCRIPT = path.join(PLUGIN_DIR, 'lib', 'gemini-cdp.mjs');

/** CDP 端点活着吗（2 秒超时，失败就当没开，不影响老路径） */
export async function cdpAvailable(port = process.env.CDP_PORT || 9222) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2000);
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return { ok: false, reason: `http-${r.status}` };
    const v = await r.json();
    return { ok: true, browser: v.Browser || '', port };
  } catch (e) {
    return { ok: false, reason: e?.message || 'unreachable' };
  }
}

/**
 * 确保 CDP 端点可用；**不可用时自动带调试口拉起 Chrome**。
 *
 * 为什么要有这个（2026-11-30 实测踩到）：Chrome 一旦被正常方式重启（或电脑重启），
 * 调试端口就没了；旧逻辑此时「静默落回 bridge.py + 剪贴板」，而那条路在窗口不在前台时
 * 会假成功（日志写「已粘贴并回车」，页面其实什么都没发出去）。主人看到的就是「插件用不了了」。
 * 现在：CDP 不在 → 跑 config.gemini_launcher（脚本自己判断：端口通了只开标签，不通才重启 Chrome）
 *       → 轮询 /json/version 最多 timeoutMs → 拿到了就把真实结果返回。
 *
 * @param {{cdp_port?:number, gemini_launcher?:string, gemini_url?:string}} cfg
 */
export async function ensureCdp(cfg = {}, { timeoutMs = 25000 } = {}) {
  const port = Number(cfg.cdp_port) || Number(process.env.CDP_PORT) || 9222;
  const first = await cdpAvailable(port);
  if (first.ok) return { ...first, launched: false };

  const launcher = String(cfg.gemini_launcher || '');
  const url = String(cfg.gemini_url || 'https://gemini.google.com/app');
  if (!launcher || !fs.existsSync(launcher)) {
    return {
      ok: false, reason: 'no-launcher', port, launched: false,
      hint: `CDP ${port} 不通，且 config.gemini_launcher 指向的文件不存在：${launcher || '(空)'}`,
    };
  }

  // 启动器负责一切（还活着就切标签，死了就带 --remote-debugging-port 重启 Chrome）
  await new Promise((resolve) => {
    try {
      const ch = spawn('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher, '-Url', url, '-Port', String(port),
      ], { stdio: 'ignore', windowsHide: true });
      ch.on('exit', () => resolve());
      ch.on('error', () => resolve());
    } catch { resolve(); }
  });

  const deadline = Date.now() + Math.max(5000, timeoutMs);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 900));
    const again = await cdpAvailable(port);
    if (again.ok) return { ...again, launched: true };
  }
  return { ok: false, reason: 'launch-timeout', port, launched: true, hint: `启动器跑了，但 ${timeoutMs / 1000}s 内 CDP ${port} 仍不通` };
}

/** 跑 CLI，把最后一行 JSON 解出来（stdout 里只应有一行 JSON） */
async function runJson(args, opts = {}) {
  const env = { ...process.env };
  if (opts.env) Object.assign(env, opts.env);
  const { stdout, stderr } = await execFileP(process.execPath, [SCRIPT, ...args], {
    timeout: opts.timeoutMs || 180000,
    maxBuffer: 16 * 1024 * 1024,
    env,
    windowsHide: true,
  });
  const out = String(stdout || '').trim();
  const nl = out.lastIndexOf('\n');
  const tail = nl >= 0 ? out.slice(nl + 1) : out;
  try {
    return { json: JSON.parse(tail), raw: out, stderr: String(stderr || '').trim() };
  } catch {
    return { json: null, raw: out, stderr: String(stderr || '').trim() };
  }
}

/**
 * 通过 CDP 发一条消息给 Gemini，并（可选）等完整回答。
 * @param {string} text
 * @param {{timeoutSec?:number, wait?:boolean, inboxPath?:string}} opts
 */
export async function cdpAsk(text, opts = {}) {
  const timeoutSec = Math.max(8, Math.min(Number(opts.timeoutSec) || 120, 600));
  const args = ['ask', '--json', String(text), String(timeoutSec)];
  const env = {};
  if (opts.inboxPath) env.HAKIMI_INBOX = opts.inboxPath;
  const t0 = Date.now();
  try {
    const { json, raw, stderr } = await runJson(args, {
      env,
      timeoutMs: (timeoutSec + 40) * 1000,
    });
    if (!json) {
      return {
        ok: false,
        sent: false,
        reason: 'cdp-bad-json',
        answer: '',
        raw,
        stderr,
        hint: 'CDP 脚本没回 JSON，看看 raw 里的输出。',
        waited_ms: Date.now() - t0,
      };
    }
    return {
      ok: Boolean(json.ok),
      sent: Boolean(json.sent),
      reason: json.reason || (json.ok ? 'cdp' : 'cdp-failed'),
      answer: json.answer || '',
      complete: Boolean(json.complete),
      truncated_partial: Boolean(json.ok === false && json.answer),
      counts: json.counts || null,
      user_delta: json.user_delta,
      warn: json.warn || '',
      method: json.method,
      raw,
      stderr,
      waited_ms: json.waited_ms || Date.now() - t0,
    };
  } catch (e) {
    return {
      ok: false,
      sent: false,
      reason: 'cdp-error',
      answer: '',
      hint: `CDP 调用失败：${e?.message || e}（Chrome 是不是没带 --remote-debugging-port=9222 启动？）`,
      raw: String(e?.stdout || ''),
      waited_ms: Date.now() - t0,
    };
  }
}

/**
 * 读页面上的对话。
 * @param {{mode?:'full'|'round'|'tail'|'last', json?:boolean}} opts
 *   full  = 整段对话（user + assistant 交错，默认）
 *   round = 最新一轮（最后一条 user + 其后的回答）
 *   last  = 只取最后一条回答（旧行为）
 * @returns {Promise<{ok:boolean, mode:string, transcript?:string, conv?:any, answer?:string, counts?:any, hint?:string}>}
 */
export async function cdpRead(opts = {}) {
  const mode = opts.mode || 'full';
  const args = ['read', '--json'];
  if (mode === 'round') args.push('--round');
  if (mode === 'tail') args.push('--tail');   // v1.3.0：监听器只读尾部 N 条，避免整段 innerText 重排
  if (mode === 'last') {
    // --last 走人话输出，单独处理
    try {
      const { stdout } = await execFileP(process.execPath, [SCRIPT, 'read', '--last'], {
        timeout: 60000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      });
      const s = String(stdout || '');
      const firstNl = s.indexOf('\n');
      const head = firstNl >= 0 ? s.slice(0, firstNl).trim() : '';
      const body = firstNl >= 0 ? s.slice(firstNl + 1).trim() : s.trim();
      const m = head.match(/count=(\d+)\s+total=(\d+)\s+generating=(\w+)/);
      return {
        ok: Boolean(body),
        mode: 'last',
        answer: body,
        counts: m ? { assistant: Number(m[1]), chars: Number(m[2]), generating: m[3] === 'true' } : null,
      };
    } catch (e) {
      return { ok: false, mode: 'last', hint: String(e?.message || e) };
    }
  }
  try {
    const env = {};
    if (opts.tab) env.CDP_TAB = String(opts.tab);
    const { json, raw, stderr } = await runJson(args, { timeoutMs: 90000, env });
    if (!json) return { ok: false, mode, hint: '读页面失败：没解析到 JSON', raw, stderr };
    // round 模式：CLI 的 --json 总是回全量，这里自己切「最新一轮」
    if (mode === 'round' && Array.isArray(json.messages)) {
      const msgs = json.messages;
      let lastUser = -1;
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i].role === 'user' && msgs[i].len > 0) {
          lastUser = i;
          break;
        }
      }
      const slice = lastUser >= 0 ? msgs.slice(lastUser) : msgs.slice(-2);
      return {
        ok: slice.length > 0,
        mode,
        conv: { ...json, messages: slice, counts: json.counts },
        stderr,
      };
    }
    // tail 模式允许空数组（刚开的新对话），否则监听每拍都会误报 read-failed
    const has = mode === 'tail'
      ? Array.isArray(json.tail)
      : Boolean(json.messages && json.messages.length);
    return { ok: has, mode, conv: json, stderr };
  } catch (e) {
    return { ok: false, mode, hint: `读页面失败：${e?.message || e}` };
  }
}

/**
 * 把结构化对话渲染成给人看的摘要（user 侧也能看到，这是这次修复的重点）。
 */
export function renderTranscript(conv, maxChars = 12000) {
  if (!conv || !conv.messages) return '';
  const lines = [];
  let used = 0;
  let u = 0;
  let a = 0;
  for (const m of conv.messages) {
    if (m.len <= 0) continue;
    const tag = m.role === 'user' ? `U${(u += 1)}` : `A${(a += 1)}`;
    const line = `[${tag}/${m.len}字] ${m.text}`;
    if (used + line.length > maxChars) {
      lines.push(`…（后面还有 ${conv.messages.length - (u + a)} 条，已截断）`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n\n');
}
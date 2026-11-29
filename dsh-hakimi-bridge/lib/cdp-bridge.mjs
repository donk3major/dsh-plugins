/**
 * cdp-bridge.mjs — 把「CDP 直连 Gemini 页面」接进 ask_hakimi 的编排层
 *
 * 为什么需要它：插件原生的发送路径是「剪贴板 + 模拟按键」，它不知道输入框在哪，
 * Ctrl+V 会掉进地址栏（实测把 Gemini 标签页导航成了「搜索 - Microsoft 必应」）。
 * 只要 Chrome 带 --remote-debugging-port=9222 起来，就走这里：
 * 直接定位 .ql-editor 写文本、点 aria-label="发送"、再从 message-content 抓回答。
 *
 * 不碰剪贴板、不抢焦点、不需要窗口在前台。
 */
import { execFile } from 'node:child_process';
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
 * 通过 CDP 发一条消息给外脑，并（可选）等回答。
 * @param {string} text
 * @param {{timeoutSec?:number, wait?:boolean, inboxPath?:string}} opts
 */
export async function cdpAsk(text, opts = {}) {
  const timeoutSec = Math.max(8, Math.min(Number(opts.timeoutSec) || 120, 600));
  const args = [SCRIPT, 'ask', String(text), String(timeoutSec)];
  const env = { ...process.env };
  if (opts.inboxPath) env.HAKIMI_INBOX = opts.inboxPath;
  const t0 = Date.now();
  try {
    const { stdout, stderr } = await execFileP(process.execPath, args, {
      timeout: (timeoutSec + 40) * 1000,
      maxBuffer: 8 * 1024 * 1024,
      env,
      windowsHide: true,
    });
    const out = String(stdout || '');
    const marker = '=== 外脑回信 ===';
    const i = out.indexOf(marker);
    let answer = '';
    if (i >= 0) {
      answer = out.slice(i + marker.length);
      // 砍掉后面的 [已追加 …] 账本行
      answer = answer.replace(/\n\[已追加[^\n]*\]\s*$/u, '').trim();
    }
    return {
      ok: Boolean(opts.wait === false) || Boolean(answer),
      sent: /"cleared":\s*true/.test(out),
      reason: answer ? 'cdp' : 'cdp-no-answer',
      answer,
      raw: out.trim(),
      stderr: String(stderr || '').trim(),
      waited_ms: Date.now() - t0,
    };
  } catch (e) {
    return {
      ok: false,
      sent: /"cleared":\s*true/.test(String(e?.stdout || '')),
      reason: 'cdp-error',
      answer: '',
      hint: `CDP 调用失败：${e?.message || e}（Chrome 是不是没带 --remote-debugging-port=9222 启动？）`,
      raw: String(e?.stdout || ''),
      waited_ms: Date.now() - t0,
    };
  }
}
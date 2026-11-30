#!/usr/bin/env node
/**
 * gemini-cdp.mjs — 直连本机 Chrome 的 CDP 客户端（无第三方依赖：Node 22+ 内置 WebSocket）
 *
 * ── v1.2.0 重写：读「整段对话」而不是「最后一条回答」 ──
 * 老版本 READ_LAST 只取 message-content（回答侧）的最后一条，
 * 于是「人贴进输入框的那份工单」永远读不到 —— 报「没收到」其实是读歪了。
 * 现在按 DOM 文档顺序把 user-query 与 message-content 交错取出来，
 * 每条带 role / 序号 / 字数，`read` 默认输出全文。
 *
 * 用法：
 *   node gemini-cdp.mjs tabs                     列出所有页面标签（标注哪个被选中）
 *   node gemini-cdp.mjs probe                    探测页面结构（输入框/按钮）
 *   node gemini-cdp.mjs eval "<javascript>"      在 Gemini 页面执行 JS，打印结果
 *   node gemini-cdp.mjs read [--last|--round|--tail|--json]
 *                                                --last  只输出最后一条回答（旧行为）
 *                                                --round 只输出「最新一轮」（最后一条 user + 其后的回答）
 *                                                --json  输出一行结构化 JSON
 *                                                默认    完整对话，逐条带 [U#]/[A#] 标记
 *   node gemini-cdp.mjs send "<文本>"            写入输入框并发送
 *   node gemini-cdp.mjs ask "<文本>" [秒] [--json]
 *                                                发 + 等完整回答；--json 输出一行结构化 JSON
 *   node gemini-cdp.mjs wait [秒]                只等新回答（不发）
 *
 * 环境变量：
 *   CDP_PORT    默认 9222
 *   CDP_CONV    会话片段（URL 里含这个子串的标签优先；用于多标签时锁定对话）
 *   HAKIMI_INBOX 设置后，ask 取回的回答会追加到这个文件
 */
import fs from 'node:fs';

const PORT = process.env.CDP_PORT || '9222';
const CONV_HINT = (process.env.CDP_CONV || '').trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpJson(path) {
  return fetch(`http://127.0.0.1:${PORT}${path}`).then((r) => r.json());
}

/**
 * 选标签。优先级：
 *   1) CDP_TAB 指定的 tab id（监听器会把它记下来 —— 换窗口/换标签都不再漂）
 *   2) CDP_CONV 指定的会话片段
 *   3) 唯一的 Gemini 页
 *   4) 多个 Gemini 页时取最后一个（最新激活），并打警告
 * 换窗口不会关标签，所以锁 tab id 是最稳的：你切来切去，它还是读同一个标签。
 */
async function pickPage() {
  const list = await httpJson('/json/list');
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const TAB = (process.env.CDP_TAB || '').trim();

  if (TAB) {
    const hit = pages.find((t) => t.id === TAB || t.id.startsWith(TAB));
    if (hit) return hit; // 锁定的标签还在，直接用它（哪怕它当前不是最前）
    process.stderr.write(`[warn] 锁定的标签 ${TAB.slice(0, 8)} 不在了（被关闭？），重新选页\n`);
  }

  const gemini = pages.filter((t) => /gemini\.google\.com/.test(t.url));
  let target = null;
  if (CONV_HINT) target = gemini.find((t) => t.url.includes(CONV_HINT)) || null;
  if (!target && gemini.length === 1) target = gemini[0];
  if (!target && gemini.length > 1) {
    target = gemini[gemini.length - 1];
    const names = gemini.map((t) => `  · ${t.title.slice(0, 50)} <${t.url.slice(30, 70)}>`).join('\n');
    process.stderr.write(
      `[warn] 9222 上有 ${gemini.length} 个 Gemini 标签，已取最后一个；要锁定请设 CDP_TAB=<id> 或 CDP_CONV=<URL 片段>\n${names}\n`,
    );
  }
  if (!target) target = pages[0];
  if (!target) throw new Error('没有可用的页面标签');
  return target;
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.seq = 0;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', (e) => rej(new Error('ws error: ' + (e?.message || 'connect failed'))), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (timer) clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
    return this;
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      // ⚠ 定时器必须存起来、成功时 clearTimeout：
      // 老版留着它，进程要等 30 秒定时器到期才肯退出 ——
      // 于是「读一次页面」实测 30,100 ms（读取本身只要 40 ms），监听器每拍都被拖死。
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, awaitPromise = true) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error(
        'JS 异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'unknown'),
      );
    }
    return r.result?.value;
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function withPage(fn) {
  const target = await pickPage();
  const cdp = await new CDP(target.webSocketDebuggerUrl).connect();
  try {
    return await fn(cdp, target);
  } finally {
    cdp.close();
  }
}

/* ────────────────────────── 页面表达式 ────────────────────────── */

/**
 * 读整段对话。按 DOM 文档顺序取 user-query 与 message-content，交错排列。
 * user 侧用 textContent（innerText 在折叠/未聚焦时会是空的），
 * 并去掉 Gemini 渲染时重复一遍的正文（textContent 常把同一句写两遍）。
 */
const READ_CONV = `(() => {
  const clean = (s) => String(s || '').replace(/\\r/g, '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();
  const stripYou = (s) => clean(s).replace(/^(你说|You said)\\s*/i, '');
  const nodes = [...document.querySelectorAll('user-query, message-content')];
  const messages = nodes.map((el, i) => {
    const isUser = el.tagName.toLowerCase() === 'user-query';
    let t = isUser ? stripYou(el.textContent || el.innerText || '') : clean(el.innerText || el.textContent || '');
    // Gemini 的 user-query textContent 常把同一句写两遍（可见层 + aria 层），
    // 两遍的空白/换行可能不同，所以按「去空白后」比较，而不是逐字符比。
    if (isUser && t.length > 40) {
      const h = Math.floor(t.length / 2);
      const a = t.slice(0, h).replace(/\\s+/g, '');
      const b = t.slice(h).replace(/\\s+/g, '');
      if (a && b === a) t = t.slice(0, h).trim();
      // 第二道：整条形如「X … X」（同一段原样重复两遍）时只留一份
      const dup = t.match(/^([\\s\\S]{8,}?)\\s+\\1$/);
      if (dup) t = dup[1].trim();
    }
    return { i, role: isUser ? 'user' : 'assistant', text: t, len: t.length };
  });
  const users = messages.filter((m) => m.role === 'user').length;
  const assistants = messages.filter((m) => m.role === 'assistant').length;
  const bs = [...document.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') || '');
  const generating = bs.some((a) => /停止|stop/i.test(a));
  return {
    title: document.title,
    url: location.href,
    generating,
    counts: { user: users, assistant: assistants },
    messages,
  };
})()`;

/**
 * 只读尾部 N 条回答（监听器专用，v1.3.0）。
 * 为什么：整段读会对每条 message-content 做 innerText（强制排版），对话一长每拍就重；
 * 监听只需要「最后几条里有没有新回答」，读 6 条足够覆盖一次连发，代价从 O(整段) 降到 O(6)。
 */
const READ_TAIL = `(() => {
  const clean = (s) => String(s || '').replace(/\\r/g, '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();
  const uq = document.querySelectorAll('user-query').length;
  const els = [...document.querySelectorAll('message-content')];
  const tail = els.slice(-6).map((el) => {
    const t = clean(el.innerText || el.textContent || '');
    return { len: t.length, text: t };
  });
  const bs = [...document.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') || '');
  const generating = bs.some((a) => /停止|stop/i.test(a));
  return {
    title: document.title,
    url: location.href,
    generating,
    counts: { user: uq, assistant: els.length },
    tail,
  };
})()`;

/** 旧行为：只取最后一条回答（保留给 --last 与兼容脚本） */
const READ_LAST = `(() => {
  const root = document.querySelector('main') || document.body;
  const full = (root.innerText || '').replace(/\\r/g, '');
  const els = [...document.querySelectorAll('message-content')];
  const lastEl = els.length ? els[els.length - 1] : null;
  let last = lastEl ? (lastEl.innerText || lastEl.textContent || '').trim() : '';
  if (!last) {
    const marks = ['Gemini 说', 'Gemini said'];
    for (const m of marks) {
      const i = full.lastIndexOf(m);
      if (i >= 0) { last = full.slice(i + m.length).trim(); break; }
    }
    if (!last) last = full.trim();
  }
  const bs = [...document.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') || '');
  const generating = bs.some((a) => /停止|stop/i.test(a));
  return { count: els.length, total: full.length, last, generating };
})()`;

const PROBE = `(() => {
  const info = {};
  info.url = location.href;
  info.title = document.title;
  const ce = [...document.querySelectorAll('[contenteditable="true"]')];
  info.contentEditables = ce.map((el) => {
    const r = el.getBoundingClientRect();
    return { tag: el.tagName, cls: (el.className || '').toString().slice(0, 60), w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y), visible: r.width > 0 && r.height > 0 };
  });
  const ta = [...document.querySelectorAll('textarea')];
  info.textareas = ta.map((el) => ({ ph: el.placeholder || '', w: Math.round(el.getBoundingClientRect().width) }));
  info.richTextarea = document.querySelectorAll('rich-textarea').length;
  info.userQueries = document.querySelectorAll('user-query').length;
  info.messageContents = document.querySelectorAll('message-content').length;
  info.buttons = [...document.querySelectorAll('button')].map((b) => ({ aria: b.getAttribute('aria-label') || '', text: (b.innerText || '').trim().slice(0, 20), w: Math.round(b.getBoundingClientRect().width) })).filter((b) => b.w > 0).slice(0, 40);
  return info;
})()`;

function findInputJs() {
  return `(() => {
  const cands = [...document.querySelectorAll('rich-textarea [contenteditable="true"], [contenteditable="true"], textarea')];
  const usable = cands.filter((el) => { const r = el.getBoundingClientRect(); return r.width > 80 && r.height > 10; });
  if (!usable.length) return null;
  const el = usable[usable.length - 1];
  el.focus();
  const r = el.getBoundingClientRect();
  return { ok: true, tag: el.tagName, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
})()`;
}

function writeInputJs(text) {
  const jsonText = JSON.stringify(text);
  return `(() => {
  const cands = [...document.querySelectorAll('rich-textarea [contenteditable="true"], [contenteditable="true"], textarea')];
  const usable = cands.filter((el) => { const r = el.getBoundingClientRect(); return r.width > 80 && r.height > 10; });
  if (!usable.length) return { ok: false, err: 'no input' };
  const el = usable[usable.length - 1];
  const text = ${jsonText};
  el.focus();
  if (el.tagName === 'TEXTAREA') {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  } else {
    el.focus();
    document.execCommand('selectAll', false, null);
    document.execCommand('insertText', false, text);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
  }
  return { ok: true, len: (el.innerText || el.value || '').length, tag: el.tagName };
})()`;
}

const clickSendJs = `(() => {
  const btns = [...document.querySelectorAll('button')];
  const exact = btns.filter((b) => (b.getAttribute('aria-label') || '').trim() === '发送');
  const loose = btns.filter((b) => {
    const r = b.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return false;
    const aria = (b.getAttribute('aria-label') || '').trim();
    return /^(send|发送|提交)$/i.test(aria);
  });
  const b = exact.find((x) => !x.disabled) || loose.find((x) => !x.disabled);
  if (!b) {
    return {
      ok: false,
      err: 'no send button',
      seen: btns.filter((x) => x.getBoundingClientRect().width > 10).map((x) => (x.getAttribute('aria-label') || x.innerText.trim()).slice(0, 16)).slice(0, 30),
    };
  }
  const r = b.getBoundingClientRect();
  b.click();
  return { ok: true, aria: b.getAttribute('aria-label'), x: Math.round(r.x), y: Math.round(r.y) };
})()`;

/* ────────────────────────── 业务逻辑 ────────────────────────── */

async function doSend(cdp, text) {
  const focused = await cdp.evaluate(findInputJs());
  if (!focused) throw new Error('找不到输入框');
  const w = await cdp.evaluate(writeInputJs(text));
  if (!w.ok || !(w.len > 0)) throw new Error('写入输入框失败: ' + JSON.stringify(w));
  // Angular 需要一拍才会把发送按钮点亮
  for (let i = 0; i < 8; i += 1) {
    await sleep(250);
    const ready = await cdp.evaluate(
      `(() => { const b=[...document.querySelectorAll('button')].find(x=>(x.getAttribute('aria-label')||'').trim()==='发送'); return b ? !b.disabled && b.getAttribute('aria-disabled') !== 'true' : false; })()`,
    );
    if (ready) break;
  }
  const btn = await cdp.evaluate(clickSendJs);
  let method = 'button';
  if (!btn.ok) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', windowsVirtualKeyCode: 13, key: 'Enter', code: 'Enter' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 13, key: 'Enter', code: 'Enter' });
    method = 'enter';
  }
  await sleep(600);
  const after = await cdp.evaluate(
    `(() => { const ed=document.querySelector('.ql-editor'); return ed ? (ed.innerText || ed.textContent || '').trim() : ''; })()`,
  );
  return { focused, written: w, button: btn, method, editorAfter: after, cleared: String(after || '').length === 0 };
}

/** 最新一轮 = 最后一条非空 user 之后的所有非空回答 */
export function latestRound(conv) {
  const msgs = (conv && conv.messages) || [];
  let lastUser = -1;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i].role === 'user' && msgs[i].len > 0) {
      lastUser = i;
      break;
    }
  }
  const after = lastUser >= 0 ? msgs.slice(lastUser + 1) : msgs.slice();
  return {
    user: lastUser >= 0 ? msgs[lastUser] : null,
    answers: after.filter((m) => m.role === 'assistant' && m.len > 0),
  };
}

/**
 * 等「新的那一条回答」写完。
 *
 * 判定比老版严：
 *   ① 必须是回答条数增加（不再用「总字数变了」这种模糊信号）
 *   ② 字数必须连续 2 拍严格相等（用长度比，不用整段字符串比 —— 更稳也更快）
 *   ③ 页面不能还挂着「停止」按钮（正在生成）
 *   ④ 文本里不能是「正在思考」之类的占位
 *   ⑤ 长度 > 0（短回答也要能判完 —— 曾经卡在「至少 20 字」，导致 MONITOR-OK 这种短回复永远超时）
 * 阶段一（等出现）最多用 timeoutSec 的 1/3，剩下的留给「等写完」。
 */
async function waitAnswer(cdp, base, sec) {
  const baseA = (base.counts && base.counts.assistant) || 0;
  const baseU = (base.counts && base.counts.user) || 0;
  const t0 = Date.now();
  const hardDeadline = t0 + sec * 1000;
  const appearDeadline = t0 + Math.min(30, Math.max(10, sec / 3)) * 1000;

  let appeared = false;
  while (Date.now() < Math.min(appearDeadline, hardDeadline)) {
    await sleep(1200);
    const now = await cdp.evaluate(READ_CONV);
    if (now.counts.assistant > baseA) {
      appeared = true;
      break;
    }
  }
  if (!appeared) {
    const tail = await cdp.evaluate(READ_CONV);
    return {
      ok: false,
      reason: 'no-new-answer',
      partial: false,
      answer: '',
      counts: tail.counts,
      userDelta: tail.counts.user - baseU,
      elapsed_ms: Date.now() - t0,
    };
  }

  let prevLen = -1;
  let stable = 0;
  let last = { text: '', len: 0 };
  let counts = null;
  while (Date.now() < hardDeadline) {
    await sleep(1500);
    const now = await cdp.evaluate(READ_CONV);
    counts = now.counts;
    const as = now.messages.filter((m) => m.role === 'assistant');
    last = as[as.length - 1] || { text: '', len: 0 };
    const thinking = /正在(深入)?思考|思考中|Thinking\.\.\./i.test(last.text);
    if (last.len > 0 && last.len === prevLen && !now.generating && !thinking) {
      stable += 1;
      if (stable >= 2) {
        return {
          ok: true,
          reason: 'complete',
          complete: true,
          answer: last.text,
          counts,
          userDelta: counts.user - baseU,
          elapsed_ms: Date.now() - t0,
        };
      }
    } else {
      stable = 0;
    }
    prevLen = last.len;
  }
  return {
    ok: false,
    reason: 'answer-not-stable',
    partial: true,
    answer: last.text || '',
    counts: counts || base.counts,
    userDelta: (counts ? counts.user : baseU) - baseU,
    elapsed_ms: Date.now() - t0,
  };
}

function appendInbox(inboxPath, body) {
  const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const rec = `\n----- ${stamp} Gemini 的指令 -----\n${body}\n`;
  fs.appendFileSync(inboxPath, rec, 'utf8');
  return rec.length;
}

/** 人话格式：逐条带 [U#]/[A#] 标记 */
function formatTranscript(conv) {
  const lines = [
    `[页面] ${conv.title}`,
    `[URL ] ${conv.url}`,
    `[计数] user=${conv.counts.user} assistant=${conv.counts.assistant} generating=${conv.generating}`,
    '',
  ];
  let u = 0;
  let a = 0;
  for (const m of conv.messages) {
    if (m.role === 'user') {
      u += 1;
      lines.push(`[U${u}/${m.len}字] ${m.text}`);
    } else {
      a += 1;
      lines.push(`[A${a}/${m.len}字] ${m.text}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function formatRound(conv) {
  const r = latestRound(conv);
  const lines = [`[页面] ${conv.title}`, `[计数] user=${conv.counts.user} assistant=${conv.counts.assistant}`, ''];
  if (r.user) lines.push(`[最后一条 user / ${r.user.len}字] ${r.user.text}`, '');
  if (r.answers.length) {
    r.answers.forEach((m, i) => lines.push(`[回答 ${i + 1} / ${m.len}字] ${m.text}`, ''));
  } else {
    lines.push('[本轮还没有回答]');
  }
  return lines.join('\n');
}

/* ────────────────────────── CLI ────────────────────────── */

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const rest = argv.slice(1).filter((a) => !a.startsWith('--'));

  if (!cmd) {
    console.log('用法: node gemini-cdp.mjs tabs|probe|eval|read|send|ask|wait ...');
    process.exit(1);
  }

  if (cmd === 'tabs') {
    const list = await httpJson('/json/list');
    const pages = list.filter((x) => x.type === 'page');
    let picked = null;
    try {
      picked = await pickPage();
    } catch {}
    for (const t of pages) {
      const mark = picked && t.id === picked.id ? ' ← 会被读取' : '';
      console.log(`[${t.id.slice(0, 12)}] ${t.title}  <${t.url.slice(0, 90)}>${mark}`);
    }
    return;
  }

  if (cmd === 'probe') {
    const info = await withPage((cdp) => cdp.evaluate(PROBE));
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  if (cmd === 'eval') {
    const js = rest.join(' ');
    if (!js) throw new Error('需要 JS 表达式');
    const v = await withPage((cdp) => cdp.evaluate(js));
    console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
    return;
  }

  if (cmd === 'read') {
    if (flags.has('--tail')) {
      const conv = await withPage(async (cdp, target) => {
        const c = await cdp.evaluate(READ_TAIL);
        return { ...c, tab: target.id };
      });
      console.log(JSON.stringify(conv));
      return;
    }
    if (flags.has('--last')) {
      const r = await withPage((cdp) => cdp.evaluate(READ_LAST));
      console.log(`[count=${r.count} total=${r.total} generating=${r.generating}]`);
      console.log(r.last);
      return;
    }
    const conv = await withPage(async (cdp, target) => {
      const c = await cdp.evaluate(READ_CONV);
      return { ...c, tab: target.id };
    });
    if (flags.has('--json')) {
      console.log(JSON.stringify(conv));
      return;
    }
    if (flags.has('--round')) {
      console.log(formatRound(conv));
      return;
    }
    console.log(formatTranscript(conv));
    return;
  }

  if (cmd === 'send') {
    const text = rest.join(' ');
    if (!text) throw new Error('需要文本');
    const out = await withPage((cdp) => doSend(cdp, text));
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === 'ask') {
    const args = [...rest];
    let sec = 90;
    for (let i = args.length - 1; i >= 0; i -= 1) {
      if (/^\d+$/.test(args[i])) {
        sec = Number(args[i]);
        args.splice(i, 1);
        break;
      }
    }
    const inbox = process.env.HAKIMI_INBOX || '';
    const text = args.join(' ');
    if (!text) throw new Error('需要文本');

    const res = await withPage(async (cdp) => {
      const before = await cdp.evaluate(READ_CONV);
      const sent = await doSend(cdp, text);
      if (!sent.cleared) sent.warn = '输入框未被清空，发送可能没生效';
      const waited = await waitAnswer(cdp, before, sec);
      if (waited.userDelta === 0) {
        sent.warn = (sent.warn ? sent.warn + '；' : '') + 'user 条数没增加 —— 消息可能没真正发出去';
      }
      return { before: before.counts, sent, waited };
    });

    if (flags.has('--json')) {
      console.log(
        JSON.stringify({
          ok: Boolean(res.waited.ok && res.sent.cleared),
          sent: Boolean(res.sent.cleared),
          answer: res.waited.answer || '',
          complete: Boolean(res.waited.complete),
          reason: res.waited.reason,
          counts: res.waited.counts,
          user_delta: res.waited.userDelta,
          before: res.before,
          waited_ms: res.waited.elapsed_ms,
          warn: res.sent.warn || '',
          method: res.sent.method,
        }),
      );
      if (!res.waited.ok) process.exitCode = 2;
      return;
    }

    console.log(JSON.stringify(res.sent, null, 2));
    if (res.waited.ok) {
      console.log(`[完整] user=${res.waited.counts.user} assistant=${res.waited.counts.assistant} 用时 ${Math.round(res.waited.elapsed_ms / 1000)}s`);
      console.log('=== Gemini 回信 ===');
      console.log(res.waited.answer);
      if (inbox) {
        const n = appendInbox(inbox, res.waited.answer);
        console.log(`[已追加 ${n} 字到 ${inbox}]`);
      }
      return;
    }
    console.log(`[没等到稳定回答: ${res.waited.reason}${res.waited.partial ? ' · 下面是已拿到的部分' : ''}]`);
    console.log(`[计数] user=${res.waited.counts.user} assistant=${res.waited.counts.assistant} userΔ=${res.waited.userDelta}`);
    if (res.waited.answer) console.log(res.waited.answer);
    process.exitCode = 2;
    return;
  }

  if (cmd === 'wait') {
    const sec = Number(rest[0] || 90);
    const r = await withPage(async (cdp) => {
      const before = await cdp.evaluate(READ_CONV);
      return await waitAnswer(cdp, before, sec);
    });
    if (flags.has('--json')) {
      console.log(JSON.stringify(r));
      if (!r.ok) process.exitCode = 2;
      return;
    }
    if (!r.ok) {
      console.log(`[${r.reason}]`);
      if (r.answer) console.log(r.answer);
      process.exit(2);
    }
    console.log(`[done] user=${r.counts.user} assistant=${r.counts.assistant} 回答=${r.answer.length}字`);
    console.log(r.answer);
    return;
  }

  throw new Error('未知命令: ' + cmd);
}

main().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
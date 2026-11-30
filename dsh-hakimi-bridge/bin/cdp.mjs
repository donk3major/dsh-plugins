#!/usr/bin/env node
/**
 * cdp.mjs — 直连本机 Chrome 的 CDP 客户端（无第三方依赖：Node 22+ 内置 WebSocket）
 *
 * 用法：
 *   node cdp.mjs tabs                      列出所有页面标签
 *   node cdp.mjs eval "<javascript>"       在 Gemini 页面执行 JS，打印结果
 *   node cdp.mjs read                      取页面最后的对话文本（回答侧）
 *   node cdp.mjs send "<文本>"             写入输入框并发送
 *   node cdp.mjs wait [秒]                 等页面出现新的回答文本并打印
 *
 * 环境变量：
 *   CDP_PORT  默认 9222
 *   CDP_URL   直接指定 ws url（优先）
 */
import fs from 'node:fs';

const PORT = process.env.CDP_PORT || '9222';

function httpJson(path) {
  return fetch(`http://127.0.0.1:${PORT}${path}`).then((r) => r.json());
}

async function pickPage() {
  const list = await httpJson('/json/list');
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const gemini = pages.find((t) => /gemini\.google\.com/.test(t.url));
  const target = gemini || pages[0];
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
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
    return this;
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 30000);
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

async function doSend(cdp, text) {
  const focused = await cdp.evaluate(findInputJs());
  if (!focused) throw new Error('找不到输入框');
  const w = await cdp.evaluate(writeInputJs(text));
  if (!w.ok || !(w.len > 0)) throw new Error('写入输入框失败: ' + JSON.stringify(w));
  // Angular 需要一拍才会把发送按钮点亮
  for (let i = 0; i < 8; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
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
  // 确认发出：输入框被清空
  await new Promise((r) => setTimeout(r, 600));
  const after = await cdp.evaluate(
    `(() => { const ed=document.querySelector('.ql-editor'); return ed ? ed.innerText.trim() : ''; })()`,
  );
  return { focused, written: w, button: btn, method, editorAfter: after, cleared: after.length === 0 };
}

async function waitAnswer(cdp, base, sec) {
  const deadline = Date.now() + sec * 1000;
  const baseCount = base.count;
  const baseTotal = base.total;
  let started = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1200));
    const now = await cdp.evaluate(READ_LAST);
    if (now.count > baseCount || now.total > baseTotal + 5) {
      started = now;
      break;
    }
  }
  if (!started) return { ok: false, reason: 'no-new-content', total: baseTotal };

  let prev = started;
  let stable = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const now = await cdp.evaluate(READ_LAST);
    const thinking = /正在(深入)?思考|Thinking|Generating/.test(now.last || '');
    const same = now.last === prev.last && now.count === prev.count;
    if (same && !now.generating && !thinking && (now.last || '').trim().length > 0) {
      stable += 1;
      if (stable >= 3) {
        return { ok: true, answer: (now.last || '').trim(), count: now.count, total: now.total };
      }
    } else {
      stable = 0;
    }
    prev = now;
  }
  return {
    ok: false,
    reason: 'answer-not-stable',
    answer: (prev.last || '').trim(),
    generating: prev.generating,
    count: prev.count,
    total: prev.total,
  };
}

function appendInbox(inboxPath, body) {
  const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const rec = `\n----- ${stamp} Gemini 的指令 -----\n${body}\n`;
  fs.appendFileSync(inboxPath, rec, 'utf8');
  return rec.length;
}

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
  info.buttons = [...document.querySelectorAll('button')].map((b) => ({ aria: b.getAttribute('aria-label') || '', text: (b.innerText || '').trim().slice(0, 20), w: Math.round(b.getBoundingClientRect().width) })).filter((b) => b.w > 0).slice(0, 40);
  return info;
})()`;

const READ_LAST = `(() => {
  const root = document.querySelector('main') || document.body;
  const full = (root.innerText || '').replace(/\\r/g, '');
  const els = [...document.querySelectorAll('message-content')];
  const lastEl = els.length ? els[els.length - 1] : null;
  let last = lastEl ? (lastEl.innerText || '').trim() : '';
  if (!last) {
    // 兜底：按「Gemini 说」切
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
    // contenteditable：先全选清空，再插入纯文本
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
  // Gemini 的发送按钮 aria-label 精确是「发送」；其它含「发送」的（侧边栏对话菜单）必须排除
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

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd) {
    console.log('用法: node cdp.mjs tabs|eval|read|send|wait|probe ...');
    process.exit(1);
  }

  if (cmd === 'tabs') {
    const list = await httpJson('/json/list');
    for (const t of list.filter((x) => x.type === 'page')) {
      console.log(`[${t.id.slice(0, 12)}] ${t.title}  <${t.url.slice(0, 90)}>`);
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
    const r = await withPage((cdp) => cdp.evaluate(READ_LAST));
    console.log(`[count=${r.count} total=${r.total} generating=${r.generating}]`);
    console.log(r.last);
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
    // 一条命令走完：记基线 → 发 → 等回答稳定 → 打印 → 可选落 dsh_inbox.txt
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
      const before = await cdp.evaluate(READ_LAST);
      const sent = await doSend(cdp, text);
      if (!sent.cleared) sent.warn = '输入框未被清空，发送可能没生效';
      const waited = await waitAnswer(cdp, before, sec);
      return { sent, waited };
    });

    console.log(JSON.stringify(res.sent, null, 2));
    if (res.waited.ok) {
      console.log('=== Gemini 回信 ===');
      console.log(res.waited.answer);
      if (inbox) {
        const n = appendInbox(inbox, res.waited.answer);
        console.log(`[已追加 ${n} 字到 ${inbox}]`);
      }
    } else {
      console.log(`[没等到稳定回答: ${res.waited.reason}]`);
      if (res.waited.answer) console.log(res.waited.answer);
      process.exitCode = 2;
    }
    return;
  }

  if (cmd === 'wait') {
    const sec = Number(rest[0] || 90);
    const r = await withPage(async (cdp) => {
      const before = await cdp.evaluate(READ_LAST);
      return await waitAnswer(cdp, before, sec);
    });
    if (!r.ok) {
      console.log(`[${r.reason}]`);
      if (r.answer) console.log(r.answer);
      process.exit(2);
    }
    console.log(`[done] count=${r.count} answer=${r.answer.length}字`);
    console.log(r.answer);
    return;
  }

  throw new Error('未知命令: ' + cmd);
}

main().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
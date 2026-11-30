/**
 * media.mjs — 「模拟人工」发送：把多张截图/图片一次性贴进 Gemini 窗口
 *
 * 为什么单独一条路：bridge.py 只会把**文本**丢进剪贴板再 Ctrl+V。
 * 图片不在它的能力里，所以这里直接操作窗口：
 *   激活窗口 → Esc → 逐张图放剪贴板 + Ctrl+V（Gemini 会把每张都挂到输入框）
 *   → 放文本 + Ctrl+V → Enter → 抓一张证据图存档。
 *
 * 图片粘贴依赖 Gemini 网页端「Ctrl+V 直接粘截图」的行为（2026-11-29 实测确认）。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PLUGIN_DIR } from './config.mjs';
import { fileSize, probeBridge, readState, waitForReply, commit, writeState, atomicWrite } from './channel.mjs';

const execFileP = promisify(execFile);
const CDP_CLI = path.join(PLUGIN_DIR, 'lib', 'gemini-cdp.mjs');

/**
 * 在 Gemini 页面里跑一段 JS（走插件自带的 CDP CLI）。
 * 2026-11-30 加：发图/发文本不再依赖「坐标点击 + 剪贴板 + 整页复制核对」——
 * 那套在窗口不在前台、或窗口尺寸变了时会假成功（日志说发了，页面其实没动）。
 */
async function cdpEval(js, { timeoutMs = 30000 } = {}) {
  try {
    const { stdout } = await execFileP(process.execPath, [CDP_CLI, 'eval', js], {
      timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    });
    const t = String(stdout || '').trim();
    const nl = t.lastIndexOf(String.fromCharCode(10));
    return nl >= 0 ? t.slice(nl + 1) : t;
  } catch (e) {
    return `__err__:${e?.message || e}`;
  }
}
const CDP_OK = (v) => typeof v === 'string' && !v.startsWith('__err__');
import { shorten } from './protocol.mjs';
import { activateWindow, clickAt, copyPage, pressKeys, setClipboardImage, setClipboardText, shotScreen, shotWindow } from './win.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

/**
 * @param {object} cfg
 * @param {object} channel
 * @param {{message?:string, images?:string[], shots?:number, shotTarget?:string, wait?:boolean, timeoutSec?:number, verify?:boolean}} opts
 */
export async function sendWithMedia(cfg, channel, opts = {}) {
  const message = String(opts.message ?? '').trim();
  const images = (Array.isArray(opts.images) ? opts.images : []).map(String).filter((p) => p && fs.existsSync(p));
  const missing = (Array.isArray(opts.images) ? opts.images : []).map(String).filter((p) => p && !fs.existsSync(p));
  const shots = Math.max(0, Math.min(Number(opts.shots) || 0, Math.max(1, cfg.media_max_images || 8)));
  const shotTarget = String(opts.shotTarget || 'screen');
  const windowTitle = String(cfg.media_window || 'Gemini');

  const out = {
    ok: false,
    reason: 'media',
    message,
    attachments: 0,
    media_files: [],
    evidence: '',
    window_title: '',
    verified: false,
    sent_at: '',
    hint: '',
    archive: '',
  };

  const winDir = path.join(cfg.state_dir, 'media', stamp());
  await fsp.mkdir(winDir, { recursive: true });

  /* 1) 先抓图（在激活 Gemini 之前抓，避免把 Gemini 自己抓进去） */
  const files = [...images];
  for (let i = 0; i < shots; i += 1) {
    const outFile = path.join(winDir, `shot-${String(i + 1).padStart(2, '0')}.png`);
    const r = shotTarget === 'screen'
      ? await shotScreen(outFile)
      : await shotWindow(shotTarget, outFile);
    if (r.ok && fs.existsSync(outFile)) files.push(outFile);
    await sleep(Math.max(200, Number(cfg.shot_interval_ms) || 600));
  }

  if (files.length === 0 && !message) {
    out.reason = 'nothing-to-send';
    out.hint = '既没有图片也没有文字：给 images / shots 或 message。';
    return out;
  }
  if (missing.length) {
    out.hint = `这些图片路径不存在，已跳过：${missing.join(', ')}`;
  }

  /* 2) 激活目标窗口（默认标题含 Gemini；桌面端和网页端都认） */
  const active = await activateWindow(windowTitle);
  if (!active.ok) {
    out.reason = 'window-not-found';
    out.hint = `找不到标题含「${windowTitle}」的窗口。先把 Gemini 网页端或桌面端打开，或在 config.json 里改 media_window。`;
    return out;
  }
  out.window_title = active.window?.title || '';
  const rect = active.window?.rect;
  // 输入框定位：CDP 精确 focus 优先；CDP 不可用才退回坐标点击（坐标依赖窗口布局，最容易点偏）
  const focusInput = async () => {
    const r = await cdpEval('(() => { const ed=document.querySelector(".ql-editor"); if(!ed) return "no-editor"; ed.focus(); const s=window.getSelection(); const g=document.createRange(); g.selectNodeContents(ed); g.collapse(false); s.removeAllRanges(); s.addRange(g); return "ok"; })()');
    if (CDP_OK(r) && r === 'ok') return 'cdp';
    if (rect && rect.width > 100) {
      await clickAt(
        Math.round(rect.left + rect.width * (Number(cfg.input_point_x) || 0.55)),
        Math.round(rect.top + rect.height * (Number(cfg.input_point_y) || 0.93)),
      );
      await sleep(350);
      return 'click';
    }
    await pressKeys(['esc'], 60);
    return 'none';
  };
  out.focus = await focusInput();

  /* 3) 逐张粘图片：每张一次 Ctrl+V，Gemini 会叠在输入框里 */
  const attachDelay = Math.max(600, Number(cfg.attach_delay_ms) || 1200);
  for (const file of files) {
    const put = await setClipboardImage(file);
    if (!put.ok) continue;
    await pressKeys(['ctrl+v'], 120);
    await sleep(attachDelay);
  }
  out.attachments = files.length;
  out.media_files = [...files];
  if (files.length) await sleep(Math.max(1200, attachDelay)); // 给最后一张上传留时间

  /* 4) 文字：优先 CDP insertText（不抢剪贴板、不怕焦点跑偏）；失败才退回剪贴板粘贴 */
  if (message) {
    const payload = JSON.stringify(message);
    const r = await cdpEval(`(() => { const ed=document.querySelector(".ql-editor"); if(!ed) return "no-editor"; ed.focus(); const ok=document.execCommand("insertText", false, ${payload}); return ok ? String((ed.innerText||"").length) : "cmd-false"; })()`);
    if (CDP_OK(r) && /^\d+$/.test(r) && Number(r) > 0) {
      out.text_via = 'cdp-insertText';
      await sleep(Math.max(500, Number(cfg.text_settle_ms) || 900));
    } else {
      await setClipboardText(message);
      await sleep(150);
      await pressKeys(['ctrl+v'], 120);
      await sleep(Math.max(800, Number(cfg.text_settle_ms) || 900));
      out.text_via = 'clipboard';
    }
  }

  /* 5) 发送：优先点页面上的发送按钮（aria-label 精确定位，不依赖坐标/回车）；失败才回车 */
  let howSent = '';
  const clickSend = `(() => { const b=[...document.querySelectorAll("button")].find(x=>(x.getAttribute("aria-label")||"").trim()==="发送"); if(!b||b.disabled) return "not-ready"; b.click(); return "clicked"; })()`;
  let cr = await cdpEval(clickSend);
  if (CDP_OK(cr) && cr === 'clicked') {
    howSent = 'cdp-button';
  } else {
    if (rect && rect.width > 100) {
      await clickAt(
        Math.round(rect.left + rect.width * (Number(cfg.input_point_x) || 0.55)),
        Math.round(rect.top + rect.height * (Number(cfg.input_point_y) || 0.93)),
      );
      await sleep(300);
    }
    await pressKeys(['enter'], 120);
    howSent = 'enter';
  }
  out.sent_via = howSent;
  await sleep(Math.max(2200, Number(cfg.send_settle_ms) || 2500));

  /* 5) 证据图（不复制网页文本，避免桥接把页面里的 TO 标记当指令回声） */
  const evidence = path.join(winDir, 'after-send.png');
  const ev = await shotWindow(windowTitle, evidence);
  out.evidence = ev.ok ? evidence : '';
  out.sent_at = new Date().toISOString();

  /* 6) 核对：页面文本里有这句 → 真出去了；没有 → 点回输入框补回车（最多 3 次） */
  let warning = '';
  const wantVerify = opts.verify !== false && Boolean(message);
  if (wantVerify) {
    // CDP 核对（首选）：输入框已清空 + 页面里出现这段文字 → 真发出去了。
    // 走 DOM 判断不碰剪贴板，也不会像 copyPage 那样把整页文本（含 TO 标记）塞进剪贴板。
    const head = message.slice(0, 18);
    const probe = `(() => { const ed=document.querySelector(".ql-editor"); const left=(ed?.innerText||"").trim().length; const txt=[...document.querySelectorAll("user-query, message-content")].map(n=>n.textContent).join(" "); return JSON.stringify({ left, seen: txt.includes(${JSON.stringify(head)}) }); })()`;
    const parseR = (raw) => {
      try { const m = /\{[\s\S]*\}/.exec(String(raw || '')); return m ? JSON.parse(m[0]) : null; } catch { return null; }
    };
    let pr = parseR(await cdpEval(probe, { timeoutMs: 20000 }));
    if (pr) {
      out.verified = pr.seen === true && pr.left === 0;
      out.verify_via = 'cdp-dom';
    }
    // 补发：最多 3 次（点发送按钮优先，其次回车）
    for (let attempt = 0; attempt < 3 && !out.verified; attempt += 1) {
      const cr2 = await cdpEval(clickSend);
      if (!(CDP_OK(cr2) && cr2 === 'clicked')) {
        if (rect && rect.width > 100) {
          await clickAt(
            Math.round(rect.left + rect.width * (Number(cfg.input_point_x) || 0.55)),
            Math.round(rect.top + rect.height * (Number(cfg.input_point_y) || 0.93)),
          );
          await sleep(350);
        }
        await pressKeys(['enter'], 120);
      }
      await sleep(2500);
      pr = parseR(await cdpEval(probe, { timeoutMs: 20000 }));
      if (pr) out.verified = pr.seen === true && pr.left === 0;
    }
    // 老路兜底：CDP 全不可用时才用整页复制核对
    if (!pr) {
      const cp = await copyPage(windowTitle);
      await setClipboardText(' ');
      out.verified = Boolean(cp.ok && String(cp.text || '').includes(message.slice(0, 18)));
      out.verify_via = 'copy-page';
    }
    if (!out.verified) warning = `（警告：页面文本里没核到这条消息，可能回车被吞或窗口焦点跑了；证据图 ${evidence}）`;
  }

  /* 7) 归档 + 记账（用于后续 wait 收信） */
  const state = await readState(cfg);
  const offset = await fileSize(channel.inboxPath);
  const digest = crypto.createHash('sha1').update(`${message}|${files.join('|')}`).digest('hex');
  const pending = { at: out.sent_at, digest, offset, chars: message.length, media: files, evidence: out.evidence };
  state.pending = pending;
  state.last_send = pending;
  await writeState(cfg, state);

  out.archive = path.join(winDir, 'meta.json');
  await atomicWrite(out.archive, `${JSON.stringify({ ...out, pending }, null, 2)}\n`);

  const bridge = await probeBridge(cfg);
  out.ok = true;
  out.reason = 'sent';
  const via = `focus=${out.focus || '?'} / 文字=${out.text_via || 'n-a'} / 发送=${out.sent_via || '?'} / 核对=${out.verify_via || 'copy-page'}`;
  out.hint = `已发出 ${files.length} 个附件${message ? ' + 文本' : ''}（${via}；${out.verified ? '已核到这条消息' : '未核到，看证据图'}）。窗口：${out.window_title || windowTitle}；bridge.py ${bridge.alive ? `在跑 pid=${bridge.pid}` : '没在跑'}；要收回复用 action="poll"。`;
  if (warning) out.hint += ` ${warning}`;

  if (opts.wait === true) {
    const got = await waitForReply(cfg, channel, {
      timeoutSec: Number.isFinite(Number(opts.timeoutSec)) ? Number(opts.timeoutSec) : cfg.timeout_sec,
      pollIntervalMs: cfg.poll_interval_ms,
      stableMs: cfg.stable_ms,
    });
    if (got.ok) {
      const committed = await commit(cfg, { raw: got.raw, cursor: got.cursor });
      const parsed = committed.parsed;
      const short = shorten(parsed.reply || '（Gemini 只回了附件确认，没有额外说明）', cfg.max_reply_chars);
      const shortWo = shorten(parsed.workOrder, Math.max(cfg.max_reply_chars, 20000));
      out.reply_ready = true;
      out.has_work_order = parsed.hasWorkOrder;
      out.reply = short.text;
      out.work_order = shortWo.text;
      out.truncated = short.truncated || shortWo.truncated;
      out.reason = 'sent+reply';
      out.hint += ` 收到回信 ${parsed.clean.length} 字（${parsed.hasWorkOrder ? '含施工单' : '无施工单'}）。`;
    } else {
      out.reason = 'sent+timeout';
      out.hint += ' 等回信超时；用 action="poll" 续收。';
    }
  }

  return out;
}
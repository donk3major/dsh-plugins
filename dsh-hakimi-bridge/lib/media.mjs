/**
 * media.mjs — 「模拟人工」发送：把多张截图/图片一次性贴进 Gemini 窗口
 *
 * 为什么单独一条路：bridge.py 只会把**文本**丢进剪贴板再 Ctrl+V。
 * 图片不在它的能力里，所以这里直接操作窗口：
 *   激活窗口 → Esc → 逐张图放剪贴板 + Ctrl+V（Gemini 会把每张都挂到输入框）
 *   → 放文本 + Ctrl+V → Enter → 抓一张证据图存档。
 *
 * 图片粘贴依赖 Gemini 网页端「Ctrl+V 直接粘截图」的行为（外脑 2026-11-29 亲口确认）。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileSize, probeBridge, readState, waitForReply, commit, writeState, atomicWrite } from './channel.mjs';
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
  if (rect && rect.width > 100) {
    // 实测（2026-11-29）：Gemini 网页输入框在窗口 (0.55w, 0.93h) 附近；
    // 不点一下，键盘焦点可能停在页面正文/地址栏，粘贴会静默失效。
    await clickAt(
      Math.round(rect.left + rect.width * (Number(cfg.input_point_x) || 0.55)),
      Math.round(rect.top + rect.height * (Number(cfg.input_point_y) || 0.93)),
    );
    await sleep(350);
  } else {
    await pressKeys(['esc'], 60);
  }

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

  /* 4) 文字 + 回车（图片还在上传时回车会被吞：先等够，再核对，必要时补发） */
  if (message) {
    await setClipboardText(message);
    await sleep(150);
    await pressKeys(['ctrl+v'], 120);
    await sleep(Math.max(800, Number(cfg.text_settle_ms) || 900));
  }
  if (rect && rect.width > 100) {
    // 实测：贴完图片后焦点会被上传控件吃掉，回车会被吞 —— 按回车前重新点一下输入框
    await clickAt(
      Math.round(rect.left + rect.width * (Number(cfg.input_point_x) || 0.55)),
      Math.round(rect.top + rect.height * (Number(cfg.input_point_y) || 0.93)),
    );
    await sleep(300);
  }
  await pressKeys(['enter'], 120);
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
    const probe = () => copyPage(windowTitle);
    let cp = await probe();
    await setClipboardText(' ');
    out.verified = Boolean(cp.ok && String(cp.text || '').includes(message.slice(0, 18)));
    for (let attempt = 0; attempt < 3 && !out.verified; attempt += 1) {
      if (rect && rect.width > 100) {
        await clickAt(
          Math.round(rect.left + rect.width * (Number(cfg.input_point_x) || 0.55)),
          Math.round(rect.top + rect.height * (Number(cfg.input_point_y) || 0.93)),
        );
        await sleep(350);
      }
      await pressKeys(['enter'], 120);
      await sleep(2500);
      cp = await probe();
      await setClipboardText(' ');
      out.verified = Boolean(cp.ok && String(cp.text || '').includes(message.slice(0, 18)));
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
  out.hint = `已模拟人工发出 ${files.length} 个附件${message ? ' + 文本' : ''}（窗口：${out.window_title || windowTitle}）。${out.verified ? '页面文本已核到这条消息。' : ''}bridge.py ${bridge.alive ? `在跑 pid=${bridge.pid}` : '没在跑'}；要收回复用 action="poll"。`;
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
      const short = shorten(parsed.reply || '（外脑只回了附件确认，没有额外说明）', cfg.max_reply_chars);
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
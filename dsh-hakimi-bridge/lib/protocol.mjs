/**
 * protocol.mjs — 传话筒协议解析（纯函数，零依赖）
 *
 * 两段标记：
 *   Gemini → DSH   ===TO_DSH===   ... ===END_DSH===
 *   DSH → Gemini   ===FROM_DSH=== ... ===END_FROM===
 *
 * 这里只做“认标记 + 剥桥接噪声”，不碰文件、不碰进程，方便单测。
 */

export const TO_START = '===TO_DSH===';
export const TO_END = '===END_DSH===';
export const FROM_START = '===FROM_DSH===';
export const FROM_END = '===END_FROM===';

/** 统一换行，避免 CRLF 把标记行切成两半。 */
export function normalizeText(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n');
}

/**
 * 标记允许空格变体：`===TO_DSH===` 与 `=== TO_DSH ===` 都认。
 * Gemini 会照着我们的要求写成带空格的版本（防 bridge.py 剪贴板回声），解析必须两边都吃。
 */
const START_RE = /===\s*TO_DSH\s*===/iu;
const END_RE = /===\s*END_DSH\s*===/iu;

function globalize(re) {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  return new RegExp(re.source, flags);
}

/**
 * 找出全部成对标记块（按出现顺序）。未闭合的块也算，标记为 closed=false，
 * 这样半截粘贴的施工单不会被静默丢掉。
 * @param {string} text
 * @param {RegExp|string} [start]
 * @param {RegExp|string} [end]
 * @returns {{start:number, bodyStart:number, end:number, body:string, closed:boolean}[]}
 */
export function findMarkedBlocks(text, start = START_RE, end = END_RE) {
  const src = normalizeText(text);
  const toRe = (v) => (v instanceof RegExp ? globalize(v) : globalize(new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu')));
  const sRe = toRe(start);
  const eRe = toRe(end);
  const blocks = [];
  let cursor = 0;
  for (;;) {
    sRe.lastIndex = cursor;
    const sm = sRe.exec(src);
    if (!sm) break;
    const bodyStart = sm.index + sm[0].length;
    eRe.lastIndex = bodyStart;
    const em = eRe.exec(src);
    if (!em) {
      blocks.push({ start: sm.index, bodyStart, end: src.length, body: src.slice(bodyStart).trim(), closed: false });
      break;
    }
    blocks.push({
      start: sm.index,
      bodyStart,
      end: em.index + em[0].length,
      body: src.slice(bodyStart, em.index).trim(),
      closed: true,
    });
    cursor = em.index + em[0].length;
  }
  return blocks;
}

/**
 * 剥掉 bridge.py / 监听器自己追加的分隔行，只留 Gemini 的正文：
 *   ----- 14:40:13 Gemini 的指令 -----
 *   ===== bridge 启动 2026-11-25 19:46:06 =====
 */
export function stripBridgeNoise(text) {
  return normalizeText(text)
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      if (/^-{3,}\s*\d{1,2}:\d{2}(?::\d{2})?\s*.{0,24}?的指令\s*-{3,}$/u.test(t)) return false;
      if (/^-{3,}\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:监听器抓取|listener).*-{3,}$/iu.test(t)) return false;
      if (/^=+\s*bridge\s*(启动|start).*=+$/iu.test(t)) return false;
      return true;
    })
    .join('\n');
}

/**
 * 把一段 inbox 增量拆成「回信正文」+「施工单」。
 * - 有 ===TO_DSH=== 块：正文里剔掉该块，施工单单独给出并高亮。
 * - 没有标记：整段当普通回信（Gemini 常常直接写人话）。
 * @param {string} raw
 */
export function parseReply(raw) {
  const clean = stripBridgeNoise(raw).trim();
  const blocks = findMarkedBlocks(clean);
  const workOrder = blocks.map((b) => b.body).filter(Boolean).join('\n\n---\n\n');

  let reply = clean;
  if (blocks.length > 0) {
    const parts = [];
    let cursor = 0;
    for (const b of blocks) {
      parts.push(clean.slice(cursor, b.start));
      cursor = b.end;
    }
    parts.push(clean.slice(cursor));
    reply = parts
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  return {
    clean,
    blocks,
    hasWorkOrder: workOrder.length > 0,
    workOrder,
    reply,
    rawLength: clean.length,
  };
}

/** 给模型看的施工单高亮块。 */
export function formatWorkOrderBlock(workOrder, meta = {}) {
  const at = meta.receivedAt || new Date().toISOString();
  const seq = meta.seq ? ` · #${meta.seq}` : '';
  return [
    '【待执行施工单】',
    `来源：桌面 Gemini Pro 窗口 · 接收 ${at}${seq}`,
    '—— 以下为 Gemini 派发的工单正文，DSH 可直接按它进入下一轮开发 ——',
    TO_START,
    workOrder,
    TO_END,
  ].join('\n');
}

/** 截断超长回信（工具输出要控 token）。 */
export function shorten(text, max) {
  const src = String(text ?? '');
  const limit = Number.isFinite(max) && max > 0 ? max : 0;
  if (!limit || src.length <= limit) return { text: src, truncated: false, length: src.length };
  return {
    text: `${src.slice(0, limit)}\n…（已截断，原文 ${src.length} 字，完整内容见 state/replies/）`,
    truncated: true,
    length: src.length,
  };
}

/**
 * 组装发给 Gemini 的 outbox 载荷（bridge.py 只认第一段 FROM 块）。
 *
 * ⚠️ 必须把正文里的 ===TO_DSH=== / ===END_DSH=== 拆成带空格的样子：
 * bridge.py 每 0.8 秒扫一次剪贴板，而投递后剪贴板里还留着整段 FROM 载荷；
 * 只要正文里出现一对完整的 TO 标记，它就会把「我们自己写给 Gemini 的话」
 * 当成「Gemini 的指令」再追加进 inbox（2026-11-29 实测踩到）。
 */
export function buildOutgoing(message) {
  const sanitized = normalizeText(message)
    .trim()
    .replace(/===\s*TO_DSH\s*===/giu, '=== TO_DSH ===')
    .replace(/===\s*END_DSH\s*===/giu, '=== END_DSH ===');
  return `${FROM_START}\n${sanitized}\n${FROM_END}\n`;
}
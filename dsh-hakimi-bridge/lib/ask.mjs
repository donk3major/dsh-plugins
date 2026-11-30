/**
 * ask.mjs — ask_hakimi 的编排层（工具 / 斜杠命令 / CLI 共用同一条路径）
 *
 * action:
 *   read   走 CDP 读网页上这整段对话（含 user 侧原话），不发消息；read_mode=full|round|last
 *   ask    （默认）发一条消息给 Gemini，然后等回信（默认 120s）
 *   poll   不发，只继续等上一次没收完的回信
 *   send   只投递，不等
 *   status 只看通道/进程/账本状态
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { commit, describe, probeBridge, readState, send, waitForReply } from './channel.mjs';
import { sendWithMedia } from './media.mjs';
import { cdpAsk, cdpAvailable, cdpRead, ensureCdp, renderTranscript } from './cdp-bridge.mjs';
import { listenOnce, readListenerState, remember, startListener, stopListener } from './listen.mjs';
import { formatWorkOrderBlock, shorten } from './protocol.mjs';

const HINT_BRIDGE_DOWN = [
  'bridge.py 没在跑，消息虽然已落 dsh_outbox.txt，但不会自动投递。按这三步接上：',
  '① 起桥接：cd D:\\gemini-bridge && python bridge.py（想稳一点先加 --no-paste，看清剪贴板再手动粘）；',
  '② 把桌面 Gemini Pro 那个标签切到前台，标题里要含 Gemini；',
  '③ 再调 ask_hakimi（action="poll"）收回复 —— 不会重复发送。',
].join('');

const HINT_TIMEOUT = [
  '等不到新回信。优先查两件事：',
  '① bridge.py 进程在不在（探活结果见 bridge_alive）；',
  '② Gemini 窗口是否真的在前台（锁屏/最小化时 bridge.py 会跳过粘贴）。',
  '消息没有丢：稍后用 action="poll" 继续等，读指针不会重复消费旧工单。',
].join('');

function base(action) {
  return {
    action,
    ok: false,
    reason: 'unknown',
    sent: false,
    waited_ms: 0,
    has_work_order: false,
    reply: '',
    work_order: '',
    hint: '',
    archived_to: '',
    truncated: false,
    channel_dir: '',
    bridge_alive: false,
    bridge_pid: 0,
    attachments: 0,
    media_files: [],
    evidence: '',
    window_title: '',
    verified: false,
    listener_running: false,
    listener_pid: 0,
    // v1.2.0：CDP 侧的完整性证据（读整段对话 / 判断回答是否真的写完了）
    complete: false,
    user_delta: 0,
    page_title: '',
    page_url: '',
    generating: false,
    last_user_len: 0,
    last_user_head: '',
  };
}

/**
 * @param {object} cfg  loadConfig() 的结果
 * @param {object} channel resolveChannel() 的结果
 * @param {{action?:string, message?:string, timeout_sec?:number, poll_interval_ms?:number, wait?:boolean}} args
 * @param {{signal?:AbortSignal}} io
 */
export async function runAsk(cfg, channel, args = {}, io = {}) {
  const action = String(args.action || 'ask').toLowerCase();
  const out = base(action);
  out.channel_dir = channel.dir;

  if (action === 'status') {
    const info = await describe(cfg, channel);
    out.ok = true;
    out.reason = 'status';
    out.bridge_alive = info.bridge.alive;
    out.bridge_pid = info.bridge.pid;
    out.reply = JSON.stringify(info, null, 2);
    out.hint = info.channel.dir_exists
      ? `通道可用：${info.channel.resolved}（来源 ${info.channel.resolved_from}）`
      : `通道目录不存在：${channel.dir}，检查 config.json。`;
    return out;
  }

  /* ── read：直接把网页上这整段对话读回来（含 user 侧）——
     人把工单贴进 Gemini 输入框时，它是 user 消息，老版只读回答侧就永远看不见。
     这条走 CDP，不需要通道目录，也不发任何消息。 ── */
  if (action === 'read') {
    const cdp = await cdpAvailable();
    if (!cdp.ok) {
      out.reason = 'cdp-unavailable';
      out.cdp_available = false;
      out.hint = 'Chrome 没带 --remote-debugging-port=9222 起来，读不到页面。用会话头部「Gemini」按钮一键拉起。';
      return out;
    }
    const mode = ['full', 'round', 'last'].includes(String(args.read_mode || '').toLowerCase())
      ? String(args.read_mode).toLowerCase()
      : 'full';
    const r = await cdpRead({ mode });
    out.transport = 'cdp';
    out.cdp_port = cdp.port;
    out.cdp_browser = cdp.browser;
    out.cdp_available = true;
    out.ok = Boolean(r.ok);
    out.reason = r.ok ? `cdp-read-${mode}` : 'cdp-read-failed';
    if (r.conv) {
      if (r.conv.counts && typeof r.conv.counts === 'object') out.counts = r.conv.counts;
      out.page_title = r.conv.title;
      out.page_url = r.conv.url;
      out.generating = r.conv.generating;
      out.reply = renderTranscript(r.conv);
      // 顺手把「最新一轮」也标出来，调用方不用自己再切
      const lastUser = [...r.conv.messages].reverse().find((m) => m.role === 'user' && m.len > 0);
      out.last_user_len = lastUser ? lastUser.len : 0;
      out.last_user_head = lastUser ? String(lastUser.text).slice(0, 200) : '';
    } else {
      out.reply = r.answer || '';
    }
    out.hint = r.ok
      ? `已读到页面对话：user ${out.counts?.user ?? '?'} 条 / 回答 ${out.counts?.assistant ?? '?'} 条（${cdp.browser}）。user 侧就是人贴进去的原话。`
      : r.hint || '读页面失败。';
    return out;
  }

  if (!channel.dirExists) {
    out.reason = 'channel-missing';
    out.hint = `桥接目录不存在：${channel.dir}。检查 config.json 的 dir / fallback_dirs（桌面入口已拆时请指向 D:\\gemini-bridge）。`;
    return out;
  }

  /* ── poll：只收（默认只续收 pending；wait_for_new=true 时等 inbox 出现新内容） ── */
  if (action === 'poll') {
    const state = await readState(cfg);
    const hasPending = Boolean(state.pending) || (await fileSizeSafe(channel.inboxPath)) > (state.inbox_offset || 0);
    if (!hasPending && args.wait_for_new !== true) {
      out.ok = true;
      out.reason = 'no-pending';
      out.hint = `没有待接收的回信：inbox 读指针已在最新（offset=${state.inbox_offset || 0}）。要等 Gemini 的新回信，传 wait_for_new=true（CLI: poll --wait-new）。`;
      return out;
    }
    return await receive(cfg, channel, out, args, io, await probeBridge(cfg));
  }

  /* ── listen：后台监听开关（换窗口/换会话也能接手） ── */
  if (action === 'listen') {
    const bridge = await probeBridge(cfg);
    out.bridge_alive = bridge.alive;
    out.bridge_pid = bridge.pid;
    const la = String(args.listen_action || 'status').toLowerCase();
    if (la === 'start') {
      const r = await startListener(cfg);
      out.ok = Boolean(r.ok);
      out.reason = r.already ? 'already-listening' : 'listening-started';
      out.listener_running = true;
      out.listener_pid = Number(r.pid) || 0;
      out.hint = `监听已开（pid=${r.pid}，模式 ${cfg.listen_mode || 'clipboard'}，间隔 ${Math.round((cfg.listen_interval_ms || 3000) / 1000)} 秒）。换窗口也不影响；要停：action="listen", listen_action="stop"。`;
    } else if (la === 'stop') {
      const r = await stopListener(cfg);
      out.ok = Boolean(r.ok);
      out.reason = r.already ? 'not-listening' : 'listening-stopped';
      out.hint = r.already ? '监听本来就没开。' : '监听已停。';
    } else if (la === 'toggle') {
      const st = readListenerState(cfg);
      if (st.running) {
        await stopListener(cfg);
        out.ok = true;
        out.reason = 'listening-stopped';
        out.hint = `监听已停（原 pid=${st.pid}）。再点一次可重新开。`;
      } else {
        const r = await startListener(cfg);
        out.ok = true;
        out.reason = 'listening-started';
        out.listener_running = true;
        out.listener_pid = Number(r.pid) || 0;
        out.hint = `监听已开（pid=${r.pid}，模式 ${cfg.listen_mode || 'clipboard'}）。换窗口也能接手；再点一次停。`;
      }
      return out;
    } else if (la === 'once') {
      const mode = String(args.listen_mode || cfg.listen_mode || 'clipboard');
      const r = await listenOnce(cfg, channel, { window: args.shot_target, mode });
      out.ok = Boolean(r.ok);
      out.reason = r.ok ? `listen-once-${mode}` : 'copy-failed';
      out.reply = JSON.stringify(r, null, 2);
      out.hint = r.ok
        ? (mode === 'page'
          ? `页面模式抓了一次：页面 ${r.page_chars} 字，新增 ${r.delta_chars} 字，落盘 ${r.appended} 字${r.has_work_order ? '（含施工单）' : ''}。`
          : `剪贴板模式抓了一次：剪贴板 ${r.clip_chars} 字，落盘 ${r.appended} 字${r.has_work_order ? '（含施工单）' : ''}。`)
        : `抓取失败：${r.error || r.reason}。`;
    } else {
      const st = readListenerState(cfg);
      out.ok = true;
      out.reason = st.running ? 'listening' : 'not-listening';
      out.listener_running = st.running;
      out.listener_pid = st.pid;
      out.hint = st.running
        ? `监听在跑（pid=${st.pid}）。日志：state/listener.log`
        : '监听没开。用 action="listen", listen_action="start" 打开。';
    }
    return out;
  }

  /* ── 带图/截图：走「模拟人工」直连窗口，不走 outbox ── */
  const wantsMedia = (Array.isArray(args.images) && args.images.length > 0) || Number(args.shots) > 0;
  if (wantsMedia) {
    const m = await sendWithMedia(cfg, channel, {
      message: String(args.message ?? ''),
      images: args.images,
      shots: args.shots,
      shotTarget: args.shot_target,
      wait: action === 'ask' && args.wait !== false,
      timeoutSec: args.timeout_sec,
      verify: args.verify,
    });
    const bridge = await probeBridge(cfg);
    out.ok = Boolean(m.ok);
    out.reason = m.reason;
    out.sent = Boolean(m.ok);
    out.bridge_alive = bridge.alive;
    out.bridge_pid = bridge.pid;
    out.attachments = Number(m.attachments) || 0;
    out.media_files = Array.isArray(m.media_files) ? m.media_files : [];
    out.evidence = m.evidence || '';
    out.window_title = m.window_title || '';
    out.verified = Boolean(m.verified);
    out.hint = m.hint || '';
    out.archived_to = m.archive || '';
    out.has_work_order = Boolean(m.has_work_order);
    out.reply = m.reply || '';
    out.work_order = m.work_order || '';
    out.truncated = Boolean(m.truncated);
    return out;
  }

  /* ── CDP 直连优先：Chrome 带着 --remote-debugging-port 起来时，直接操作页面 ──
     这条路径不用剪贴板、不抢焦点、不需要窗口在前台，也顺便把回答捞回来。
     没开调试端口时静默落回下面的 outbox + bridge.py 老路。 */
  if ((action === 'send' || action === 'ask') && !wantsMedia) {
    // 2026-11-30：CDP 不在就自动带调试口拉起 Chrome；拉起失败才落回 outbox 老路
    const cdp = await ensureCdp(cfg);
    if (cdp.ok) {
      const text = String(args.message ?? '').trim();
      if (!text) {
        out.reason = 'missing-message';
        out.hint = 'action="ask"/"send" 需要 message。只想收回复用 action="poll"。';
        return out;
      }
      const wantWait = action === 'ask' && args.wait !== false;
      const r = await cdpAsk(text, {
        wait: wantWait,
        timeoutSec: Number(args.timeout_sec) || 120,
        inboxPath: channel.inboxPath,
      });
      out.ok = Boolean(r.ok);
      out.sent = Boolean(r.sent);
      out.reason = r.ok ? 'cdp' : r.reason || 'cdp-failed';
      out.reply = r.answer || '';
      out.waited_ms = r.waited_ms || 0;
      out.transport = 'cdp';
      out.cdp_port = cdp.port;
      out.cdp_browser = cdp.browser;
      out.complete = Boolean(r.complete);
      if (r.counts && typeof r.counts === 'object') out.counts = r.counts;
      out.user_delta = Number(r.user_delta) || 0;
      if (r.answer) {
        const wo = formatWorkOrderBlock(r.answer);
        const short = shorten(r.answer, 4000);
        out.has_work_order = Boolean(wo);
        out.work_order = wo || '';
        out.reply = short.text;
        out.truncated = short.truncated;
      }
      const counts = out.counts ? `user ${out.counts.user} 条 / 回答 ${out.counts.assistant} 条` : '';
      out.hint = r.ok
        ? `已通过 CDP 直连 Gemini 页面发送并取回回答（${cdp.browser}，不碰剪贴板${counts ? '；' + counts : ''}${out.complete ? '；回答已写完' : '；回答可能还在生成'}）。`
        : [r.hint || 'CDP 发送失败，看 raw 里的细节。', r.warn].filter(Boolean).join(' ');
      if (r.ok && r.warn) out.hint += ` ${r.warn}`;
      // ask 自己已经把这条回答写进 inbox（gemini-cdp 的 appendInbox），
      // 这里同步登记指纹，免得 CDP 监听器下一拍又抄一遍造成重复。
      if (r.ok && r.answer) {
        try {
          const { createHash } = await import('node:crypto');
          await remember(cfg, createHash('sha1').update(String(r.answer)).digest('hex'));
        } catch {
          /* 登记失败不影响主流程 */
        }
      }
      return out;
    }
    out.cdp_available = false;
  }

  /* ── send：只发 ── */
  if (action === 'send') {
    const sent = await send(cfg, channel, args.message);
    const bridge = await probeBridge(cfg);
    out.sent = true;
    out.ok = true;
    out.reason = 'send-only';
    out.bridge_alive = bridge.alive;
    out.bridge_pid = bridge.pid;
    out.archived_to = sent.archive;
    out.waited_ms = 0;
    out.hint = bridge.alive
      ? `已写入 ${path.basename(channel.outboxPath)}（${sent.bytes}B），bridge.py 在跑（pid=${bridge.pid}），等它投递；用 action="poll" 收回复。`
      : HINT_BRIDGE_DOWN;
    return out;
  }

  /* ── ask：先发后收 ── */
  const text = String(args.message ?? '').trim();
  if (!text) {
    out.reason = 'missing-message';
    out.hint = 'action="ask" 需要 message：把要发给 Gemini 的内容放进 message。只想收回复用 action="poll"。';
    return out;
  }

  const sent = await send(cfg, channel, text);
  out.sent = true;
  out.archived_to = sent.archive;

  const bridge = await probeBridge(cfg);
  out.bridge_alive = bridge.alive;
  out.bridge_pid = bridge.pid;

  const wait = args.wait !== false;

  if (wait && !bridge.alive && cfg.fast_fail_when_bridge_down) {
    out.reason = 'bridge-not-running';
    out.hint = HINT_BRIDGE_DOWN;
    return out;
  }

  if (!wait) {
    out.ok = true;
    out.reason = 'send-only';
    out.hint = bridge.alive
      ? `已投递（${sent.bytes}B），按 wait=false 没等回复；要收就用 action="poll"。`
      : HINT_BRIDGE_DOWN;
    return out;
  }

  return await receive(cfg, channel, out, args, io);
}

async function fileSizeSafe(p) {
  try {
    const { size } = await fsp.stat(p);
    return size;
  } catch {
    return 0;
  }
}

async function receive(cfg, channel, out, args, io, bridge = null) {
  if (bridge) {
    out.bridge_alive = Boolean(bridge.alive);
    out.bridge_pid = Number(bridge.pid) || 0;
  }
  const timeoutSec = Number.isFinite(Number(args.timeout_sec)) ? Number(args.timeout_sec) : cfg.timeout_sec;
  const pollIntervalMs = Number.isFinite(Number(args.poll_interval_ms)) ? Number(args.poll_interval_ms) : cfg.poll_interval_ms;

  const got = await waitForReply(cfg, channel, {
    timeoutSec,
    pollIntervalMs,
    stableMs: cfg.stable_ms,
    signal: io.signal,
  });
  out.waited_ms = got.elapsedMs;

  if (!got.ok) {
    out.reason = got.reason;
    out.hint = got.reason === 'aborted' ? '调用被取消；消息已发送，可用 action="poll" 续收。' : HINT_TIMEOUT;
    return out;
  }

  const committed = await commit(cfg, { raw: got.raw, cursor: got.cursor });
  const { parsed } = committed;
  const short = shorten(parsed.reply || '（Gemini 只回了一份施工单，没有额外说明）', cfg.max_reply_chars);
  const shortWorkOrder = shorten(parsed.workOrder, Math.max(cfg.max_reply_chars, 20000));

  out.ok = true;
  out.reason = got.reason;
  out.has_work_order = parsed.hasWorkOrder;
  out.reply = short.text;
  out.work_order = shortWorkOrder.text;
  out.truncated = short.truncated || shortWorkOrder.truncated;
  out.archived_to = committed.replyArchive;
  out.hint = parsed.hasWorkOrder
    ? `已提取【待执行施工单】（${parsed.workOrder.length} 字），可直接按它进入下一轮开发；归档：${committed.workOrderArchive}`
    : got.reason === 'reply-partial'
      ? '收到回信但可能还没写完（到点时仍在增长）；action="poll" 还能续收。'
      : `收到回信 ${parsed.clean.length} 字。`;
  return out;
}

/** 给模型/UI 统一渲染。 */
export function renderText(value) {
  if (!value) return 'ask_hakimi: 空结果';
  const head = [
    `ask_hakimi → ${value.action} · ${value.ok ? 'OK' : value.reason}`,
    `通道：${value.channel_dir}`,
    `bridge.py：${value.bridge_alive ? `在跑 (pid ${value.bridge_pid})` : '未运行'}`,
    `耗时：${value.waited_ms}ms${value.sent ? ' · 已投递' : ' · 未发送'}`,
  ].join('\n');
  const body = value.reply ? `\n\n—— Gemini 回信 ——\n${value.reply}` : '';
  const work = value.has_work_order
    ? `\n\n${formatWorkOrderBlock(value.work_order, { receivedAt: new Date().toISOString() })}`
    : '';
  const hint = value.hint ? `\n\n提示：${value.hint}` : '';
  return `${head}${body}${work}${hint}`;
}

/** 重建完成后发给 Gemini 的第一条汇报（闭环联调用）。 */
export function buildReconnectReport({ bridgeAlive = false, bridgePid = 0 } = {}) {
  const now = new Date();
  const stamp = `${now.toISOString().slice(0, 10)} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  return [
    '[插件重建完成 · 请下发下一份施工单] DSH → Gemini · ' + stamp,
    '',
    '一、dsh-hakimi-bridge 已重建并持久化',
    '- 落盘：C:\\Users\\<user>\\.dsh\\plugins\\dsh-hakimi-bridge\\（源码 + config.json + state 账本）',
    '- 注册：profile package.json 的 link: 依赖 + dsh.profile.bundles + cordis entry（与 dsh-codearts 同一套持久化方式）',
    '- 能力：Tool ask_hakimi / 斜杠命令 /hakimi；写 dsh_outbox.txt → 稳定轮询 dsh_inbox.txt（默认 120s 超时、1.5s 间隔、1.2s 稳定判定）→ 自动提取 ===TO_DSH=== 施工单',
    '- 自测：协议解析 / 通道往返 / 注册结构 三项全过',
    '',
    '二、通道现状',
    '- 实际通道：插件 config.json 里的 dir（桌面入口已于 11-27 拆除，运行时自动回退到存在的目录）',
    `- bridge.py：${bridgeAlive ? `在跑 pid=${bridgePid}` : '当前未运行（消息已落盘，起进程后即可投递）'}`,
    '',
    '三、请下发下一份施工单',
    '收到请把工单用 ===TO_DSH=== ... ===END_DSH=== 包好发回来，我这边会自动识别并高亮成【待执行施工单】直接开工。',
  ].join('\n');
}
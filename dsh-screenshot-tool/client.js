window.__ModuleLoader__.load({
  id: '@local/dsh-screenshot-tool',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;

    /* ------------------------------------------------------------------ *
     * Shared open flag: the launch chip lives in the composer, the capture
     * stage lives in the frame-wide overlay, so both halves share one store.
     * ------------------------------------------------------------------ */
    let isOpen = false;
    const watchers = new Set();

    /**
     * Bridge between the two seats: the composer slot owns `inputActions`
     * (the draft attachment intake), while the capture stage runs in the
     * frame-wide overlay, which receives no such props.
     */
    let attachToDraft = null;
    /* Live count of draft attachments, published by the chip because only the
     * composer seat receives the input snapshot hook. */
    let readAttachments = () => -1;

    /* ------------------------------------------------------------------ *
     * Attaching: the composer exposes `addAttachments(ids)`, not a file
     * intake, so the image enters the draft the same way a pasted picture
     * does — a paste event carrying one File. That path already enforces the
     * lock, the busy gate and the image limits, and it toasts rejections.
     * ------------------------------------------------------------------ */
    function attachToComposer(file) {
      if (typeof document === 'undefined') return false;
      const root = document.querySelector('[data-lexical-editor="true"]')
        || document.querySelector('[contenteditable="true"]');
      if (!root) return false;
      try { root.focus({ preventScroll: true }); } catch (error) { /* focus is best effort */ }
      let transfer = null;
      try {
        transfer = new DataTransfer();
        transfer.items.add(file);
      } catch (error) {
        return false;
      }
      try {
        // A consumed paste calls preventDefault, so dispatchEvent() reports false.
        return !root.dispatchEvent(new ClipboardEvent('paste', {
          clipboardData: transfer,
          bubbles: true,
          cancelable: true,
          composed: true,
        }));
      } catch (error) {
        return false;
      }
    }

    async function waitForAttachment(before, timeout) {
      if (before < 0) return true;
      const started = Date.now();
      while (Date.now() - started < timeout) {
        if (readAttachments() > before) return true;
        await new Promise((tick) => setTimeout(tick, 120));
      }
      return readAttachments() > before;
    }

    function setOpen(next) {
      if (next === isOpen) return;
      isOpen = next;
      for (const notify of Array.from(watchers)) notify();
    }

    function useOpen() {
      const [, force] = useState(0);
      useEffect(() => {
        const notify = () => force((n) => n + 1);
        watchers.add(notify);
        return () => { watchers.delete(notify); };
      }, []);
      return isOpen;
    }

    /* ------------------------------------------------------------------ *
     * Capture: the Host owns the Windows desktop grab and returns one PNG.
     * `hide` asks it to take this window off screen first, so the same call
     * covers both the "hide the window" and "keep the window" choices.
     * ------------------------------------------------------------------ */
    async function fetchStill(hide) {
      const response = await fetch(`/dsh-screenshot/capture?hide=${hide ? 1 : 0}`, { cache: 'no-store' });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(detail || `capture-failed-${response.status}`);
      }
      const blob = await response.blob();
      const bitmap = await createImageBitmap(blob);
      const still = document.createElement('canvas');
      still.width = bitmap.width;
      still.height = bitmap.height;
      still.getContext('2d').drawImage(bitmap, 0, 0);
      if (typeof bitmap.close === 'function') bitmap.close();
      return still;
    }

    /* ------------------------------------------------------------------ *
     * Annotation drawing. Every mark is a plain object so undo is a pop and
     * the same routine paints the live stage and the exported crop.
     * ------------------------------------------------------------------ */
    function rectOf(a, b) {
      return {
        x: Math.min(a.x, b.x),
        y: Math.min(a.y, b.y),
        w: Math.abs(b.x - a.x),
        h: Math.abs(b.y - a.y),
      };
    }

    function applyStyle(ctx, op) {
      ctx.strokeStyle = op.color;
      ctx.fillStyle = op.color;
      ctx.lineWidth = op.w;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
    }

    function strokeArrow(ctx, a, b, width) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length = Math.hypot(dx, dy);
      if (length < 1) return;
      const ux = dx / length;
      const uy = dy / length;
      const head = Math.max(width * 3.4, 12);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x - ux * head * 0.8, b.y - uy * head * 0.8);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.x - ux * head - uy * head * 0.42, b.y - uy * head + ux * head * 0.42);
      ctx.lineTo(b.x - ux * head + uy * head * 0.42, b.y - uy * head - ux * head * 0.42);
      ctx.closePath();
      ctx.fill();
    }

    function strokeMosaic(ctx, frame, a, b, block) {
      const area = rectOf(a, b);
      if (area.w < 3 || area.h < 3) return;
      const step = Math.max(6, block);
      const bw = Math.max(1, Math.round(area.w / step));
      const bh = Math.max(1, Math.round(area.h / step));
      const tile = document.createElement('canvas');
      tile.width = bw;
      tile.height = bh;
      tile.getContext('2d').drawImage(frame, area.x, area.y, area.w, area.h, 0, 0, bw, bh);
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tile, 0, 0, bw, bh, area.x, area.y, area.w, area.h);
      ctx.restore();
    }

    function drawOps(ctx, ops, frame) {
      for (const op of ops) {
        if (!op) continue;
        if (op.t === 'mosaic') {
          strokeMosaic(ctx, frame, op.a, op.b, op.block);
          continue;
        }
        applyStyle(ctx, op);
        if (op.t === 'pen') {
          const points = op.pts;
          if (!points || points.length === 0) continue;
          if (points.length === 1) {
            ctx.beginPath();
            ctx.arc(points[0].x, points[0].y, Math.max(1, op.w / 2), 0, Math.PI * 2);
            ctx.fill();
            continue;
          }
          ctx.beginPath();
          ctx.moveTo(points[0].x, points[0].y);
          for (let i = 1; i < points.length; i += 1) ctx.lineTo(points[i].x, points[i].y);
          ctx.stroke();
        } else if (op.t === 'arrow') {
          strokeArrow(ctx, op.a, op.b, op.w);
        } else if (op.t === 'rect') {
          const area = rectOf(op.a, op.b);
          ctx.strokeRect(area.x, area.y, area.w, area.h);
        }
      }
    }

    function downloadBlob(blob, name) {
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = name;
      anchor.rel = 'noopener';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    }

    function stamp() {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    }

    /* ------------------------------------------------------------------ *
     * Dictionary
     * ------------------------------------------------------------------ */
    const EN = {
      capture: 'Screenshot',
      hotkey: 'Screenshot (Ctrl+Alt+A)',
      pickTitle: 'Capture which way?',
      modeHide: 'Hide this window',
      modeHideTag: 'it leaves the picture first',
      modeKeep: 'Keep this window',
      modeKeepTag: 'it stays in the picture',
      pickTip: 'Hiding lifts this window off the desktop for the moment of capture and puts it back afterwards, the way QQ does it. Keeping photographs the window as it is.',
      busy: 'Capturing…',
      dragHint: 'Drag a region · Esc to cancel',
      annotateHint: 'Draw inside the selection · Esc to go back',
      pen: 'Pen',
      arrow: 'Arrow',
      rect: 'Box',
      mosaic: 'Mosaic',
      undo: 'Undo',
      clear: 'Clear',
      done: 'Copy',
      save: 'Save',
      cancel: 'Cancel',
      copied: 'Copied — press Ctrl+V in the composer',
      attached: 'Placed in the composer draft',
      both: 'Placed in the composer draft, and copied',
      blocked: 'The draft is not taking files right now (a turn is still running). The image is on the clipboard — press Ctrl+V when it ends.',
      saved: 'Saved to downloads',
      errDenied: 'Screen capture was not allowed.',
      errUnknown: 'Screen capture failed.',
    };

    const ZH = {
      capture: '截图',
      hotkey: '截图（Ctrl+Alt+A）',
      pickTitle: '要怎么截？',
      modeHide: '隐藏本窗口',
      modeHideTag: '截图这一瞬间先收起来',
      modeKeep: '不隐藏本窗口',
      modeKeepTag: '连本窗口一起截进去',
      pickTip: '选「隐藏」时，宿主机在抓屏前把本窗口收起、截完再放回来，就是 QQ 截图的行为；选「不隐藏」就把当前画面原样截下来。',
      busy: '正在截取…',
      dragHint: '拖出要截的区域 · Esc 取消',
      annotateHint: '在选区内画 · Esc 返回上一步',
      pen: '画笔',
      arrow: '箭头',
      rect: '方框',
      mosaic: '马赛克',
      undo: '撤销',
      clear: '清空',
      done: '复制',
      save: '保存',
      cancel: '取消',
      copied: '已复制 —— 在输入框按 Ctrl+V 粘贴',
      attached: '已放进输入框，直接发送即可',
      both: '已放进输入框（也已复制，Ctrl+V 同样可用）',
      blocked: '草稿现在不收附件（这一轮还没跑完）。图已经放好，等它结束后在输入框按 Ctrl+V 就能贴进去。',
      saved: '已保存到下载目录',
      errDenied: '没有拿到屏幕捕获权限。',
      errUnknown: '截图失败。',
    };

    /* ------------------------------------------------------------------ *
     * Launch chip, centered inside the composer tool row.
     * ------------------------------------------------------------------ */
    const CAMERA = h(
      'svg',
      {
        viewBox: '0 0 24 24',
        width: 14,
        height: 14,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block' },
      },
      h('path', {
        d: 'M3 8.6A2.6 2.6 0 0 1 5.6 6h1.3l1-1.7A1 1 0 0 1 8.8 3.9h6.4a1 1 0 0 1 .9.4l1 1.7h1.3A2.6 2.6 0 0 1 21 8.6v8.8A2.6 2.6 0 0 1 18.4 20H5.6A2.6 2.6 0 0 1 3 17.4z',
      }),
      h('circle', { cx: 12, cy: 13, r: 3.3 })
    );

    function LaunchChip({ t, inputActions, useInput }) {
      const open = useOpen();
      const attachmentCount = typeof useInput === 'function'
        ? useInput((state) => (state && Array.isArray(state.attachmentIds) ? state.attachmentIds.length : -1))
        : -1;
      useEffect(() => {
        attachToDraft = typeof inputActions === 'function' ? inputActions : null;
        readAttachments = () => attachmentCount;
        return () => {
          attachToDraft = null;
          readAttachments = () => -1;
        };
      }, [inputActions, attachmentCount]);
      useEffect(() => {
        const onKey = (event) => {
          if (!event.ctrlKey || !event.altKey) return;
          if (event.key !== 'a' && event.key !== 'A') return;
          event.preventDefault();
          event.stopPropagation();
          setOpen(true);
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
      }, []);

      const base = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        height: 26,
        padding: '0 11px',
        borderRadius: 999,
        cursor: 'pointer',
        fontSize: 12,
        lineHeight: 1,
        font: 'inherit',
        background: 'transparent',
        transition: 'color .15s ease, border-color .15s ease, background .15s ease',
      };

      return h(
        'div',
        { style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'auto' } },
        h(
          'button',
          {
            type: 'button',
            title: t('hotkey'),
            'aria-label': t('capture'),
            'data-dsh-screenshot-launch': 'true',
            onClick: () => setOpen(true),
            style: Object.assign({}, base, {
              border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.3))',
              color: 'var(--dsw-alias-label-secondary, inherit)',
              background: open ? 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12))' : 'transparent',
            }),
            onMouseEnter: (event) => {
              event.currentTarget.style.color = 'var(--dsw-alias-label-primary, inherit)';
              event.currentTarget.style.borderColor = 'var(--dsw-alias-brand-primary, currentColor)';
            },
            onMouseLeave: (event) => {
              event.currentTarget.style.color = 'var(--dsw-alias-label-secondary, inherit)';
              event.currentTarget.style.borderColor = 'var(--dsw-alias-border-l1, rgba(127,127,127,.3))';
            },
          },
          CAMERA,
          h('span', null, t('capture'))
        )
      );
    }

    /* ------------------------------------------------------------------ *
     * Capture stage
     * ------------------------------------------------------------------ */
    function Stage({ t }) {
      const open = useOpen();
      const [, setTick] = useState(0);
      const canvasRef = useRef(null);
      const scaleRef = useRef(1);
      const timerRef = useRef(0);
      const stateRef = useRef(null);

      if (stateRef.current === null) {
        stateRef.current = {
          phase: 'pick',
          frame: null,
          crop: null,
          sel: null,
          ops: [],
          drawing: null,
          tool: 'pen',
          color: '#ff2d55',
          width: 6,
          note: '',
          error: '',
        };
      }
      const st = stateRef.current;
      const bump = () => setTick((n) => n + 1);

      function repaint() {
        const canvas = canvasRef.current;
        if (!canvas || !st.frame) return;
        if (canvas.width !== st.frame.width || canvas.height !== st.frame.height) {
          canvas.width = st.frame.width;
          canvas.height = st.frame.height;
        }
        const ctx = canvas.getContext('2d');
        const W = canvas.width;
        const H = canvas.height;
        ctx.clearRect(0, 0, W, H);
        ctx.drawImage(st.frame, 0, 0);
        const crop = st.crop;
        ctx.fillStyle = 'rgba(0,0,0,0.45)';
        if (crop && crop.w > 1 && crop.h > 1) {
          ctx.beginPath();
          ctx.rect(0, 0, W, H);
          ctx.rect(crop.x, crop.y, crop.w, crop.h);
          ctx.fill('evenodd');
          ctx.save();
          ctx.beginPath();
          ctx.rect(crop.x, crop.y, crop.w, crop.h);
          ctx.clip();
          drawOps(ctx, st.ops, st.frame);
          if (st.drawing) drawOps(ctx, [st.drawing], st.frame);
          ctx.restore();
          const unit = 1 / (scaleRef.current || 1);
          ctx.strokeStyle = '#4c8dff';
          ctx.lineWidth = Math.max(1, unit);
          ctx.strokeRect(crop.x + unit / 2, crop.y + unit / 2, Math.max(0, crop.w - unit), Math.max(0, crop.h - unit));
          const handle = Math.max(5, 7 * unit);
          ctx.fillStyle = '#4c8dff';
          const corners = [
            [crop.x, crop.y],
            [crop.x + crop.w, crop.y],
            [crop.x, crop.y + crop.h],
            [crop.x + crop.w, crop.y + crop.h],
          ];
          for (const [cx, cy] of corners) ctx.fillRect(cx - handle / 2, cy - handle / 2, handle, handle);
        } else {
          ctx.fillRect(0, 0, W, H);
        }
      }

      function close() {
        if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = 0; }
        st.phase = 'pick';
        st.frame = null;
        st.crop = null;
        st.sel = null;
        st.ops = [];
        st.drawing = null;
        st.note = '';
        st.error = '';
        setOpen(false);
      }

      useEffect(() => {
        if (!open) return undefined;
        st.phase = 'pick';
        st.frame = null;
        st.crop = null;
        st.sel = null;
        st.ops = [];
        st.drawing = null;
        st.note = '';
        st.error = '';
        bump();
        return undefined;
      }, [open]);

      useEffect(() => {
        if (!open || !st.frame) return undefined;
        const fit = () => {
          const W = st.frame.width;
          const H = st.frame.height;
          const scale = Math.min((window.innerWidth - 48) / W, (window.innerHeight - 168) / H, 1);
          scaleRef.current = scale;
          const canvas = canvasRef.current;
          if (canvas) {
            canvas.style.width = `${Math.round(W * scale)}px`;
            canvas.style.height = `${Math.round(H * scale)}px`;
          }
          repaint();
        };
        fit();
        window.addEventListener('resize', fit);
        return () => window.removeEventListener('resize', fit);
      });

      useEffect(() => () => {
        if (timerRef.current) clearTimeout(timerRef.current);
      }, []);

      useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            if (st.phase === 'annotate') {
              st.phase = 'select';
              st.crop = null;
              st.sel = null;
              st.ops = [];
              st.drawing = null;
              bump();
              repaint();
            } else {
              close();
            }
            return;
          }
          if ((event.ctrlKey || event.metaKey) && (event.key === 'z' || event.key === 'Z')) {
            if (st.phase !== 'annotate') return;
            event.preventDefault();
            st.ops.pop();
            bump();
            repaint();
            return;
          }
          if (event.key === 'Enter' && st.phase === 'annotate') {
            event.preventDefault();
            void finish();
          }
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
      });

      function point(event) {
        const canvas = canvasRef.current;
        const box = canvas.getBoundingClientRect();
        return {
          x: Math.round((event.clientX - box.left) * (canvas.width / box.width)),
          y: Math.round((event.clientY - box.top) * (canvas.height / box.height)),
        };
      }

      async function start(mode) {
        st.phase = 'busy';
        st.error = '';
        st.note = '';
        bump();
        // Let the paint land before asking for the still: in "keep" mode
        // anything still on screen would end up inside the picture.
        await new Promise((paint) => {
          requestAnimationFrame(() => requestAnimationFrame(paint));
        });
        try {
          const still = await fetchStill(mode === 'hide');
          st.frame = still;
          st.crop = null;
          st.sel = null;
          st.ops = [];
          st.drawing = null;
          st.phase = 'select';
          bump();
          requestAnimationFrame(() => repaint());
        } catch (error) {
          st.phase = 'pick';
          st.error = `${t('errUnknown')} ${String((error && error.message) || error)}`.trim();
          bump();
        }
      }

      async function buildBlob() {
        const crop = st.crop;
        const out = document.createElement('canvas');
        out.width = Math.max(1, Math.round(crop.w));
        out.height = Math.max(1, Math.round(crop.h));
        const ctx = out.getContext('2d');
        ctx.drawImage(st.frame, crop.x, crop.y, crop.w, crop.h, 0, 0, out.width, out.height);
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, out.width, out.height);
        ctx.clip();
        ctx.translate(-crop.x, -crop.y);
        drawOps(ctx, st.ops, st.frame);
        ctx.restore();
        return new Promise((done, fail) => {
          out.toBlob((blob) => (blob ? done(blob) : fail(new Error('encode-failed'))), 'image/png');
        });
      }

      async function finish() {
        if (!st.crop) return;
        try {
          const blob = await buildBlob();
          const name = `shot-${stamp()}.png`;
          const file = new File([blob], name, { type: 'image/png' });

          // 1. Into the chat box, through the composer's own paste intake.
          const before = readAttachments();
          let placed = attachToComposer(file);
          if (placed) placed = await waitForAttachment(before, 4000);
          else if (attachToDraft) {
            try {
              attachToDraft([file]);
              placed = await waitForAttachment(before, 1500);
            } catch (error) {
              placed = false;
            }
          }

          if (placed) {
            st.note = t('attached');
            st.error = '';
            bump();
            timerRef.current = setTimeout(close, 220);
            return;
          }

          // 2. Not accepted: keep the picture available without pretending.
          let copied = false;
          try {
            if (typeof ClipboardItem !== 'undefined' && navigator.clipboard && navigator.clipboard.write) {
              await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
              copied = true;
            }
          } catch (error) {
            copied = false;
          }

          if (copied) {
            st.note = t('blocked');
            st.error = '';
          } else {
            downloadBlob(blob, name);
            st.note = t('saved');
            st.error = '';
          }
          bump();
        } catch (error) {
          st.error = String((error && error.message) || error);
          bump();
        }
      }

      async function save() {
        if (!st.crop) return;
        try {
          const blob = await buildBlob();
          downloadBlob(blob, `shot-${stamp()}.png`);
          st.note = t('saved');
          bump();
          timerRef.current = setTimeout(close, 700);
        } catch (error) {
          st.error = String((error && error.message) || error);
          bump();
        }
      }

      if (!open) return null;
      // Nothing of ours may sit on screen while the Host grabs the desktop:
      // in "keep this window" mode whatever is painted now ends up in the shot.
      if (st.phase === 'busy') return null;

      const shell = {
        position: 'fixed',
        inset: 0,
        zIndex: 2147482000,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        background: 'rgba(8,9,12,0.93)',
        color: '#f4f6fa',
        font: 'inherit',
        pointerEvents: 'auto',
      };

      const toolButton = (id, label) => h(
        'button',
        {
          key: id,
          type: 'button',
          onClick: () => { st.tool = id; bump(); },
          style: {
            height: 28,
            padding: '0 10px',
            borderRadius: 7,
            border: '1px solid transparent',
            background: st.tool === id ? 'rgba(76,141,255,0.9)' : 'transparent',
            color: st.tool === id ? '#fff' : 'rgba(255,255,255,0.78)',
            font: 'inherit',
            fontSize: 12,
            cursor: 'pointer',
          },
        },
        label
      );

      const flatButton = (label, onClick, accent) => h(
        'button',
        {
          type: 'button',
          onClick,
          style: {
            height: 28,
            padding: '0 12px',
            borderRadius: 7,
            border: '1px solid ' + (accent ? 'transparent' : 'rgba(255,255,255,0.18)'),
            background: accent ? '#2f7cf6' : 'transparent',
            color: '#fff',
            font: 'inherit',
            fontSize: 12,
            cursor: 'pointer',
          },
        },
        label
      );

      const toolbar = st.phase === 'annotate' ? h(
        'div',
        {
          key: 'toolbar',
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '6px 8px',
            borderRadius: 10,
            background: 'rgba(26,28,34,0.96)',
            border: '1px solid rgba(255,255,255,0.12)',
            boxShadow: '0 10px 28px rgba(0,0,0,0.45)',
            flexWrap: 'wrap',
            justifyContent: 'center',
            maxWidth: '96vw',
          },
        },
        toolButton('pen', t('pen')),
        toolButton('arrow', t('arrow')),
        toolButton('rect', t('rect')),
        toolButton('mosaic', t('mosaic')),
        h('span', { style: { width: 1, height: 18, background: 'rgba(255,255,255,0.16)', margin: '0 4px' } }),
        ...['#ff2d55', '#ffd60a', '#34c759', '#4c8dff', '#ffffff'].map((value) => h('button', {
          key: value,
          type: 'button',
          onClick: () => { st.color = value; bump(); },
          title: value,
          style: {
            width: 18,
            height: 18,
            borderRadius: 9,
            background: value,
            border: st.color === value ? '2px solid #fff' : '1px solid rgba(0,0,0,0.35)',
            cursor: 'pointer',
            padding: 0,
          },
        })),
        ...[[3, '细'], [6, '中'], [12, '粗']].map(([value, label]) => h('button', {
          key: value,
          type: 'button',
          onClick: () => { st.width = value; bump(); },
          style: {
            height: 26,
            minWidth: 26,
            borderRadius: 6,
            border: '1px solid ' + (st.width === value ? 'rgba(255,255,255,0.7)' : 'transparent'),
            background: 'transparent',
            color: 'rgba(255,255,255,0.8)',
            font: 'inherit',
            fontSize: 11,
            cursor: 'pointer',
          },
        }, label)),
        h('span', { style: { width: 1, height: 18, background: 'rgba(255,255,255,0.16)', margin: '0 4px' } }),
        flatButton(t('undo'), () => { st.ops.pop(); bump(); repaint(); }),
        flatButton(t('clear'), () => { st.ops = []; bump(); repaint(); }),
        flatButton(t('save'), () => { void save(); }),
        flatButton(t('done'), () => { void finish(); }, true)
      ) : null;

      const card = st.phase === 'pick' ? h(
        'div',
        {
          key: 'pick',
          style: {
            width: 'min(560px, 92vw)',
            padding: '20px 22px',
            borderRadius: 14,
            background: 'var(--dsw-alias-bg-overlay, #1b1d23)',
            border: '1px solid rgba(255,255,255,0.12)',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          },
        },
        h('div', { style: { fontSize: 15, fontWeight: 600 } }, t('pickTitle')),
        h(
          'div',
          { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
          ...[
            ['hide', t('modeHide'), t('modeHideTag')],
            ['keep', t('modeKeep'), t('modeKeepTag')],
          ].map(([mode, title, tag]) => h(
            'button',
            {
              key: mode,
              type: 'button',
              onClick: () => { void start(mode); },
              style: {
                flex: '1 1 200px',
                textAlign: 'left',
                padding: '12px 14px',
                borderRadius: 10,
                border: '1px solid rgba(255,255,255,0.14)',
                background: 'rgba(255,255,255,0.04)',
                color: 'inherit',
                font: 'inherit',
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
              },
            },
            h('span', { style: { fontSize: 13, fontWeight: 600 } }, title),
            h('span', { style: { fontSize: 11, opacity: 0.62 } }, tag)
          ))
        ),
        h('div', { style: { fontSize: 11.5, lineHeight: 1.6, opacity: 0.6 } }, t('pickTip')),
        st.error ? h('div', { style: { fontSize: 12, color: '#ff7b72' } }, st.error) : null,
        h('div', { style: { display: 'flex', justifyContent: 'flex-end' } }, flatButton(t('cancel'), close))
      ) : null;

      const busy = st.phase === 'busy' ? h('div', { key: 'busy', style: { fontSize: 13, opacity: 0.8 } }, t('busy')) : null;

      const stage = st.phase === 'select' || st.phase === 'annotate' ? h(
        'div',
        {
          key: 'stage',
          style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, maxHeight: '100vh' },
        },
        h(
          'div',
          { style: { position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' } },
          h('canvas', {
            ref: canvasRef,
            onPointerDown: onPointerDown,
            onPointerMove: onPointerMove,
            onPointerUp: onPointerUp,
            onPointerCancel: onPointerUp,
            style: {
              display: 'block',
              cursor: st.phase === 'select' ? 'crosshair' : 'crosshair',
              touchAction: 'none',
              borderRadius: 4,
              boxShadow: '0 18px 50px rgba(0,0,0,0.55)',
              background: '#000',
            },
          })
        ),
        st.phase === 'select' ? h('div', { style: { fontSize: 12, opacity: 0.72 } }, t('dragHint')) : null,
        st.phase === 'annotate' ? h('div', { style: { fontSize: 12, opacity: 0.72 } }, t('annotateHint')) : null,
        toolbar,
        h('div', { style: { display: 'flex', gap: 8 } },
          flatButton(t('cancel'), () => {
            if (st.phase === 'annotate') {
              st.phase = 'select';
              st.crop = null;
              st.sel = null;
              st.ops = [];
              st.drawing = null;
              bump();
              repaint();
            } else {
              close();
            }
          })
        )
      ) : null;

      return h(
        'div',
        {
          style: shell,
          tabIndex: -1,
          onKeyDown: (event) => { if (event.key === 'Escape') event.stopPropagation(); },
        },
        st.note ? h('div', {
          key: 'note',
          style: {
            position: 'absolute',
            top: 18,
            padding: '6px 14px',
            borderRadius: 999,
            background: 'rgba(47,124,246,0.95)',
            fontSize: 12.5,
          },
        }, st.note) : null,
        card,
        busy,
        stage
      );

      function onPointerDown(event) {
        if (!st.frame) return;
        const canvas = canvasRef.current;
        if (canvas && canvas.setPointerCapture) {
          try { canvas.setPointerCapture(event.pointerId); } catch (error) { /* ignore */ }
        }
        const at = point(event);
        if (st.phase === 'select') {
          st.sel = { x0: at.x, y0: at.y };
          st.crop = { x: at.x, y: at.y, w: 0, h: 0 };
          repaint();
          return;
        }
        if (st.phase !== 'annotate' || !st.crop) return;
        const crop = st.crop;
        if (at.x < crop.x || at.y < crop.y || at.x > crop.x + crop.w || at.y > crop.y + crop.h) return;
        if (st.tool === 'pen') st.drawing = { t: 'pen', pts: [at], color: st.color, w: st.width };
        else if (st.tool === 'arrow') st.drawing = { t: 'arrow', a: at, b: at, color: st.color, w: st.width };
        else if (st.tool === 'rect') st.drawing = { t: 'rect', a: at, b: at, color: st.color, w: st.width };
        else if (st.tool === 'mosaic') st.drawing = { t: 'mosaic', a: at, b: at, block: Math.max(10, st.width * 2.5) };
        repaint();
      }

      function onPointerMove(event) {
        if (!st.frame) return;
        const at = point(event);
        if (st.phase === 'select' && st.sel) {
          st.crop = rectOf({ x: st.sel.x0, y: st.sel.y0 }, at);
          repaint();
          return;
        }
        const drawing = st.drawing;
        if (!drawing) return;
        if (drawing.t === 'pen') drawing.pts.push(at);
        else drawing.b = at;
        repaint();
      }

      function onPointerUp() {
        if (st.phase === 'select') {
          if (st.crop && st.crop.w > 8 && st.crop.h > 8) {
            st.phase = 'annotate';
            st.tool = 'pen';
          } else {
            st.sel = null;
            st.crop = null;
          }
          bump();
          repaint();
          return;
        }
        if (!st.drawing) return;
        const drawing = st.drawing;
        st.drawing = null;
        const tooShort = drawing.t === 'pen' && drawing.pts.length < 2;
        const tooSmall = drawing.t !== 'pen' && Math.hypot(drawing.b.x - drawing.a.x, drawing.b.y - drawing.a.y) < 4;
        if (!tooShort && !tooSmall) st.ops.push(drawing);
        bump();
        repaint();
      }
    }

    /* ------------------------------------------------------------------ *
     * Plugin entry
     * ------------------------------------------------------------------ */
    function installLocale(ctx) {
      try {
        ctx.effect(() => {
          const disposers = [];
          try { disposers.push(ctx.locale.register('dsh-screenshot-tool', 'en', EN)); } catch (error) { /* keep going */ }
          try { disposers.push(ctx.locale.register('dsh-screenshot-tool', 'zh-CN', ZH)); } catch (error) { /* keep going */ }
          try { disposers.push(ctx.locale.register('dsh-screenshot-tool', 'zh', ZH)); } catch (error) { /* keep going */ }
          return () => { for (const dispose of disposers) { try { dispose(); } catch (error) { /* ignore */ } } };
        });
      } catch (error) { /* locale optional */ }

      const readLocale = () => {
        try {
          const snapshot = ctx.locale.getLocale();
          const id = snapshot && (snapshot.id || snapshot.locale || snapshot.current);
          if (typeof id === 'string' && id) return id;
        } catch (error) { /* fall through */ }
        if (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) {
          return document.documentElement.lang;
        }
        if (typeof navigator !== 'undefined') return navigator.language || '';
        return '';
      };

      const dict = /^zh/i.test(readLocale()) ? ZH : EN;
      return (key) => dict[key] || EN[key] || key;
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = installLocale(ctx);

        ctx.slots.inject('conversation.input.activity', () => ctx.slots.register({
          name: 'conversation.input.activity',
          id: 'screenshot-launch',
          order: 30,
        }, function ScreenshotLaunch(props) {
          return h(LaunchChip, { t, inputActions: props && props.inputActions, useInput: props && props.useInput });
        }));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'screenshot-stage',
          order: 950,
        }, function ScreenshotStage() {
          return h(Stage, { t });
        }));
      },
    };
  },
});
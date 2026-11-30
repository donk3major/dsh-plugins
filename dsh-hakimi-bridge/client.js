// dsh-hakimi-bridge client bundle —— 会话头部的「监听」+「Gemini」两个按钮
// 手写 __ModuleLoader__ 工厂（无构建步骤），和 dsh-preset-plus / dsh-purge 的形态一致。
//
// 监听按钮：GET /dsh-hakimi-bridge/listen/status 看状态；POST .../toggle 开关后台监听。
// Gemini 按钮：GET /dsh-hakimi-bridge/open/gemini 看 CDP 端点活没活；
//              POST 同一个地址 = 一键把带调试口（9222）的 Gemini 网页开出来 / 切到前台。
//              9222 已通则只切标签不重启浏览器；不通才让 Chrome 带端口重启，登录态照旧保留。
window.__ModuleLoader__.load({
  id: "dsh-hakimi-bridge",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");
    const h = react.createElement;

    const name = "dsh-hakimi-bridge";
    const inject = ["slots"];

    const BRAND_ON = "#37c98a";
    const CDP_ON = "#5b9dff";

    function pillStyle(active, color) {
      return {
        display: "inline-flex",
        alignItems: "center",
        gap: "6px",
        padding: "4px 10px",
        borderRadius: "999px",
        fontSize: "12px",
        fontWeight: 600,
        lineHeight: 1.2,
        whiteSpace: "nowrap",
        border: `1px solid ${active ? `${color}88` : "var(--dsw-alias-border-l2, rgba(128,128,128,.3))"}`,
        background: active ? `${color}22` : "transparent",
        color: active ? color : "var(--dsw-alias-label-tertiary, #9ca3af)",
        transition: "all .15s ease",
      };
    }

    function ListenButton() {
      const [state, setState] = react.useState({ loading: true, running: false, bridgeAlive: false, pid: 0, hint: "" });

      const refresh = react.useCallback(() => {
        fetch("/dsh-hakimi-bridge/listen/status", { cache: "no-store" })
          .then((r) => r.json())
          .then((d) => {
            if (d && d.ok) {
              setState({
                loading: false,
                running: !!d.listening,
                bridgeAlive: !!d.bridge_alive,
                pid: d.pid || 0,
                hint: d.hint || "",
              });
            }
          })
          .catch(() => {});
      }, []);

      react.useEffect(() => {
        refresh();
        const timer = setInterval(refresh, 4000);
        return () => clearInterval(timer);
      }, [refresh]);

      const toggle = react.useCallback(() => {
        setState((s) => ({ ...s, loading: true }));
        fetch("/dsh-hakimi-bridge/listen/toggle", { method: "POST" })
          .then((r) => r.json())
          .then((d) => {
            if (d && d.ok) {
              setState({
                loading: false,
                running: !!d.listening,
                bridgeAlive: !!d.bridge_alive,
                pid: d.pid || 0,
                hint: d.hint || "",
              });
            } else setState((s) => ({ ...s, loading: false }));
          })
          .catch(() => setState((s) => ({ ...s, loading: false })));
      }, []);

      const on = state.running;
      const title = on
        ? `后台监听中${state.pid ? `（pid ${state.pid}）` : ""}：换窗口/换会话也能接手 Gemini 的消息。点一下关闭。`
        : "点一下开启后台监听：每 3 秒扫一次剪贴板里的 TO_DSH，自动落进 dsh_inbox.txt。";

      const style = pillStyle(on, BRAND_ON);
      style.cursor = state.loading ? "progress" : "pointer";

      return h(
        "button",
        { type: "button", onClick: toggle, title, "aria-pressed": on, style },
        h("span", { style: { fontSize: "13px" } }, on ? "🎧" : "🔇"),
        h("span", null, on ? "监听中" : "监听"),
      );
    }

    function GeminiButton() {
      const [state, setState] = react.useState({
        loading: true,
        alive: false,
        browser: "",
        port: 0,
        busy: false,
        flash: "",
      });

      const refresh = react.useCallback(() => {
        fetch("/dsh-hakimi-bridge/open/gemini", { cache: "no-store" })
          .then((r) => r.json())
          .then((d) => {
            if (d && d.ok) {
              setState((s) => ({
                ...s,
                loading: false,
                alive: !!d.cdp_alive,
                browser: d.browser || "",
                port: d.port || 0,
              }));
            }
          })
          .catch(() => {});
      }, []);

      react.useEffect(() => {
        refresh();
        const timer = setInterval(refresh, 10000);
        return () => clearInterval(timer);
      }, [refresh]);

      const open = react.useCallback(() => {
        setState((s) => ({ ...s, busy: true, flash: "" }));
        fetch("/dsh-hakimi-bridge/open/gemini", { method: "POST" })
          .then((r) => r.json())
          .then((d) => {
            const label =
              d && d.action === "activated"
                ? "已切到前台"
                : d && d.action === "opened"
                  ? "已新开标签"
                  : d && d.action === "launching"
                    ? "启动中…约 8 秒"
                    : d && d.ok === false
                      ? "打不开"
                      : "已处理";
            setState((s) => ({ ...s, busy: false, flash: label, alive: d && d.cdp_alive ? true : s.alive }));
            setTimeout(() => setState((s) => ({ ...s, flash: "" })), 4000);
            setTimeout(refresh, 6000);
          })
          .catch(() => setState((s) => ({ ...s, busy: false, flash: "失败" })));
      }, [refresh]);

      const on = state.alive;
      const title = on
        ? `CDP 端点在跑（:${state.port} ${state.browser}）。点一下把 Gemini 网页切到前台。`
        : "CDP 端点没开。点一下：Chrome 会带调试口(9222)重启并打开 Gemini。没登录就在里面登一次，之后登录态常驻。";
      const style = pillStyle(on, CDP_ON);
      style.cursor = state.busy ? "progress" : "pointer";

      return h(
        "button",
        { type: "button", onClick: open, title, style },
        h("span", { style: { fontSize: "13px" } }, on ? "🌐" : "🌑"),
        h("span", null, state.flash || "Gemini"),
        on ? h("span", { style: { fontSize: "9px", opacity: 0.8 } }, "●") : null,
      );
    }

    function apply(ctx) {
      ctx.slots.inject("conversation.session.header.actions", () => {
        ctx.slots.register(
          {
            name: "conversation.session.header.actions",
            id: "hakimi-listen-toggle",
            order: 30,
            inject: () => ({}),
          },
          ListenButton,
        );
        ctx.slots.register(
          {
            name: "conversation.session.header.actions",
            id: "hakimi-open-gemini",
            order: 31,
            inject: () => ({}),
          },
          GeminiButton,
        );
      });
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
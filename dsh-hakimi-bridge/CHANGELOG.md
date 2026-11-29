# CHANGELOG · dsh-hakimi-bridge

## v1.1.0 — 2026-11-29 · CDP 直连 + 会话头部「Gemini」按钮

### 新增
- **CDP 收发通道**：Chrome 带 `--remote-debugging-port=9222` 起来时，`ask_hakimi` 直接操作页面，
  不再经过剪贴板和模拟按键。返回体新增 `transport: "cdp"` / `cdp_port` / `cdp_browser`。
- `lib/gemini-cdp.mjs` —— CDP 客户端（零第三方依赖，Node 内置 WebSocket）。
  命令：`tabs` `probe` `read` `eval` `send` `ask` `wait`。
- `lib/cdp-bridge.mjs` —— 探活（2 秒超时探 `/json/version`）+ 以 `execFile` 调 `gemini-cdp.mjs ask`。
- `bin/start-gemini-cdp.ps1` —— 一键把 Chrome 带调试口开起来；9222 活着就只开标签，不重启浏览器。
- `bin/cdp.mjs` —— 与 `lib/gemini-cdp.mjs` 同一份，方便命令行直接玩。
- **会话头部「Gemini」按钮**（`order: 31`，在「监听」右边）：GET 探 CDP 状态，POST 一键切前台 /
  带端口重启 Chrome 并打开 Gemini。没登录就在里面登一次，登录态常驻。
- 新增路由 `/dsh-hakimi-bridge/open/gemini`（GET 探活 / POST 执行）。
- `config.json` 新增 `cdp_port` / `gemini_url` / `gemini_launcher` / `input_point_x,y`。
- `samples/shots/` —— 模拟人工发图时的证据截图样例。

### 变化
- 发送路径优先级：**CDP 直连 → 带图/截图（模拟人工）→ outbox + bridge.py（fallback）**。
  9222 探活失败时静默落回老路，不影响老用法。
- `gemini_launcher` 找不到时自动用包内 `bin/start-gemini-cdp.ps1`，换机器不用改配置。

### 修掉的老毛病
- `bridge.py` 的裸 `Ctrl+V` 会把消息粘进**地址栏**，`Enter` 把剪贴板当搜索词，
  实测把 Gemini 标签页导航成「搜索 - Microsoft 必应」，消息全丢。走 CDP 后彻底不发生。
- 发送按钮必须精确匹配 `aria-label === '发送'`；宽松匹配会点中侧边栏的「「xxx」的更多选项」。
- Angular 需要一拍才点亮发送按钮：发前轮询 8×250ms 等 `!disabled`，否则点了也白点。
- 回答完成判定要连续 3 拍（2s 间隔）文本不变 + 无 `停止|stop` 按钮 + 不含「正在深入思考」；
  2 拍会截断（实测只拿到 `通电了 16:`）。
- 读回答禁用 `main.innerText`（会混进自己的提问、`已完成`、模型名、底部免责声明）；
  改用最后一个 `message-content.innerText`。

### 验证
- 五轮真收发：`在线` / `在线，现在是 16:24:38…` / `CDP_OK` / `通电了 16:` / `PLUGIN_CDP_OK`
- `node bin/hakimi.mjs ask "…" --timeout 80` →
  `{"ok":true,"reason":"cdp","sent":true,"transport":"cdp","cdp_browser":"Chrome/120.0.6099.225","bridge_alive":false}`
- `/json/activate/<tabId>` 实测 HTTP 200
- `bin/start-gemini-cdp.ps1` 复用分支实测输出 `OK · CDP 就绪 (9222) · Chrome/120.0.6099.225`
- `node --check` 对 `lib/index.mjs` / `lib/ask.mjs` / `lib/cdp-bridge.mjs` / `client.js` 全过

### 回滚
- `lib/ask.mjs.bak-20261129-cdp` 覆盖回去
- 删 `lib/cdp-bridge.mjs`、`lib/gemini-cdp.mjs`
- `client.js` 退回只注册监听按钮
- Chrome 不带 9222 启动即回到老路（但老路会粘地址栏，不建议）

---

## v1.0.0 — 2026-11-29 · 初版
- `ask_hakimi` 工具 + `/hakimi` 命令
- 写 `dsh_outbox.txt` → `bridge.py` 粘贴 → 轮询 `dsh_inbox.txt`
- `===TO_DSH===` 施工单自动提取
- 后台监听（clipboard / page 两模式）+ 会话头部「监听」按钮
- 模拟人工发图/截图（`lib/media.mjs` + `bin/win-helper.ps1`）
- `bin/hakimi-watchdog.ps1` + 计划任务看护 bridge/监听
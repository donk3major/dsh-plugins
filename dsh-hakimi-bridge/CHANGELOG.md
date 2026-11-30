# CHANGELOG · dsh-hakimi-bridge

## v1.4.0 — 2026-11-30 · 统一 Gemini 命名 + 每版双包发布

### 改动
1. **所有文案统一用 `Gemini`**：工具描述、hint、回执、日志、README/INSTALL、测试夹具共 52 处；
   不再出现任何内部代号。落盘分隔行改为 `----- HH:MM:SS Gemini 的指令 -----`，
   控制台日志改为 `=== Gemini 回信 ===`。
2. **分隔行正则改成名字无关**：`…\s*.{0,24}?的指令\s*-{3,}$`；
   另外把监听器写的 `----- HH:MM:SS 监听器抓取（CDP）-----` 也一并剥掉。
   旧 `dsh_inbox.txt` 里历史名字的分隔行照样剥得掉，以后换称呼也不会解析崩。
3. `lib/listen.mjs` 的 `looksReply` 兜底正则同步收窄为 `/Gemini|收到/u`。
4. **辅助脚本去本机化**：`bin/hakimi-watchdog.ps1` 用 `$env:USERPROFILE` + 读 `config.json` 取通道目录；
   `bin/start-gemini-cdp.ps1` 的 Chrome 路径改成四个候选位置探测，默认 URL 改通用 `/app`。
5. 版本 1.4.0；两份 `package.json` 的 description 各自重写。
6. **发布流程**：每个版本同时产出**公开包**（本仓）与**私人包**（本机配置版，不发布），
   两者同版本号、同代码、只差 `config.json` 与本地路径；发布脚本先做私密词扫描，
   命中直接拒绝出包。

### 验收
- `node --test test/*.test.mjs` → **22/22 通过**（新增「名字无关分隔行」用例）
- 全树扫描旧代号 → **0 命中**
- `lib/selftest.mjs` 三项自测通过

### 兼容性
- `===TO_DSH===` / `===FROM_DSH===` 协议、工具名、命令名、文件路径全部未动。
- 旧 inbox、`state/replies` 可继续读；调用方无需改任何参数。

## v1.3.0 — 2026-11-30 · 监听只读尾部 + 自适应频率（修 Gemini 网页卡顿）

### 根因
监听器原来每 **3 秒**读一次**整段对话**：对每条 `message-content` 做 `innerText`（会强制排版/重排），
而且每一拍都**新起一个 node 进程**连 CDP。对话越长，单拍越重；叠加旧版 Chrome / 扩展 / 高 DPI，
表现为「一开连接器，Gemini 网页特别卡」。

### 改掉
1. **`read --tail`**：`gemini-cdp.mjs` 只取最后 **6 条**回答（`innerText` 只对这 6 条做）。
   `cdp-bridge.mjs` / `listen.mjs` 的监听改走 `mode:'tail'`；单拍回包 **20 KB → 约 0.5 KB**。
2. **自适应频率**：`listen-daemon.mjs` 空闲 **10 秒**一拍；最近 `listen_active_window_ms`（30s）
   内往 outbox 写过东西（正在对话）用 **3 秒**一拍。
3. **短回答不再被丢**：去掉 `<20 字` 门槛，改为 `len > 0`（`ok` / 数字 / 表情也能抓）；
   `ask` 已登记的指纹仍不会被监听重复抄。
4. `config.json` 新增 `listen_mode/listen_auto/listen_interval_ms/listen_active_interval_ms/listen_active_window_ms`。

### 实测
- `read --tail --json`：**91–99 ms / 约 0.5 KB / tail 1–4 条**（整段读是 80–100 ms / 20 KB）
- 空闲 30 秒：Chrome CPU **0 s**、监听进程 CPU **0 s**
- `ask` 端到端：发送成功、8–10 s 取回 `ok` / `7` / `42`，`complete:true`
- 非 `ask` 独立抓取：监听器抓到 2 字的 `42` 并写进 inbox
- 插件自测全通过

### 同时包含（此前未单独发版）
- **1.2.1**：CDP `send()` 的 30 秒超时定时器未清理 → 每次读页面 30,100 ms；清理后 **94 ms**；监听默认从 clipboard 改 cdp。
- **1.2.2**：流式回答残片判定（`still-growing`）；换对话 `rebaseline` 不串历史；`CDP_TAB` 锁定标签；
  `listen_auto`；短回答 `len > 0`。

## v1.2.0 — 2026-11-29 · 读取层重写：从「只读最后一条回答」改成「读整段对话」

### 根因（这次是真根因，之前两次都只修了症状）
- `lib/gemini-cdp.mjs` 的 `READ_LAST` **只取 `message-content`（回答侧）的最后一条**。
  于是凡是「人把工单贴进 Gemini 输入框」的场景，工单是 user 消息，永远读不到 ——
  外面看起来就是「插件没收到消息 / 读错窗口」。
  实测对照：同一个对话，老版读出 1,446 字符，新版读出 11,391 字符（**漏掉 87%**），
  其中就包含那份 2,035 字的摸底工单。

### 改掉
- **新增 `READ_CONV`**：按 DOM 文档顺序交错取 `user-query` 与 `message-content`，
  每条带 `role` / 序号 / 字数；user 侧用 `textContent`（`innerText` 在折叠时是空的），
  并做两道去重（对半分重复 + `X … X` 整段重复 —— Gemini 的 aria 层会把同一句写两遍）。
- **`read` 重写**：默认输出**整段对话**（`[U1]/[A1]` 标记）；`--last` 保留旧行为；
  `--round` 只输出最新一轮；`--json` 输出一行结构化结果。
- **新增 action `read`**（`read_mode=full|round|last`）：工具层可直接读页面，不需要先发消息；
  `/hakimi read` / `hakimi read round` 也可用。
- **`waitAnswer` 重写**：老版每 2 秒比一次整段字符串、3 拍稳就算完 —— 流式停顿时会提前收工，
  于是出现「只回 Neon」「回信断在 19:」。新版改用四重判定：①回答条数增加 ②字数连续 2 拍
  **严格相等**（比长度不比字符串）③页面没有「停止」按钮 ④不含「正在思考」占位 ⑤至少 20 字。
- **`ask` 侧校验 `user_delta`**：发出后 user 条数没 +1 会明确警告「消息可能没真正发出去」，
  不再把「输入框清了」当成「发出去了」。
- **多标签选页**：支持 `CDP_CONV=<URL 片段>` 锁定会话；有多个 Gemini 标签时打警告并列出来，
  默认取最后一个（最新激活），不再盲取第一个。
- **`cdp-bridge.mjs` 改 JSON 协议**：不再靠字符串找 `=== Gemini 回信 ===` 标记切答案，
  改 `--json` + `JSON.parse`，格式变动不会再把解析搞崩；新增 `cdpRead()` / `renderTranscript()`。

### 验证（实机，非推断）
- `node --test test/*.test.mjs` → **21/21 通过**（channel 5 / client 2 / protocol 10 / registration 4）
- `read --json` → `counts {user:7, assistant:7}`，全量 11,391 字符，含 2,035 字摸底工单
- 三种模式字数：`round` 2,895 / `last` 749 / `full` 11,391（行为符合预期）
- **真发一条消息（SW-1）** → `ok:true · sent:true · complete:true · user_delta:1 · counts:8/8`，
  21.2 秒拿回完整两行 `READY-SW1 / 2026-11-29 20:06:08 +08:00`
  （对照老版：50 秒只回「Neon」、50 秒回信断在「19:」）

### 回滚
- `lib/gemini-cdp.mjs.bak-20261129-fullread` → `lib/gemini-cdp.mjs`
- `lib/cdp-bridge.mjs.bak-20261129-fullread` → `lib/cdp-bridge.mjs`
- `lib/ask.mjs.bak-20261129-fullread` → `lib/ask.mjs`
- `lib/index.mjs.bak-20261129-fullread` → `lib/index.mjs`
- 回滚后必须重启一次 DSH 才生效（工具定义在 `apply()` 里注册）

### 注意
- **改完必须重启 DSH**：`ask_hakimi` 的工具定义与 schema 在插件加载时注册，改文件不会热更新。
- 只重启 DSH 不会断开网页壳（:3103）与桥接（:3100）。

---

## v1.1.1 — 2026-11-29 · 修 CDP 回执把工具打挂（schema 对齐）+ 通道探活误报

### 修掉
- **`ask_hakimi` 走 CDP 必报 `returned invalid output`**（症状：消息其实发出去了、Gemini也回了，
  但工具每次都报错，外面看起来像「没连上 Gemini」）。
  `lib/ask.mjs` 的 CDP 分支把 `shorten()` 的返回值（`{text, truncated, length}` **对象**）
  直接赋给 `out.reply`，而 `lib/index.mjs` 的 OUTPUT schema 仍声明 `reply: { type: 'string' }`。
  → 改为 `out.reply = shorten(r.answer, 4000).text`，并补 `out.truncated`。
- **OUTPUT schema 缺 4 个 v1.1.0 新增字段**：`transport` / `cdp_port` / `cdp_browser` / `cdp_available`
  没登记，而 schema 是 `additionalProperties: false`，CDP 分支一返回就被宿主判非法。→ 四个字段全部登记。
- **`bridge.py：未运行` 偶发误报**：`probeBridge()` 原写法 `Get-CimInstance Win32_Process | Where-Object {...}`
  先全量枚举所有进程再筛，机器上进程一多就卡在 5 秒超时边缘，超时即当成没运行（实际 pid 还活着）。
  → 收窄成 `-Filter "Name like 'python%'"`，超时 5000 → 8000ms。只影响提示文案，不影响收发。

### 顺手
- `config.json` 的 `dir` 从已拆除的 `%SYSTEMDRIVE%\gemini-bridge` 改为 `D:\gemini-bridge`
  （之前一直靠 `fallback_dirs` 兜底，`resolved_from` 恒为 `fallback`；改后为 `primary`）。
- `state/hakimi-state.json` 清掉卡了 2 小时的 `pending`（08:34:44 那条「第五轮 · 插件走 CDP」），保留 `last_reply`。

### 验证
- `node --check lib/ask.mjs` / `lib/index.mjs` / `lib/channel.mjs` 全过
- 直调 `runAsk` + 手写白名单校验：`replyType:"string"` · `replyIsString:true` · `extraKeysNotInSchema:[]` ·
  `transport:"cdp"` · `cdp_port:9222`，Gemini回 `SCHEMA_OK`
- **重启 DSH 后 MCP 端首次真收发（最终判据）**：`ask_hakimi → ask · OK`，回 `RESTART_OK`，
  55626ms，`transport:"cdp"`，不再出现 `invalid output`
- `action=status`：`通道 D:\gemini-bridge（来源 primary）`，`pending: null`

### 回滚
- `lib/ask.mjs.bak-20261129-schema-fix` → `lib/ask.mjs`
- `lib/index.mjs.bak-20261129-schema-fix` → `lib/index.mjs`
- `lib/channel.mjs.bak-20261129-probe` → `lib/channel.mjs`
- `config.json.bak-20261129-dirfix` → `config.json`
- 回滚后必须再重启一次 DSH 才生效（工具定义在 `apply()` 里注册）

---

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
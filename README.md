# dsh-plugins

适用于 **DSH（DeepSeek Harness）** 的自研插件集合。设计上不引入任何第三方运行时依赖，聚焦两件事：把本地工作流接到网页版模型上，以及把截图这件事做成输入框里的一颗按钮。

**运行环境**：Windows 10/11 · Node.js ≥ 22 · Chrome < 136（已验证 `120.0.6099.225`）· 宿主 DSH

---

## 插件概览

| 插件 | 版本 | 定位 | 关键技术 |
| :--- | :---: | :--- | :--- |
| **`dsh-hakimi-bridge`** | `v1.4.0` | 网页版 AI 外接大脑桥接器 | Chrome DevTools Protocol (CDP) + 拟人化截图投递 |
| **`dsh-screenshot-tool`** | `v1.0.0` | 对话栏 QQ 式截图 + 画笔标注 | Host 侧截屏 + 同源路由回传 + 页面内 overlay 框选 |

---

## 一、dsh-hakimi-bridge（v1.4.0）

**把已经登录的网页版 Gemini 会话，封装成本地工作流可以直接调用的「外接大脑」。**

> `v1.4.0` 统一全库命名（对外只出现 Gemini）、把分隔行解析改成名字无关，并固定「每版双包」发布流程；`v1.3.0` 把后台监听改成只读尾部 6 条 + 自适应频率（10s 空闲 / 3s 对话），修掉长对话下的网页卡顿；`v1.1.1` 修的是「能连上但工具报错」。详见 `dsh-hakimi-bridge/CHANGELOG.md`。

### 为什么需要它

Gemini Pro 在网页端能力完整，对外却只有两条路：付费 API，或者没有。而 Google 桌面端编程客户端 **Antigravity 并不是所有 Gemini Pro 用户都能用**——账号资格、地区、订阅档位任意一项不符就进不去。于是出现一个很别扭的局面：订阅买了、模型在网页里能用，但**你的本地工作流没有任何合法入口能让它参与进来**。

这个插件补的就是这个缺口：不增加任何 API 成本，直接打通 DSH 与浏览器网页会话之间的双向通信，把网页端那块模型变成可被程序调用的「外接大脑」。

### 双通道：按场景分工

早期的纯「剪贴板 + 模拟按键」方案，会因焦点丢失、锁屏、或误粘贴进地址栏而失效——一次回车就能把正在进行的会话导航成一次搜索。`v1.1.0` 因此把能力拆成两条通道：

| 维度 | CDP 直连（主力：文本收发） | 拟人通道（视觉：截图投递） |
| :--- | :--- | :--- |
| **精度** | 精确定位编辑器 DOM，不会粘错位置 | 激活窗口、聚焦输入框后顺序粘贴 |
| **稳定性** | 不依赖窗口焦点，后台/锁屏可用 | 依赖前台窗口（纯文本场景下作为兜底） |
| **场景** | 文本指令下发 + 回答抓取 | 多图截取 + 对话框直观投递 |

#### 1. CDP 文本收发（`--remote-debugging-port=9222`）

- **定位与输入**：匹配 `div.ql-editor`（Quill 编辑器），用 `execCommand('insertText')` 注入文本；`textarea` 走原生 value setter 兜底。
- **发送与校验**：轮询 `8 × 250ms` 等 `aria-label="发送"` 按钮从禁用变可点后触发 `click()`（CDP `Enter` 兜底），`600ms` 后校验输入框已清空，确认真的发出去了。
- **完结判定**：追踪最后一个 `message-content` 节点，满足「连续 3 拍内容无变化 + 停止按钮消失 + 无思考状态提示」才提取回复，避免把流式输出截断。

#### 2. 拟人化截图投递（`shots=N`）

刻意复刻日常聊天软件「截图 → 粘贴 → 发送」的手感，不必折腾图像上传接口：

- 单次连抓最多 8 张，`shot_target` 可指定全屏或特定窗口
- 依次 `Ctrl+V` 贴入对话框，附带文本一起发送
- 发送后自动截图自检；若回车被图片上传吞掉，会自动补点发送

设计意图很直接：**发一张图不该要求使用者先学一套 API 参数。**

#### 3. 工程化辅助

- **施工单解析**：自动提取回答中的 `===TO_DSH=== … ===END_DSH===` 结构化指令块
- **会话头部控件**：「监听」启停后台监听；「Gemini」一键唤醒前台或带调试端口重启浏览器（双状态 pill，蓝=就绪，灰=未开）

### 使用边界

- **浏览器版本**：需 Chrome < 136（136 起禁止默认用户配置目录开启远程调试端口）；启动必须携带 `--remote-allow-origins=*`，包内附一键启动脚本。
- **网络安全**：`9222` 是明文无鉴权的本地调试端口，严禁映射或暴露至公网。
- **UI 适配**：DOM 选择器针对当前 Gemini Web UI 编写，网页改版后需同步更新 `lib/gemini-cdp.mjs`。
- **平台**：目前只在 Windows 上验证过（窗口操作、PowerShell 辅助脚本、路径写法）。

---

## 二、dsh-screenshot-tool（v1.0.0）

**输入栏正中的一颗 QQ 式截图按钮：冻结屏幕、拖框选区、画笔做记号，完成后直接粘进对话。**

### 它要解决的手感问题

QQ / 微信那种截图体验，用惯了就会上瘾：一个快捷键，画面冻住，拖一个框，随手画两笔，回车就发出去了。浏览器里的对话工具通常没有这个——要么得先开系统截图工具再回来粘贴，要么干脆不支持贴图。

这颗按钮就是把那个手感搬进 DSH 的对话输入框：

```
点按钮（或快捷键） → 冻结整屏 / 冻结单个窗口 → 拖框选区
                  → 画笔标注（高亮、涂改、圈重点）→ 复制进剪贴板
                  → 直接 Ctrl+V 粘到对话里发送
```

### 为什么截图放在 Host 侧做

网页本身**拿不到 Windows 桌面**——打包后的桌面应用会拒绝给页面 display capture 权限。所以这个插件把架构切成两半：

| 位置 | 负责什么 |
| :--- | :--- |
| **Host 侧**（`index.js`） | 真正去抓屏。内嵌一段 PowerShell 截屏脚本，通过同源路由 `/dsh-screenshot/capture` 把静态图交回页面 |
| **页面侧**（`client.js`） | 拿到图之后的一切：冻结遮罩、拖框选区、画笔标注、导出剪贴板 |

窗口隐藏做得很克制——抓屏期间把宿主窗口收起来，放回去的动作写在截屏脚本自己的 `finally` 里，先验证一次，再由一个独立的 restore pass 再验证一次。原因写在代码注释里：**一个卡在隐藏状态的窗口，比一次慢截图糟糕得多。**

### 技术要点

- 同源路由 `/dsh-screenshot/capture`，`execFile` 调内嵌 PowerShell 脚本，输出落到临时目录（`mkdtemp`），读完即清理
- 页面侧是原生 overlay，不引入任何绘图库（画笔、选区、遮罩都是自己画的）
- 中英双语：`locale/zh.json`（「对话栏截图」）+ `locale/en.json`
- `icon.svg` 自带；`dsh.client.immediately: true`，进会话就挂载，不需要手动初始化
- 包名 `@local/dsh-screenshot-tool`，零第三方运行时依赖

### 使用边界

- 只在 **Windows** 上验证过（依赖 PowerShell 截屏脚本与窗口隐藏逻辑）
- 抓的是**桌面画面**，不是网页 DOM——所以它抓不到浏览器里被遮住或被系统裁掉的内容
- 宿主窗口隐藏/恢复期间有明显的一瞬，属于设计内行为（换来的是截图里不出现自己的界面）

---

## 三、共性设计原则

- **标准化目录结构**：统一遵循 `package.json` + `cordis.patch.yml` + `client.js` + `lib/` 的插件规范
- **非侵入式 UI 扩展**：通过 `conversation.session.header.actions` 与输入栏插槽挂载控件，不改宿主布局
- **极致轻量**：零第三方 npm 运行时依赖，只用 Node.js 内置能力与宿主接口
- **中文优先**：文档、界面文案、错误提示都以中文写，英文只做 locale 补充

---

## 四、目录结构与安装

```
dsh-plugins-release\
├─ .gitignore
├─ README.md
├─ dsh-hakimi-bridge\
│   ├─ bin\   cdp.mjs · hakimi.mjs · start-gemini-cdp.ps1 · win-helper.ps1
│   │        listen-daemon.mjs · hakimi-watchdog.ps1
│   ├─ lib\   gemini-cdp.mjs · cdp-bridge.mjs · ask.mjs · media.mjs · channel.mjs
│   │        config.mjs · index.mjs · listen.mjs · protocol.mjs · selftest.mjs · verify.mjs · win.mjs
│   ├─ test\  channel / client / protocol / registration
│   ├─ client.js · config.json · cordis.patch.yml · package.json
│   └─ README.md · INSTALL.md · CHANGELOG.md · LICENSE · .gitignore
└─ dsh-screenshot-tool\
    ├─ index.js       Host 侧：截屏路由 + 内嵌 PowerShell
    ├─ client.js      页面侧：overlay / 框选 / 画笔
    ├─ cordis.patch.yml · package.json
    ├─ icon.svg
    └─ locale\ zh.json · en.json
```

### 放置路径

两个插件都装到 DSH 的插件目录下，各自独立：

```
C:\Users\<user>\.dsh\plugins\dsh-hakimi-bridge\
C:\Users\<user>\.dsh\plugins\dsh-screenshot-tool\
```

### 注册（三处，缺一不加载）

1. profile 的 `dependencies` —— 指向插件目录的 `link:` 条目
2. `dsh.profile.bundles` —— 列上插件名
3. cordis entry —— 引用 `cordis.patch.yml`

改完**重启 DSH**。装载树里能看到该条目才算成功。

`dsh-hakimi-bridge` 装完后还需要让浏览器带上调试端口（一次性）：

```powershell
powershell -ExecutionPolicy Bypass -File bin\start-gemini-cdp.ps1
# 成功输出：OK · CDP 就绪 (9222) · Chrome/120.0.6099.225
```

之后日常点会话头部的「Gemini」按钮即可。

自检：

```powershell
node bin\hakimi.mjs status
node bin\hakimi.mjs selftest
node bin\cdp.mjs ask "测试一下" 90
```

---

## 五、发布说明

本仓库内容在发布前已做脱敏处理：

| 项 | 处理 |
|---|---|
| 个人用户名 / 家目录 | 统一为 `C:\Users\<user>\` |
| 私有桥接目录 | 统一为 `D:\gemini-bridge\` |
| 网页会话地址 | 占位 `https://gemini.google.com/app`，由使用者自行填入 |
| 私人昵称 | 已从文案与日志格式移除 |
| 运行账本 `state\`、截图证据 `samples\`、`*.bak*` | 不收录（`.gitignore` 已挡） |
| 硬编码 chrome / python / node 路径 | 改为运行时探测 |

发布前扫描结果：**token / API Key / 密码 / 私钥 0 命中**。

---

## 六、维护须知

### 6.1 仓库页要填的两处（决定能不能被搜到）

**About 描述**（仓库右上角 ⚙ → Description）：

```
DSH 自研插件：网页版 AI 外接大脑桥接（CDP）+ 对话栏 QQ 式截图标注
```

**Topics**（同一处往下滚，一个词一个坑）：

```
dsh  deepseek-harness  gemini  chrome-devtools-protocol  cdp
screenshot  qq-style  annotation  clipboard  prompt-engineering
```

一个仓库 = 一个搜索结果。Topics 两个插件都照顾，搜 `gemini` / `cdp` 找到桥接，搜 `screenshot` / `qq-style` 找到截图工具，落在同一个页面里。

### 6.2 母版在这里，别改错地方

同一份代码在几个位置共存，**母版是插件运行位置**，本仓库只是发布副本：

| 角色 | 路径 |
|---|---|
| **桥接母版**（DSH 真正加载的） | `C:\Users\<user>\.dsh\plugins\dsh-hakimi-bridge\` |
| **截图插件**（装了就以此为准） | `C:\Users\<user>\.dsh\plugins\dsh-screenshot-tool\` |
| 发布副本（本仓库） | `C:\Users\<user>\Desktop\dsh-plugins-release\` |

> 截图插件没装进 `.dsh\plugins\` 时（目录不存在 = 宿主没装载它），本仓库里的那份就是唯一在用的源；同步方向改成「本仓库 → 需要的地方」，不再反向覆盖。

**规则：改母版 → 同步到发布目录 → commit → push。** 顺序反了就会分叉。

### 6.3 三条常跑的命令

**① 改完 bug / 加功能，推送出去**

```powershell
cd C:\Users\<user>\Desktop\dsh-plugins-release
git add -A
git commit -m "fix: 截图选区在双屏下偏了"
git push
```

**② 只改 README / 注释 / 错别字**

```powershell
git add README.md
git commit -m "docs: 补充维护须知"
git push
```

**③ 母版改完，同步到发布目录再推送**

```powershell
robocopy "C:\Users\<user>\.dsh\plugins\dsh-hakimi-bridge" `
         "C:\Users\<user>\Desktop\dsh-plugins-release\dsh-hakimi-bridge" `
         /MIR /XD state samples .git

robocopy "C:\Users\<user>\.dsh\plugins\dsh-screenshot-tool" `
         "C:\Users\<user>\Desktop\dsh-plugins-release\dsh-screenshot-tool" `
         /MIR /XD state samples .git
# ↑ 截图插件没装进 .dsh\plugins\ 时这条会报「找不到源目录」，跳过即可

git add -A
git commit -m "chore: 同步母版到发布目录"
git push
```

`/MIR` 会删掉目标里多出来的文件，所以 `/XD`（排除目录）必须带上——不然会把运行账本和截图证据一起镜像进来。

**推之前自检一次，防止私人串漏进来：**

```powershell
Select-String -Path (Get-ChildItem -Recurse -File -Exclude .git | Where-Object { $_.Extension -in '.mjs','.js','.json','.md','.ps1','.yml' }).FullName `
  -Pattern 'Adm[i]inistrator|tok[e]n=|api[_-]?key|BEGIN [A-Z ]*PRIV[A]TE KEY'
```

（模式里故意用 `[i]` / `[e]` 拆字，这样这条命令本身不会被自己扫到，但仍能抓到真实泄露。完整私密词表在本地发布脚本里，不随仓库发布。）

有输出就别 push。

**④ 推之前跑一遍单测（22 个用例，2.6 秒）**

```powershell
cd C:\Users\<user>\Desktop\dsh-plugins-release\dsh-hakimi-bridge
npm test          # = node --test test/*.test.mjs
```

> 别写成 `node --test test/`——Node 24 会把目录参数当文件解析，直接报一个无效测试。用 `npm test` 或 `node --test` 自动发现都对。
> 用例只碰纯函数与临时目录，不会往真实桥接通道里写东西。

### 6.4 打版本号（可选，但好看）

```powershell
git tag bridge-v1.4.0
git tag screenshot-tool-v1.0.0
git push --tags
```

Tag 名带上插件前缀，因为一个仓库里装着两个独立插件，`v1.1.0` 这种裸版本号会撞。发 Release 时标题也写清是哪一个。

### 6.5 网页上直接改（不想开终端时）

仓库里点开文件 → 右上角铅笔 → 改 → `Commit changes`。
改一个错字、补一句说明够用；改动跨文件、要跑测试的时候就别用这条路了。

---

## License

`dsh-hakimi-bridge` 与 `dsh-screenshot-tool` 均采用 MIT 协议，各自保留 `LICENSE`。
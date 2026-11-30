# 安装 / 启用 / 用法 · dsh-hakimi-bridge v1.4.0

> DSH ⇄ 桌面 Gemini Pro 本地桥接。零 API 成本。
> 三条发送通道：**CDP 直连（推荐）** → 模拟人工（发图/截图）→ outbox + bridge.py（fallback）。

---

## 一、装到 DSH

插件目录固定位（DSH 只认这里）：

```
C:\Users\<user>\.dsh\plugins\dsh-hakimi-bridge\
```

把包内所有文件覆盖进去即可（`state\` 保留原样别删，那是运行账本）。

### 三处注册（缺一不加载）

1. **profile 的 dependencies** —— 指向本目录的 `link:` 条目
   ```
   C:\Users\<user>\.dsh\profiles\<profile>\dependencies\
   里要有 dsh-hakimi-bridge -> link:C:\Users\<user>\.dsh\plugins\dsh-hakimi-bridge
   ```
2. **dsh.profile.bundles** —— 列上 `dsh-hakimi-bridge`
3. **cordis entry** —— 引用 `dsh-hakimi-bridge`（见包内 `cordis.patch.yml`）

改完 **重启 DSH**。装载树里能看到该条目才算成功。

### 自检

```powershell
cd C:\Users\<user>\.dsh\plugins\dsh-hakimi-bridge
node bin\hakimi.mjs status        # 通道 / bridge / CDP 状态
node bin\hakimi.mjs selftest      # 内置 16 项
```

---

## 二、让 CDP 通道活起来（强烈建议）

Chrome 默认不允许外部程序读页面。没有调试口，就只能退到「剪贴板 + 模拟按键」，
而那条路会把消息粘进地址栏（实测把标签页导航成了必应搜索）。

**一次性**：

```powershell
C:\Users\<user>\.dsh\plugins\dsh-hakimi-bridge\bin\start-gemini-cdp.ps1
```

- 9222 已活着 → 只开一个 Gemini 标签，不动浏览器、不掉登录
- 9222 不通 → 关掉 Chrome（必须完全退出）→ 带 `--remote-debugging-port=9222 --remote-allow-origins=*` 重启 → 开回 Gemini
- 看到 `OK · CDP 就绪 (9222) · Chrome/120.0.6099.225` 就成了

**以后每天**：DSH 起来后点会话头部那个「Gemini」按钮（蓝的=已就绪，灰的会自动带端口重启），
没登录就在窗口里登一次，登录态常驻。

前置条件：**Chrome < 136**（136+ 禁止默认 profile 开调试口）。

---

## 三、三个按钮 / 三条命令

| 界面元素 | 作用 |
|---|---|
| **🌐 Gemini**（蓝） | CDP 已就绪，点一下把 Gemini 网页切到前台 |
| **🌑 Gemini**（灰） | CDP 没开，点一下 → Chrome 带调试口重启并打开 Gemini（约 8 秒） |
| **🎧 监听中 / 🔇 监听** | 后台每 3 秒扫剪贴板里的 `===TO_DSH===` 落进 `dsh_inbox.txt`。**走 CDP 时不需要它**，只在你自己去网页里跟 Gemini 聊天时才有用 |

```powershell
# 命令行直接收发（最省事）
node bin\cdp.mjs ask "要说的" 90      # 发 + 等回答
node bin\cdp.mjs read                 # 只读最后一条回答
node bin\cdp.mjs tabs                 # 列出标签
node bin\cdp.mjs eval "document.title"  # 临时跑 JS
```

---

## 四、任务往哪输入

1. **DSH 聊天框（推荐）** —— 跟 DSH 里的 agent 说「问 Gemini：xxx」，它调 `ask_hakimi` 走 CDP 发过去，
   回答原样带回来。不用点「监听」。
2. **直接在 Gemini 网页里打字** —— 自己跟Gemini聊。想让回信进 `dsh_inbox.txt` 才需要开「监听」。
3. **命令 `/hakimi "内容"`** —— 等价于让 agent 发一条。

---

## 五、发图 / 截图（模拟人工通道）

这条路径**不走 CDP**，而是老老实实模拟人：抓屏 → 激活窗口 → 点输入框（`input_point_x/y`）
→ 逐张 `Ctrl+V` → 贴文字 → 回车 → 截图自检。所以它需要窗口在前台。

```
ask_hakimi(images=["C:\path\a.png"], message="看图", sendTo=...)
ask_hakimi(shots=2, shot_target="Gemini", message="看这两张")
```

一次最多 8 张。证据截图落在 `state\media\<时间戳>\after-send.png`，
`samples\shots\` 里放了两张样例。回车被上传吞掉时它会再点一次输入框补发。

---

## 六、故障对照

| 现象 | 原因 | 处理 |
|---|---|---|
| 返回里没有 `transport: "cdp"`，写的是 outbox | Chrome 没带 9222 | 点「Gemini」按钮或跑 `start-gemini-cdp.ps1` |
| 消息进了地址栏 / 标签跳成必应搜索 | 还在走 bridge.py 老路 | 同上；并**重启 DSH** 让新分支生效 |
| `写入输入框失败` / `no input` | 页面没加载完 / 登录掉了 / 停在别的标签 | `cdp.mjs tabs` 看 URL |
| 回答被截断 | 稳定窗口被改短了 | 保持「连续 3 拍」阈值 |
| WS 握手 403 | 少了 `--remote-allow-origins=*` | 加参数重启 |
| 按钮不出现 | client bundle 没重新装载 | 重启 DSH |

---

## 七、卸载 / 回滚

```powershell
# 回滚到 v1.0.0 的发送逻辑
copy lib\ask.mjs.bak-20261129-cdp lib\ask.mjs
# 再删掉 CDP 两个模块
del lib\cdp-bridge.mjs lib\gemini-cdp.mjs
```

卸载：从 `dsh.profile.bundles`、cordis entry、dependencies link 三处去掉，重启 DSH。

---

## 八、红线（本插件从未触碰）

- `engine\src\bridge.js`（DSH 引擎 760KB 一体文件）
- `engine\roles\<persona>.md`（人格卡）
- `归档\记忆回收站\`
- 任何 token / 口令 / 私钥都不写进日志、文档、界面
- 9222 是**明文无认证**的本机端口，不要对外放行
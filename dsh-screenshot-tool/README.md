# dsh-screenshot-tool

DSH 的**对话栏截图工具**——输入框正中的一颗 QQ 式按钮：冻结屏幕、拖框选区、画笔做记号，完成后直接粘进对话。

```
点按钮 → 冻结整屏 / 冻结单个窗口 → 拖框选区
       → 画笔标注（高亮、圈重点、涂改）→ 复制进剪贴板
       → Ctrl+V 粘到对话里发送
```

## 为什么截图放在 Host 侧做

网页本身**拿不到 Windows 桌面**——打包后的桌面应用会拒绝给页面 display capture 权限。所以这个插件的架构是切开的：

| 位置 | 负责什么 |
| :--- | :--- |
| **Host 侧**（`index.js`） | 真正去抓屏。内嵌一段 PowerShell 截屏脚本，通过同源路由 `/dsh-screenshot/capture` 把静态图交回页面 |
| **页面侧**（`client.js`） | 拿到图之后的一切：冻结遮罩、拖框选区、画笔标注、导出剪贴板 |

窗口隐藏做得很克制：抓屏期间把宿主窗口收起来，放回去的动作写在截屏脚本自己的 `finally` 里，先验证一次，再由一个独立的 restore pass 再验证一次。
原因写在代码注释里——**一个卡在隐藏状态的窗口，比一次慢截图糟糕得多**。

## 技术要点

- 同源路由 `/dsh-screenshot/capture`；`execFile` 调内嵌 PowerShell 脚本；输出落临时目录（`mkdtemp`），读完即清理
- 页面侧是原生 overlay，不引入任何绘图库——画笔、选区、遮罩都是自己画的
- 中英双语：`locale/zh.json`（「对话栏截图」）+ `locale/en.json`
- `icon.svg` 自带；`dsh.client.immediately: true`，进会话就挂载，不需要手动初始化
- **零第三方运行时依赖**

## 安装

```
C:\Users\<user>\.dsh\plugins\dsh-screenshot-tool\
```

三处注册（缺一不加载）：

1. profile 的 `dependencies` —— `link:` 指向本目录
2. `dsh.profile.bundles` —— 列上 `@local/dsh-screenshot-tool`
3. cordis entry —— 引用本包的 `cordis.patch.yml`

改完**重启 DSH**。

## 使用边界

- 只在 **Windows** 上验证过（依赖 PowerShell 截屏脚本与窗口隐藏逻辑）
- 抓的是**桌面画面**，不是网页 DOM——所以抓不到浏览器里被遮住或被系统裁掉的内容
- 宿主窗口隐藏/恢复期间有明显的一瞬，属于设计内行为（换来的是截图里不出现自己的界面）

## License

MIT
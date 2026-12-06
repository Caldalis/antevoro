<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/cover-dark.svg">
  <img src="assets/cover-light.svg" alt="antevoro">
</picture>

<div align="center">
  <p>
    <a href="./README.md">English</a> |
    <a href="./README_zh.md">简体中文</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/platform-macOS-000000?logo=apple&logoColor=white" alt="macOS">
    <img src="https://img.shields.io/badge/node-24%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js">
    <img src="https://img.shields.io/badge/brain-Codex%20CLI-10A37F" alt="Codex CLI">
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="License"></a>
  </p>
</div>

# Antevoro

常驻在 Mac 上的主动助手。它盯着你的项目和这台机器，把能做的事提前准备好，放进收件箱等你点头；你同意了才动手，动了手还能撤销。

你不用给它写提示词，也不用盯着它。平时它在后台，有需要你拿主意的事才来找你。

## 它做什么

- **提前准备**：仓库有变化、到了约好的时间、或者你说了一句话，它会醒来想一次，派出“手”在隔离的副本里改代码、跑测试、查资料；只需要写脚本的活在系统临时目录里干，生成的文件经你点头才送进目标目录。你的工作目录不会被碰。
- **落地要点头**：准备好的改动、发现和问题都放进收件箱。合并、推送、发消息这些影响真实世界的事要你同意；撤不回的动作要单独确认，并先经过另一个模型的复核。
- **拿不准就先问**：几种做法都说得通时，它不替你猜，给 2 到 4 个带代价说明的方案，有推荐会标出来；你的选择连同备注会回到它下次醒来的内容里。
- **看得见你的机器**：前台应用和浏览器页面每 5 秒采一次，落成应用/站点信号和时间线；巡航醒来会读一段你正在看的页面，需要时也能列出运行中的应用、窗口和全部浏览器标签，读你打开了的那几类窗口里的文字。密码管理器这类排除名单里的应用永远不读，读屏类别默认都关着。
- **感知可以插件化**：飞书（日程、会议、@）和 Gmail（读信、存草稿、发信）就是现成的插件；自己的聊天或信号来源照同样的方式放进 `~/.antevoro/plugins/<名字>/`，每个插件在设置里有单独的页签。
- **有来源的记忆**：关于你和项目的事实、管用的做法，每条都带着出处，随时能查。整理时拿原始记录核对旧笔记，容易漂移的事实单独重核。
- **会上网，也会读你的文档**：想事情和干活时都能搜索、读网页，结论附来源；工作区里的表格、文稿、幻灯片、PDF 能读，并指出其中的问题。
- **会巡航**：你不在电脑前时它按期看一眼、放手备东西；你停手一阵、有人单独 @ 你、日程快开始，它也会醒，不抢键鼠和焦点。发现等你到自然空档，再合成一条汇总说一次。
- **边界由你定**：醒多频繁、花多少预算、能碰哪些目录和应用、最多被信任到哪一步；权限模式三档（自动 / 全部放开 / 落地不问），还有一个紧急停止。

## 安装

从 [Releases](https://github.com/Caldalis/antevoro/releases/latest) 下载 `Antevoro-0.0.1-arm64.dmg`，打开后把 Antevoro 拖进「应用程序」。第一次打开时右键点它、选「打开」——公证之前是 ad-hoc 签名。应用自带运行环境、Codex CLI 和预编译好的感知助手，不需要再装别的。

从源码运行需要 macOS、Node.js 24+、pnpm 和 [Codex CLI](https://github.com/openai/codex)：

```bash
pnpm install
```

想在任何目录都能用 `antevoro` 命令，把 `bin/antevoro` 链接进你的 PATH。

## 开始使用

打开 Antevoro，按界面上的三步走：填模型密钥（只存在这台电脑上）、选工作区（它只看、只动这些目录）、安装常驻服务。然后给它立一个目标——或者直接对它说一句话。

## 桌面端与命令行

桌面端有六个页面——收件箱、总览、目标、活动、记忆、指标——外加设置；任何页面都能用 `⌘K` 对它说一句，`⌘1–6` 切页面。所有事情命令行也都能做：

```bash
antevoro tell "看看依赖有没有过期的"   # 对它说一句，等它想完告诉你结果
antevoro inbox                        # 看它准备好的东西
antevoro react "1Y 2N"                # 第 1 条同意，第 2 条不要
antevoro status                       # 它现在的状态
```

不带参数运行 `antevoro` 可以看到全部命令。

## 数据与安全

- 所有数据都在本机的 `~/.antevoro/`：数据库、记忆、配置、日志。
- 模型密钥只有你能读，它派出去干活的进程拿不到。
- 干活的进程跑在沙箱里：读不到 SSH 密钥和凭据，只能改自己的副本或系统临时目录。「用户任务不设限」是你主动要求的任务里的例外。
- 读屏和读文档只在你打开的类别和工作区之内；排除名单里的应用永远不读，读到的文字先洗掉像密钥的东西。
- 联网的搜索词和网址都记账，可以整个关掉，也可以按域名拉黑。

## License

[MIT](./LICENSE)

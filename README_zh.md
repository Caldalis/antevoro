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
    <a href="https://github.com/Caldalis/antevoro/releases/latest"><img src="https://img.shields.io/github/v/release/Caldalis/antevoro?style=flat&logo=github&label=release&color=2563EB" alt="Release"></a>
    <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-000000?logo=apple&logoColor=white" alt="macOS Apple Silicon">
    <a href="https://github.com/Caldalis/antevoro/stargazers"><img src="https://img.shields.io/github/stars/Caldalis/antevoro?style=flat&logo=github&color=D97706" alt="Stars"></a>
    <a href="https://github.com/Caldalis/antevoro/issues"><img src="https://img.shields.io/github/issues/Caldalis/antevoro?style=flat&logo=github&color=6366F1" alt="Issues"></a>
    <a href="https://github.com/Caldalis/antevoro/pulls"><img src="https://img.shields.io/badge/PRs-welcome-0D9488" alt="PRs Welcome"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-16A34A" alt="License"></a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/node-24%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js 24+">
    <img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript">
    <img src="https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white" alt="Electron">
    <img src="https://img.shields.io/badge/SQLite-local--first-003B57?logo=sqlite&logoColor=white" alt="SQLite">
    <a href="https://github.com/openai/codex"><img src="https://img.shields.io/badge/brain-Codex%20CLI-10A37F" alt="Codex CLI"></a>
    <img src="https://img.shields.io/badge/i18n-EN%20%C2%B7%20%E4%B8%AD%E6%96%87-64748B" alt="EN / 中文">
  </p>
</div>

# Antevoro

面向 macOS 的常驻主动式助手。它持续关注你的项目与本机上下文，在后台预先准备可执行的工作并汇入收件箱——未经批准不会生效，已生效的变更亦可撤销。

无需反复编写提示词，也不必时刻值守。它在后台静默运行，仅在出现值得你决策的事项时浮现。

## 核心能力

- **后台预先准备**：由仓库变更、定时计划或你的直接指令触发唤醒，调度沙箱化的工作进程在隔离副本中修改代码、运行测试或检索资料；纯脚本类任务在系统临时目录中执行，产出文件仅在获批后移入目标位置，始终不触碰你的工作目录。
- **审批与对抗复核**：准备好的变更、发现与待决问题统一汇入收件箱。合并、推送、发送消息等产生外部副作用的操作均需经你批准；不可逆操作须经过独立对抗模型复核，并由你单独确认。
- **结构化方案决策**：当存在多种可行路径时，它不会擅自臆断，而是给出 2 至 4 个附带权衡说明的备选方案并标注推荐项；你的选择与备注将作为上下文延续至下一次唤醒。
- **本机上下文感知**：定期采样前台应用与浏览器页面，生成应用/站点信号与活动时间线。主动唤醒时可读取当前浏览页面的上下文；按需可列举运行中的应用、窗口与全部浏览器标签页，并仅在你启用的窗口类别中读取屏幕文本。密码管理器等排除名单应用始终不可读取，屏幕文本读取类别默认全部关闭。
- **插件化感知扩展**：内置飞书 / Lark（日程、会议、@ 提及）与 Gmail（收件、草稿、发送）插件；自定义消息或信号源可按相同规范接入 `~/.antevoro/plugins/<name>/`，并在设置中拥有独立配置页签。
- **可溯源的记忆**：关于你与项目的事实及有效经验均附带原始依据，随时可查阅与核对。定期整理时会将旧记录与原始记录逐一比对，并对易漂移的事实执行重新核验。
- **联网检索与文档审阅**：规划与执行阶段均支持带来源引用的网页搜索与抓取，以补足模型知识的时效性；同时支持解析工作区内的表格、文档、演示文稿与 PDF，并指出其中的问题。
- **低打扰自主巡航**：在你离开电脑时定期巡检并推进准备工作；在操作空闲、收到直接 @ 提及或会议临近时按需唤醒，全程不抢占键鼠与窗口焦点。所有未读发现会在自然工作间隙合并为一条摘要呈现。
- **可配置的安全边界**：支持按需配置唤醒节奏、每日预算、工作区目录、执行范围与权限上限；内置三档权限模式（自动 / 全部放开 / 落地不问），并随时可通过紧急停止中断一切活动。
- **中英双语**：桌面端、命令行、菜单栏、通知与助手章程默认使用英文，可在设置中随时切换为简体中文并立即生效。
- **原生 macOS 菜单栏、Dock 红点与原生通知**：内置顶部状态栏图标，无需额外插件即可实时查看未读数、快速审批或紧急停止；后台提醒优先以归属 Antevoro 的原生通知卡片送达（不抢焦点，点击才跳至对应条目），并与 Dock 未读红点实时同步；通过 `⌘Q`、菜单栏或设置页可自由选择「仅退出界面」或「彻底退出并停止后台服务」。
- **点头才下载的应用更新**：后台只静默检查 GitHub Releases 新版本并提示，不会自动下载；经你同意后才下载安装包、校验 SHA-256 并打开 DMG，升级重开后若后台常驻服务仍为旧版会提示一键重启。

## 安装

前往 [Releases](https://github.com/Caldalis/antevoro/releases/latest) 下载 `Antevoro-0.0.10-arm64.dmg`，打开镜像并将 Antevoro 拖入「应用程序」。安装包采用持久化代码签名证书（确保升级时保留 macOS 辅助功能与自动化权限）；在完成 Apple 公证前，首次启动请在「系统设置 → 隐私与安全性」中放行。安装包已内置运行时环境、Codex CLI 与预编译的感知助手，无需安装其他依赖。

如需从源码运行，请准备 macOS、Node.js 24+、pnpm 与 [Codex CLI](https://github.com/openai/codex)：

```bash
pnpm install
```

如需在任意目录调用 `antevoro` 命令，可将 `bin/antevoro` 软链接至 `PATH` 目录中。

## 快速开始

启动 Antevoro 并按引导完成三步初始化配置：填入模型 API 密钥（仅存储于本机）、选择工作区目录（观察与操作均严格限定在此范围内），以及安装后台常驻服务。随后即可设定一个目标，或直接向它下达指令。

## 桌面端与命令行

桌面端提供六个核心视图——收件箱、总览、目标、活动、记忆与指标——以及设置页；任意界面均可按 `⌘K` 发起指令，按 `⌘1–6` 快速切换视图。所有能力均可通过命令行完成脚本化调用：

```bash
antevoro tell "检查是否存在过期依赖"   # 下达指令并等待处理结果
antevoro inbox                       # 查看待审批的准备项
antevoro react "1Y 2N"               # 批准第 1 项，拒绝第 2 项
antevoro status                      # 查看当前运行状态
```

直接运行 `antevoro` 可查看完整命令列表。

## 数据与安全

- **本地优先存储**：数据库、记忆、配置与日志等全部状态均保存在本机 `~/.antevoro/` 目录下。
- **密钥隔离**：模型 API 密钥仅对当前用户可读，不会透传给后台派发的工作进程。
- **沙箱化执行**：后台工作进程运行于受限沙箱中，无法访问 SSH 密钥与本地凭据，写入范围严格限定在隔离副本或系统临时目录内；「用户任务不设限」是仅针对你主动发起任务的显式例外。
- **最小化采集与脱敏**：屏幕文本与文档读取严格限定在已启用的窗口类别与工作区范围内；排除名单中的应用始终不会读取，所有提取文本均会先行脱敏以过滤疑似密钥。
- **可审计的联网访问**：所有网页搜索与抓取均留存记录，支持全局关闭或配置域名黑名单。

## License

[MIT](./LICENSE)

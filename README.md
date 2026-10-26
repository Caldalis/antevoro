# antevoro

常驻 Mac 的主动 agent：时钟、心智、手。第 0 步实验阶段。

## 安装

```bash
pnpm install
```

## 本地冷启动测试（阶段 1）

```bash
# 启动 daemon（前台运行）
node --experimental-strip-types src/cli/index.ts daemon start

# 或使用包装器
./bin/antevoro daemon start

# 告诉 daemon 一句话（显著度 3，下一拍唤醒 chief）
./bin/antevoro tell "看看依赖有没有过期"
```

首次启动会自动初始化 `~/.antevoro/` 目录结构：

```
~/.antevoro/
  config.toml       # 模型配置、工作区、守卫参数
  store.sqlite      # 状态数据库（7 张表）
  codex/            # CODEX_HOME，隔离的 codex 环境
  memory/
    charter.md      # chief 章程
    world.md        # 世界模型
    known.md        # 已知模型（Y/N/E 评分）
  state/            # 每次唤醒前渲染的快照
  worktrees/        # 手的工作目录
  drafts/           # 非代码目标的草稿
  rounds/           # 收件箱轮次
  wakes/            # 唤醒审计日志
  spool/            # 外部进程投递的信号，daemon 每拍收走
```

## 当前状态

**阶段 1 已完成**：daemon 本地冷启动，首次唤醒成功。详见 `milestones/stage-1-complete.md`。
- ✅ 开放式架构：chief 只描述意图（sleep / work / ask），hand 在 worktree 里自主规划，daemon 评估风险
- ✅ 改动一律留在 worktree 分支，等用户点头才落地
- ✅ CLI 入口：`daemon start`、`tell` 命令
- ✅ 初始化：自动创建配置和 memory 模板

**已验证（2026-10-26 冷启动）：**

1. 零显著度 clock tick：chief 选择 sleep，不派手
2. `tell` 一句真实指令：chief 派手进 worktree，手自己核对依赖、跑类型检查和测试，没有可升级项就不改动，结果作为 finding 进收件箱，worktree 自动清理

**已知缺口：**

- 手的沙箱默认没有网络，`pnpm outdated` 访问不了 registry
- 新建的 worktree 没有 `node_modules`，手只能借用主工作区的依赖
- 收件箱还没有 `react`：用户点 Y 时合并 worktree 分支、点 N 时删除，这一步还没接上

**下一步：**

A. **`react` 与落地**：Y 合并分支，N 删除分支并记一笔战绩
B. **手的环境**：按意图放开网络，worktree 里自动装依赖
C. **补充信号源**：fs watcher、git hooks，让 daemon 不只靠 clock tick 和 `tell` 醒

## 开发

```bash
# 类型检查
pnpm typecheck

# 运行测试
pnpm test

# 第 0 步实验（chief 合规性）
pnpm step0:dataset  # 生成实验数据
pnpm step0:run      # 运行实验
pnpm step0:scores   # 打分
```

## 架构要点

详见 `/Users/a1/work/mad/architecture-v3.md` 和 `/Users/a1/work/mad/product-design.md`：

- **单写者原则**：只有 daemon 写库和记忆文件
- **时钟不思考**：trigger 求值、guard 检查都是确定性的
- **心智只决定**：chief 在 read-only 沙箱，只描述意图（sleep / work / ask），不规定步骤
- **手干重活**：在 worktree 里自主规划并执行，daemon 只评估结果的风险
- **对手验证**：拿证据找反例，跨模型家族

## 依赖

- Node.js 24+（原生 TS 支持 `--experimental-strip-types`）
- better-sqlite3 13.0.3（WAL 模式）
- codex-cli 0.162.1（每次唤醒调用 `codex exec`）
- TypeScript 5.7.3（类型检查）

## 非协商约束（设计文档 §D2、D25、D30-D46）

- D2：时钟永不调模型
- D25：chief 只读沙箱，不能写文件
- D30-D46：产品核心判断（见 product-design.md）

## License

UNLICENSED（私有项目）

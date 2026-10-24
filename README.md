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
```

## 当前状态（2026-10-24）

**已完成（阶段 1 骨架）：**

- ✅ Store 层：SQLite schema + Repository（7 张表，1393 行代码）
- ✅ SignalBus：信号发射和监听
- ✅ TriggerMatcher：6 种触发器（at/every/cron/signal/state/script）
- ✅ Guard：硬约束检查（预算、注意力、频次）
- ✅ DigestRenderer：渲染 15 行态势摘要
- ✅ Chief：调用 Codex，返回结构化决定
- ✅ Codex Client：stdio 协议封装
- ✅ Daemon 主循环：每 30 秒一拍，信号→触发→guard→唤醒
- ✅ CLI 入口：`daemon start` 命令
- ✅ 初始化：自动创建配置和 memory 模板

**验证重点：**

1. **SQLite 初始化**：启动后 `store.sqlite` 应存在，包含 7 张表
2. **触发器匹配**：目前无触发器，不会唤醒 chief
3. **Chief 唤醒**：需要手动插入触发器或信号测试
4. **决策存储**：决定执行逻辑只有占位符

**下一步（按优先级）：**

A. **本地冷启动测试**（当前）
   - 验证：数据库初始化、触发器匹配、chief 唤醒
   - 插入测试触发器，触发一次完整唤醒
   - 检查 wakes 表记录

B. **补充执行器**
   - 实现 `executeDecisions`：memory.patch、state.update、trigger.create
   - 非副作用决定可直接执行

C. **实现 Hand 调度**
   - Hand 工作在 worktree 中
   - 5 种模式：explore/prepare/verify/speculate/sidecar

D. **补充信号源**
   - fs watcher：chokidar 监听工作区
   - git hooks：commit、push 信号
   - 定时信号：at/every 触发器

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
- **心智只决定**：chief 在 read-only 沙箱，输出结构化决定
- **手干重活**：每个目标一个 Codex thread，在 worktree 里执行
- **对手验证**：拿证据找反例，跨模型家族

## 依赖

- Node.js 24+（原生 TS 支持 `--experimental-strip-types`）
- better-sqlite3 13.0.3（WAL 模式）
- codex-cli 0.162.1（Codex app-server stdio 协议）
- TypeScript 5.7.3（类型检查）

## 非协商约束（设计文档 §D2、D25、D30-D46）

- D2：时钟永不调模型
- D25：chief 只读沙箱，不能写文件
- D30-D46：产品核心判断（见 product-design.md）

## License

UNLICENSED（私有项目）

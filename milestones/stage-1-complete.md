# 阶段 1 完成：本地冷启动 ✅

**提交：** c5adee6  
**日期：** 2026-10-24  
**状态：** Daemon 正常运行，首次唤醒成功

## 实现的架构

### 1. Store 层（SQLite + Repository）
- **文件：** `src/store/repo.ts`（328 行）
- **Schema：** 7 张表（goals、triggers、signals、snapshots、wakes、decisions、reports）
- **模式：** Repository 模式，JSON 序列化复杂类型
- **WAL mode：** 开启以支持并发

### 2. Daemon 核心
- **文件：** `src/daemon/tick.ts`（193 行）
- **循环：** 30 秒间隔，基于 setTimeout
- **流程：** 信号收集 → 触发器匹配 → guard → digest → chief 唤醒
- **状态：** lastWakeTs 用于计算空闲时间

### 3. 信号基础设施
- **总线：** `src/daemon/bus.ts` - emit/subscribe 模式
- **Clock 信号源：** `src/daemon/sources/clock.ts` - 每 60 秒 tick
- **持久化：** 所有信号在匹配前写入数据库

### 4. 触发器匹配
- **文件：** `src/daemon/triggers.ts`（228 行）
- **When 类型：** 6 种（at、every、cron、signal、state、script）
- **冷却：** 遵守 minInterval 间隔
- **合并：** 按 deliver target 分组（chief/goal:X）
- **显著度：** 紧急(3) → 普通(2) → 后台(1, 0)

### 5. Guard 系统
- **文件：** `src/daemon/guard.ts`（72 行）
- **约束：** Token 预算、唤醒频率、注意力状态
- **判决：** Pass / Defer(until) / Drop(why)
- **预算：** 每天 1M tokens，每月 5M tokens

### 6. Digest 渲染
- **文件：** `src/daemon/digest.ts`（127 行）
- **输出：** 15 行状态摘要作为 chief 输入
- **章节：** 触发器、最近信号、目标、收件箱、工作区、guard
- **派生函数：** 注意力状态、距上次唤醒的空闲分钟数

### 7. Chief 唤醒（Codex Exec）
- **文件：** `src/daemon/chief.ts`（86 行）
- **方法：** `codex exec` 通过 stdin/stdout（非 socket RPC）
- **Charter：** 从 `~/.antevoro/memory/charter.md` 加载
- **Schema：** 在 prompt 中附带 decision-set.schema.json
- **输出：** 从 `-o` 文件解析 JSON 格式的 DecisionSet
- **指标：** tokens 和 duration_ms 记录在 wakes 表

### 8. 决定执行器
- **文件：** `src/daemon/executor.ts`（373 行）
- **无副作用决定：** memory.patch、signal.emit、goal.upsert、trigger.upsert
- **memory.patch：** 读取/写入 world.md、known.md，应用 diff
- **signal.emit：** 向总线发送信号供下一次 tick
- **校验：** 拒绝有副作用或无权限的决定

### 9. 初始化
- **文件：** `src/daemon/init.ts`（61 行）
- **自动设置：** 首次启动时创建 `~/.antevoro/` 树
- **模板：** config.toml、charter.md、world.md、known.md
- **Schema：** 复制 decision-set.schema.json 到 memory/

### 10. CLI 入口
- **文件：** `src/cli/index.ts`（68 行）
- **命令：** `antevoro daemon start`
- **运行时：** Node 24+ 配合 `--experimental-strip-types`
- **信号：** SIGTERM/SIGINT 优雅关闭

## 首次成功唤醒

**Wake ID：** wake-1792827123931  
**时间戳：** 2026-10-24T07:32:03.923Z  
**触发器：** test-clock-wake（clock:tick 信号）  
**Tokens：** 107,330  
**耗时：** 42.6 秒  

**执行的决定：**
```json
{
  "kind": "sleep",
  "why": "当前处于零显著度的测试时钟唤醒，既没有目标、待处理收件箱，也没有用户指令；先不消耗预算，等真实信号或用户目标。"
}
```

**Self-note：**
> "先等真实工作信号；若下次唤醒仍只有测试 tick，再睡。"

**结果：** executed 1, rejected 0

## 代码统计

- **TypeScript 行数：** 约 2,200 行
- **核心文件：** 11 个
- **阶段 1 提交：** 10 个
- **依赖：** better-sqlite3@13.0.3, @types/better-sqlite3@9.6.0

## 端到端验证

✅ Daemon 启动并创建 ~/.antevoro 结构  
✅ Clock source 每 60 秒发送 tick  
✅ TriggerMatcher 检测到 test-clock-wake  
✅ Guard 允许唤醒（无约束违反）  
✅ Digest 正确渲染  
✅ Codex exec 无错误执行  
✅ 从 JSON 输出解析 DecisionSet  
✅ Executor 执行 "sleep" 决定  
✅ Wake 记录到数据库，包含 tokens 和 duration  
✅ 触发器 fire 计数递增  
✅ 第二次 tick 时冷却生效  

## 与原始设计的差异

### ✅ 按规格实现
- 完整的 Store schema
- 触发器匹配 6 种类型
- Guard 约束
- Digest 渲染
- 无副作用决定的执行器

### ⚡ 变更：Codex Exec 而非 Socket RPC
**原因：** Socket 协议需要复杂的握手；`codex exec` 更简单，与第 0 步实验一致。

**权衡：**
- ✅ 更简单，无需管理 daemon
- ✅ 每次唤醒隔离进程（更好的故障隔离）
- ❌ 每次唤醒约 2 秒启动开销（30 秒节拍下可接受）

### 📋 阶段 2 待办
- [ ] Hand 执行框架（5 种模式）
- [ ] Worktree 管理
- [ ] Adversary 验证
- [ ] FS watcher 信号源
- [ ] Git hooks 信号源
- [ ] 基于脚本的触发器（eval JS 条件）
- [ ] 注意力跟踪（用户空闲检测）

## 下一步

**选项 A：完善阶段 1**
- 添加脚本触发器求值
- 实现真实的注意力跟踪
- 添加更多信号源（fs、git）

**选项 B：阶段 2（Hand 框架）**
- Worktree 创建/清理
- Hand 模式：explore、prepare、verify、speculate、sidecar
- 报告收集和 findings 解析
- Adversary 验证循环

**选项 C：真实世界 Bootstrap**
- 定义第一个真实目标（如："保持 antevoro 文档最新"）
- 为该目标创建触发器
- 在真实工作负载下观察行为

## 结论

阶段 1 **完整且可运行**。Daemon 可以：
- 检测信号（clock ticks）
- 将触发器与这些信号匹配
- 唤醒 chief 前验证约束
- 调用 LLM 做决策
- 执行无副作用决定
- 在 SQLite 中持久化所有状态

**下一个里程碑：** 选择完善阶段 1 或推进到阶段 2（Hand 框架）。

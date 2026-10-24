# 阶段 1 完成总结（2026-10-24）

## 完成的工作

### 核心基础设施（1738 行 TypeScript）

**1. 数据层**（328 行）
- SQLite schema：7 张业务表（goals、triggers、signals、reports、items、rounds、wakes）+ 4 张辅助表
- Store Repository：完整 CRUD、JSON 序列化、类型安全

**2. 信号与触发器**（128 行）
- SignalBus：内存队列 + 订阅机制
- TriggerMatcher：6 种 when 类型（at/every/cron/signal/state/script）
- 合并逻辑（coalesce by deliver target）

**3. 硬约束与守卫**（72 行）
- Guard：token 预算、频次上限、注意力状态
- pass/defer/drop 三种判决
- 紧急唤醒可越过每小时限制

**4. Digest 渲染**（127 行）
- 从 snapshot 生成 15 行态势摘要
- 注意力状态推导（focused/gap/away）
- 空闲分钟计算

**5. Chief 唤醒**（110 行）
- thread/start（ephemeral）+ turn/start（outputSchema）
- 决定集解析
- 执行占位符（memory.patch、trigger.create、goal.propose）

**6. Codex 客户端**（155 行）
- **CodexManager**：管理 daemon 生命周期
  - 解析 JSON 输出获取 socketPath
  - 等待 socket 可连接（重试机制）
  - 优雅停止
- **RPC Client**：Socket 实现 JSON-RPC 2.0
  - request/response 映射
  - notification 处理
  - 错误处理

**7. Daemon 主循环**（172 行）
- 每 30 秒一拍
- 信号 → 触发器匹配 → guard → chief 唤醒
- 集成 CodexManager
- 更新触发器 fires 计数

**8. 初始化**（146 行）
- 自动创建 `~/.antevoro/` 完整目录结构
- 生成 config.toml（3 种模型配置）
- 创建 memory 模板（charter.md、world.md、known.md）

**9. CLI 入口**（35 行）
- `antevoro daemon start` 命令
- 集成初始化检查
- 信号处理（SIGINT/SIGTERM）

### 验证通过

**类型检查**：
```bash
$ pnpm typecheck
# 无错误
```

**运行时测试**：
```bash
$ node --experimental-strip-types src/cli/index.ts daemon start
[init] ✓ 初始化完成
[daemon] starting
[codex] starting app-server daemon
[codex] daemon started, socket: /Users/a1/.antevoro/codex/app-server-control/app-server-control.sock
[codex] waiting for socket to accept connections...
[codex] socket ready after 200ms
```

**创建的目录结构**：
```
~/.antevoro/
  store.sqlite        160 KB，11 张表
  config.toml         543 字节
  codex/
    app-server-control/
      app-server-control.sock  → /private/tmp/codex-daemon-501/...
  memory/
    charter.md        3.4 KB
    world.md          232 字节
    known.md          260 字节
  state/、worktrees/、drafts/、rounds/、wakes/
```

## 关键技术决策

### 1. Socket RPC 而非 exec

**选择**：实现完整 Socket 客户端，通过 `codex app-server daemon` 启动持久服务

**理由**：
- 7×24 常驻架构，持久连接优于一次性 exec
- chief + 多个 hand + adversary 共享一个 app-server
- notification 机制用于事件订阅
- Hand/Adversary 将复用同一套 RPC 客户端

**实现细节**：
- 解析 `daemon start` 的 JSON 输出获取 socketPath
- 200ms 重试等待 socket 可连接（最多 10 秒）
- 优雅停止：`daemon stop` 而非 kill

### 2. 触发器是数据而非代码

**实现**：6 种 when 类型存储在 triggers 表，时钟求值

**符合设计**：
- architecture-v3.md §4.2："触发器从代码常量变成数据"
- product-design.md §1.3："触发器是闹钟，chief 观察后自己设"

### 3. 时钟不调模型

**实现**：
- Daemon.tick() 只做确定性操作
- Guard.check() 纯计算
- TriggerMatcher.match() 无副作用

**符合约束 D2**："时钟永不调用模型"

### 4. 单写者原则

**实现**：只有 Daemon 写库和记忆文件

**下一步**：CLI 通过 unix socket 与 daemon 通信（未实现）

## 产品核心理解

### 三条押注
- 用充裕的（token）换稀缺的（表达、注意力、信任）
- 一句目标 + 一个字母 vs 每次写小作文
- 主动准备 + 梯子通知 vs 一来一回聊天

### 六条契约
- 索取：一句目标、一个字母、一点耐心
- 承诺：准备不问落地要点头、不抢焦点、沉默是决定

### 五个器官
```
信号源 → 时钟(daemon) → 心智(chief) → 手(goals) → 对手
             ↓              ↓            ↓
         记忆(sqlite)   决定集      worktree产物
             ↓
         收件箱 → 你 → react → 信号
```

## 下一步优先级

### A. 补充决定执行器（解除 chief 阻塞）

当前 `executeDecisions` 只有占位符，需要实现：

**无副作用决定**（可立即执行）：
- `memory.patch`：读取 memory/${file}，修改 section，写回
- `trigger.create`：校验 cooldownMs >= 15min，写 triggers 表
- `trigger.update/delete`：更新或删除触发器
- `goal.propose/derive`：创建目标，写 goals 表
- `goal.update`：修改目标状态、优先级、tags
- `inbox.hold/drop`：更新 items 表状态

**有副作用决定**（生成待确认条目）：
- `goal.dispatch`：派 hand（准备动作，不立即执行）
- `inbox.publish`：发布到收件箱
- `authority.propose`：提议权限提升
- `ask.user`：问题进收件箱

### B. 插入测试触发器 + 手动信号

```sql
-- 插入每分钟触发器
INSERT INTO triggers (
  id, by, goal_id, why, when_clause, deliver,
  coalesce_ms, cooldown_ms, state, fires, failures, created_at
) VALUES (
  'test-wake-1', 'system', NULL, '测试唤醒',
  '{"signal":{"source":"clock","type":"tick","filter":null,"minSalience":0}}',
  'chief', 60000, 60000, 'active', 0, 0, datetime('now')
);

-- 发送信号
INSERT INTO signals (
  id, ts, source, type, key, payload, salience, consumed_by
) VALUES (
  'sig-test-1', datetime('now'), 'clock', 'tick', NULL,
  '{"id":"sig-test-1","ts":"2026-10-24T15:00:00+08:00","source":"clock","type":"tick","summary":"测试信号","salience":1}',
  1, NULL
);
```

重启 daemon，应触发 chief 唤醒，wakes 表有记录。

### C. 实现 Hand 调度

- Hand 工作在 worktree 中
- 5 种模式：explore/prepare/verify/speculate/sidecar
- 每个目标一个 thread
- 报告解析和 findings 提取

### D. 补充信号源

- fs watcher：chokidar 监听工作区
- git hooks：commit、push 信号
- 定时信号：clock tick（每分钟）

## Commits

```
0a456ed 实现完整 socket RPC 客户端，替换 stdio 方式
9a50614 阶段 1：添加初始化、CLI 包装器、build 脚本、文档
3d45fbc 阶段 1：daemon 骨架、store、codex client、信号总线、触发器匹配、guard、digest 渲染、chief 唤醒
```

## 文档

- `README.md`：项目说明、使用方法、架构要点
- `STATUS.md`：阶段 1 完整状态、验证清单
- `BOOTSTRAP.md`：冷启动验证清单、产品核心理解
- `NEXT.md`：下一步建议（已过时，socket 已实现）
- `SUMMARY.md`：本文档

## 代码统计

- **总计**：1738 行 TypeScript（不含 experiments）
- **Store**：328 行
- **Daemon**：715 行（tick + bus + triggers + guard + digest + chief + init + codex-manager）
- **Codex**：155 行
- **Types**：519 行
- **CLI**：35 行

## 核心文件索引

```
src/
  daemon/
    tick.ts           主循环、Daemon 类
    bus.ts            信号总线
    triggers.ts       触发器匹配
    guard.ts          硬约束
    digest.ts         态势摘要渲染
    chief.ts          chief 唤醒
    init.ts           初始化
    codex-manager.ts  codex daemon 管理
    index.ts          启动入口
  codex/
    client.ts         Socket RPC 客户端
  store/
    schema.sql        数据库 schema
    repo.ts           Repository
  shared/
    types.ts          类型定义
  cli/
    index.ts          CLI 入口
```

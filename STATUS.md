# 阶段 1 完成状态（2026-10-24）

## ✅ 已完成：本地冷启动基础设施

### 核心代码（1393 行 + 272 行新增）

**Store 层**（328 行）
- `src/store/schema.sql`：7 张业务表 + 4 个索引组
- `src/store/repo.ts`：完整 CRUD，JSON 序列化，类型安全

**Daemon 层**（543 行）
- `src/daemon/tick.ts`：主循环（信号→触发→guard→唤醒）
- `src/daemon/bus.ts`：信号总线（emit/drain/subscribe）
- `src/daemon/triggers.ts`：6 种触发器匹配（at/every/cron/signal/state/script）
- `src/daemon/guard.ts`：硬约束检查（token/频次/注意力）
- `src/daemon/digest.ts`：渲染 15 行态势摘要
- `src/daemon/chief.ts`：唤醒 chief、解析决定集、执行占位符
- `src/daemon/index.ts`：启动入口、信号处理
- `src/daemon/init.ts`：**新增** 自动初始化 ~/.antevoro

**Codex 层**（68 行）
- `src/codex/client.ts`：JSON-RPC 2.0 客户端，spawn codex 子进程

**CLI 层**（35 行）
- `src/cli/index.ts`：`antevoro daemon start` 命令
- `bin/antevoro`：**新增** Node --experimental-strip-types 包装器

**类型定义**（519 行）
- `src/shared/types.ts`：27 种类型，覆盖信号/触发器/目标/决定/报告

### 运行时验证

```bash
$ node --experimental-strip-types src/cli/index.ts daemon start
[init] 检查 ~/.antevoro 目录结构
[init] 创建 config.toml
[init] 创建 memory/world.md
[init] 创建 memory/known.md
[init] 创建 memory/charter.md
[init] ✓ 初始化完成
antevoro daemon starting...
[daemon] starting
```

**创建的目录结构**：
```
~/.antevoro/
  config.toml         543 字节，3 种模型配置
  store.sqlite        160 KB，11 张表（含 sqlite_sequence）
  codex/              隔离的 CODEX_HOME
  memory/
    charter.md        3.4 KB，chief 章程
    world.md          232 字节，世界模型模板
    known.md          260 字节，评分清单模板
  state/              快照目录（空）
  worktrees/          手的工作目录（空）
  drafts/             草稿目录（空）
  rounds/             轮次记录（空）
  wakes/              唤醒审计（空）
```

**类型检查通过**：
```bash
$ pnpm typecheck
# 无输出 = 通过
```

## ✅ 已修复：完整 Socket RPC 客户端（commit 0a456ed）

**实现**：
- `src/daemon/codex-manager.ts`：管理 daemon 生命周期
  - 启动 `codex app-server daemon start`
  - 解析 JSON 输出获取 socketPath
  - 等待 socket 可连接（200ms 重试，最多 10 秒）
  
- `src/codex/client.ts`：Socket 替代 spawn
  - 基于 `node:net.Socket` 实现 JSON-RPC 2.0
  - 支持 notification（server-initiated events）
  - 连接状态和错误处理

**验证通过**：
```
[codex] starting app-server daemon
[codex] daemon started, socket: /Users/a1/.antevoro/codex/app-server-control/app-server-control.sock
[codex] waiting for socket to accept connections...
[codex] socket ready after 200ms
```

**理由**：
- 7×24 常驻架构，持久连接优于一次性 exec
- chief + 多个 hand + adversary 共享 app-server
- 事件订阅机制（turn 完成、审批请求）
- Hand/Adversary 将复用同一套 RPC 客户端

## 📚 核心理解验证

### 产品定位（product-design.md，729 行，59 个章节）

**三条押注**（§1.2）：
- 用充裕的（token）换稀缺的（表达、注意力、信任）
- 一句目标 + 一个字母 vs 每次写小作文
- 主动准备 + 梯子通知 vs 一来一回聊天

**六条契约**（§1.4）：
- 索取：一句目标、一个字母、一点耐心
- 承诺：准备不问落地要点头、不抢焦点、沉默是决定

**核心判断**（§1.3）：
> 智能不在"会干活"，在"决定此刻该关注什么、该准备什么、该不该说话"

### 技术架构（architecture-v3.md，798 行，51 个章节）

**五个器官**（§2）：
```
时钟(daemon) → 心智(chief) → 手(goals) → 对手(adversary)
     ↓              ↓            ↓
  信号总线      结构化决定    worktree产物
     ↓
  记忆(sqlite + markdown)
     ↓
  收件箱 → 你 → react
```

**非协商约束**：
- D2：时钟永不调模型
- D25：chief 只读沙箱
- 单写者原则：只有 daemon 写库
- thread 是耗材：状态真源在 sqlite

**分阶段推进**（§12）：
1. 时钟、心智骨架、探索器手 ← **当前这里**
2. Hand 框架、"依赖升级保持绿色"目标
3. 感知层（fs/git/CI 信号源）
4. 验证流水线、对手
5. 桌面 GUI
6. 记忆与成长
7. 多机协同（远期）

## 🎯 下一步：修复并验证完整唤醒

### A. 修复 Codex 启动方式（优先）

**方案 1**（推荐）：改用 `codex exec`
```typescript
// src/daemon/chief.ts
import { spawn } from 'node:child_process';

export async function wakeChief(store: Store, digest: Digest): Promise<void> {
  const prompt = renderDigestText(digest);
  const proc = spawn('codex', [
    'exec', '-',
    '--json',
    '--ephemeral',
    '-C', `${process.env.HOME}/.antevoro/memory`,
  ], {
    env: { ...process.env, CODEX_HOME: `${process.env.HOME}/.antevoro/codex` },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  
  proc.stdin.write(prompt);
  proc.stdin.end();
  
  // 解析 stdout 的 JSONL 事件流
  // ...
}
```

**方案 2**：完整实现 socket 通信（复杂）
- 启动 `codex app-server daemon start`
- 通过 `~/.codex/socket` 发送 JSON-RPC 请求
- 需要实现完整的 RPC 客户端

### B. 插入测试触发器

```sql
sqlite3 ~/.antevoro/store.sqlite << 'SQL'
INSERT INTO triggers (
  id, by, goal_id, why, when_clause, deliver,
  coalesce_ms, cooldown_ms, state, fires, failures, created_at
) VALUES (
  'test-wake-1',
  'system',
  NULL,
  '测试：每分钟唤醒一次',
  '{"signal":{"source":"clock","type":"tick","filter":null,"minSalience":0}}',
  'chief',
  60000,
  60000,
  'active',
  0,
  0,
  datetime('now')
);
SQL
```

然后手动发一个信号：
```sql
INSERT INTO signals (
  id, ts, source, type, key, payload, salience, consumed_by
) VALUES (
  'sig-test-1',
  datetime('now'),
  'clock',
  'tick',
  NULL,
  '{"id":"sig-test-1","ts":"2026-10-24T10:00:00+08:00","source":"clock","type":"tick","summary":"测试信号","salience":1}',
  1,
  NULL
);
```

重启 daemon，应该触发 chief 唤醒。

### C. 补充决定执行器

当前 `executeDecisions` 只有占位符，需要实现：

```typescript
// src/daemon/executor.ts
export async function executeDecisions(
  store: Store,
  decisionSet: DecisionSet
): Promise<string[]> {
  for (const dec of decisionSet.decisions) {
    switch (dec.kind) {
      case 'memory.patch':
        // 读取 memory/${dec.file}
        // 找到 section，替换 text
        // 写回文件
        break;
        
      case 'trigger.create':
        // 校验 cooldownMs >= 15min
        // store.insertTrigger(...)
        break;
        
      case 'goal.propose':
        // 创建 Goal 对象
        // store.insertGoal(...)
        break;
        
      // ... 其他决定类型
    }
  }
}
```

### D. 验证指标

1. **wakes 表有记录**：
   ```sql
   SELECT id, ts, urgent, outcome FROM wakes ORDER BY ts DESC LIMIT 1;
   ```

2. **chief 返回了结构化决定**：
   - 检查 decisions 字段是否是合法 JSON
   - selfNote 是否非空

3. **触发器 fires 计数增加**：
   ```sql
   SELECT id, why, fires FROM triggers WHERE id='test-wake-1';
   ```

## 📊 当前代码规模

- **总计**：1665 行 TypeScript（不含 experiments）
- **Store**：328 行（schema + repo）
- **Daemon**：543 行（tick + bus + triggers + guard + digest + chief + init）
- **Codex**：68 行
- **Types**：519 行
- **CLI**：35 行

## 🔗 关键文件索引

- `README.md`：项目说明、使用方法、架构要点
- `BOOTSTRAP.md`：冷启动验证清单、产品核心理解
- `NEXT.md`：下一步修复建议（codex 启动方式）
- `/Users/a1/work/mad/product-design.md`：产品设计文档（729 行）
- `/Users/a1/work/mad/architecture-v3.md`：技术架构文档（798 行）

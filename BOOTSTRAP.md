# 阶段 1 冷启动验证清单

## 当前状态（2026-10-24）

### ✅ 已完成

1. **Store 层**（`src/store/`）
   - SQLite schema：7 张表（goals、triggers、signals、reports、items、rounds、wakes、attention、ledger、guard）
   - Repository 类：CRUD 操作，JSON 序列化，camelCase ↔ snake_case 转换
   - WAL 模式，外键约束

2. **信号总线**（`src/daemon/bus.ts`）
   - 内存队列，emit/drain/subscribe
   - 支持监听器

3. **触发器匹配**（`src/daemon/triggers.ts`）
   - 6 种 when 类型：at、every、cron、signal、state、script
   - cooldown、expires、maxFires 检查
   - 按 deliver 合并（coalesce）

4. **硬约束**（`src/daemon/guard.ts`）
   - 安静时段、每小时唤醒上限、token 预算
   - 紧急唤醒可越过每小时限制
   - pass/defer/drop 三种判决

5. **Digest 渲染**（`src/daemon/digest.ts`）
   - 从 snapshot 渲染 15 行摘要
   - 注意力状态推导（focused/gap/away）
   - 空闲分钟计算

6. **Chief 唤醒**（`src/daemon/chief.ts`）
   - Codex client 封装（JSON-RPC 2.0）
   - thread/start（ephemeral）+ turn/start（outputSchema）
   - 决定集解析和执行占位符

7. **Daemon 主循环**（`src/daemon/tick.ts`）
   - 每 30 秒一拍
   - 信号 → 触发器匹配 → guard → 唤醒 chief
   - 更新触发器 fires 计数

8. **初始化**（`src/daemon/init.ts`）
   - 自动创建 `~/.antevoro/` 目录结构
   - 生成 config.toml、memory 模板（world.md、known.md、charter.md）

9. **CLI 入口**（`src/cli/index.ts`）
   - `antevoro daemon start` 命令
   - 集成初始化检查

### 🔧 待修复

**Codex 启动方式**：
- 当前使用 `spawn('codex', ['app-server', 'daemon', 'start'])`
- 需要验证是否应该用 `codex exec` 或其他方式
- 实验中用的是 `codex exec` + stdin 传 prompt

### 📋 下一步验证

1. **手动插入测试触发器**
   ```sql
   INSERT INTO triggers (id, by, goal_id, why, when_clause, deliver, coalesce_ms, cooldown_ms, state, fires, failures, created_at)
   VALUES ('test-1', 'system', NULL, '测试唤醒', '{"at":"2026-10-24T10:00:00+08:00"}', 'chief', 60000, 900000, 'active', 0, 0, datetime('now'));
   ```

2. **检查 wakes 表记录**
   ```sql
   SELECT id, ts, urgent, outcome FROM wakes ORDER BY ts DESC LIMIT 5;
   ```

3. **验证决定执行**
   - 当前 `executeDecisions` 只有占位符
   - 需要实现：memory.patch、trigger.create、goal.propose

4. **完善 Codex 协议**
   - 确认正确的进程启动方式
   - 处理 thread/turn 错误

## 理解验证：产品核心

### 三条押注（product-design §1.2）

| 稀缺资源 | 现有 agent | antevoro |
|---------|-----------|----------|
| 表达 | 每个任务写小作文 | 一句目标 + 一个字母 |
| 注意力 | 一来一回地聊 | 你不在时工作；你在时旁路准备 |
| 信任 | 一坨产出自己判断 | 机器验证 + 对手找反例 |

### 六条契约（product-design §1.4）

**索取**：
1. 一句目标（允许模糊）
2. 一个字母（Y/N/E/A/B/C/D）
3. 一点耐心（第一周比不过精心 prompt）

**承诺**：
4. 准备不问，落地要点头（沙箱 vs 副作用）
5. 不抢焦点（梯子 0-4 档，从不弹窗）
6. 沉默是决定（chief 判断该不该说话）

### 非协商约束（architecture §D2、D25、D30-D46）

- **D2**：时钟永不调模型
- **D25**：chief 只读沙箱，不能写文件
- **单写者原则**：只有 daemon 写库和记忆
- **时钟不思考**：触发器求值、guard 都是确定性的
- **心智只决定**：chief 输出结构化决定，daemon 执行
- **手干重活**：每个目标一个 thread，在 worktree 里

### 五个器官（architecture §2）

```
信号源 → 时钟(daemon) → 心智(chief thread) → 手(goal threads) → 报告
                ↓              ↓                  ↓
            记忆(sqlite)   决定集           产物(worktree)
                ↓
            收件箱 → 你 → react → 信号
```

### 关键判断

1. **智能在时机，不在能力**：决定"此刻该关注什么、该准备什么、该不该说话"
2. **触发器是数据**：chief 观察后自己设闹钟，不是预置的规则表
3. **thread 是耗材**：状态真源在 sqlite，thread 随时可重建
4. **梯子代替弹窗**：0-4 档（日志/低/中/高/系统），每档有频次上限

## 下一步优先级

A. **修复 Codex 启动** ← 当前阻塞
B. **补充执行器**：实现无副作用决定（memory.patch、trigger.create）
C. **实现 Hand 调度**：5 种模式（explore/prepare/verify/speculate/sidecar）
D. **补充信号源**：chokidar、git hooks、定时信号

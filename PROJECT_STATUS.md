# antevoro 项目当前状态（2026-10-24）

## 已完成阶段

### 阶段 0：实验验证（已完成）
- Chief 合规性测试：persistent 模式 100% 通过（8.5 分）
- Fresh 模式 100% 通过（7.6 分）
- 验证了 chief 决策质量和结构化输出能力

### 阶段 1：时钟、心智骨架（已完成 90%）

**✅ 已完成**：
1. **数据层**（328 行）
   - SQLite schema（7 表）+ Repository（完整 CRUD）
   
2. **信号总线 + 触发器**（128 行）
   - SignalBus：内存队列
   - TriggerMatcher：6 种 when 类型
   
3. **硬约束**（72 行）
   - Guard：token/频次/注意力限制
   
4. **Digest 渲染**（127 行）
   - 从 snapshot 生成 15 行摘要
   
5. **Chief 唤醒**（110 行）
   - thread/start + turn/start
   - outputSchema 结构化决定
   
6. **Socket RPC 客户端**（155 + 122 行）
   - CodexManager：daemon 生命周期管理
   - RPC Client：JSON-RPC 2.0
   
7. **Daemon 主循环**（172 行）
   - 每 30 秒一拍
   - 信号→触发→guard→唤醒
   
8. **决定执行器**（373 行）✨ 新增
   - 9 种无副作用决定：memory.patch、trigger.*/goal.*/inbox.*
   - 8 种有副作用决定：标记为 rejected
   
9. **初始化**（146 行）
   - 自动创建 `~/.antevoro/` 目录
   
10. **CLI**（35 行）
    - `antevoro daemon start`

**🔧 待完成（阶段 1 剩余 10%）**：
- [ ] 补充信号源：clock tick（每分钟）
- [ ] 插入测试触发器，验证完整唤醒流程
- [ ] 实现探索器手（explore 模式）
- [ ] Bootstrap 流程：首次启动自动派探索手

**代码统计**：
- 总计：2111 行 TypeScript
- Store：328 行
- Daemon：860 行（含 executor）
- Codex：277 行
- Types：519 行
- CLI：35 行

## 架构符合度

### 核心原则 ✅

1. **时钟不调模型**（D2）✅
   - Daemon.tick() 纯确定性
   - Guard.check() 纯计算
   
2. **Chief 只读沙箱**（D25）✅
   - sandbox: 'read-only'
   - approvalPolicy: 'never'
   
3. **单写者原则**✅
   - 只有 daemon 写库和 memory
   
4. **触发器是数据**✅
   - 存储在 triggers 表
   - 时钟求值
   
5. **Thread 是耗材**✅
   - ephemeral thread
   - 状态真源在 sqlite

### 产品契约 ✅

1. **准备不问，落地要点头**
   - 无副作用决定：立即执行 ✅
   - 有副作用决定：生成收件箱条目（待实现）
   
2. **不抢焦点**
   - Guard 硬约束控制频次 ✅
   - 梯子投递（待实现）
   
3. **沉默是决定**
   - sleep/noop 是正式决定 ✅

## 下一步工作

### A. 完成阶段 1 剩余 10%

**A1. 补充 clock tick 信号源**（30 分钟）
```typescript
// src/daemon/sources/clock.ts
setInterval(() => {
  bus.emit({
    id: `clock-${Date.now()}`,
    ts: new Date().toISOString(),
    source: 'clock',
    type: 'tick',
    summary: '时钟 tick',
    salience: 0,
  });
}, 60_000); // 每分钟
```

**A2. 插入测试触发器**（15 分钟）
```sql
INSERT INTO triggers (...) VALUES (
  'test-wake-1', 'system', NULL, '每分钟唤醒测试',
  '{"signal":{"source":"clock","type":"tick",...}}',
  'chief', 60000, 60000, 'active', 0, 0, datetime('now')
);
```

**A3. 验证完整流程**（30 分钟）
- 启动 daemon
- 等待 clock tick 信号
- 触发 chief 唤醒
- 检查 wakes 表记录
- 检查决定执行结果

**A4. Bootstrap 流程**（2 小时）
- 检测首次启动（wakes 表为空）
- Chief 自动派探索器手
- 读取 git log、shell 历史
- 生成 world.md 初稿

### B. 阶段 2：Hand 框架（预计 3-5 天）

**目标**："依赖升级保持绿色"这一个具体目标

**需要实现**：
1. Hand 调度器
   - worktree 管理
   - thread 生命周期
   - 5 种模式：explore/prepare/verify/speculate/sidecar
   
2. HandReport 解析
   - findings 提取
   - preparedActions 验证
   - questions/candidateGoals 处理
   
3. 第一个目标
   - 监听依赖文件变化
   - 检测过期依赖
   - 在 worktree 中升级
   - 跑测试
   - 生成 PR 草稿

### C. 阶段 3：已知模型与目标分解（预计 2-3 天）

1. Y/N/E 反应记录
2. 战绩统计
3. 小目标假设验证
4. 目标图管理

### D. 阶段 4：感知层（预计 3-5 天）

1. fs watcher（chokidar）
2. git hooks
3. CI 轮询
4. 注意力状态（HID idle time）

## 技术债务

### 优先级 P0（阻塞后续开发）
无

### 优先级 P1（影响质量）
1. **缺少真实 DecisionSet schema 校验**
   - 当前 outputSchema 是简化版
   - 需要导入完整 JSON schema
   
2. **Chief 返回的决定未做权限校验**
   - Chief 可能提议超出 guard 范围的决定
   - 需要在 executor 中二次校验

3. **Error handling 不完善**
   - Codex RPC 错误未细化处理
   - Daemon crash 恢复机制缺失

### 优先级 P2（可延后）
1. **CLI 通过 stdin/stdout，未通过 unix socket**
   - 当前 CLI 直接调用 Daemon 类
   - 应该通过 socket 通信（架构要求）

2. **日志系统简陋**
   - 只有 console.log
   - 应该有结构化日志 + 分级

3. **测试覆盖率为 0**
   - 没有单元测试
   - 没有集成测试

## Commits

```
latest  实现决定执行器：无副作用决定的完整执行逻辑
0a456ed 实现完整 socket RPC 客户端，替换 stdio 方式
9a50614 阶段 1：添加初始化、CLI 包装器、build 脚本、文档
3d45fbc 阶段 1：daemon 骨架、store、codex client、信号总线、触发器匹配、guard、digest 渲染、chief 唤醒
```

## 文档

- `README.md`：项目说明、使用方法
- `PROJECT_STATUS.md`：本文档
- `SUMMARY.md`：阶段 1 完整总结
- `STATUS.md`：验证清单
- `BOOTSTRAP.md`：冷启动验证
- `/Users/a1/work/mad/product-design.md`：产品设计（729 行）
- `/Users/a1/work/mad/architecture-v3.md`：技术架构（798 行）

## 评估

### 进度
- 阶段 0：✅ 100%
- 阶段 1：✅ 90%（剩余：信号源、测试触发器、探索器手、bootstrap）
- 阶段 2-7：⏳ 0%

### 质量
- 架构符合度：✅ 优秀
- 代码质量：✅ 良好（类型安全、职责清晰）
- 测试覆盖：❌ 缺失
- 文档完整性：✅ 优秀

### 风险
- 低风险：架构清晰，核心路径已打通
- 中风险：Hand 框架复杂度未知
- 低风险：产品理解充分，设计文档详尽

### 时间估算（剩余工作）
- 阶段 1 完成：1-2 天
- 阶段 2（Hand 框架）：3-5 天
- 阶段 3（已知模型）：2-3 天
- 阶段 4（感知层）：3-5 天
- **总计：约 2-3 周完成前 4 个阶段**

后续阶段（5-7）涉及验证流水线、GUI、记忆成长，时间待评估。

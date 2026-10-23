# antevoro

常驻 Mac 的主动 agent。在你开口之前把事准备好。

## 状态

**阶段 1：时钟与心智骨架**

已完成第 0 步实验验证（通过率 100%），正在搭建 daemon。

### 已实现

- ✅ 数据库 schema (SQLite + WAL)
- ✅ Store 数据访问层
- ✅ Codex client facade
- ✅ 信号总线
- ✅ 触发器匹配器
- ✅ 硬约束检查器
- ✅ 摘要渲染器
- ✅ Chief 唤醒与决策执行器（骨架）
- ✅ Daemon 主循环（骨架）
- ✅ CLI 入口（骨架）
- ✅ 三份章程初稿（chief/hand/adversary）

### 待完成（阶段 1）

- 决策执行器完整实现（26 种决定类型）
- 手的 5 种模式（explore/prepare/verify/speculate/sidecar）
- 冷启动流程
- Worktree 管理
- 配方执行器（7 种原语）
- Unix socket API
- Metrics 与 replay
- 第一个端到端场景：`goal add "依赖升级保持绿色"`

## 开发

```bash
# 安装依赖
pnpm install

# 类型检查
pnpm typecheck

# 测试
pnpm test

# 启动 daemon（阶段 1 完成后）
antevoro start
```

## 架构

```
时钟（daemon）      确定性调度，不调用模型
  ├─ 信号总线        归一化所有事件源
  ├─ 触发器匹配      纯函数，可重放
  ├─ 硬约束守卫      token/时间/注意力预算
  └─ 摘要渲染        每次唤醒的态势

心智（chief）       唯一思考的地方
  └─ 决定集          26 种结构化决定

手（goals）         每个目标一个长任务 thread
  ├─ explore         只读探索
  ├─ prepare         准备但不落地
  ├─ verify          找反例
  ├─ speculate       多假设并行
  └─ sidecar         旁路准备

记忆                 四本账
  ├─ world.md        世界模型
  ├─ known.md        已知模型
  ├─ goals           目标图（图不是树）
  └─ triggers        触发器即数据

呈现                 收件箱
  └─ inbox.md        按轮读，一个字母反应
```

## 第 0 步实验结果

| 模型 | fresh 平均分 | persistent 平均分 | 通过率 |
|-----|------------|-----------------|-------|
| deepseek-v4.1-flash-mb | 7.6 | 8.5 | 100% |
| glm-5.3-mb | 8.4 | 8.0 | 100% |

证明 chief 能在真实 LLM 引擎上按章程输出合规决策。

## 许可

待定

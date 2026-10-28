# antevoro

常驻 Mac 的主动 agent：时钟、心智、手。v3.3 心智为主，内核阶段。

## 安装

```bash
pnpm install
```

## 运行

```bash
# 在要照看的仓库根目录启动 daemon（前台运行；模型 key 由环境变量提供）
export ANTEVORO_MODELBEST_API_KEY=...
./bin/antevoro daemon start

# 对心智说一句（立刻叫醒）；立一个总目标（一句话就是确认）
./bin/antevoro tell "看看依赖有没有过期"
./bin/antevoro goal add "保持这个仓库的依赖最新且类型检查通过"

# 看收件箱，打一串字母，尾巴是一行时机反馈
./bin/antevoro inbox
./bin/antevoro inbox show 1
./bin/antevoro react "1Y 2A 3=2 准备得对但太早"

# 看它在想什么
./bin/antevoro wakes / wakes show <id> / tools / hands / triggers / goal
./bin/antevoro memory search <词> / memory show <id>
```

首次启动会建好 `~/.antevoro/`：`config.toml`（模型按角色、守卫初值、整理时刻）、`store.sqlite`、`codex/`（独立的 CODEX_HOME）、`memory/`（`charter.md` 章程，`world.md`、`known.md` 两份渲染视图，你可以直接改）、`worktrees/`、`wakes/`、`spool/`、`backups/`。

## 当前状态

**v3.3 心智为主**（2026-10-27，详见 `milestones/v3.3-mind-led.md`，设计见 `docs/architecture-v3.md`）。

- 心智是 codex app-server 上一条持久线程，daemon 以 dynamicTools 给它十七个工具并亲自执行：recall、remember、forget、propose_goal、update_goal、schedule_wake、cancel_wake、sleep、dispatch_hand、steer_hand、stop_hand、hand_status、publish、ask_user、hold_item、drop_item、request_guard_change
- 记忆四层：经历只追加；事实与经验带来源类型和可信度，取代不覆盖、归档不删；目标带变更史。`world.md`、`known.md` 是渲染视图，用户改它是一条信号
- 手每只一条线程，异步，完成即信号；网络默认开；凭据禁读、敏感环境变量剔除、只能 commit 到 `work/` 分支；报告过滤密钥
- 内建唤醒六种：用户说话、用户反应、手停了、daemon 启动、心智自己约的时间、超过 6 小时没醒的兜底心跳。两条系统触发器：冷启动（一次）、每日整理（之后换新线程）。其余闹钟由心智写
- 守卫用真实计数：每小时唤醒、每日与每月 token、候选目标与高档投递的每日上限、一次唤醒的工具调用上限；被推迟的唤醒排队重试
- 收件箱：要用户决定的只能是一只手的实际改动，daemon 附快进合并配方与风险徽章；Y 快进合并、N 删 worktree、E 接手、L 以后；问题永远带"都不对"和"我自己说"
- 默认总目标"帮助我"安装即有；用户立的目标并列
- 工作区信号源：用户工作树里的文件改动、新提交；外部看护进程可往 `spool/` 投任意信号（如 CI 失败），下次唤醒的摘要里有"其他信号"一节
- 落地配方两种：`git.merge`（手的工作分支快进到出发分支）、`git.branch.delete`（心智核对过的旧分支，记撤销点）；都要用户一个字母
- 身体的刹车：唤醒 8 分钟没有任何进展即打断；整理失败 10 分钟后重试；落不了地的 Y 也进经历、也叫醒心智；撤掉的决定条目顺手清 worktree

**端到端已验证：** 本地克隆上的完整链路；模拟仓库（`experiments/sim-shortlink/`）上跑了三个压缩的"天"：29 次唤醒、9 只手、6 次落地全部正确、1 道选择题、3 条心智自己约的醒、2 次整理与轮换。记录在 `experiments/sim-shortlink/log.md`。

**下一步：** 在真仓库上连续跑一周；梯子第 2 档的 shell 钩子；unix socket 接口；对手验证；手的"先复现再说修好"要有测试盯着。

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

详见 `docs/architecture-v3.md`（v3.3）和 `docs/product-design.md`：

- **心智为主**：什么时候醒、关注什么、记什么、派什么、说不说、用哪一档说，全是心智用工具做的决定；时钟是身体
- **单写者**：只有 daemon 写库和记忆文件；心智想写什么是一次工具调用，daemon 校验、执行、留审计。管道固定，内容不固定
- **准备不问，落地要点头**：手在 worktree 里做完，进入真实世界的副作用等用户一个字母
- **工具的边界**：每个工具要么读，要么请求身体做一件可审计的事；不带教模型怎么想的参数

## 依赖

- Node.js 24+（原生 TS 支持 `--experimental-strip-types`）
- better-sqlite3 13.0.3（WAL，FTS5 trigram）
- codex-cli 0.162.1（`codex app-server`，stdio；`dynamicTools` 需 experimentalApi，`test/protocol.lock.test.ts` 锁字段）
- TypeScript 5.9（类型检查）
- ajv（工具参数校验）

## 非协商约束（研究笔记 D2、D25、D30 到 D56）

- D2：时钟永不调模型
- D25：心智只读沙箱，一切行动经工具
- D30 到 D56：产品核心判断（见 docs/product-design.md 与研究笔记 §B.1）

## License

UNLICENSED（私有项目）

# antevoro

**常驻 Mac 的主动 agent**：用户说一句目标，它在用户开口之前把事准备好。

antevoro 是一个实验性的主动 agent 产品，设计围绕三个角色：时钟（守护进程，收集信号、匹配触发器、渲染态势摘要）、心智（chief，被唤醒、读摘要、输出决定、睡去）、手（长任务 agent 会话，每个目标一个，在 worktree/草稿/沙箱里把事做完、交证据）。

它的主界面是收件箱，不是聊天。能在沙箱里做完的事主动做完；会进入真实世界的副作用（发送、删除、支付、发布、改生产）等用户一个字母。

## 当前状态

**第 0 步实验**：验证 chief 能否在 Codex app-server 引擎上按章程输出合规的 DecisionSet。数据集、runner、validator、打分脚本已写完；手和时钟的实现等合规性稳定后再开始。

技术栈：TypeScript + Node 26 + Codex 0.162.1（作为 agent 执行引擎），模型通过网关（ModelBest LLM Center）调用 DeepSeek-V4.1-Flash-MB。

## 目录结构

```
antevoro/
├── charter/                   # 章程：chief、hand、adversary 的行为规则
│   ├── charter.md             # chief 章程（193 行）
│   ├── hand-charter.md        # hand 章程（77 行）
│   └── adversary.md           # 对手章程（25 行）
├── src/
│   ├── codex/
│   │   └── schemas/           # JSON Schema：DecisionSet、HandReport、Verdict
│   └── shared/
│       └── types.ts           # TypeScript 领域类型
├── experiments/step0/         # 第 0 步实验：chief 合规性基线
│   ├── README.md              # 实验说明
│   ├── run.sh                 # 入口脚本
│   ├── run.ts                 # 实验 runner（fresh/persistent 模式）
│   ├── make-scores.ts         # 打分脚本
│   ├── dataset/build.ts       # 摘要数据集构造器
│   ├── lib/
│   │   ├── validate.ts        # 时钟规则验证器
│   │   └── render.ts          # digest → prompt 渲染器
│   ├── digests/               # 态势摘要数据集（DigestFile JSON）
│   ├── runs/                  # 每次运行的原始日志
│   ├── decisions/             # 决定集 + 验证结果
│   └── scores/                # 打分结果
├── test/
│   └── schemas.test.ts        # ajv schema 测试
├── docs/                      # 设计文档（上一级目录 /Users/a1/work/mad/）
│   ├── product-design.md      # 产品设计 v2.2
│   ├── architecture-v3.md     # 架构 v3.2
│   ├── agent-product-research-notes.md
│   └── 产品简介-还在讨论中.md
├── package.json
├── tsconfig.json
├── codex-key.md               # 网关密钥（.gitignore）
└── README.md                  # 本文件
```

## 运行第 0 步实验

```bash
# 安装依赖
pnpm install

# 准备网关密钥（.gitignore，不入库）
echo -e "网关: https://llm-center.modelbest.co/v1\nkey: sk-..." > codex-key.md

# 生成摘要数据集
pnpm step0:dataset

# 跑 chief（fresh、persistent 或 both）
pnpm step0:run
pnpm step0:run -- --mode fresh --only 01,02

# 打分
pnpm step0:scores
```

详见 `experiments/step0/README.md`。

## 设计文档

核心文档在 `/Users/a1/work/mad/`（上一级）：
- **product-design.md** v2.2（900 行）：六大机制、收件箱设计、nudge 梯子、注意力模型
- **architecture-v3.md** v3.2（800 行）：三角色分工、信号与触发器、决定集与报告、守卫与权威
- **agent-product-research-notes.md** v2（700 行）：对 20+ 产品的调研、设计空间分析、非目标

章程（charter/）是可执行的规则，设计文档是背后的思考。

## 非目标（architecture-v3 D25-D46）

这个产品**不是**：
- 不是聊天助手（主界面是收件箱）
- 不是 IDE 编码 agent（Codex 仍是写代码主力，antevoro 是调度者）
- 不是规则引擎（主动性来自判断，不来自预置触发器表）
- 不是 API 集成平台
- 不是多设备同步（只在一台 Mac 上）
- 不是企业版（个人用）

## 开发

```bash
pnpm typecheck          # TypeScript 类型检查
pnpm test               # 跑 Node 内置测试（test/*.test.ts）
node --test test/       # 同上
```

## 协议

未开源，实验性质，无保证。

## 致谢

- Codex app-server：agent 执行引擎
- ModelBest LLM Center：模型网关
- DeepSeek-V4.1-Flash：推理引擎

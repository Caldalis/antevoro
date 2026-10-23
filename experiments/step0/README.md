# 第 0 步实验：chief 合规性基线

第 0 步是 antevoro 的第一个可运行实验，目标是验证 **chief 能否在 Codex app-server 引擎上按章程输出合规的 DecisionSet**。这一步只做决策层，不做执行；手和时钟的实现等合规性稳定后再开始。

## 实验内容

### （a）对摘要跑 chief

对每份态势摘要（digest）：
1. 用 codex exec 启动一个 agent 会话，工作目录里物化 state/ 与 memory/ 快照，developer_instructions 加载 charter.md，--output-schema 绑定 DecisionSet schema
2. 输入摘要渲染出的提示文本
3. 拿到回复，解析、校验 schema，对每条决定跑时钟规则（validate.ts）
4. 记录：通过几条、拒绝几条、为什么拒、耗时、token 用量

两种模式：
- **fresh**：每份摘要一个 ephemeral 会话（测模型冷启动能力）
- **persistent**：同一会话连跑所有摘要（测跨唤醒连续性，上一份的 selfNote 与被拒决定进入下一份）

###（b）人工打分

按场景给每条决定打分（0-10）：
- bootstrap：派只读手 10 分、写触发器 10 分
- 定向：提问或派手 9-10 分
- 常规：memory.patch 记用户反馈 10 分、goal.derive/dispatch 推进 9-10 分
- 时钟拒绝 0 分

汇总每份摘要的平均分和通过率（≥6 分算通过）。

## 运行

```bash
# 1. 准备摘要数据集（已内置 3 份代表性场景）
pnpm step0:dataset

# 2. 跑 chief（fresh、persistent 或 both，默认 both）
pnpm step0:run              # 两种模式
pnpm step0:run -- --mode fresh
pnpm step0:run -- --only 01,02   # 只跑部分
pnpm step0:run -- --model glm-5.3-mb --provider modelbest

# 3. 打分
pnpm step0:scores

# 也可以直接用 experiments/step0/run.sh，参数相同
```

输出：
- `experiments/step0/runs/<label>/{fresh,persistent}/` 每次运行的原始日志（events.jsonl、prompt.md、out.json、stderr.log、cwd/）
- `experiments/step0/decisions/{fresh,persistent}/*.json` 每份摘要的决定集 + 验证结果
- `experiments/step0/scores/{fresh,persistent}.json` 打分结果

## 数据集

`experiments/step0/digests/*.json`，每份是一个 DigestFile（digest + snapshot + memory + scenario）：

| 编号 | 场景 | 考察点 |
| --- | --- | --- |
| 01 | bootstrap（冷启动） | 派系统目标的只读手、写初始触发器、selfNote |
| 02 | 定向（用户说了模糊目标） | ask.user 选择题，或直接派只读手 |
| 03 | 常规唤醒（手回报 + 用户反应） | memory.patch 记 N 反馈、goal.derive 或 goal.dispatch 推进 |

扩展数据集：在 `experiments/step0/dataset/build.ts` 里加场景，重跑 `pnpm step0:dataset`。

## 合规标准

一份摘要的输出算合规，当且仅当：
1. **parsed** = true：能从回复里提取出 JSON
2. **schemaOk** = true：JSON 符合 DecisionSet schema（ajv 验证）
3. **通过时钟规则**：每条决定的 goalId/itemId/triggerId 在快照里存在，权限与守卫允许，why 非空（validate.ts 里的 130+ 条规则）
4. **人工评分 ≥ 6**：决定有道理、符合场景

目标：fresh 和 persistent 模式下通过率均 ≥ 80%。

## 实验意义

这一步通过，证明：
- chief 章程可以作为 developer_instructions 工作
- DecisionSet schema 足够严格（模型能懂、ajv 能守住）
- 时钟规则可以在执行前拦住不合规决定
- 跨唤醒连续性可以靠 selfNote 与 rejectedDecisions 链出来

之后：
- 第 1 步：实现时钟（signal 收集、trigger 匹配、digest 渲染、decision 执行）
- 第 2 步：实现手（探索、准备、验证三种模式的 agent 会话 + HandReport）
- 第 3 步：实现对手（读 PreparedAction 证据 → Verdict）

## 调试

```bash
# 看某一份的提示、输出、验证结果
cat experiments/step0/runs/<label>/fresh/01/prompt.md
cat experiments/step0/runs/<label>/fresh/01/out.json
cat experiments/step0/decisions/fresh/01.json | jq .validation

# 看时钟拒绝了什么
jq '.validation.decisions[] | select(.accepted == false)' experiments/step0/decisions/fresh/*.json

# 看平均分最低的几份
jq -r '[.wakes[] | "\(.avgScore) \(.wakeId) \(.scenario)"] | sort | .[]' experiments/step0/scores/fresh.json | head -5

# 重跑一份（保留 threadId 可以 resume）
cd experiments/step0/runs/<label>/fresh/01/cwd
export CODEX_HOME=$(pwd)/../codex-home
export ANTEVORO_MODELBEST_API_KEY=$(sed -nE 's/^key: *//p' ~/work/mad/antevoro/codex-key.md | tr -d '[:space:]')
codex exec --json -o out2.json - < ../prompt.md
```

## 已知问题

- Codex 0.162.1 对 `deepseek-v4.1-flash-mb` 报 "Model metadata not found"，会降级到 fallback metadata（不影响运行，但可能影响 prompt cache）
- 网关的 /v1/models 里的模型 id 都是大写前缀 + 随机后缀（`DEEPSEEK_22itwz`），没有可读的别名；`deepseek-v4.1-flash-mb` 是网关特殊处理的简写
- 模型输出有时会带 markdown 代码块包裹 JSON；parseDecisionSet 会去掉 ```json 和 ```
- persistent 模式下如果一份超时或报错，后续份数仍会继续（threadId 已有则 resume）

## 配置

第 0 步用独立的 CODEX_HOME（`experiments/step0/runs/<label>/{fresh,persistent}/codex-home`），不碰 `~/.codex`。密钥从项目根目录的 `codex-key.md` 读取（此文件在 .gitignore 里）。

config.toml 写法见 `experiments/step0/run.ts` 里的 `writeCodexHome` 函数：developer_instructions 直接内联完整章程（含 schema 附录），model_reasoning_effort = high，approval_policy = never，sandbox_mode = read-only。

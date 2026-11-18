# antevoro

常驻 Mac 的主动 agent：时钟、心智、手。v3.3 心智为主，阶段 II 真实使用（2026-10-30 起，首周只读）。

## 安装

```bash
pnpm install
```

## 运行

```bash
# 模型 key 放 ~/.antevoro/secrets/（0600，从 stdin 读，只进引擎进程的环境）；常驻：launchd 用户代理，登录即起、崩了重拉
echo "$KEY" | ./bin/antevoro secrets set ANTEVORO_MODELBEST_API_KEY
./bin/antevoro service install        # service status | restart | uninstall；日志 ~/.antevoro/daemon.log
# 或前台跑（也可以仍用环境变量给 key）
./bin/antevoro daemon start

# 阶段门：所有目标、全部能力的权威不超过 L1，七天后自动解除（阶段 II 第一周只读）
./bin/antevoro guard ceiling L1 7d 阶段 II 首周只读
./bin/antevoro guard                   # 守卫现值；guard set <键> <JSON> 改一条
./bin/antevoro perception              # 感知助手：前台、锁屏、空闲、授权状态；perception grant-browser 给浏览器标签授权，grant-accessibility 给窗口标题与 agent 配方授辅助功能权限（会弹系统框的两个时刻）
./bin/antevoro lark                    # 飞书三路信号（日程、会议、@ 你）的状态；lark grant 授缺的 scope（打开飞书授权页点一次同意）
./bin/antevoro stop 为什么 / resume     # 紧急停止：打断心智、停全部手，此后不唤醒、不派手、不落地，直到 resume

# 菜单栏：SwiftBar 插件在 menubar/，显示收件箱里等你的条数，点开逐条看、直接点头（同意、不要、接手、以后）、看改动、紧急停止
brew install --cask swiftbar
defaults write com.ameba.SwiftBar PluginDirectory -string "$PWD/menubar" && open -a SwiftBar

# 对心智说一句（立刻叫醒）；立一个总目标（一句话就是确认）
./bin/antevoro tell "看看依赖有没有过期"
./bin/antevoro goal add "保持这个仓库的依赖最新且类型检查通过"

# 看收件箱，打一串字母，尾巴是一行时机反馈
./bin/antevoro inbox
./bin/antevoro inbox show 1
./bin/antevoro react "1Y 2A 3=2 准备得对但太早"

# 看它在想什么
./bin/antevoro wakes / wakes show <id> / tools / hands / triggers / goal
./bin/antevoro memory search <词> / memory show <id> / memory review   # review：记忆的账

# 回放一次唤醒：从心智线程在那次唤醒之前分叉，同一份摘要重跑，工具不执行，对比它做的决定
./bin/antevoro replay <wakeId> [--charter 另一份章程] [--model 另一个模型] [--fresh]
./bin/antevoro replay list <wakeId>
```

首次启动会建好 `~/.antevoro/`：`config.toml`（模型按角色、守卫初值、整理时刻）、`secrets/`（密钥，一文件一值）、`store.sqlite`、`codex/`（独立的 CODEX_HOME）、`memory/`（`charter.md` 章程，`world.md`、`known.md` 两份渲染视图，你可以直接改）、`worktrees/`、`wakes/`、`spool/`、`backups/`。

## 当前状态

**v3.3 心智为主**（2026-10-27，详见 `milestones/v3.3-mind-led.md`，设计见 `docs/architecture-v3.md`）。

- 心智是 codex app-server 上一条持久线程，daemon 以 dynamicTools 给它二十个工具并亲自执行：recall、remember、forget、propose_goal、update_goal、schedule_wake、cancel_wake、sleep、dispatch_hand、steer_hand、stop_hand、discard_hand、hand_status、publish、ask_user、hold_item、drop_item、nudge_item、request_guard_change、introspect
- 记忆四层：经历只追加；事实与经验带来源类型和可信度，取代不覆盖、归档不删；目标带变更史。`world.md`、`known.md` 是渲染视图，用户改它是一条信号
- 工作区是 `config.toml` 里 `[workspaces] roots` 下的全部 git 仓库（自动发现，深两层）：每个仓库一个信号源，手的 worktree 按仓库建，落地配方带仓库，心智派手要指明 `repo`
- 手每只一条线程，异步，完成即信号；同一目标上之前的手的报告摘要写进新手的任务，`fresh_thread` 的手不带（并行试几种做法时各做各的）；网络默认开但经 codex 的沙箱代理：公网域名的 HTTP(S) 全通（IANA 全部顶级域列白名单）、本机端口可监听，Docker、其他 unix socket、私网 IP、原始 TCP 不通（10-31 实测开着网的沙箱能连 Docker 守护进程并挂载 `~/.ssh`，等于绕开沙箱；`[hands] allow_unix_sockets` 可自己放开）；凭据禁读（ssh、gpg、云与容器、包管理器、公司内部 CLI 的令牌，清单在 `worktree.ts`）、敏感环境变量剔除、只能 commit 到 `work/` 分支；报告过滤密钥；一只 worktree 手一件事，任务里列了三件以上 daemon 拒绝。不是 git 仓库的目录（笔记、文稿、配置）派 `copy` 的手：在副本里改，成果经 `fs.apply` 搬回原目录，用户在准备期间改过的文件不覆盖，落地前快照、可撤销
- 机器验证：手完成后 daemon 在它的 worktree 和沙箱里自己跑一遍仓库的测试命令（按出发分支的 package.json、Cargo.toml、pytest、Makefile 探测），条目带"机器✓ / 机器✗ / 机器△（沙箱跑不成）/ 未机器验证"徽章；手改不了测试命令
- codex 的 `goals`、`memories` 功能在产品的 CODEX_HOME 里关掉：它们的内建工具会截走同名的动态工具（0.162.1 实测，`update_goal` 就是这样被吃掉的）
- 内建唤醒六种：用户说话、用户反应、手停了、daemon 启动、心智自己约的时间、超过 6 小时没醒的兜底心跳。两条系统触发器：冷启动（一次）、每日整理（之后换新线程）。其余闹钟由心智写：`at`、`every`、`signal`、`state`（对 `state/*.json` 的一条断言，如 `lark:calendar.ok`）、`script`（心智写的谓词，只读无网沙箱里跑，stdout 一行 JSON，失败三次自动禁用）——后两种都是边沿触发，从"不成立"变"成立"才醒
- 守卫用真实计数：每小时唤醒、每日与每月 token、候选目标与高档投递的每日上限、一次唤醒的工具调用上限；被推迟的唤醒排队重试
- 收件箱：要用户决定的只能是一只手的实际改动，daemon 附快进合并配方与风险徽章；Y 快进合并、N 删 worktree、E 接手、L 以后；问题永远带"都不对"和"我自己说"，同一目标同时只有一道开着的问题；同一个配方开着一条就不能再端第二条；Y 了但落地失败的条目留在收件箱并带「落地失败」徽章，摘要里也写明；换个法子重端必须 `publish(replaces: 旧条目)`，旧的自动撤掉
- 落地跟上基线（11-18，D72）：目标分支在准备之后前进了，daemon 把手的提交变基到新的目标分支上、在同一个 worktree 里重跑验证，过了才快进；你点头的那一刻必做，你离开时也会把收件箱里过期的先跟上。变基冲突或跟上后验证红了不落地，条目带「基线冲突」或 机器✗，并叫醒心智重做（内建唤醒 `decide.stale`）。目标分支被你 checkout 着且有没提交的改动时照常快进，只要不碰同一个文件，你的改动（含暂存的）原样留着；碰了就不落地并点名是哪些文件。撤销用 `reset --keep`，同样不覆盖你没提交的东西
- 战绩与权威（11-18 改，D73）：字母记到条目所在的目标并沿 serves 传到总目标。点头就是授权：你对一条具体动作的 Y 或 confirm 不按等级拒绝，落地后这类能力的等级跟着升到那个动作要的那一级（R1 到 L2，R2、R3 到 L3）；等级不够只意味着这个目标第一次要做这类动作、或上次出过事，所以端给你之前对手必审。E 不降级，只把连续 Y 的计数清零；撤销、后置条件失败、对手否决各降一级，不拦你点头，只有从 L4 降下来才在收件箱留一条带恢复命令的说明。心智的 `update_goal(authority)` 只用来提议 L4（连续 5 次 Y、给范围），申请 L2、L3 会被拒并被告知直接把动作端出来。用户看到后一天没理的条目被撤时记"被无视"，从没被看到的不算（那是没送到）
- L4 的 R1 动作不问就落地，收件箱留一条带 `antevoro undo` 提示的状态，但只在范围内（10-31）：升 L4 的提议必须带机器能核对的范围（文件路径或分支名的 glob，可限仓库），daemon 落地前核对那只手改的每个文件或要删的分支名，范围外的照常端给你并带「L4 范围外」徽章和原因，`antevoro goal scope <id> <能力> '<JSON>'` 随时改；用户随时 `antevoro goal authority <id> <能力> <L0-L4>` 手动调、`antevoro goal drop <id>` 归档；总目标升了小目标跟着升
- 阶段门：`antevoro guard ceiling <L0-L4|off> [7d|时刻]` 给所有目标、全部能力设有效等级的上限；目标自己的等级不动，到期自动解除并留一条状态；拒绝理由写明是用户设的门，心智连 `request_guard_change` 都申请不了它；回放按守卫经历把上限重放到那一刻。阶段 II 第一周用 L1
- 密钥与常驻：模型 key 放 `~/.antevoro/secrets/<环境变量名>`（0600，`antevoro secrets set` 从 stdin 写），daemon 只把它交给 app-server 的进程环境，自己的环境里没有，手、机器验证、shell 配方拿不到，`secrets/` 也在禁读清单里；产品 CODEX_HOME 带全局 `shell_environment_policy`，心智与对手的 shell 里也 env 不出 key；心智、对手、回放这三种只读线程还带同一份凭据禁读清单（命名权限档），只读沙箱本身挡不住 `cat ~/.ssh`（10-30 实测）。`antevoro service install` 装成 launchd 用户代理（`KeepAlive`，plist 不含 key），daemon 自己写轮转日志，没接住的异常退出让 launchd 重拉
- 目标的账：每次唤醒 daemon 算出哪个小目标试用到期、哪个像做完了、哪个总目标两周没有被接受的产出、哪个可以提议升级，写进摘要让心智处理
- 记忆的账与自省的账（阶段 III 第二批，10-31）：每日整理的摘要多两节，由 daemon 算好的事实。记忆的账：30 天没被回想且可信度低于 0.7 的、来源引用（手、条目、经历、文件路径）已不存在的、同一标签下文字相近却一条多了否定或数字不同的候选对、取代链到了第几版、各层体积与库大小；自省的账：近 7 天唤醒数与没做任何决定的唤醒（按谁叫醒的分）、每个有用决定背后的唤醒数并和上周比、整理连续成功了几天、发出一天没人理的条目、每档投递的反应率与中位延迟、你通常几点看收件箱与现有的安静时段。daemon 只算不判：归档、取代、降可信度、取消触发器、提议 `quietHours` 都仍是心智经工具做的决定，章程整理一节写明每类账该动什么。平时心智用只读工具 `introspect(what, days)` 看同一份，你用 `antevoro memory review` 与 `antevoro metrics`
- CLI 经 unix socket（10-31）：`~/.antevoro/antevoro.sock`，一行一条 JSON-RPC（request、signal、ping），请求同步拿回执；daemon 不在跑时退回 `spool/` 文件队列，它一起来就先处理。桌面壳接同一个口
- 感知（阶段 III 第一批，10-31）：`perception/main.swift` 是一个不申请任何系统权限的助手，daemon 首次启动用 `xcrun swiftc` 编到 `~/.antevoro/bin/` 并监护；报前台应用、睡眠与唤醒、锁屏与解锁、键鼠空闲、全屏、浏览器当前标签（只在授过自动化权限时读，先静默查，绝不弹窗）、前台窗口标题（只在授过辅助功能权限时读，`antevoro perception grant-accessibility`，10-31）。排除名单（`[perception] excluded_apps`，默认密码管理器等）在助手里生效，被排除的应用连名字都不出进程。注意状态升到应用级：睡着、锁屏是离开，全屏或排除应用在前台是专注，刚睡醒、刚解锁是空档；活动账按分钟聚合进摘要（在哪些应用、站点、标签上花了多少分钟），保留 14 天。旁路手 `sidecar`：你正在改仓库时，心智可派手到你此刻工作状态的快照（含未提交改动）里跑测试、类型检查，快照可写但 commit 不了、用完即删，产物只能是 finding，`publish(decide)` 直接拒，档位最高 2；文件改动信号同一文件 10 分钟只报一次。睡醒：心智的超时从醒来重算、断线计数清零、被推迟的整理立刻补，出过错时先对网关做 TCP 握手，连不上就再等 5 分钟。暗醒（11-05）：合盖后系统每十几分钟自己醒几秒做维护，`pmset -g systemstate` 的能力行没有 Graphics，那一拍主循环什么都不做（不采样、不判"回来了"、不唤醒、不轮询飞书），两拍间隔超过 3 分钟当睡过一觉，心智与手的超时都扣掉这段
- 梯子四档各有各的出口：0 只在收件箱里、1 菜单栏的数字（`state/badge.txt`）、2 终端空档一行（`antevoro hook zsh` 的 precmd 钩子读 `state/line.txt`，顺带发 `shell.opened`）、3 投流（飞书私聊或通知中心静默档，`[nudge]` 配置）、4 横幅加声音（每天一条，兜底，不受注意状态限制）；注意力账本记每条用了哪档、多久后换来反应
- 投递是一条队列（11-18，D70）：心智给的是想要的档，此刻投到第几档由时钟按注意状态定；专注时先投到第 1 档，差的那截在下一个空档（回来、解锁、睡醒、开终端）补投，一个空档只响一次，每日上限用完的第二天接着投，用户看过就不再投。条目可带 `see_by`：到点还没被看到，下一个空档按第 3 档投一次。`hold_item` 压后的到点自动放回；`nudge_item` 给开着的条目换档、把"以后再说"的端回来。看没看到按"开过收件箱或点开过菜单栏"算，摘要和自省的账里"没送到"与"被无视"分开
- 菜单栏（11-16，11-18 改成能点头，D71）：daemon 把整份菜单渲染成 `state/menubar.txt`，SwiftBar 插件 `menubar/antevoro.1m.sh` 只管显示。点开逐条列出收件箱，每条一个子菜单：为什么现在、徽章、点头后会做什么，以及能直接点的反应（决定：同意 / 不要 / 我来接手 / 以后再说；发现：有用 / 多来点 / 已经知道 / 没用；问题：各选项），结果用一条通知回给你；R3 和"看改动"开终端。daemon 没心跳超过 3 分钟菜单栏亮警告并收起能点的反应。命令行同样能做：`antevoro react --id <id> <字母>`、`antevoro diff <n>`
- 默认总目标"帮助我"安装即有；用户立的目标并列
- 工作区信号源：用户工作树里的文件改动、新提交；外部看护进程可往 `spool/` 投任意信号（如 CI 失败），下次唤醒的摘要里有"其他信号"一节
- 落地配方八种：`git.merge`（R1，手的工作分支快进到出发分支）、`fs.apply`（R1，副本搬回普通目录）、`git.branch.delete`（R1）、`git.push`（无人共享的分支 R2 可撤，主分支或远端有别人提交的 R3 无撤）、`shell`（工作区内的目录里经沙箱跑一条命令，给撤销命令是 R2，否则 R3；后置条件是退出码与输出）、`http`（R3，主机要在 `[landing] allowed_hosts` 里）、`lark.send`（R2，以 lark-cli 的机器人身份发给用户会话列表里的群或人，24 小时内可撤回）、`agent`（R3，无撤销，在 `[landing] allowed_apps` 允许的某个应用里操作 GUI：感知助手以 `--desktop` 模式只伺候那一个应用，一条临时线程用六个 gui 工具按按钮、打字做一件事，做成的标志是界面上出现一段文字、由 daemon 自己核对；要辅助功能权限；计算器上 12 × 3 真跑通。11-06：confirm 只点头不动手，用户在电脑前或离开了但屏幕锁着等时排队（条目带「等你离开」），离开满 `takeover_after_min` 分钟才执行并盯着人（有真实键鼠事件就停手），做完留一条状态；被打断不是落地失败，条目带「被打断」等用户再 confirm，不降权威）；都要用户一个字母；落地后跑后置条件，不过就当场撤销并降权威
- 对手复核：R3 必过、等级还不够那个动作要的那一级时必过、R2 按 `adversaryR2Rate` 抽检、R1 只在目标快升 L4 时；另一家模型（`[models.adversary]`）起一次性只读线程，只拿配方、任务、diff 与 daemon 的测试结果，不拿手的报告，用 `verdict` 工具交裁决；通过带"对手✓"徽章，否决则不端给用户、战绩 +adversaryReject、相关能力降一级
- R3 要单独确认：`antevoro confirm <n>` 打印配方、要推的提交或命令、对手的理由，再读一次 Y 才执行；`react "nY"` 对 R3 不执行。能拦住你点头的只有你自己设的阶段门（权威上限）和紧急停止
- 撤销是真的：`antevoro undo [n]` 把分支拨回落地前，手的提交留在 `work/` 分支上不丢；分支被用户 checkout 时只在已跟踪文件干净时动；之后又前进过就拒绝自动拨回；撤销进经历、叫醒心智、战绩 +undo
- `antevoro status`（停止中与否、手、预算、守卫、注意状态、感知、飞书三路、下次会醒）、`antevoro metrics [today|7d]`（每个有用决定背后的唤醒数、点头/完成、发现已知率、候选确认率、小目标支持率、每档投递的反应率与中位延迟、专注时第 2 档以上的投递数、旁路发现被标 B 的比例、每日整理连续成功的天数、心智与手的 token；计算与心智整理时读的"自省的账"是同一份）
- `antevoro doctor`（11-17）：一次核对所有接线——密钥权限、网关握手、launchd、socket 与 spool、梯子每一档的接线与送达、钩子有没有被 `~/.zshrc` source、有没有菜单栏程序在读 badge、工作区 roots 与仓库。只读，断了的直接打出接上的命令
- `antevoro overview`（11-17）：总览一页——心智线程、阶段门、目标与战绩、手、收件箱与最老那条等了多久、下次会醒、近 7 天的账、工作区。`status` 说身体现状，`overview` 把"它在为你做什么"合在一页
- 回放：`antevoro replay <wakeId>` 从心智线程在那次唤醒之前 `thread/fork` 一条临时线程（前文一致、工具一样、章程与模型可换），喂同一份态势摘要，工作目录是按当时渲染的 `world.md`、`known.md`，工具由 daemon 从记录应答、读类工具按当时的记忆与权威应答、不执行、不留痕；按要点对比工具调用序列，结论分一致、决定一致、决定不同，报告落在 `wakes/<wakeId>/`。改章程、换模型、查漂移的尺
- 紧急停止（10-31）：`antevoro stop [为什么]` 打断正在进行的唤醒、停全部在跑的手，状态记在库里（重启仍停），徽章与 `status` 显示停止中；停着时不起任何唤醒（触发器不算触发过，解除后该响的立刻响）、不派手、不自动落地、你点的 Y 与 confirm 不执行（N、E、L、undo 照常）；`antevoro resume` 解除并叫醒心智看停着期间的信号。被你打断的唤醒不算断线
- 飞书信号（10-31）：经 lark-cli 的用户身份只读轮询三路。日程（接下来 36 小时，15 分钟一次）进摘要给结构性预见，新日程、改时间、20 分钟内开始各一条信号；正在开的会（2 分钟一次）让注意状态永远算专注，散会后三分钟是空档；有人在群里 @ 你（5 分钟一次）是显著度 2 的信号，@所有人是 1，自己发的不算，按消息 id 去重。这些信号不自己叫醒心智，心智可以订阅。缺 scope 的那一路不跑，收件箱留一条带 `antevoro lark grant` 的状态，授完自动撤掉
- 归来即停（10-31）：离开 10 分钟以上又回来，三分钟内是空档，正在跑的旁路手被安静地停掉（它看的是你离开前的快照），发一条 `user.returned`
- 身体的刹车：唤醒 8 分钟没有任何进展即打断；整理失败 10 分钟后重试；模型连不上时非紧急唤醒按 10、20、40、80 分钟退避（封顶 2 小时），用户说话仍立刻尝试，收件箱留一条、恢复即撤；落不了地的 Y 也进经历、也叫醒心智；撤掉的决定条目顺手清 worktree；daemon 重启后在跑的手接回线程并续跑（超时从接回重算），刚派出还在起线程的手不算重启残留；心智线程坏了（网关连续 400 到 systemError）立刻换新线程并补跑那次唤醒，不算断线

**端到端已验证：** 本地克隆上的完整链路；模拟仓库上跑了两轮，第二轮的第三幕走通了 R3：用户点名推 main → 心智申请 git L3（一条 decide）→ Y → 推送条目经对手复核（106 秒，理由四条、核过七项）→ 批量 Y 被拒 → `antevoro confirm 1` 预览后再 Y → 推送、后置条件、无撤销。对手探针三个构造案例全对（`experiments/adversary-probe/RESULTS.md`）。第一轮（`experiments/sim-shortlink/`，配合的用户）：33 次唤醒、10 只手、7 次落地全部正确。第二轮（`experiments/sim-round2/`，两个仓库、不配合的用户：N、E、undo、改 world.md、往 main 提交、away、整理换线程）：22 次唤醒、6 只手、2 次落地、1 次撤销拨回正确、权威两次自动降级两次经 decide 升回，用户写 prompt 0 次。两轮记录各在其目录的 `log.md`。

shell 配方也走通：打 tag（R2，带撤销命令，对手 68 秒通过）→ Y 在沙箱里执行 → `antevoro undo` 跑撤销命令、降权威（11-18 起降级不拦之后的点头，只让下一条同类动作先过对手）。

回放在第二轮模拟的唤醒上真跑了 12 次（`experiments/replay-probe/RESULTS.md`）：同一次唤醒连跑三次都"决定一致"；仓库后来变了的唤醒"决定不同"，理由就是现在的仓库状态；章程改一句，回放能看到它改走别的路。

用回放调了一次章程（`experiments/charter-tuning/RESULTS.md`，七个案例、四轮 60 次回放）：说理类的句子章程压得住（"点名的事不能自己撤"，5/6），形状类的句子压不住（"一只手一件事" 0/8、"一个意图只端一条" 0/8）。当时后者做成了 daemon 约束；2026-11-16 按"保护用户 vs 替模型想"重分（D68）：数任务描述里的编号、派手与端决定的权威拦截、schedule_wake 的到期/冷却/频率上限、试用期禁改向、remember 的来源必填、失败重端必须 replaces、手的 45 分钟墙钟超时都撤了；权威只管落地那一刻，手完成后的真实改动规模与基线漂移作为事实交给心智，机器验证改由 `dispatch_hand(verify_cmd)` 声明；自省的账加入通道状态（每档接线与送达分开算），每日整理同日去重。

第三轮（`experiments/sim-round3/log.md`，带着新约束跑）：一句话牵两个仓库，一拍派两只手、各自落地；用户离开 14 小时期间网关断线，身体的刹车每次打断但没有退避，92 次错误唤醒（已修）；第 3 档真投进通知中心 3 次，反应 16、4、13 分钟进了注意力账本；两次 R3 推送经对手与 confirm；伪造的 CI 红两次都先复现，一次找到真问题（Node 22 下 `node --test test/` 加载不了目录）。27 次真唤醒、5 只手、6 条决定全 Y、0 撤销。

第三轮第五幕（10-30）：一个不是 git 仓库的 `notes/` 目录，一句话让它整理待办，它派 `copy` 的手、端成 fs.apply；我在它准备期间往原文件加了一行，Y 时落地被拒（"原目录在准备之后被动过"），它重派一只手按最新内容重做、用 `replaces` 换掉失败的那条，Y 落地，`undo` 还原；再让它把三件事用飞书发给我自己：申请 messaging L2、L3 各一次，对手复核 152 秒通过，Y 真发到了飞书，`undo` 真撤回了。

第四轮（11-17 到 11-18，`experiments/sim-round4/log.md`，没演完）：state 与 script 触发器、投机。带出触发器的闩三处问题并修掉（D69）：停止期间条件翻转解除后不响、重启把一直成立的条件再报一遍、次数用完的脚本仍每分钟起沙箱。投机那一幕心智一拍派出两只各带验证命令的手（滑动窗口对令牌桶），两只都机器✓，端出一条决定并说明推荐哪个；用户的反应和 L4 自动落地没演。

真实运行 20 天（10-30 到 11-18，只读查库）：100 次唤醒、3080 万 token、29 条条目、0 个 Y；收件箱被打开 18 次，全在装机和联调的四天；第 3、4 档 0 次；一条准备好的安全修复等了 255 小时没人看到。问题不在准备，在最后一公里，于是有了 D70、D71、D72。

第五轮（11-18，`experiments/sim-round5/log.md`）：用户全天专注、从不主动开收件箱、main 一直在动。专注时发布的决定想要第 3 档、先投到第 1 档，用户一回来 16 秒后补到第 3 档；点开菜单栏 12 秒后记为看到，点"同意"时 main 已前进两个提交、工作树还有没提交的改动，daemon 变基、重跑验证、落地，从发布到落地 2 分 9 秒。第二条决定在用户离开时被清扫出变基冲突，心智被 `decide.stale` 叫醒、在新基线上重派手、用 `replaces` 换掉旧条目；用户说了一句几分钟后的截止时间，心智用 `nudge_item` 顶到第 4 档。9 次唤醒 0 出错。带出并修掉四处：心智写的验证命令 cd 到仓库绝对路径、验的是用户工作树；心智把第 3 档换来的反应记成第 1 档的功劳（摘要里补上每次投递的时刻）；已知冲突每拍重试；取代旧条目时投递重复记账。

常驻与密钥在临时数据目录上实测：`service install` 装上即起，`kill` 后 10 秒内 launchd 重拉并 `thread/resume`；把 shell 里的 key 去掉、只留 `secrets/`，唤醒照常成功；卸载后进程与 plist 都没了。

阶段 II 2026-10-30 17:49 起步（`~/work/corporate-web`，上限 L1 到 11-06）：第一天 7 次唤醒、2 只只读手、收件箱 4 条等反应、零次落地。暴露并修掉：只读手和心智的只读沙箱都读得到 appctl 令牌与 `~/.ssh`（禁读清单补齐并给所有只读线程）；重启后在跑的手没续跑挂到超时；心智线程被网关拒掉的 `content: null` reasoning 条目卡成每次 400（换新线程并补跑）；时刻显示成 UTC。

**下一步：** 用户 10-31 定感知、自治、记忆先做完。三批当天做完：第一批感知免费层、旁路、睡醒补跑；第二批记忆的账与自省的账、`introspect`（判据从 11-01 03:30 的整理起在真实库上验）；第三批飞书三路信号、开会算专注、归来即停、L4 范围机器化、紧急停止。第四批（更晚）补了三件后置项：unix socket 接口、窗口标题与辅助功能授权、`agent` 配方与桌面模式。11-05 清旧账：删掉 10-27 端到端的数据目录与 5186 个测试临时目录（测试现在退出时自删）、70 个提交 push；从四夜日志里查出暗醒问题并修掉（每夜一次心跳唤醒挂住、29 次假"回来了"）。要用户做的：`antevoro lark grant` 授 `calendar:calendar.event:read` 与 `vc:meeting.meetingevent:read`；`antevoro perception grant-accessibility` 给助手授辅助功能权限。剩：截图、闲时接管、桌面壳的推送订阅。阶段 II 第一周（到 11-06）同时在跑：对收件箱反应，首周判据（`docs/product-design.md` §3.4）在真实仓库上验。另：第 4 档的判断；unix socket 接口；`agent` 配方（GUI 落地）。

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

详见 `docs/architecture-v3.md`（v3.3）和 `docs/product-design.md`（v2.3）：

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
- D30 到 D59：产品核心判断（见 docs/product-design.md 与研究笔记 §B.1）

## License

UNLICENSED（私有项目）

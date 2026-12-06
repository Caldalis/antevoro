import { mkdirSync, existsSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Store } from '../store/repo.ts';
import type { Guard } from './guard.ts';
import { nextLocalTime } from './guard.ts';
import { defaultAuthority } from './tools/goals.ts';
import { ENV_EXCLUDE } from './worktree.ts';

// ~/.antevoro 的目录树、config.toml、章程同步；库里的默认目标与两条系统触发器（architecture-v3 §4.7、§6.6）。

export const CHARTER_SOURCE = fileURLToPath(new URL('../../charter/charter-v3.md', import.meta.url));
export const HAND_CHARTER_SOURCE = fileURLToPath(new URL('../../charter/hand-charter-v3.md', import.meta.url));
export const ADVERSARY_CHARTER_SOURCE = fileURLToPath(new URL('../../charter/adversary.md', import.meta.url));
export const DESKTOP_CHARTER_SOURCE = fileURLToPath(new URL('../../charter/desktop.md', import.meta.url));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export const DEFAULT_GOAL_ID = 'goal-help';
export const BOOTSTRAP_TRIGGER_ID = 'sys-bootstrap';
export const CONSOLIDATION_TRIGGER_ID = 'sys-consolidation';
export const DEEP_CONSOLIDATION_TRIGGER_ID = 'sys-consolidation-deep';
export const DAILY_CONSOLIDATION_WHY = '每日整理：让记忆更好用，给明天写交接';
export const DEEP_CONSOLIDATION_WHY = '每周深度整理：让记忆的结构和证据更可靠';

export function ensureInitialized(home: string): void {
  for (const d of ['codex', 'memory', 'state', 'worktrees', 'sidecars', 'bin', 'drafts', 'rounds', 'wakes', 'spool', 'spool/replies', 'backups', 'cli']) mkdirSync(join(home, d), { recursive: true });
  mkdirSync(join(home, 'secrets'), { recursive: true, mode: 0o700 });
  const configPath = join(home, 'config.toml');
  if (!existsSync(configPath)) {
    writeFileSync(configPath, `# antevoro 配置

# 模型按角色：chief 负责思考，hand 负责干活，adversary 负责复核。三个都要填
# 模型名和提供方名字由你的模型服务决定，提供方在 codex/config.toml 里定义（见那边的注释示例）
# [models.chief]
# model = "your-model"
# provider = "example"
# effort = "medium"
#
# [models.hand]
# model = "your-model"
# provider = "example"
#
# [models.adversary]
# model = "your-model"
# provider = "example"

[workspaces]
roots = ["~/work"]

# 感知的免费层（不申请任何系统权限）：前台应用、睡眠与锁屏、键鼠空闲、全屏、浏览器当前标签（只在你给过自动化权限时读：antevoro perception grant-browser）。
# 排除名单里的应用不产生任何信号、不进任何摘要；excluded_hosts 是浏览器里不记的站点
[perception]
enabled = true
browser = true
# 前台窗口标题要辅助功能权限（antevoro perception grant-accessibility，一次）；不想要设 false
titles = true
excluded_apps = ["1Password", "Bitwarden", "Passwords", "Keychain Access", "Wallet"]
excluded_hosts = []
# 主动看（look）：心智需要时读这几类窗口里看得见的文字（辅助功能树，不截图、不操作）。每一类单独开，默认全关
look_browser = false
look_terminal = false
look_editor = false
look_chat = false
look_other = false
# 截整个屏幕给它看（截某个应用的窗口只看上面那一类）
look_screen = false

[chief]
rotate = "daily"

# 梯子第 3 档：投进你已有的流。"notification" 是通知中心静默档；"lark" 是给你自己的飞书私聊（要 lark-cli 已登录）
[nudge]
tier3 = "notification"
# lark_user_id = "ou_xxx"

# 飞书信号源（经 lark-cli 的用户身份，只读）：日程给结构性预见、正在开的会算专注、有人 @ 你是一条信号。缺 scope 的那一路不跑，收件箱会说明要授哪个
[lark]
enabled = true
calendar = true
meetings = true
mentions = true
calendar_lookahead_hours = 36

# 手的网络：经 codex 的沙箱代理，任何公网域名的 HTTP(S) 都通、本机端口能监听；Docker、unix socket、私网 IP 字面量、原始 TCP 不通
# （2026-10-31 实测：手连上 Docker 守护进程就能挂载任意宿主目录，等于绕开沙箱）。真要让手用 Docker：allow_unix_sockets = ["~/.docker/run"]
[hands]
network_proxy = true
allow_unix_sockets = []

# 联网：心智与手的 web_search（经模型提供方托管的搜索）与 web_fetch（本机抓取，只 GET、不带登录状态、不连本机与内网）。
# 查询词与网址逐条记账（antevoro web 能看）；blocked_domains 按域名后缀挡，比如 "example.com" 也挡它的子域名
[web]
enabled = true
blocked_domains = []
max_calls_per_day = 400

# 执行范围：它落地时能碰什么。
# http 配方允许请求的主机名（支持 *.example.com；写 * 即公网上的任何主机，本机和内网写什么都不会连）
# agent 配方（经辅助功能操作 GUI，R3）允许操作的应用：写 bundle id（如 com.apple.calculator），或写 * 即任何应用
# 不许名单优先于允许名单：denied_hosts 按域名后缀挡（example.com 也挡 a.example.com），denied_apps 按应用名或 bundle id 挡，
# 感知的"不记的应用"（密码管理器那几个）自动并进 denied_apps，写 * 也碰不到
[landing]
allowed_hosts = []
denied_hosts = []
allowed_apps = []
denied_apps = []
# agent 配方只在你离开时执行（闲时接管）：注意状态变成离开（键鼠 10 分钟没动、屏幕没锁）之后再等这么多分钟才动手，你一回来它就停
takeover_after_min = 3

[guard]
max_chief_wakes_per_hour = 4
max_chief_silence_hours = 6
max_tool_calls_per_wake = 80
daily_tokens = 20_000_000
monthly_tokens = 300_000_000
consolidation_at = "03:30"
`);
  }
  // codex 自己的配置：提供方走 Responses API，key 由环境变量给。不碰 ~/.codex
  const codexConfig = join(home, 'codex', 'config.toml');
  if (!existsSync(codexConfig)) {
    writeFileSync(codexConfig, `# antevoro 自己的 CODEX_HOME（architecture-v3 §3.3）。不碰 ~/.codex。
# 密钥不写在这里：由 env_key 指向的环境变量提供。
#
# 模型和提供方：和 config.toml 里 [models.*] 填的一致
# model = "your-model"
# model_provider = "example"

sandbox_mode = "read-only"
approval_policy = "never"
# codex 默认给每条线程带一个提供方托管的 web_search（2026-11-23 实测：网关真会去搜），它绕过联网的开关、黑名单与记账。
# 联网只走 antevoro 自己的 web_search、web_fetch（D76），这里关掉；不关，网关还会把同名工具当冲突整条拒掉
web_search = "disabled"

[features]
hooks = false
# codex 自带的 goals 功能会注册一个内建 update_goal 工具，和心智的 update_goal 同名，调用会被它截走（0.162.1 实测）。关掉。
goals = false
memories = false

# 密钥只给 provider 用：任何线程（心智、对手、回放，手另有自己的权限档）的 shell 里都剔掉带 key、token 的环境变量（2026-10-30 实测：不写这条心智的 shell 能 env 出 key）
[shell_environment_policy]
exclude = [${ENV_EXCLUDE.map((p) => JSON.stringify(p)).join(', ')}]

# 提供方配置示例（OpenAI 兼容接口）：
# [model_providers.example]
# name = "Example"
# base_url = "https://api.example.com/v1"
# env_key = "EXAMPLE_API_KEY"
# wire_api = "responses"
# stream_idle_timeout_ms = 180000
# request_max_retries = 4
# stream_max_retries = 4
`);
  }
  ensureCodexFeatures(codexConfig);
  ensureCodexEnvPolicy(codexConfig);
  ensureCodexWebSearchOff(codexConfig);
  // 旧版留下的东西：world.md、known.md 现在是渲染视图；decision-set.schema.json 是第 0 步的残留
  const stale = join(home, 'memory', 'decision-set.schema.json');
  if (existsSync(stale)) rmSync(stale, { force: true });
  syncCharter(join(home, 'memory'));
}

// codex 内建工具不能和心智的工具同名：goals 功能的 update_goal 会截走心智的调用。已有的配置缺这几行就补上
export const REQUIRED_CODEX_FEATURES: ReadonlyArray<[string, string]> = [['goals', 'false'], ['memories', 'false']];
export function ensureCodexFeatures(configPath: string): string[] {
  let text = readFileSync(configPath, 'utf8');
  const changed: string[] = [];
  const missing: string[] = [];
  for (const [key, value] of REQUIRED_CODEX_FEATURES) {
    const re = new RegExp(`^\\s*${key}\\s*=\\s*(\\S+)`, 'm');
    const sec = featuresSection(text);
    const m = re.exec(sec);
    if (m && m[1] === value) continue;
    if (m) text = text.replace(sec, sec.replace(re, `${key} = ${value}`));
    else missing.push(`${key} = ${value}`);
    changed.push(key);
  }
  if (missing.length) {
    text = /^\[features\]\s*$/m.test(text) ? text.replace(/^\[features\]\n/m, `[features]\n${missing.join('\n')}\n`) : `${text.replace(/\n*$/, '\n')}\n[features]\n${missing.join('\n')}\n`;
  }
  if (changed.length) writeFileSync(configPath, text);
  return changed;
}

// 已有的 CODEX_HOME 配置缺 [shell_environment_policy] 就补上：心智、对手、回放线程的 shell 里不能有 key
export function ensureCodexEnvPolicy(configPath: string): boolean {
  const text = readFileSync(configPath, 'utf8');
  if (/^\s*exclude\s*=/m.test(tableSection(text, 'shell_environment_policy'))) return false;
  const block = `[shell_environment_policy]\nexclude = [${ENV_EXCLUDE.map((p) => JSON.stringify(p)).join(', ')}]\n`;
  writeFileSync(configPath, /^\[shell_environment_policy\]\s*$/m.test(text) ? text.replace(/^\[shell_environment_policy\]\n/m, block) : `${text.replace(/\n*$/, '\n')}\n${block}`);
  return true;
}

// 已有的配置把 codex 托管的 web_search 关掉：顶层键要写在第一个表头之前
export function ensureCodexWebSearchOff(configPath: string): boolean {
  const text = readFileSync(configPath, 'utf8');
  const lines = text.split('\n');
  const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
  const top = firstTable < 0 ? lines : lines.slice(0, firstTable);
  const at = top.findIndex((l) => /^\s*web_search\s*=/.test(l));
  if (at >= 0 && /=\s*"disabled"/.test(top[at]!)) return false;
  const line = 'web_search = "disabled"   # 联网只走 antevoro 自己的 web_search、web_fetch（D76）';
  if (at >= 0) lines[at] = line;
  else lines.splice(firstTable < 0 ? lines.length : firstTable, 0, line, ...(firstTable < 0 ? [] : ['']));
  writeFileSync(configPath, lines.join('\n'));
  return true;
}

// 某一节的正文：从表头到下一个表头（或文件尾）
function tableSection(text: string, name: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^\\s*\\[${name}\\]\\s*$`).test(l));
  if (start < 0) return '';
  const body: string[] = [];
  for (const l of lines.slice(start + 1)) { if (/^\s*\[/.test(l)) break; body.push(l); }
  return body.join('\n');
}
const featuresSection = (text: string): string => tableSection(text, 'features');

// memory/charter.md 跟着仓库里的章程走。没被手改过才覆盖：.charter-installed 记着上次装进去的版本
function syncCharter(memoryDir: string): void {
  const target = join(memoryDir, 'charter.md');
  const stamp = join(memoryDir, '.charter-installed');
  const source = readFileSync(CHARTER_SOURCE, 'utf8');
  if (existsSync(target)) {
    const current = readFileSync(target, 'utf8');
    if (current === source) { writeFileSync(stamp, sha(source)); return; }
    const installed = existsSync(stamp) ? readFileSync(stamp, 'utf8').trim() : null;
    if (installed !== sha(current)) {
      console.warn('[init] memory/charter.md 被手动改过，没有覆盖。仓库里的章程更新了，需要的话自己合并');
      return;
    }
    console.log('[init] 更新 memory/charter.md 到仓库里的新版本');
  }
  writeFileSync(target, source);
  writeFileSync(stamp, sha(source));
}

// 默认总目标"帮助我"（D52）与两条系统触发器（D56）。幂等。
export function ensureStoreDefaults(store: Store, guard: Guard, now: Date): { firstRun: boolean } {
  let firstRun = false;
  if (!store.getGoal(DEFAULT_GOAL_ID)) {
    firstRun = true;
    store.insertGoal({
      id: DEFAULT_GOAL_ID, kind: 'top', by: 'system', statement: '帮助我', hypothesis: null, serves: [], tags: [], dependsOn: [], roots: [], state: 'active', priority: 99,
      budgetTokens: 5_000_000, authority: defaultAuthority(), record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 },
      history: [{ ts: now.toISOString(), by: 'system', patch: { state: 'active' }, why: '安装即有的默认总目标（D52）' }],
      createdAt: now.toISOString(), trialUntil: null, lastReportAt: null, lastAcceptedAt: null, note: '用户不提目标时它就是全部；提了就并列',
    });
  }
  const triggers = store.listTriggers();
  if (!triggers.some((t) => t.id === BOOTSTRAP_TRIGGER_ID)) {
    const delayMin = Number(process.env.ANTEVORO_BOOTSTRAP_DELAY_MIN ?? 20);   // 实验里可以缩短
    store.insertTrigger({
      id: BOOTSTRAP_TRIGGER_ID, by: 'system', goalId: null, why: '安装后第一次正式唤醒：了解这个用户的世界', when: { at: new Date(now.getTime() + delayMin * 60_000).toISOString() },
      deliver: 'chief', coalesceMs: 0, cooldownMs: 0, maxFires: 1, expiresAt: null, tokensPerFire: null, state: 'active', fires: 0, failures: 0, createdAt: now.toISOString(), lastFiredAt: null,
    });
  }
  if (!triggers.some((t) => t.id === CONSOLIDATION_TRIGGER_ID)) {
    const at = nextLocalTime(guard.values().consolidationAt, now);
    store.insertTrigger({
      id: CONSOLIDATION_TRIGGER_ID, by: 'system', goalId: null, why: DAILY_CONSOLIDATION_WHY, when: { every: '1d', anchor: at.toISOString() },
      deliver: 'chief', coalesceMs: 0, cooldownMs: 12 * 3_600_000, maxFires: null, expiresAt: null, tokensPerFire: null, state: 'active', fires: 0, failures: 0, createdAt: now.toISOString(), lastFiredAt: null,
    });
  }
  if (!triggers.some((t) => t.id === DEEP_CONSOLIDATION_TRIGGER_ID)) {
    // 每周一次的深度整理（周日、晚于当日整理 3 小时）：范围拉到整周，通读视图修结构、对照证据纠错
    const at = deepAnchor(nextLocalTime(guard.values().consolidationAt, now));
    store.insertTrigger({
      id: DEEP_CONSOLIDATION_TRIGGER_ID, by: 'system', goalId: null, why: DEEP_CONSOLIDATION_WHY, when: { every: '7d', anchor: at.toISOString() },
      deliver: 'chief', coalesceMs: 0, cooldownMs: 3 * 24 * 3_600_000, maxFires: null, expiresAt: null, tokensPerFire: null, state: 'active', fires: 0, failures: 0, createdAt: now.toISOString(), lastFiredAt: null,
    });
  }
  // 旧版手工插的触发器：user.told 现在是内建唤醒
  for (const t of triggers) if (t.id === 'user-told' || t.id === 'test-clock-wake') store.deleteTrigger(t.id);
  syncConsolidationTrigger(store, guard, now);
  return { firstRun };
}

// 每周深整理的锚点：下一个周日、每日整理之后 3 小时（当天已是周日的取下一周）
function weeklyAnchor(daily: Date): Date {
  const d = new Date(daily);
  d.setDate(d.getDate() + ((7 - d.getDay()) % 7 || 7));
  return d;
}
function deepAnchor(daily: Date): Date {
  return weeklyAnchor(new Date(daily.getTime() + 3 * 3_600_000));
}

// 守卫的 consolidationAt 改了（用户或经条目），整理触发器的锚点跟着动；系统触发器的文案也跟仓库里的章程走
export function syncConsolidationTrigger(store: Store, guard: Guard, now: Date): void {
  const t = store.listTriggers().find((x) => x.id === CONSOLIDATION_TRIGGER_ID);
  if (!t) return;
  if (t.why !== DAILY_CONSOLIDATION_WHY) store.updateTrigger(t.id, { why: DAILY_CONSOLIDATION_WHY });
  const deep = store.listTriggers().find((x) => x.id === DEEP_CONSOLIDATION_TRIGGER_ID);
  if (deep && deep.why !== DEEP_CONSOLIDATION_WHY) store.updateTrigger(deep.id, { why: DEEP_CONSOLIDATION_WHY });
  if (!('every' in t.when)) return;
  const want = nextLocalTime(guard.values().consolidationAt, now);
  const have = t.when.anchor ? new Date(t.when.anchor) : null;
  const sameClock = have && have.getHours() === want.getHours() && have.getMinutes() === want.getMinutes();
  if (sameClock) return;
  store.updateTrigger(t.id, { when: { every: t.when.every, anchor: want.toISOString() } });
  if (deep && 'every' in deep.when) store.updateTrigger(deep.id, { when: { every: deep.when.every, anchor: deepAnchor(want).toISOString() } });
}

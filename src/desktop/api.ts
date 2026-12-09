import type { AdversaryVerdict, Attention, Capability, Goal, GuardValues, Hand, ItemStatus, ItemType, Level, MemoryEntry, RLevel, ToolCallRecord, Trigger, TrustMode, WakeRecord } from '../shared/types.ts';

// 桌面端与桥接进程之间的约定：桥接进程（bridge/）按这里的形状应答，界面（ui/）按这里的形状画。
// 只有类型，不带任何运行时依赖，所以界面可以直接引用。

export type { AdversaryVerdict, Attention, Capability, Goal, GuardValues, Hand, ItemStatus, ItemType, Level, MemoryEntry, RLevel, ToolCallRecord, Trigger, TrustMode, WakeRecord };

export interface CeilingView { level: Level; until: string | null }

// 一个要交给 daemon 的动作的结果。queued：daemon 没在跑，请求留在队列里，它一启动就处理
export interface ActionResult { ok: boolean; detail: string; queued?: boolean }

export interface Overview {
  home: string;
  hasData: boolean;
  appVersion: string;
  daemon: { up: boolean; pid: number | null; version: string | null };
  halt: { at: string; why: string } | null;
  ceiling: CeilingView | null;
  attention: { state: Attention; idleMinutes: number | null };
  chief: { thread: string | null; rotations: number; awake: boolean; lastWake: { id: string; ts: string; endedWith: string | null; outcome: string | null } | null };
  pending: Array<{ reason: string; notBefore: string; tries: number; why: string }>;
  hands: { running: Array<{ id: string; state: string; what: string; where: string | null; startedAt: string | null }>; undisposed: number };
  inbox: { open: number; held: number; byType: Partial<Record<ItemType, number>>; oldestPublishedAt: string | null };
  budget: { dayTokens: number; dailyTokens: number; monthTokens: number; monthlyTokens: number; wakesThisHour: number; maxWakesPerHour: number };
  nextWake: { at: string; why: string } | null;
  week: { wakes: number; wakesWithoutDecision: number; wakesPerUsefulDecision: number | null; published: number; reacted: number; landed: number; undone: number; streakDays: number; tokensChief: number; tokensHands: number };
  goals: { top: number; small: number; trial: number };
  perception: string;
  plugins: string[];
  repos: string[];
}

export interface ItemView {
  id: string;
  type: ItemType;
  status: ItemStatus;
  title: string;
  whyNow: string | null;
  detail: string | null;
  badges: string[];
  rLevel: RLevel | null;
  capability: Capability | null;
  options: string[] | null;
  goalId: string | null;
  goal: string | null;
  publishedAt: string | null;
  nudgedAt?: string | null;
  unseen?: boolean;
  heldUntil: string | null;
  reaction: string | null;
  reactedAt: string | null;
  undoneAt: string | null;
  recipe: { kind: string; describe: string; canDiff: boolean; desktop: boolean } | null;
  gatedBy: Level | null;                 // 你设的权威上限压着：点头也不会落地
  adversary: AdversaryVerdict | null;
  confirm: Array<{ label: string; text: string }> | null;   // 不可撤销的动作：确认前要看的全貌，分好了段（会执行什么、命令或正文）
  canUndo: boolean;
}

export interface InboxData { open: ItemView[]; recent: ItemView[] }

export interface ReactOutcome { reaction: string; title: string; ok: boolean; detail: string }

export type TellResult =
  | { state: 'done'; wakeId: string; seconds: number; did: string[]; said: string | null; items: Array<{ id: string; type: string; title: string }> }
  | { state: 'failed'; error: string; retryAt: string | null; offline: boolean; did: string[] }
  | { state: 'deferred'; until: string; why: string }
  | { state: 'dropped'; why: string }
  | { state: 'halted'; why: string }
  | { state: 'sent' }
  | { state: 'queued' }
  | { state: 'unknown'; why: string };

export interface GoalsData { goals: Goal[]; ceiling: CeilingView | null }

export interface WakeDetail { wake: WakeRecord; digest: string | null; toolCalls: ToolCallRecord[]; replays: Array<{ ts: string; verdict: string; model: string; calls: number; originalCalls: number; tokens: number; endedWith: string; text: string }> }

export interface TriggerView { trigger: Trigger; live: boolean; spent: 'active' | 'disabled' | 'exhausted' | 'expired' | '用完' | '过期'; kind: string; nextAt: string | null }

export interface ActivityData { wakes: WakeRecord[]; hands: Hand[]; triggers: TriggerView[]; toolCalls: ToolCallRecord[] }

export interface MemoryDetail { entry: MemoryEntry; chain: MemoryEntry[] }

export interface MemoryReviewView {
  stale: Array<{ id: string; layer: MemoryEntry['layer']; confidence: number; idleDays: number }>;
  dangling: Array<{ id: string; ref: string; why: string }>;
  conflicts: Array<{ tag: string; a: string; b: string; why: string }>;
  chains: Array<{ id: string; versions: number; since: string }>;
  volume: { facts: number; experiences: number; superseded: number; archived: number; neverRecalled: number; episodes: number; signals: number; toolCalls: number; activityMinutes: number; dbMb: number };
  lines: string[];
}

export interface MetricsView {
  since: string;
  wakes: number;
  wakesWithoutDecision: number;
  wakesPerUsefulDecision: number | null;
  urgentWakes: number;
  noSleepWakes: number;
  items: { published: number; reacted: number; ignoredOrDropped: number };
  reactions: Record<string, number>;
  nodsPerCompleted: number | null;
  landed: number;
  undone: number;
  aRatio: number | null;
  candidateConfirmRate: number | null;
  smallGoalsSupported: { supported: number; total: number };
  tiers: Array<{ tier: number; delivered: number; reacted: number; medianDelayMin: number | null }>;
  focusedLoudDeliveries: number;
  sidecar: { findings: number; reacted: number; b: number };
  consolidation: { streakDays: number; lastOkAt: string | null; failed: number };
  tokens: { chief: number; hands: number; adversary: number; replay: number };
}

export interface GuardData { values: GuardValues; defaults: GuardValues; ceiling: CeilingView | null }

export interface ModelRoleView { model: string; provider: string; effort: 'low' | 'medium' | 'high' | 'xhigh' | null }

// config.toml 里界面能改的那部分。键名与文件里一致（蛇形），值是生效值（没写就是默认）
export interface ConfigData {
  path: string;
  exists: boolean;
  error: string | null;                  // 文件解析不了：界面只读，提示去改文件
  models: { chief: ModelRoleView; hand: ModelRoleView; adversary: ModelRoleView };
  workspaces: { roots: string[] };
  chief: { rotate: 'daily' | 'never' };
  perception: { enabled: boolean; browser: boolean; titles: boolean; excluded_apps: string[]; excluded_hosts: string[]; retention_days: number; look_browser: boolean; look_terminal: boolean; look_editor: boolean; look_chat: boolean; look_other: boolean; look_screen: boolean };
  nudge: { tier3: 'lark' | 'notification'; lark_chat_id: string; lark_user_id: string };
  hands: { network_proxy: boolean; allow_unix_sockets: string[] };
  landing: { allowed_hosts: string[]; denied_hosts: string[]; allowed_apps: string[]; denied_apps: string[]; takeover_after_min: number };
  web: { enabled: boolean; blocked_domains: string[]; max_calls_per_day: number };
  plugins: {
    gmail: { enabled: boolean; token_file: string; poll_every_min: number; exclude: string[]; max_per_hour: number };
    lark: { enabled: boolean; calendar: boolean; meetings: boolean; mentions: boolean; allow_tell: boolean; calendar_lookahead_hours: number; calendar_every_min: number; meetings_every_sec: number; mentions_every_min: number; exclude: string[]; max_per_hour: number };
  };
}

// 执行范围设置页的挑选器：这台机器上现在开着的普通应用（感知排除名单里的不列）
export interface RunningApp { bundle: string; name: string }

// 联网的账（D76）：心智与手查过什么、读过哪些网页
export interface WebCallView { id: string; ts: string; by: 'chief' | 'hand'; ref: string | null; kind: 'search' | 'fetch'; input: string; status: 'ok' | 'error' | 'rejected'; cached: boolean; why: string | null; title: string | null; sources: number; via: string | null; ms: number }
export interface WebData { enabled: boolean; usedToday: number; cap: number; calls: WebCallView[] }

export type ConfigValue = string | number | boolean | string[];
export interface ConfigChange { section: string; key: string; value: ConfigValue | null }   // null：删掉这一行，回到默认

export interface SecretRow { name: string; mode: string; bytes: number }

export interface ServiceData { installed: boolean; running: boolean; pid: number | null; lastExit: string | null; plist: string; log: string }

export interface CheckView { ok: boolean | null; name: string; note: string; fix: string | null }

export interface PerceptionData { describe: string; alive: boolean; browsers: Record<string, string>; accessibility: boolean | null; needsBrowserGrant: boolean }

export interface LarkData { lines: string[]; missingScopes: string[] }

// 感知插件的状态（daemon 写 state/plugins.json）与各自的查询、动作
export interface PluginBrief { name: string; label: string; health: string; line: string; enabled: boolean; queries: string[]; actions: string[] }
export interface PluginsData { lines: string[]; plugins: PluginBrief[] }

export interface DiffData { title: string; summary: string; text: string; truncated: boolean }

// 桥接进程推给界面的事件：daemon 的八类推送原样转发，外加连接状态
export interface BridgeEvent { kind: 'inbox' | 'wake' | 'hands' | 'attention' | 'signal' | 'halt' | 'gui' | 'perception' | 'daemon'; ts: string; data: Record<string, unknown> }

export type UpdateStatus = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'verifying' | 'downloaded' | 'error';
export type UpdateErrorCode = 'network' | 'rate_limited' | 'no_release' | 'no_asset' | 'invalid_url' | 'sha_fetch' | 'sha_mismatch' | 'download_incomplete' | 'open_failed' | 'unknown';

export interface UpdateRelease {
  version: string;
  tag: string;
  name: string;
  notes: string;
  publishedAt: string | null;
  releaseUrl: string;
  assetName: string;
  assetUrl: string;
  assetSize: number | null;
  sha256Url: string | null;
}

export interface UpdateState {
  packaged: boolean;
  currentVersion: string;
  autoCheck: boolean;
  skippedVersion: string | null;
  dismissedVersion: string | null;
  status: UpdateStatus;
  checkedAt: string | null;
  release: UpdateRelease | null;
  downloadedBytes: number;
  totalBytes: number | null;
  installerPath: string | null;
  verified: boolean;
  errorCode: UpdateErrorCode | null;
  errorDetail: string | null;
  errorPhase: 'check' | 'download' | null;
  releasesPageUrl: string;
  bannerVisible: boolean;
}

export type QuitBehavior = 'ask' | 'ui' | 'all';

export interface TrayItem {
  id: string;
  type: ItemType;
  title: string;
  whyNow: string | null;
  badges: string[];
  delivered: number;
  rLevel: RLevel | null;
  recipeDescribe: string | null;
  canDiff: boolean;
  gatedBy: Level | null;
  options: string[] | null;
  heldUntil: string | null;
}

export interface TrayState {
  daemonUp: boolean;
  serviceInstalled: boolean;
  halted: boolean;
  trust: TrustMode;
  ceiling: CeilingView | null;
  ambient: number;
  unread: number;
  items: TrayItem[];
  more: number;
  held: TrayItem[];
}

export interface Methods {
  'overview': { params: null; result: Overview };
  'inbox.list': { params: null; result: InboxData };
  'inbox.seen': { params: { ids: string[] }; result: null };
  'inbox.diff': { params: { itemId: string }; result: DiffData };
  'inbox.react': { params: { itemId: string; reaction: string; text?: string; note?: string }; result: ReactOutcome };
  'inbox.confirm': { params: { itemId: string; now: boolean }; result: ActionResult };
  'inbox.undo': { params: { itemId: string; note: string }; result: ActionResult };
  'tell': { params: { text: string }; result: TellResult };
  'goals.list': { params: null; result: GoalsData };
  'goals.add': { params: { statement: string }; result: ActionResult };
  'goals.patch': { params: { goalId: string; authority?: Partial<Record<Capability, Level>>; scope?: { capability: Capability; scope: Record<string, unknown> }; state?: 'archived' | 'paused' | 'active'; note: string }; result: ActionResult };
  'activity': { params: null; result: ActivityData };
  'wakes.get': { params: { id: string }; result: WakeDetail | null };
  'memory.list': { params: { query: string; layer: 'fact' | 'experience' | 'all'; includeInactive: boolean }; result: MemoryEntry[] };
  'memory.get': { params: { id: string }; result: MemoryDetail | null };
  'memory.review': { params: null; result: MemoryReviewView };
  'metrics': { params: { days: number | null }; result: MetricsView };
  'guard.get': { params: null; result: GuardData };
  'guard.set': { params: { values: Partial<GuardValues>; note: string }; result: ActionResult };
  'halt': { params: { why: string }; result: ActionResult };
  'resume': { params: null; result: ActionResult };
  'config.get': { params: null; result: ConfigData };
  'web.get': { params: null; result: WebData };
  'apps.running': { params: null; result: { apps: RunningApp[]; error: string | null } };
  'web.show': { params: { id: string }; result: { text: string } | null };
  'config.set': { params: { changes: ConfigChange[] }; result: ConfigData };
  'secrets.list': { params: null; result: SecretRow[] };
  'secrets.set': { params: { name: string; value: string }; result: SecretRow[] };
  'service.get': { params: null; result: ServiceData };
  'service.do': { params: { action: 'install' | 'restart' | 'uninstall' }; result: ActionResult };
  'service.stopAll': { params: null; result: { ok: boolean; stoppedLaunchd: boolean; stoppedPid: number | null } };
  'tray.state': { params: null; result: TrayState };
  'tray.opened': { params: null; result: null };
  'doctor': { params: null; result: CheckView[] };
  'perception.get': { params: null; result: PerceptionData };
  'perception.grant': { params: { what: 'browser' | 'accessibility' }; result: ActionResult };
  'lark.get': { params: null; result: LarkData };
  'plugins.get': { params: null; result: PluginsData };
  'lark.grant': { params: null; result: ActionResult };
  'language.set': { params: { language: 'en' | 'zh' }; result: { language: 'en' | 'zh' } };
}

export type MethodName = keyof Methods;

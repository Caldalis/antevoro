import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseToml, type TomlValue } from './toml.ts';

export interface ModelRole { model: string; provider: string; effort?: 'low' | 'medium' | 'high' | 'xhigh'; vision?: boolean }

// 梯子第 3 档走哪条流：飞书私聊（要 lark-cli 已登录，给 chat_id 或自己的 user_id）或通知中心静默档
export interface NudgeConfig { tier3: 'lark' | 'notification'; larkChatId: string | null; larkUserId: string | null }

// 感知的免费层（product-design §4.2、architecture §4.6）：前台应用、睡眠与锁屏、键鼠空闲、浏览器标签。排除名单里的应用不产生任何信号
// look：心智能主动读哪几类窗口里的文字（D77），每一类单独开，默认全关
export interface LookToggles { browser: boolean; terminal: boolean; editor: boolean; chat: boolean; other: boolean; screen: boolean }   // screen：截整个屏幕
export interface PerceptionConfig { enabled: boolean; browser: boolean; titles: boolean; excludedApps: string[]; excludedHosts: string[]; sampleSeconds: number; retentionDays: number; look: LookToggles }
export const DEFAULT_EXCLUDED_APPS = ['1Password', 'Bitwarden', 'Passwords', 'Keychain Access', 'Wallet'];

// 飞书信号源（阶段 III 第三批，经 lark-cli 用户身份只读）：日程给结构性预见，会议给注意状态，@ 你给心智订阅。缺 scope 就那一路不跑并在收件箱说明
export interface LarkConfig { enabled: boolean; calendar: boolean; meetings: boolean; mentions: boolean; calendarLookaheadHours: number; calendarEveryMin: number; meetingsEverySec: number; mentionsEveryMin: number }

// 联网（D76）：心智与手的 web_search、web_fetch。搜索经模型提供方托管的搜索，抓取在本机（只 GET、不带凭据、不连私网）；
// 黑名单按域名后缀；每天的次数上限算心智与手加起来、真发出去的；search_model 不填用手的模型
// 插件（src/daemon/plugins）：[plugins.<名字>] 里 enabled、exclude、max_per_hour 是通用的，其余原样交给插件当选项。enabled 不写：自带的默认开，用户放进来的默认不跑
export interface PluginConfig { enabled: boolean | null; exclude: string[]; maxPerHour: number; options: Record<string, unknown> }

export interface WebConfig { enabled: boolean; blockedDomains: string[]; maxCallsPerDay: number; searchModel: string | null; searchProvider: string | null; retentionDays: number }

export interface AntevoroConfig {
  home: string;
  models: { chief: ModelRole; hand: ModelRole; adversary: ModelRole };
  workspaces: { roots: string[]; excludedApps: string[] };
  chief: { rotate: 'daily' | 'never' };
  nudge: NudgeConfig;
  perception: PerceptionConfig;
  lark: LarkConfig;
  plugins: Record<string, PluginConfig>;
  web: WebConfig;
  hands: { networkProxy: boolean; allowUnixSockets: string[] };   // 手的网络经沙箱代理（D62）；要给手开 Docker 之类的 unix socket 自己列
  landing: { allowedHosts: string[]; deniedHosts: string[]; allowedApps: string[]; deniedApps: string[]; takeoverAfterMin: number };   // http 配方允许请求的主机、agent 配方允许操作的应用（bundle id），空即一律拒；agent 配方在你离开多少分钟后才动手
  guard: Record<string, number | string>;   // 覆盖 DEFAULT_GUARD 的键，snake_case 转 camelCase
}

// 数据目录。实验和多实例用 ANTEVORO_HOME 指到别处，互不污染
export const ANTEVORO_HOME = process.env.ANTEVORO_HOME?.replace(/^~(?=$|\/)/, homedir()) || join(homedir(), '.antevoro');

export const modelReady = (m: ModelRole): boolean => !!m.model && !!m.provider;

export function loadConfig(home = ANTEVORO_HOME): AntevoroConfig {
  const path = join(home, 'config.toml');
  const raw = existsSync(path) ? parseToml(readFileSync(path, 'utf8')) : {};
  const models = obj(raw.models);
  // 没有默认模型：用户没填就是空，真正用模型的地方（心智线程）给明确指引；手和对手没填就跟 chief 用同一个
  const role = (name: string, fallback?: ModelRole): ModelRole => {
    const r = obj(models[name]);
    return {
      model: str(r.model) ?? fallback?.model ?? '',
      provider: str(r.provider) ?? fallback?.provider ?? '',
      ...(str(r.effort) ? { effort: str(r.effort) as ModelRole['effort'] } : {}),
      vision: r.vision === true,   // 默认不回图：未知模型发图片会被上游 400，整条线程坏掉
    };
  };
  const ws = obj(raw.workspaces);
  const chief = obj(raw.chief);
  const nudge = obj(raw.nudge);
  const perception = obj(raw.perception);
  const hands = obj(raw.hands);
  const landing = obj(raw.landing);
  const lark = obj(raw.lark);
  const web = obj(raw.web);
  const num = (v: TomlValue | undefined, min: number, fallback: number): number => (typeof v === 'number' && v >= min ? v : fallback);
  const guard: Record<string, number | string> = {};
  for (const [k, v] of Object.entries(obj(raw.guard))) {
    if (typeof v === 'number' || typeof v === 'string') guard[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = v;
  }
  const chiefModel = role('chief');
  return {
    home,
    models: { chief: chiefModel, hand: role('hand', chiefModel), adversary: role('adversary', chiefModel) },
    workspaces: {
      roots: strs(ws.roots).map((p) => p.replace(/^~(?=$|\/)/, homedir())),
      excludedApps: strs(ws.excluded_apps),
    },
    chief: { rotate: str(chief.rotate) === 'never' ? 'never' : 'daily' },
    nudge: { tier3: str(nudge.tier3) === 'lark' ? 'lark' : 'notification', larkChatId: str(nudge.lark_chat_id) ?? null, larkUserId: str(nudge.lark_user_id) ?? null },
    perception: {
      enabled: perception.enabled !== false,
      browser: perception.browser !== false,
      titles: perception.titles !== false,
      // 旧配置把排除名单写在 [workspaces] 下：两处都认，默认名单总在
      excludedApps: [...new Set([...DEFAULT_EXCLUDED_APPS, ...strs(ws.excluded_apps), ...strs(perception.excluded_apps)])],
      excludedHosts: strs(perception.excluded_hosts),
      sampleSeconds: typeof perception.sample_seconds === 'number' && perception.sample_seconds >= 2 ? perception.sample_seconds : 5,
      retentionDays: typeof perception.retention_days === 'number' && perception.retention_days >= 1 ? perception.retention_days : 14,
      look: { browser: perception.look_browser === true, terminal: perception.look_terminal === true, editor: perception.look_editor === true, chat: perception.look_chat === true, other: perception.look_other === true, screen: perception.look_screen === true },
    },
    lark: {
      enabled: lark.enabled !== false, calendar: lark.calendar !== false, meetings: lark.meetings !== false, mentions: lark.mentions !== false,
      calendarLookaheadHours: num(lark.calendar_lookahead_hours, 1, 36), calendarEveryMin: num(lark.calendar_every_min, 1, 15), meetingsEverySec: num(lark.meetings_every_sec, 30, 120), mentionsEveryMin: num(lark.mentions_every_min, 1, 5),
    },
    plugins: parsePlugins(obj(raw.plugins), lark),
    web: {
      enabled: web.enabled !== false, blockedDomains: strs(web.blocked_domains), maxCallsPerDay: num(web.max_calls_per_day, 1, 400),
      searchModel: str(web.search_model) ?? null, searchProvider: str(web.search_provider) ?? null, retentionDays: num(web.retention_days, 1, 30),
    },
    hands: { networkProxy: hands.network_proxy !== false, allowUnixSockets: strs(hands.allow_unix_sockets) },
    landing: { allowedHosts: strs(landing.allowed_hosts), deniedHosts: strs(landing.denied_hosts), allowedApps: strs(landing.allowed_apps), deniedApps: strs(landing.denied_apps), takeoverAfterMin: Math.min(120, num(landing.takeover_after_min, 0, 3)) },
    guard,
  };
}

const obj = (v: TomlValue | undefined): Record<string, TomlValue> => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const str = (v: TomlValue | undefined): string | undefined => (typeof v === 'string' ? v : undefined);
const strs = (v: TomlValue | undefined): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

// 旧的 [lark] 段（桌面设置页写的还是它）映射到 plugins.lark：[plugins.lark] 里写了的优先
const LEGACY_LARK_KEYS = ['calendar', 'meetings', 'mentions', 'calendar_lookahead_hours', 'calendar_every_min', 'meetings_every_sec', 'mentions_every_min'];

function parsePlugins(raw: Record<string, TomlValue>, legacyLark: Record<string, TomlValue>): Record<string, PluginConfig> {
  const out: Record<string, PluginConfig> = {};
  for (const [name, v] of Object.entries(raw)) {
    const { enabled, exclude, max_per_hour: perHour, ...options } = obj(v);
    out[name] = { enabled: typeof enabled === 'boolean' ? enabled : null, exclude: strs(exclude), maxPerHour: typeof perHour === 'number' && perHour >= 1 ? Math.min(perHour, 600) : 30, options };
  }
  const old = Object.fromEntries(LEGACY_LARK_KEYS.filter((k) => legacyLark[k] !== undefined).map((k) => [k, legacyLark[k]]));
  const oldEnabled = typeof legacyLark.enabled === 'boolean' ? legacyLark.enabled : null;
  if (oldEnabled !== null || Object.keys(old).length) {
    const cur = out.lark ?? { enabled: null, exclude: [], maxPerHour: 30, options: {} };
    out.lark = { ...cur, enabled: cur.enabled ?? oldEnabled, options: { ...old, ...cur.options } };
  }
  return out;
}

import type { Capability, ItemType, Level } from '../api.ts';
import type { Lang } from '../../shared/lang.ts';
import { getLang } from './appearance.ts';

export const TYPE_ORDER: ItemType[] = ['decide', 'question', 'finding', 'candidate', 'status'];
export const CAPABILITIES: Capability[] = ['files_code', 'git', 'terminal', 'browser', 'messaging', 'calendar', 'desktop_gui', 'payments_publishing'];
export const LEVELS: Level[] = ['L0', 'L1', 'L2', 'L3', 'L4'];

const LABELS: Record<Lang, {
  type: Record<ItemType, string>;
  capability: Record<Capability, string>;
  level: Record<Level, string>;
  levelHelp: Record<Level, string>;
  ceiling: Record<Level, string>;
  ceilingHelp: Record<Level, string>;
  r: Record<string, string>;
  badge: Record<string, string>;
  reaction: Record<string, string>;
  goalState: Record<string, string>;
  handState: Record<string, string>;
  attention: Record<string, string>;
  ended: Record<string, string>;
}> = {
  en: {
    type: { decide: 'Decision', question: 'Question', finding: 'Finding', candidate: 'Proposed goal', status: 'Status' },
    capability: { files_code: 'Files & Code', git: 'Git', terminal: 'Terminal', browser: 'Browser', messaging: 'Messaging', calendar: 'Calendar', desktop_gui: 'Desktop GUI', payments_publishing: 'Payments & Publishing' },
    level: { L0: 'Observe only', L1: 'Review required', L2: 'Reversible approved', L3: 'Costly approved', L4: 'Auto-land' },
    levelHelp: {
      L0: 'Never approved yet. It can still observe, prepare, and present actions after adversary review.',
      L1: 'Not yet approved, or downgraded after an issue. Goes through adversary review before reaching you.',
      L2: 'You have approved one-click reversible actions in this category.',
      L3: 'You have approved costly or irreversible actions in this category.',
      L4: 'Reversible actions inside the defined scope land automatically, leaving an undoable record.',
    },
    ceiling: {
      L0: 'L0 · Observe only',
      L1: 'L1 · Prepare only',
      L2: 'L2 · Reversible only',
      L3: 'L3 · Ask every time',
      L4: 'L4 · No ceiling',
    },
    ceilingHelp: {
      L0: 'Read-only: no suggestions, preparation, or landing',
      L1: 'Can observe, suggest, and prepare; nothing lands even if approved',
      L2: 'One-click reversible actions can land on approval; costly ones cannot',
      L3: 'Anything can land on approval, but never automatically without asking',
      L4: 'No global cap',
    },
    r: { R1: 'Reversible', R2: 'Costly undo', R3: 'Irreversible' },
    badge: {
      '机器✓': 'Verified', '机器✗': 'Check failed', '未验证': 'Unverified',
      '对手✓': 'Reviewed', '对手✗': 'Review failed', '对手未裁': 'Unreviewed',
      '旁路': 'Sidecar', 'L4': 'Auto-landed', 'L4 范围外': 'Outside L4 scope', '闲时': 'Runs when away',
      '停止': 'Halted', '等你离开': 'Waiting until away', '正在执行': 'Running',
      'Verified': 'Verified', 'Check failed': 'Check failed', 'Unverified': 'Unverified',
      'Reviewed': 'Reviewed', 'Review failed': 'Review failed', 'Unreviewed': 'Unreviewed',
      'Sidecar': 'Sidecar', 'Auto-landed': 'Auto-landed', 'Outside L4 scope': 'Outside L4 scope',
    },
    reaction: { Y: 'Approved', N: 'Rejected', E: 'Taken over', L: 'Deferred', A: 'Already knew', B: 'Not useful', C: 'Useful', D: 'More like this', auto: 'Auto-landed' },
    goalState: { orienting: 'Orienting', active: 'Active', trial: 'Trial', paused: 'Paused', archived: 'Archived', done: 'Completed' },
    handState: { queued: 'Queued', working: 'Working', finished: 'Finished', blocked: 'Blocked', failed: 'Failed', stopped: 'Stopped', lost: 'Lost' },
    attention: { focused: 'Focused', gap: 'Available', away: 'Away' },
    ended: { sleep: 'Completed', no_sleep: 'Unclosed', error: 'Error' },
  },
  zh: {
    type: { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' },
    capability: { files_code: '文件与代码', git: 'Git', terminal: '终端命令', browser: '浏览器', messaging: '消息', calendar: '日历', desktop_gui: '桌面操作', payments_publishing: '支付与发布' },
    level: { L0: '只观察（未批过）', L1: '需复核（未批过）', L2: '批过可撤销的', L3: '批过有代价的', L4: '不问就做' },
    levelHelp: {
      L0: '这类动作你还没批过。它照样能看、能准备、能端给你，端之前先过一遍复核',
      L1: '这类动作你还没批过，或上次出过事被降了级。端给你之前先过一遍复核',
      L2: '你批过这类一键可撤销的动作',
      L3: '你批过这类有代价、不可撤销的动作',
      L4: '限定范围内的可撤销动作不问就做，做完留一条带撤销的记录',
    },
    ceiling: {
      L0: 'L0　只观察',
      L1: 'L1　仅准备不落地',
      L2: 'L2　仅限可撤销',
      L3: 'L3　均需确认',
      L4: 'L4　不设上限',
    },
    ceilingHelp: {
      L0: '只能看：不建议、不准备、不落地',
      L1: '可以看、建议、准备；任何改动你点了头也不落地',
      L2: '一键可撤销的动作点头后可以落地；有代价的不行',
      L3: '点头后都可以落地，但不会不问就做',
      L4: '等于不设上限',
    },
    r: { R1: '可撤销', R2: '撤销有代价', R3: '不可撤销' },
    badge: {
      '机器✓': '验证通过', '机器✗': '验证没过', '未验证': '没有验证',
      '对手✓': '复核通过', '对手✗': '复核没过', '对手未裁': '还没复核',
      '旁路': '顺手发现', 'L4': '自动落地', 'L4 范围外': '超出自动范围', '闲时': '等你离开时做',
      '停止': '已停止', '等你离开': '等你离开', '正在执行': '正在执行',
    },
    reaction: { Y: '同意', N: '不要', E: '我来接手', L: '以后再说', A: '已经知道', B: '没用', C: '有用', D: '有用，多来点', auto: '自动落地' },
    goalState: { orienting: '定向中', active: '进行中', trial: '试用期', paused: '暂停', archived: '已归档', done: '已完成' },
    handState: { queued: '排队', working: '在做', finished: '做完了', blocked: '卡住了', failed: '失败', stopped: '被停下', lost: '丢失' },
    attention: { focused: '专注中', gap: '有空档', away: '不在电脑前' },
    ended: { sleep: '正常结束', no_sleep: '没收尾', error: '出错' },
  },
};

export const labels = (lang: Lang = getLang()) => LABELS[lang] ?? LABELS.en;
export const typeLabel = (t: ItemType, lang: Lang = getLang()): string => labels(lang).type[t] ?? t;
export const capabilityLabel = (c: Capability, lang: Lang = getLang()): string => labels(lang).capability[c] ?? c;
export const levelLabel = (l: Level, lang: Lang = getLang()): string => labels(lang).level[l] ?? l;
export const levelHelp = (l: Level, lang: Lang = getLang()): string => labels(lang).levelHelp[l] ?? '';
export const ceilingLabel = (l: Level, lang: Lang = getLang()): string => labels(lang).ceiling[l] ?? l;
export const ceilingHelp = (l: Level, lang: Lang = getLang()): string => labels(lang).ceilingHelp[l] ?? '';
export const rLabel = (r: string, lang: Lang = getLang()): string => labels(lang).r[r] ?? r;
export const goalStateLabel = (s: string, lang: Lang = getLang()): string => labels(lang).goalState[s] ?? s;
export const handStateLabel = (s: string, lang: Lang = getLang()): string => labels(lang).handState[s] ?? s;
export const attentionLabel = (s: string, lang: Lang = getLang()): string => labels(lang).attention[s] ?? s;
export const endedLabel = (s: string, lang: Lang = getLang()): string => labels(lang).ended[s] ?? s;

export interface BadgeInfo { raw: string; label: string; tone: 'ok' | 'bad' | 'neutral' }
export function badgeInfos(badges: string[], lang: Lang = getLang()): BadgeInfo[] {
  const map = labels(lang).badge;
  return badges
    .filter((b) => !/^R[123]$/.test(b) && !b.startsWith('风险 ') && !/^risk /i.test(b))
    .map((raw) => {
      const label = map[raw] ?? raw;
      const tone = /✗|没过|失败|冲突|打断|failed|conflict|interrupted|rejected/i.test(raw) || /没过|失败|冲突|打断|failed/i.test(label)
        ? 'bad'
        : /✓|通过|verified|reviewed|passed|approved/i.test(raw)
          ? 'ok'
          : 'neutral';
      return { raw, label, tone };
    });
}

export function reactionLabel(r: string | null, lang: Lang = getLang()): string {
  if (!r) return '';
  if (r.startsWith('=0')) return lang === 'zh' ? '自己回答' : 'Custom answer';
  if (r.startsWith('=')) return lang === 'zh' ? '已回答' : 'Answered';
  return labels(lang).reaction[r] ?? r;
}

const p2 = (n: number): string => String(n).padStart(2, '0');

export function clock(iso: string | null | undefined, lang: Lang = getLang()): string {
  if (!iso) return '';
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso;
  const now = new Date();
  const hm = `${p2(t.getHours())}:${p2(t.getMinutes())}`;
  if (t.toDateString() === now.toDateString()) return lang === 'zh' ? `今天 ${hm}` : `Today ${hm}`;
  return `${t.getFullYear() === now.getFullYear() ? '' : `${t.getFullYear()}-`}${p2(t.getMonth() + 1)}-${p2(t.getDate())} ${hm}`;
}

export function span(ms: number, lang: Lang = getLang()): string {
  const m = Math.round(Math.abs(ms) / 60_000);
  if (lang === 'zh') {
    if (m < 1) return '不到 1 分钟';
    if (m < 60) return `${m} 分钟`;
    const h = Math.floor(m / 60);
    if (h < 48) return m % 60 && h < 6 ? `${h} 小时 ${m % 60} 分` : `${h} 小时`;
    return `${Math.floor(h / 24)} 天`;
  }
  if (m < 1) return '< 1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 && h < 6 ? `${h}h ${m % 60}m` : `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

export const ago = (iso: string | null | undefined, lang: Lang = getLang()): string => {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) return lang === 'zh' ? '刚刚' : 'just now';
  return lang === 'zh' ? `${span(diff, 'zh')}前` : `${span(diff, 'en')} ago`;
};

export const until = (iso: string | null | undefined, lang: Lang = getLang()): string => {
  if (!iso) return '';
  const diff = new Date(iso).getTime() - Date.now();
  return lang === 'zh' ? `${span(diff, 'zh')}后` : `in ${span(diff, 'en')}`;
};

export const tokens = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
export const percent = (x: number | null): string => (x === null ? '—' : `${Math.round(x * 100)}%`);
export const num = (x: number | null, digits = 1): string => (x === null ? '—' : Number.isInteger(x) ? String(x) : x.toFixed(digits));
export const seconds = (ms: number | null, lang: Lang = getLang()): string => {
  if (ms === null) return '—';
  if (lang === 'zh') return ms < 60_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60_000)} 分钟`;
  return ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`;
};

const CLI_HINTS_ZH: Array<[RegExp, string]> = [
  [/[；;，,]?\s*解除(用|：)\s*antevoro resume/g, ''],
  [/antevoro resume/g, '解除停止'],
  [/antevoro guard ceiling off/g, '设置 → 权限上限 里解除'],
  [/antevoro confirm <(序号|n)>/g, '收件箱里的"查看并确认"'],
  [/[。；，]?\s*要撤更早的一次[^。]*/g, ''],
  [/antevoro undo <(序号|n)>/g, '收件箱"处理过的"里的撤销'],
  [/antevoro doctor/g, '设置 → 运行 → 体检'],
  [/心智/g, '它'],
];

const CLI_HINTS_EN: Array<[RegExp, string]> = [
  [/[;,]?\s*(resume with|lift with|解除(用|：))\s*antevoro resume/gi, ''],
  [/antevoro resume/g, 'Resume'],
  [/antevoro guard ceiling off/g, 'Settings → Authority Ceiling'],
  [/antevoro confirm <(序号|n|index)>/gi, '"Review & confirm" in Inbox'],
  [/[。；，]?\s*要撤更早的一次[^。]*/g, ''],
  [/antevoro undo <(序号|n|index)>/gi, 'Undo under Inbox → Handled'],
  [/antevoro doctor/g, 'Settings → Service → Diagnostics'],
];

export const plainDetail = (s: string, lang: Lang = getLang()): string =>
  (lang === 'zh' ? CLI_HINTS_ZH : CLI_HINTS_EN).reduce((t, [re, to]) => t.replace(re, to), s).trim();

export const plainHints = (s: string, lang: Lang = getLang()): string =>
  (lang === 'zh' ? CLI_HINTS_ZH.slice(0, -1) : CLI_HINTS_EN)
    .reduce((t, [re, to]) => t.replace(re, to), s)
    .replace(/要你单独 confirm，批量 Y 不执行/g, lang === 'zh' ? '要你单独确认' : 'requires separate confirmation')
    .trim();

export const cx = (...parts: Array<string | false | null | undefined>): string => parts.filter(Boolean).join(' ');

export function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return args ? String(args) : '';
  const entries = Object.entries(args as Record<string, unknown>).filter(([, v]) => v !== null && v !== undefined && v !== '');
  if (!entries.length) return '';
  const prefer = ['title', 'what', 'why', 'text', 'statement', 'query', 'reason', 'note', 'item_id', 'goal_id', 'hand_id'];
  const sorted = [...entries].sort(([a], [b]) => {
    const ia = prefer.indexOf(a), ib = prefer.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return sorted.slice(0, 3).map(([k, v]) => {
    const raw = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : JSON.stringify(v);
    const short = raw.length > 64 ? `${raw.slice(0, 63)}…` : raw;
    return sorted.length === 1 && typeof v === 'string' ? short : `${k}: ${short}`;
  }).join(' · ');
}

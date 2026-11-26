import type { Capability, ItemType, Level } from '../api.ts';
import { optionLetter } from '../../shared/options.ts';

// 给人看的名字和数字的写法。界面上不出现内部代号以外的术语：等级、类别都配一句人话。

export const TYPE_ORDER: ItemType[] = ['decide', 'question', 'finding', 'candidate', 'status'];
export const TYPE_LABEL: Record<ItemType, string> = { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' };

export const CAPABILITIES: Capability[] = ['files_code', 'git', 'terminal', 'browser', 'messaging', 'calendar', 'desktop_gui', 'payments_publishing'];
export const CAPABILITY_LABEL: Record<Capability, string> = { files_code: '文件与代码', git: 'Git', terminal: '终端命令', browser: '浏览器', messaging: '消息', calendar: '日历', desktop_gui: '桌面操作', payments_publishing: '支付与发布' };

export const LEVELS: Level[] = ['L0', 'L1', 'L2', 'L3', 'L4'];
export const LEVEL_LABEL: Record<Level, string> = { L0: '只观察（未批过）', L1: '需复核（未批过）', L2: '批过可撤销的', L3: '批过有代价的', L4: '不问就做' };
export const LEVEL_HELP: Record<Level, string> = {
  L0: '这类动作你还没批过。它照样能看、能准备、能端给你，端之前先过一遍复核',
  L1: '这类动作你还没批过，或上次出过事被降了级。端给你之前先过一遍复核',
  L2: '你批过这类一键可撤销的动作',
  L3: '你批过这类有代价、不可撤销的动作',
  L4: '限定范围内的可撤销动作不问就做，做完留一条带撤销的记录',
};

// 权限上限：所有目标、全部类别的等级都不超过它
export const CEILING_LABEL: Record<Level, string> = {
  L0: 'L0　只观察',
  L1: 'L1　仅准备不落地',
  L2: 'L2　仅限可撤销',
  L3: 'L3　均需确认',
  L4: 'L4　不设上限',
};
export const CEILING_HELP: Record<Level, string> = {
  L0: '只能看：不建议、不准备、不落地',
  L1: '可以看、建议、准备；任何改动你点了头也不落地',
  L2: '一键可撤销的动作点头后可以落地；有代价的不行',
  L3: '点头后都可以落地，但不会不问就做',
  L4: '等于不设上限',
};

export const R_LABEL: Record<string, string> = { R1: '可撤销', R2: '撤销有代价', R3: '不可撤销' };

// 条目上的标记：内部写法换成人话，等级那个单独显示所以去掉
const BADGE_LABEL: Record<string, string> = { '机器✓': '验证通过', '机器✗': '验证没过', '未验证': '没有验证', '对手✓': '复核通过', '对手✗': '复核没过', '对手未裁': '还没复核', '旁路': '顺手发现', 'L4': '自动落地', 'L4 范围外': '超出自动范围', '闲时': '等你离开时做' };
export const badgeLabels = (badges: string[]): string[] => badges.filter((b) => !/^R[123]$/.test(b) && !b.startsWith('风险 ')).map((b) => BADGE_LABEL[b] ?? b);

export const REACTION_LABEL: Record<string, string> = { Y: '同意', N: '不要', E: '我来接手', L: '以后再说', A: '已经知道', B: '没用', C: '有用', D: '有用，多来点', auto: '自动落地' };
export const reactionLabel = (r: string | null): string => (!r ? '' : r.startsWith('=0') ? '自己回答' : r.startsWith('=') ? `选了方案 ${optionLetter(Number(r.slice(1)))}` : REACTION_LABEL[r] ?? r);

export const GOAL_STATE_LABEL: Record<string, string> = { orienting: '定向中', active: '进行中', trial: '试用期', paused: '暂停', archived: '已归档', done: '已完成' };
export const HAND_STATE_LABEL: Record<string, string> = { queued: '排队', working: '在做', finished: '做完了', blocked: '卡住了', failed: '失败', stopped: '被停下', lost: '丢失' };
export const ATTENTION_LABEL: Record<string, string> = { focused: '专注中', gap: '有空档', away: '不在电脑前' };
export const ENDED_LABEL: Record<string, string> = { sleep: '正常结束', no_sleep: '没收尾', error: '出错' };

const p2 = (n: number): string => String(n).padStart(2, '0');

export function clock(iso: string | null | undefined): string {
  if (!iso) return '';
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso;
  const now = new Date();
  const hm = `${p2(t.getHours())}:${p2(t.getMinutes())}`;
  if (t.toDateString() === now.toDateString()) return `今天 ${hm}`;
  return `${t.getFullYear() === now.getFullYear() ? '' : `${t.getFullYear()}-`}${p2(t.getMonth() + 1)}-${p2(t.getDate())} ${hm}`;
}

export function span(ms: number): string {
  const m = Math.round(Math.abs(ms) / 60_000);
  if (m < 1) return '不到 1 分钟';
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 && h < 6 ? `${h} 小时 ${m % 60} 分` : `${h} 小时`;
  return `${Math.floor(h / 24)} 天`;
}

export const ago = (iso: string | null | undefined): string => (iso ? (Date.now() - new Date(iso).getTime() < 60_000 ? '刚刚' : `${span(Date.now() - new Date(iso).getTime())}前`) : '');
export const until = (iso: string | null | undefined): string => (iso ? `${span(new Date(iso).getTime() - Date.now())}后` : '');

export const tokens = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
export const percent = (x: number | null): string => (x === null ? '—' : `${Math.round(x * 100)}%`);
export const num = (x: number | null, digits = 1): string => (x === null ? '—' : Number.isInteger(x) ? String(x) : x.toFixed(digits));
export const seconds = (ms: number | null): string => (ms === null ? '—' : ms < 60_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60_000)} 分钟`);

// antevoro 的回执原本是写给命令行看的：把里面的命令换成界面上的说法
const CLI_HINTS: Array<[RegExp, string]> = [
  [/[；;，,]?\s*解除(用|：)\s*antevoro resume/g, ''],
  [/antevoro resume/g, '解除停止'],
  [/antevoro guard ceiling off/g, '设置 → 权限上限 里解除'],
  [/antevoro confirm <(序号|n)>/g, '收件箱里的"查看并确认"'],
  [/[。；，]?\s*要撤更早的一次[^。]*/g, ''],
  [/antevoro undo <(序号|n)>/g, '收件箱"处理过的"里的撤销'],
  [/antevoro doctor/g, '设置 → 运行 → 体检'],
  [/心智/g, '它'],
];
export const plainDetail = (s: string): string => CLI_HINTS.reduce((t, [re, to]) => t.replace(re, to), s).trim();
// 条目正文里只换命令的说法，不动别的字：正文有一部分是它自己写的
export const plainHints = (s: string): string => CLI_HINTS.slice(0, -1).reduce((t, [re, to]) => t.replace(re, to), s).replace(/要你单独 confirm，批量 Y 不执行/g, '要你单独确认').trim();

export const cx = (...parts: Array<string | false | null | undefined>): string => parts.filter(Boolean).join(' ');

// 把工具调用参数缩成人类易读的短摘要，避免一行堆满原始 JSON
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

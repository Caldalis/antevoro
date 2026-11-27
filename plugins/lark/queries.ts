import type { LarkQuery } from './cli.ts';
import { isoLocal, str } from './cli.ts';

// 反向通道：心智经 plugin_query 回头查上下文。全是 lark-cli 的只读命令；id 先校验再拼进参数，自由文本用 --flag=值 的写法，不会被当成别的参数

const ID = /^(om|omt|oc|ou)_[A-Za-z0-9]{6,64}$/;
const USER = /^ou_[A-Za-z0-9]{6,64}$/;
const WHO = /^(me|ou_[A-Za-z0-9]{6,64})$/;
const MINUTE = /^[a-z0-9]{8,64}$/;
const PAGE = /^[A-Za-z0-9_=+/-]{1,200}$/;
const PARTS = ['summary', 'todo', 'chapter', 'keyword'];
export type Reply = { ok: true; data: unknown } | { ok: false; error: string };

const size = (v: unknown, max = 50): string => String(typeof v === 'number' && v >= 1 ? Math.min(max, Math.floor(v)) : 20);
const paging = (p: Record<string, unknown>): string[] => { const t = str(p.page_token); return [`--page-size=${size(p.limit, 30)}`, ...(t && PAGE.test(t) ? [`--page-token=${t}`] : [])]; };
const minuteOf = (x: string): string => x.split(/[?#]/)[0]!.split('/').filter(Boolean).pop() ?? '';
const when = (v: unknown): string | null => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isNaN(t) ? null : isoLocal(new Date(t)); };
const range = (p: Record<string, unknown>): string[] => { const a = when(p.start), b = when(p.end); return [...(a ? [`--start=${a}`] : []), ...(b ? [`--end=${b}`] : [])]; };
const ids = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map((x) => String(x).trim()).filter(Boolean);

function build(op: string, p: Record<string, unknown>): string[] | string {
  const n = `--page-size=${size(p.limit)}`;
  if (op === 'chat_messages') {
    const chat = str(p.chat_id), user = str(p.user_id);
    if (!chat === !user) return '给 chat_id 或 user_id，二选一';
    const id = (chat ?? user)!;
    if (!ID.test(id)) return 'id 的格式不对：会话是 oc_xxx，用户是 ou_xxx';
    return ['im', '+chat-messages-list', '--as', 'user', chat ? `--chat-id=${id}` : `--user-id=${id}`, ...range(p), n, '--order=desc', '--no-reactions'];
  }
  if (op === 'message') {
    const list = ids(p.message_ids).slice(0, 20);
    if (!list.length || !list.every((x) => ID.test(x))) return 'message_ids 要是 om_xxx 的数组，最多 20 个';
    return ['im', '+messages-mget', '--as', 'user', `--message-ids=${list.join(',')}`, '--no-reactions'];
  }
  if (op === 'thread') {
    const t = str(p.thread);
    if (!t || !ID.test(t)) return 'thread 要是 om_xxx 或 omt_xxx';
    return ['im', '+threads-messages-list', '--as', 'user', `--thread=${t}`, n, '--order=asc', '--no-reactions'];
  }
  if (op === 'search') {
    const q = str(p.query)?.slice(0, 100);
    if (!q) return '要给 query';
    const chat = str(p.chat_id), senders = ids(p.sender);
    if ((chat && !ID.test(chat)) || !senders.every((x) => ID.test(x))) return 'chat_id 要是 oc_xxx，sender 要是 ou_xxx';
    return ['im', '+messages-search', '--as', 'user', `--query=${q}`, ...(chat ? [`--chat-id=${chat}`] : []), ...(senders.length ? [`--sender=${senders.join(',')}`] : []), ...range(p), n, '--no-reactions'];
  }
  if (op === 'chats') {
    const q = str(p.query)?.slice(0, 100);
    if (!q) return '要给 query（群名或成员名关键词）';
    return ['im', '+chat-search', '--as', 'user', `--query=${q}`, `--page-size=${size(p.limit)}`];
  }
  if (op === 'meeting_search') {
    const q = str(p.query)?.slice(0, 100), time = range(p), org = ids(p.organizer), who = ids(p.participant);
    if (!q && !time.length && !org.length && !who.length) return '至少给 query、start、end、organizer、participant 里的一个';
    if (![...org, ...who].every((x) => USER.test(x))) return 'organizer、participant 要是 ou_xxx';
    return ['vc', '+search', '--as', 'user', ...(q ? [`--query=${q}`] : []), ...time, ...(org.length ? [`--organizer-ids=${org.join(',')}`] : []), ...(who.length ? [`--participant-ids=${who.join(',')}`] : []), ...paging(p)];
  }
  if (op === 'minutes_search') {
    const q = str(p.query)?.slice(0, 100), owner = ids(p.owner), who = ids(p.participant);
    if (![...owner, ...who].every((x) => WHO.test(x))) return 'owner、participant 要是 me 或 ou_xxx';
    return ['minutes', '+search', '--as', 'user', ...(q ? [`--query=${q}`] : []), ...range(p), ...(owner.length ? [`--owner-ids=${owner.join(',')}`] : []), ...(who.length ? [`--participant-ids=${who.join(',')}`] : []), ...paging(p)];
  }
  if (op === 'minute') {
    const tokens = ids(p.minute_tokens ?? p.minute_token).map((x) => minuteOf(x)).slice(0, 5);
    if (!tokens.length || !tokens.every((x) => MINUTE.test(x))) return 'minute_tokens 要是妙记 token（或妙记链接）的数组，最多 5 个';
    const asked = ids(p.parts), parts = asked.length ? asked : ['summary', 'todo'];
    if (!parts.every((x) => PARTS.includes(x))) return `parts 只能从 ${PARTS.join('、')} 里选`;
    return ['minutes', '+detail', '--as', 'user', `--minute-tokens=${tokens.join(',')}`, ...parts.map((x) => `--${x}`)];
  }
  return `没有叫 ${op} 的查询`;
}

// 排除名单：结果里会话名或发送者名命中的消息整条丢掉；会议、妙记按标题和所有者那段文字认（只能按结果里带的字段认）
function dropExcluded(v: unknown, exclude: string[]): unknown {
  const ex = exclude.filter(Boolean).map((x) => x.toLowerCase());
  if (!ex.length) return v;
  const hit = (s: unknown): boolean => typeof s === 'string' && ex.some((x) => s.toLowerCase().includes(x));
  const isHit = (i: unknown): boolean => {
    const r = i as Record<string, unknown> | null;
    if (!r || typeof r !== 'object') return false;
    if ('message_id' in r) return hit(r.chat_name) || hit((r.sender as Record<string, unknown> | undefined)?.name);
    if ('display_info' in r) return hit(r.display_info);
    if ('minute_token' in r) return hit(r.title);
    return 'chat_id' in r && (hit(r.chat_name) || hit(r.name));
  };
  const walk = (x: unknown, depth: number): unknown => {
    if (depth > 6 || !x || typeof x !== 'object') return x;
    if (Array.isArray(x)) return x.filter((i) => !isHit(i)).map((i) => walk(i, depth + 1));
    return Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([k, val]) => [k, walk(val, depth + 1)]));
  };
  return walk(v, 0);
}

export async function runQuery(query: LarkQuery, exclude: string[], op: string, params: Record<string, unknown>): Promise<Reply> {
  const args = build(op, params);
  if (typeof args === 'string') return { ok: false, error: args };
  const r = await query(args);
  if (!r.ok) return { ok: false, error: r.error?.missingScopes.length ? `缺授权，让用户在终端跑：lark-cli auth login --scope '${r.error.missingScopes.join(' ')}'` : r.error?.message ?? 'lark-cli 失败' };
  return { ok: true, data: dropExcluded(r.data, exclude) };
}

import type { Store } from '../store/repo.ts';
import type { ToolCallRecord } from '../shared/types.ts';
import type { Lang } from '../shared/lang.ts';
import { localTime } from '../shared/time.ts';

// 用户说的一句话有回音（architecture-v3 §8.3，D75）。`antevoro tell` 不再打印一句"已交给 daemon"就结束：
// 身体记着这句话被哪次唤醒带走，那次唤醒结束时把心智做了什么、睡前说了什么回给还在等的人；被守卫挡下、推迟、停着，也当场说明。
// 不是聊天：回的是这一次唤醒的结果，之后的事仍然走收件箱和梯子。

export interface ToldItem { id: string; type: string; title: string; whyNow: string | null; options: string[] | null; rLevel: string | null; badges: string[] }
export type TellReply =
  | { state: 'done'; wakeId: string; seconds: number; did: string[]; said: string | null; items: ToldItem[] }
  | { state: 'failed'; wakeId: string | null; error: string; retryAt: string | null; offline?: boolean; did: string[] }
  | { state: 'deferred'; until: string; why: string }
  | { state: 'dropped'; why: string }
  | { state: 'halted'; why: string };

interface Waiter { reason: string; resolve: (r: TellReply) => void }

export class Tells {
  private waiting: Waiter[] = [];   // 还没被哪次唤醒带走
  private bound: Waiter[] = [];     // 被正在进行的那次唤醒带着

  wait(reason: string): Promise<TellReply> { return new Promise((resolve) => this.waiting.push({ reason, resolve })); }

  // 那句话出错排了队、或被推迟：原因没变，补跑时还会带着它。重新登记等回音，补跑的结果才有人接；等太久返回 null 并撤掉这条登记
  follow(reason: string, ms: number): Promise<TellReply | null> {
    return new Promise((resolve) => {
      const w: Waiter = { reason, resolve: (r) => { clearTimeout(timer); resolve(r); } };
      const timer = setTimeout(() => { this.waiting = this.waiting.filter((x) => x !== w); this.bound = this.bound.filter((x) => x !== w); resolve(null); }, ms);
      timer.unref();
      this.waiting.push(w);
    });
  }

  // 这批原因里有没有人在终端里等结果
  expecting(reasons: string[]): boolean { return [...this.waiting, ...this.bound].some((w) => reasons.includes(w.reason)); }

  // 这些原因被一次唤醒带走了（新起的，或递进醒着的那次）
  carried(reasons: string[]): void {
    this.bound.push(...this.waiting.filter((w) => reasons.includes(w.reason)));
    this.waiting = this.waiting.filter((w) => !reasons.includes(w.reason));
  }

  // 这些原因此刻有了别的去向：被挡下、被推迟、停着，或递进去时出了错
  answer(reasons: string[], r: TellReply): void {
    for (const w of [...this.waiting, ...this.bound]) if (reasons.includes(w.reason)) w.resolve(r);
    this.waiting = this.waiting.filter((w) => !reasons.includes(w.reason));
    this.bound = this.bound.filter((w) => !reasons.includes(w.reason));
  }

  // 正在进行的那次唤醒结束了
  finished(r: TellReply): void {
    const all = this.bound;
    this.bound = [];
    for (const w of all) w.resolve(r);
  }
}

const TYPE_ZH: Record<string, string> = { decide: '要你决定的', finding: '发现', candidate: '候选目标', status: '状态', question: '问题' };
const TYPE_EN: Record<string, string> = { decide: 'decision', finding: 'finding', candidate: 'candidate goal', status: 'status', question: 'question' };
const clip = (s: unknown, n: number): string => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return [...t].length > n ? `${[...t].slice(0, n - 1).join('')}…` : t; };

// 一次工具调用用人话说：看（recall、hand_status、introspect）不列，sleep 另外显示
function describeCall(c: ToolCallRecord, lang: Lang = 'en'): string | null {
  const a = (c.args ?? {}) as Record<string, any>;
  const r = (c.result ?? {}) as Record<string, any>;
  if (['recall', 'hand_status', 'introspect', 'sleep'].includes(c.tool)) return null;
  if (lang === 'zh') {
    if (c.outcome !== 'accepted') return `想 ${c.tool}，没成：${clip(c.whyRejected ?? '出错', 140)}`;
    switch (c.tool) {
      case 'dispatch_hand': return `派了一只手（${r.handId ?? '?'}）：${clip(a.what, 90)}`;
      case 'steer_hand': return `给手 ${a.hand_id} 补了一句：${clip(a.message, 80)}`;
      case 'stop_hand': return `停了手 ${a.hand_id}：${clip(a.why, 60)}`;
      case 'discard_hand': return `丢掉了手 ${a.hand_id} 的成果：${clip(a.why, 60)}`;
      case 'publish': {
        if (r.auto_landed) return `按你给的"不问就做"直接落地了「${clip(a.title, 60)}」`;
        const tier = typeof r.delivered === 'number' ? `（想要第 ${r.nudge} 档，此刻投到第 ${r.delivered} 档${r.delivered < r.nudge ? '，差的等你下一个空档补' : ''}）` : '';
        return `往收件箱放了一条${TYPE_ZH[a.type] ?? a.type}「${clip(a.title, 60)}」${tier}`;
      }
      case 'ask_user': return `问了你一个问题：${clip(a.question, 90)}`;
      case 'hold_item': return `把一条压后到 ${localTime(a.until)}：${clip(a.why, 60)}`;
      case 'drop_item': return `撤掉了收件箱里的一条：${clip(a.why, 60)}`;
      case 'nudge_item': return `给收件箱里的一条重新定了档：第 ${r.wanted ?? a.nudge} 档`;
      case 'propose_goal': return a.kind === 'top' ? `提了一个候选目标等你确认「${clip(a.statement, 60)}」` : `立了一个小目标「${clip(a.statement, 60)}」`;
      case 'update_goal': return r.pending_user ? `提议改目标 ${a.id}，等你点头` : `改了目标 ${a.id}：${clip(a.why, 60)}`;
      case 'remember': return `记下：${clip(a.text, 90)}`;
      case 'forget': return `归档了一条记忆：${clip(a.why, 60)}`;
      case 'schedule_wake': return `约了下次醒：${clip(a.why, 70)}`;
      case 'cancel_wake': return `取消了一次约醒：${clip(a.why, 60)}`;
      case 'request_guard_change': return `申请改守卫 ${a.key}，等你点头`;
      default: return `${c.tool}`;
    }
  }
  if (c.outcome !== 'accepted') return `Tried ${c.tool}, failed: ${clip(c.whyRejected ?? 'error', 140)}`;
  switch (c.tool) {
    case 'dispatch_hand': return `Dispatched hand (${r.handId ?? '?'}): ${clip(a.what, 90)}`;
    case 'steer_hand': return `Steered hand ${a.hand_id}: ${clip(a.message, 80)}`;
    case 'stop_hand': return `Stopped hand ${a.hand_id}: ${clip(a.why, 60)}`;
    case 'discard_hand': return `Discarded output of hand ${a.hand_id}: ${clip(a.why, 60)}`;
    case 'publish': {
      if (r.auto_landed) return `Auto-executed "${clip(a.title, 60)}"`;
      const tier = typeof r.delivered === 'number' ? ` (wanted tier ${r.nudge}, delivered tier ${r.delivered}${r.delivered < r.nudge ? ', remainder queued for next gap' : ''})` : '';
      return `Added ${TYPE_EN[a.type] ?? a.type} to Inbox: "${clip(a.title, 60)}"${tier}`;
    }
    case 'ask_user': return `Asked you a question: ${clip(a.question, 90)}`;
    case 'hold_item': return `Held item until ${localTime(a.until)}: ${clip(a.why, 60)}`;
    case 'drop_item': return `Withdrew inbox item: ${clip(a.why, 60)}`;
    case 'nudge_item': return `Updated nudge tier to tier ${r.wanted ?? a.nudge}`;
    case 'propose_goal': return a.kind === 'top' ? `Proposed candidate goal "${clip(a.statement, 60)}"` : `Created small goal "${clip(a.statement, 60)}"`;
    case 'update_goal': return r.pending_user ? `Proposed update to goal ${a.id} for approval` : `Updated goal ${a.id}: ${clip(a.why, 60)}`;
    case 'remember': return `Remembered: ${clip(a.text, 90)}`;
    case 'forget': return `Archived a memory: ${clip(a.why, 60)}`;
    case 'schedule_wake': return `Scheduled next wake: ${clip(a.why, 70)}`;
    case 'cancel_wake': return `Canceled scheduled wake: ${clip(a.why, 60)}`;
    case 'request_guard_change': return `Requested guard change for ${a.key} (awaiting approval)`;
    default: return `${c.tool}`;
  }
}

// 一次唤醒做了什么：逐条的动作、睡前说的话（sleep 的 why；没调 sleep 就用它最后留的话）、这次放进收件箱且还开着的条目
export function summarizeWake(store: Store, wakeId: string, lang: Lang = 'en'): { did: string[]; said: string | null; items: ToldItem[] } {
  const calls = store.listToolCalls(wakeId);
  const did = calls.map((c) => describeCall(c, lang)).filter((l): l is string => !!l);
  const slept = [...calls].reverse().find((c) => c.tool === 'sleep' && c.outcome === 'accepted');
  const why = slept ? String((slept.args as Record<string, unknown>).why ?? '').trim() : '';
  const said = why || store.getWake(wakeId)?.selfNote?.trim() || null;
  const ids = calls.filter((c) => c.outcome === 'accepted').map((c) => { const r = (c.result ?? {}) as Record<string, unknown>; return String(r.itemId ?? r.item_id ?? ''); }).filter(Boolean);
  const items = [...new Set(ids)].map((id) => store.getItem(id)).filter((i): i is NonNullable<typeof i> => !!i && (i.status === 'published' || i.status === 'held') && i.type !== 'status')
    .map((i) => ({ id: i.id, type: i.type, title: i.title, whyNow: i.whyNow, options: i.options, rLevel: i.rLevel, badges: i.badges }));
  return { did, said: said ? clip(said, 600) : null, items };
}

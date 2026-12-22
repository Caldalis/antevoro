import type { Store } from '../store/repo.ts';
import { localTime, humanMs } from '../shared/time.ts';

// 等着叫醒心智的原因（architecture-v3 §4.3，D74）：被守卫推迟的、唤醒出错要补的、心智醒着时并不进去的。
// 一条原因一行，落在库里（chief 表的 pending_wakes），重启不丢；到点的合并成一次唤醒。
// 带着它们的那次唤醒正常结束才算送到。出错就放回来按退避重试；心智动过手之后还连着出错 MAX_WORKED 次才放弃，放弃由身体告诉用户。

export interface WakeReason {
  trigger: string;      // 来路：触发器 id 或 builtin:*。补跑时用来还原 bootstrap、consolidation、heartbeat 这几个标志
  reason: string;
  urgent: boolean;
  since: string;        // 第一次该叫醒心智的时刻
  why: string;          // 为什么在排队
  notBefore: number;    // 最早什么时候再试（毫秒时刻）
  tries: number;        // 带着它的唤醒出过几次错
  worked: number;       // 其中心智动过手（调过工具或花过 token）之后才出错的次数
  jumped?: boolean;     // 紧急的出错后已经再插过一次队
}

export interface WakeBatch { deliver: string; triggers: string[]; reasons: string[]; urgent: boolean; alreadyFired?: boolean; entries?: WakeReason[] }

// 一次唤醒怎么结束的：正常；或出错，带着"心智动过手没有、最早何时再试、是不是换线程那种不算断线的错（quick）、是不是网关根本连不上（offline）"
export type WakeEnd = { ok: true } | { ok: false; why: string; worked: boolean; retryAt: number; quick?: boolean; offline?: boolean };

const KEY = 'pending_wakes';
export const MAX_WORKED = 3;
export const URGENT_RETRY_MS = 60_000;   // 用户说话、用户反应这类：第一次出错一分钟后就再试，再错才跟着退避走
const USER_TELL = 'builtin:user.told';
const USER_HOLD_MS = 60 * 60_000;   // 用户亲口说的话永远不放弃：连错多次也留在队里，一小时后再试
const MAX_QUEUE = 60;
const LATE_MS = 5 * 60_000;

const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];

export class PendingWakes {
  private store: Store;
  private queue: WakeReason[] = [];
  private flying: WakeReason[] = [];   // 正被一次唤醒带着的，或刚取出来还没定去向的

  constructor(store: Store) {
    this.store = store;
    try {
      const raw = JSON.parse(store.getChief(KEY) ?? '{}') as { queue?: WakeReason[]; flying?: WakeReason[] };
      this.queue = Array.isArray(raw.queue) ? raw.queue : [];
      this.flying = Array.isArray(raw.flying) ? raw.flying : [];
    } catch { /* 读不出来就当空的 */ }
  }

  get size(): number { return this.queue.length; }
  list(): WakeReason[] { return this.queue.map((e) => ({ ...e })); }
  inFlight(): WakeReason[] { return this.flying.map((e) => ({ ...e })); }

  private save(): void {
    this.store.setChief(KEY, this.queue.length || this.flying.length ? JSON.stringify({ queue: this.queue, flying: this.flying }) : null);
  }

  // 一批原因展开成一条条：排过队的带着自己的账，新来的从现在记起
  private entriesOf(batch: WakeBatch, now: Date): WakeReason[] {
    return batch.entries ?? batch.reasons.map((reason, k) => ({ trigger: batch.triggers[k] ?? '', reason, urgent: batch.urgent, since: now.toISOString(), why: '', notBefore: 0, tries: 0, worked: 0 }));
  }

  private unfly(entries: WakeReason[]): void {
    this.flying = this.flying.filter((f) => !entries.some((e) => e.reason === f.reason));
  }

  // 同一句原因只排一条：时刻取早的，次数取多的
  private put(e: WakeReason): void {
    const same = this.queue.find((x) => x.reason === e.reason);
    if (!same) { this.queue.push(e); return; }
    same.notBefore = Math.min(same.notBefore, e.notBefore);
    same.urgent ||= e.urgent;
    same.tries = Math.max(same.tries, e.tries);
    same.worked = Math.max(same.worked, e.worked);
    same.jumped ||= e.jumped;
    if (e.since < same.since) same.since = e.since;
    if (e.tries) same.why = e.why;
  }

  // 这批现在叫不醒心智（守卫限流、断线退避、心智正醒着）：进队等到 until。返回因为队太长被挤掉的条数
  defer(batch: WakeBatch, why: string, until: number, now: Date): number {
    const entries = this.entriesOf(batch, now);
    this.unfly(entries);
    for (const e of entries) this.put({ ...e, why: e.tries ? e.why : why || '守卫限流', notBefore: until });
    // 队太长说明心智很久没醒成：紧急的全留，其余留最新的
    const before = this.queue.length;
    if (before > MAX_QUEUE) {
      const urgent = this.queue.filter((e) => e.urgent || e.trigger === USER_TELL);
      const rest = this.queue.filter((e) => !e.urgent && e.trigger !== USER_TELL);
      this.queue = [...urgent, ...rest.slice(Math.max(0, rest.length - Math.max(0, MAX_QUEUE - urgent.length)))];
    }
    this.save();
    return before - this.queue.length;
  }

  // 到点的取出来合并成一批；没有就 null。取出来的记在 flying 里，定了去向（fly、defer、drop）才离开
  take(now: Date): WakeBatch | null {
    const due = this.queue.filter((e) => e.notBefore <= now.getTime());
    if (!due.length) return null;
    this.queue = this.queue.filter((e) => !due.includes(e));
    this.flying.push(...due);
    this.save();
    return batchOf(due, now);
  }

  // 反正要起一次新的唤醒：之前出错在排队的原因一起带上，不等它们各自的退避，也省掉紧跟着的一次补跑。
  // keep 说哪些不带（整理、冷启动是整轮的事，不能搭在别的唤醒上）。没有可带的原样返回
  withRetries(batch: WakeBatch, now: Date, keep: (e: WakeReason) => boolean = () => false): WakeBatch {
    const extra = this.queue.filter((e) => e.tries > 0 && !keep(e));
    if (!extra.length) return batch;
    const own = this.entriesOf(batch, now);
    this.queue = this.queue.filter((e) => !extra.includes(e));
    this.flying.push(...extra);
    this.save();
    return { ...batchOf([...own, ...extra.filter((x) => !own.some((o) => o.reason === x.reason))], now), urgent: batch.urgent };
  }

  // 这批原因正被一次唤醒带着（新起的，或递进醒着的那次）
  fly(batch: WakeBatch, now: Date): void {
    const entries = this.entriesOf(batch, now);
    this.unfly(entries);
    this.flying.push(...entries);
    this.save();
  }

  // 这批不叫了（今天已经整理过、守卫挡下的新原因）
  drop(batch: WakeBatch, now: Date): void {
    this.unfly(this.entriesOf(batch, now));
    this.save();
  }

  // 异步门禁期间遇到紧急停止：将原本从队列取出的原因原样归还 queue，不改 tries/why/notBefore
  restore(entries: WakeReason[]): void {
    if (!entries.length) return;
    this.unfly(entries);
    for (const e of entries) this.put({ ...e });
    this.save();
  }

  // 从一批里拿掉某个触发器的原因（今天已经整理过，同一批里别的原因照常叫醒）；拿完没剩的返回 null
  without(batch: WakeBatch, trigger: string, now: Date): WakeBatch | null {
    const entries = this.entriesOf(batch, now);
    const out = entries.filter((e) => e.trigger === trigger);
    const rest = entries.filter((e) => e.trigger !== trigger);
    this.unfly(out);
    this.save();
    if (!rest.length) return null;
    return batch.entries ? batchOf(rest, now) : { ...batch, triggers: rest.map((e) => e.trigger), reasons: rest.map((e) => e.reason), urgent: batch.urgent };
  }

  // 带着这些原因的唤醒结束了。正常：算送到，队里同一句的也不用再叫。出错：放回队里，skip 的不放回（有自己的补法）。
  // 换线程那种错几秒后原样补；网关连不上的等退避或等身体看到它回来，紧急的还是紧急（没真的试成过）；
  // 其余的错，紧急的一分钟后再插一次队，再错就照普通的退避走（不然一次断线会把当天插队的次数耗光）
  settle(end: WakeEnd, now: Date, skip: (e: WakeReason) => boolean = () => false): { requeued: WakeReason[]; gaveUp: WakeReason[] } {
    const flown = this.flying;
    this.flying = [];
    const requeued: WakeReason[] = [], gaveUp: WakeReason[] = [];
    if (end.ok) this.queue = this.queue.filter((q) => !flown.some((f) => f.reason === q.reason));
    else {
      const later = Math.max(end.retryAt, now.getTime() + URGENT_RETRY_MS);
      for (const f of flown) {
        if (skip(f)) continue;
        const e: WakeReason = { ...f, tries: f.tries + 1, worked: f.worked + (end.worked ? 1 : 0), why: end.why };
        if (e.worked >= MAX_WORKED) {
          if (e.trigger === USER_TELL) {
            // 用户亲口说的话不放弃：留在队里，一小时后再试；重启或解除停止会立刻放出来
            e.notBefore = now.getTime() + USER_HOLD_MS;
            e.urgent = false;
            e.jumped = false;
            this.put(e);
            requeued.push(e);
            continue;
          }
          gaveUp.push(e); continue;
        }
        if (end.quick) e.notBefore = end.retryAt;
        else if (end.offline) e.notBefore = later;
        else if (e.urgent && !e.jumped) { e.notBefore = now.getTime() + URGENT_RETRY_MS; e.jumped = true; }
        else { e.notBefore = later; e.urgent = false; }
        this.put(e);
        requeued.push(e);
      }
    }
    this.save();
    return { requeued, gaveUp };
  }

  // daemon 重启：上次死的时候还带在唤醒里的原因放回来，立刻补
  recover(why: string, worked: boolean, now: Date): { requeued: WakeReason[]; gaveUp: WakeReason[] } {
    if (!this.flying.length) return { requeued: [], gaveUp: [] };
    return this.settle({ ok: false, why, worked, retryAt: now.getTime(), quick: true }, now);
  }

  // 机器睡醒、用户解除停止：排着的立刻可取
  releaseAll(): void {
    if (!this.queue.some((e) => e.notBefore > 0)) return;
    for (const e of this.queue) e.notBefore = 0;
    this.save();
  }

  // 一次唤醒正常结束了：出过错在排队的原因不用等退避走完。返回放出来几条
  releaseRetries(): number {
    const held = this.queue.filter((e) => e.tries > 0 && e.notBefore > 0);
    for (const e of held) e.notBefore = 0;
    if (held.length) this.save();
    return held.length;
  }

  // 最近一条要等到什么时候（给 status 用）
  nextAt(): number | null {
    return this.queue.length ? Math.min(...this.queue.map((e) => e.notBefore)) : null;
  }
}

function batchOf(entries: WakeReason[], now: Date): WakeBatch {
  return { deliver: 'chief', alreadyFired: true, triggers: uniq(entries.map((e) => e.trigger).filter(Boolean)), reasons: renderReasons(entries, now), urgent: entries.some((e) => e.urgent), entries };
}

// 给心智看的原因：刚到的原样；排过队的写明为什么排、原定时刻和晚了多久；出过错的写明上次错在哪、别重复做
export function renderReasons(entries: WakeReason[], now: Date): string[] {
  const line = (e: WakeReason): string => {
    const late = now.getTime() - new Date(e.since).getTime();
    return late >= LATE_MS ? `${e.reason}（原定 ${localTime(e.since)}，已晚 ${humanMs(late)}）` : e.reason;
  };
  const fresh = entries.filter((e) => !e.tries && !e.why), held = entries.filter((e) => !e.tries && e.why), retried = entries.filter((e) => e.tries);
  const out: string[] = fresh.map((e) => e.reason);
  if (held.length) out.push(`以下是被推迟的唤醒原因（${uniq(held.map((e) => e.why)).join('；')}）：`, ...held.map(line));
  if (retried.length) out.push(`以下原因上次没处理成，现在补上（${uniq(retried.map((e) => e.why.slice(0, 160))).join('；')}）。出错的那次里你可能已经做了一部分："上次唤醒"里列着它调过的工具，先核对再动手，别重复做：`, ...retried.map(line));
  return out;
}

// CLI 只读库时看排队的原因（status）
export function readPending(store: Store): { queue: WakeReason[]; flying: WakeReason[] } {
  try {
    const raw = JSON.parse(store.getChief(KEY) ?? '{}') as { queue?: WakeReason[]; flying?: WakeReason[] };
    return { queue: Array.isArray(raw.queue) ? raw.queue : [], flying: Array.isArray(raw.flying) ? raw.flying : [] };
  } catch { return { queue: [], flying: [] }; }
}

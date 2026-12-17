import type { Store } from '../store/repo.ts';
import type { InboxItem, Attention, Nudge } from '../shared/types.ts';
import type { SignalBus } from './bus.ts';
import type { Events } from './events.ts';
import { parseRecipe } from './landing/index.ts';

// 闲时接管（product-design §5.2 agent、architecture §7.3，阶段 V 第二步）：agent 配方会把一个应用带到前台按按钮、打字，
// 用户在电脑前时跑它等于抢键盘。所以 confirm 只是点头：用户在场就排队，离开（注意状态 away）满 3 分钟、屏幕没锁、
// 前台不是全屏、没有应用在阻止屏幕休眠时才执行；执行中用户一回来（真实键鼠事件、锁屏、注意状态变了）立刻停手，
// 做了一半就是一半，条目带「被打断」留在收件箱，重不重做由用户再 confirm。
// 队列在库里（chief 表 takeover_queue），daemon 重启不丢；重启时正在跑的那条记失败，用户可以再 confirm。

export const QUEUE_KEY = 'takeover_queue';
export const BADGE_WAITING = '等你离开';
export const BADGE_RUNNING = '正在执行';
export const BADGE_INTERRUPTED = '被打断';   // 做到一半用户回来了、daemon 重启了：不是配方的错，重不重做由用户再 confirm
const TRANSIENT = [BADGE_WAITING, BADGE_RUNNING, BADGE_INTERRUPTED];
export const TAKEOVER_AFTER_MS = 3 * 60_000;

export interface TakeoverDeps {
  store: Store;
  bus: SignalBus;
  log: (l: string) => void;
  attention: () => Attention;
  asleep: () => boolean;
  halted: () => boolean;
  gui: { readonly busy: boolean; stopAll(why?: string): Promise<void> };
  execute: (item: InboxItem, watchUser: boolean) => Promise<{ ok: boolean; detail: string }>;   // watchUser：用户离开时跑的，人一回来就停
  inboxChanged?: () => void;
  events?: Events;
  afterMs?: number;                        // 离开多久才动手；默认 TAKEOVER_AFTER_MS
  blocked?: () => string | null;           // 离开了也先别动的理由（屏幕锁着、前台全屏、有应用在阻止屏幕休眠）
}

interface Entry { itemId: string; at: string }

export class Takeover {
  private d: TakeoverDeps;
  private running: { itemId: string; startedAt: number; mode: 'now' | 'away' } | null = null;
  private awayAt: number | null = null;    // 这一拍起注意状态连续 away；满 TAKEOVER_AFTER_MS 才动手
  private lastBlocked: string | null = null;
  constructor(deps: TakeoverDeps) { this.d = deps; }

  queue(): Entry[] {
    try { const raw = this.d.store.getChief(QUEUE_KEY); const v = raw ? (JSON.parse(raw) as Entry[]) : []; return Array.isArray(v) ? v : []; } catch { return []; }
  }
  private save(q: Entry[]): void { this.d.store.setChief(QUEUE_KEY, q.length ? JSON.stringify(q) : null); }
  get current(): { itemId: string; startedAt: number; mode: 'now' | 'away' } | null { return this.running; }

  // confirm 了但现在不动手（用户在电脑前，或离开了但屏幕锁着、前台全屏）：进队列、条目带「等你离开」
  enqueue(item: InboxItem, now: Date, why = '你在电脑前'): string {
    const q = this.queue().filter((e) => e.itemId !== item.id);
    q.push({ itemId: item.id, at: now.toISOString() });
    this.save(q);
    this.d.store.updateItem(item.id, { status: 'published', badges: [...item.badges.filter((b) => !TRANSIENT.includes(b)), BADGE_WAITING], detail: `${item.detail ?? ''}\n\n（已确认，现在不动手：${why}。等你离开（键鼠 10 分钟没动、屏幕没锁）满 ${this.afterText()} 再执行，你回来它就停手。现在就要跑：antevoro confirm <n> now；不要了：N）`.trim() });
    this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'reaction', refId: item.id, text: `用户确认了桌面操作「${item.title.slice(0, 60)}」，排队等用户离开后执行（第 ${q.length} 个）`, meta: { itemId: item.id, queued: q.length } });
    this.d.events?.emit('gui', { phase: 'queued', itemId: item.id, title: item.title, queued: q.length });
    this.d.inboxChanged?.();
    this.d.log(`[takeover] queued ${item.id} (${q.length} waiting)`);
    return `已确认，现在不动手：${why}。等你离开（键鼠 10 分钟没动、屏幕没锁）满 ${this.afterText()} 再执行（排在第 ${q.length} 个），你回来它就停手；现在就要跑：antevoro confirm <n> now；不要了：N`;
  }

  dequeue(itemId: string, why: string): boolean {
    const q = this.queue();
    if (!q.some((e) => e.itemId === itemId)) return false;
    this.save(q.filter((e) => e.itemId !== itemId));
    const i = this.d.store.getItem(itemId);
    if (i && i.badges.includes(BADGE_WAITING)) this.d.store.updateItem(itemId, { badges: i.badges.filter((b) => b !== BADGE_WAITING) });
    this.d.events?.emit('gui', { phase: 'dequeued', itemId, why });
    this.d.log(`[takeover] dequeued ${itemId}: ${why}`);
    return true;
  }

  isQueued(itemId: string): boolean { return this.queue().some((e) => e.itemId === itemId); }

  // 用户不在也先别动手的理由；null 就是可以动手
  holdReason(): string | null {
    if (this.d.halted()) return '紧急停止中';
    if (this.running || this.d.gui.busy) return '另一个桌面操作正在执行';
    return this.d.blocked?.() ?? null;
  }

  private afterText(): string { const m = (this.d.afterMs ?? TAKEOVER_AFTER_MS) / 60_000; return m >= 1 ? `${Math.round(m)} 分钟` : `${Math.round(m * 60)} 秒`; }

  // 紧急停止：排着的全清掉，用户要做再 confirm
  clear(why: string): string[] {
    const ids = this.queue().map((e) => e.itemId);
    for (const id of ids) {
      this.dequeue(id, why);
      const i = this.d.store.getItem(id);
      if (i) this.d.store.updateItem(id, { detail: `${i.detail ?? ''}\n\n（${why}：取消了排队，要做再 confirm 一次）`.trim() });
    }
    if (ids.length) this.d.inboxChanged?.();
    return ids;
  }

  pending(): InboxItem[] { return this.queue().map((e) => this.d.store.getItem(e.itemId)).filter((i): i is InboxItem => !!i); }

  // daemon 启动：上次正在跑的那条没有结果了
  recover(now: Date): void {
    for (const i of this.d.store.listItems({ status: ['published', 'held'] })) {
      if (!i.badges.includes(BADGE_RUNNING)) continue;
      this.d.store.updateItem(i.id, { badges: [...i.badges.filter((b) => !TRANSIENT.includes(b)), BADGE_INTERRUPTED], detail: `${i.detail ?? ''}\n\n被打断：daemon 在它执行中重启了，做到哪一步不知道。先看一眼应用里的样子，要重做就再 confirm 一次；不要了就 N`.trim() });
      this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: i.id, text: `桌面操作「${i.title.slice(0, 60)}」在 daemon 重启时正在执行，结果未知，记为被打断`, meta: {} });
      this.save(this.queue().filter((e) => e.itemId !== i.id));
    }
  }

  // 每拍（不阻塞主循环）：清掉已处理的；用户回来就停正在跑的；离开满 3 分钟就起下一个
  tick(now: Date): void {
    const q = this.queue();
    for (const e of q) { const i = this.d.store.getItem(e.itemId); if (!i || i.status !== 'published') this.dequeue(e.itemId, i ? `条目已 ${i.status}` : '条目不存在了'); }
    const live = this.queue();
    const away = this.d.attention() === 'away' && !this.d.asleep();
    if (!away) this.awayAt = null;
    else if (this.awayAt === null) this.awayAt = now.getTime();
    if (this.running) {
      if (this.running.mode === 'away' && !away) {
        void this.d.gui.stopAll(`用户回来了（注意状态 ${this.d.attention()}${this.d.asleep() ? '，机器睡了' : ''}）`);
      } else if (this.running.mode === 'now' && this.d.asleep()) {
        void this.d.gui.stopAll('机器睡了');
      }
      return;
    }
    if (!live.length || !away || this.d.halted() || this.d.gui.busy || now.getTime() - this.awayAt! < (this.d.afterMs ?? TAKEOVER_AFTER_MS)) return;
    const why = this.d.blocked?.() ?? null;
    if (why !== this.lastBlocked) { this.lastBlocked = why; if (why) this.d.log(`[takeover] ${live.length} waiting; user away but holding: ${why}`); }
    if (why) return;
    const item = this.d.store.getItem(live[0]!.itemId);
    if (!item || item.status !== 'published') return;
    void this.run(item, now, 'away');
  }

  // confirm 时就跑：now 是用户说"现在就跑"（在旁边看着，不盯人）；away 是用户已经不在（盯人，回来就停）
  async runNow(item: InboxItem, now: Date, mode: 'now' | 'away' = 'now'): Promise<{ ok: boolean; detail: string }> {
    if (this.running) return { ok: false, detail: `已有一个桌面操作在执行（${this.running.itemId}），一次只做一件` };
    if (this.d.gui.busy) return { ok: false, detail: '已有一个 GUI 任务在跑，一次只做一件' };
    this.save(this.queue().filter((e) => e.itemId !== item.id));
    return this.run(item, now, mode);
  }

  private async run(item: InboxItem, now: Date, mode: 'now' | 'away'): Promise<{ ok: boolean; detail: string }> {
    const recipe = parseRecipe(item.landing);
    const immediate = mode === 'now';
    this.running = { itemId: item.id, startedAt: now.getTime(), mode };
    this.save(this.queue().filter((e) => e.itemId !== item.id));
    this.d.store.updateItem(item.id, { badges: [...item.badges.filter((b) => !TRANSIENT.includes(b)), BADGE_RUNNING] });
    this.d.events?.emit('gui', { phase: 'starting', itemId: item.id, title: item.title, app: recipe?.kind === 'agent' ? recipe.appName : null, mode });
    this.d.inboxChanged?.();
    this.d.log(`[takeover] ${immediate ? 'running now' : 'user away; running'} ${item.id}`);
    let r: { ok: boolean; detail: string };
    try { r = await this.d.execute({ ...item, badges: item.badges.filter((b) => !TRANSIENT.includes(b)) }, !immediate); }
    catch (e) { r = { ok: false, detail: `执行出错：${e instanceof Error ? e.message : String(e)}` }; }
    finally { this.running = null; }
    const after = this.d.store.getItem(item.id);
    if (after?.badges.includes(BADGE_RUNNING)) this.d.store.updateItem(item.id, { badges: after.badges.filter((b) => b !== BADGE_RUNNING) });
    const ts = new Date().toISOString();
    if (!immediate && r.ok) {
      // 用户不在，做成了要等他回来看：收件箱留一条状态。没做成的那条 decide 自己带着「落地失败」和原因留在收件箱，不另发
      this.d.store.insertItem({
        id: `item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId: item.goalId, reportId: null, handId: null, status: 'published',
        title: `你离开时做完了：${item.title.slice(0, 60)}`, detail: r.detail, source: 'daemon', badges: ['桌面', '闲时'], rLevel: null, capability: item.capability,
        options: null, whyNow: '你确认过的桌面操作，等你离开后执行了', nudge: 1 as Nudge, landing: null, undo: null, createdAt: ts, publishedAt: ts, reaction: null, reactedAt: null, undoneAt: null, adversary: null,
      });
    }
    // 和别的 confirm 一样叫醒心智：它端的决定有结果了
    this.d.bus.emit({ id: `confirm-${item.id}-${Date.now().toString(36)}`, ts, source: 'user', type: 'user.reacted', key: item.id, summary: `confirm「${item.title.slice(0, 40)}」${immediate ? '' : '（用户离开后执行）'}：${r.detail.slice(0, 300)}`, salience: 2 });
    this.d.events?.emit('gui', { phase: 'finished', itemId: item.id, ok: r.ok, mode, detail: r.detail.slice(0, 500) });
    this.d.inboxChanged?.();
    this.d.log(`[takeover] ${item.id} ${r.ok ? 'landed' : 'failed'}: ${r.detail.slice(0, 160)}`);
    return r;
  }
}

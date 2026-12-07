import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Store } from '../store/repo.ts';
import type { Guard } from './guard.ts';
import type { NudgeDeliverer } from './nudge.ts';
import type { Attention, InboxItem, ItemType, Nudge } from '../shared/types.ts';
import type { Lang } from '../shared/lang.ts';
import { readLanguage } from '../shared/locale.ts';
import { renderMenubar } from './menubar.ts';
import { ceilingAt } from './record.ts';

// 投递（architecture-v3 §8.4，D70）。心智定"想要第几档"，身体定"此刻能投到第几档"：专注时先投到允许的档，
// 差的那一截留在队里，等下一个空档（回来、解锁、睡醒、开终端）补投；用户看过就不再投。
// 四档各有各的出口：0 只在收件箱里；1 进菜单栏的数字（badge.txt）；2 进终端那一行（line.txt）；3、4 由 NudgeDeliverer 送出去。

export const LOUD_SPACING_MS = 3 * 60_000;   // 一个空档只响一次：第 3 档两次之间至少隔这么久
const MENU_MAX = 12;
const TYPE_ORDER: ItemType[] = ['decide', 'question', 'finding', 'candidate', 'status'];
const TYPE_NOUN_ZH: Record<ItemType, string> = { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' };
const TYPE_NOUN_EN: Record<ItemType, [string, string]> = {
  decide: ['decision', 'decisions'],
  question: ['question', 'questions'],
  finding: ['finding', 'findings'],
  candidate: ['candidate goal', 'candidate goals'],
  status: ['status', 'statuses'],
};

export interface DeliveryDeps {
  store: Store;
  guard: Guard;
  attention: () => Attention;
  stateDir: string;
  nudger?: NudgeDeliverer | null;
  halted?: () => boolean;
  cli?: string;                                                         // 菜单栏里的动作调哪个可执行文件
  lang?: () => Lang;
  onChange?: (badge: string, counts: Record<string, number>) => void;
}

// 用户在心智最近一次定档之后看到过它：之后不再为它投
export const seenSinceAsk = (i: InboxItem): boolean => !!i.seenAt && (!i.nudgedAt || i.seenAt >= i.nudgedAt);

// 这条此刻该到第几档：心智给的档；过了最晚时限还没被看到的，至少第 3 档
export function wantedTier(i: InboxItem, now: Date): number {
  const base = i.nudge ?? 0;
  if (i.seeBy && !seenSinceAsk(i) && now.getTime() >= new Date(i.seeBy).getTime()) return Math.max(base, 3);
  return base;
}

export const byUrgency = (a: InboxItem, b: InboxItem): number =>
  TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || (a.publishedAt ?? a.createdAt).localeCompare(b.publishedAt ?? b.createdAt);

export function countsText(items: InboxItem[], lang: Lang = 'en'): string {
  if (lang === 'zh') {
    return TYPE_ORDER.map((t) => { const n = items.filter((i) => i.type === t).length; return n ? `${n} ${TYPE_NOUN_ZH[t]}` : ''; }).filter(Boolean).join('，');
  }
  return TYPE_ORDER.map((t) => { const n = items.filter((i) => i.type === t).length; return n ? `${n} ${n === 1 ? TYPE_NOUN_EN[t][0] : TYPE_NOUN_EN[t][1]}` : ''; }).filter(Boolean).join(', ');
}

export class Delivery {
  private d: DeliveryDeps;
  private menuIds: string[] = [];
  constructor(deps: DeliveryDeps) { this.d = deps; }

  // 此刻最高能投到第几档（§4.4）：第 4 档只受每日一条限制；其余按注意状态截，第 3 档再看每日上限与"一个空档只响一次"
  allowedNow(requested: number, now: Date, loud = true): number {
    const g = this.d.guard.values();
    const attention = this.d.attention();
    const ctx = this.d.guard.context(now, attention);
    let n = Math.max(0, Math.min(4, Math.round(requested)));
    if (n === 4 && loud && ctx.nudgesToday[4] < g.maxNudgesPerDay[4]) return 4;
    n = Math.min(n, 3, g.maxNudgeTierByAttention[attention]);
    if (n === 3 && (!loud || ctx.nudgesToday[3] >= g.maxNudgesPerDay[3] || this.loudRecently(now))) n = 2;
    return n;
  }

  private loudRecently(now: Date): boolean {
    return this.d.store.listAttention(40).some((a) => a.source === 'nudge' && (a.nudgeTier ?? 0) >= 3 && now.getTime() - new Date(a.ts).getTime() < LOUD_SPACING_MS);
  }

  // 把一条投到此刻允许的档。已经投到过的不重复；返回投到了第几档
  deliver(item: InboxItem, now: Date, opts: { loud?: boolean; others?: number } = {}): number {
    const had = this.d.store.getItem(item.id)?.delivered ?? item.delivered ?? 0;   // 以库里的为准：调用方手里的条目可能是渲染补投之前读的
    const target = this.allowedNow(wantedTier(item, now), now, opts.loud ?? true);
    if (target <= had) return had;
    this.d.store.updateItem(item.id, { delivered: target as Nudge });
    this.d.store.insertAttention({ ts: now.toISOString(), state: this.d.attention(), source: 'nudge', inboxReadAt: null, nudgeTier: target as Nudge, nudgeItemId: item.id, reactedAfterMs: null });
    if (target >= 3) this.d.nudger?.deliver(item, target as Nudge, opts.others ?? 0);
    return target;
  }

  // 每拍一次：压后到期的放回；空档/离开时把没看过、想要第 2/3 档的合成一条汇总投第 3 档。
  // 不再一条一条等空档：真实运行里第 1 档 119 次只换 6 次反应，72 条从未被看到，补投追不上发布。
  settle(now: Date): void {
    for (const i of this.d.store.listItems({ status: ['held'] })) {
      if (i.heldUntil && new Date(i.heldUntil).getTime() <= now.getTime()) this.release(i, now, '压后到期');
    }
    if (this.d.halted?.()) return;
    const attention = this.d.attention();
    if (attention !== 'gap' && attention !== 'away') return;
    const unseen = this.unseen();
    const big = unseen.filter((i) => wantedTier(i, now) >= 2 && wantedTier(i, now) < 4 && (i.delivered ?? 0) < 3).sort(byUrgency);
    if (!big.length) return;
    const tier = this.allowedNow(3, now, true);
    if (tier < 3) {
      for (const i of big) this.deliver(i, now, { loud: false });
      return;
    }
    this.d.nudger?.digest(big, unseen.length, tier as Nudge);
    const ts = now.toISOString();
    for (const i of big) {
      this.d.store.updateItem(i.id, { delivered: 3 });
      this.d.store.insertAttention({ ts, state: attention, source: 'nudge', inboxReadAt: null, nudgeTier: 3, nudgeItemId: i.id, reactedAfterMs: null });
    }
  }

  private unseen(): InboxItem[] {
    return this.d.store.listItems({ status: ['published'] }).filter((i) => !seenSinceAsk(i));
  }

  // 压后的放回收件箱：算一次新的定档，按它原来想要的档重新投
  release(item: InboxItem, now: Date, why: string): void {
    this.d.store.updateItem(item.id, { status: 'published', reaction: null, reactedAt: null, heldUntil: null, nudgedAt: now.toISOString(), delivered: 0 });
    this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: item.id, text: `「${item.title.slice(0, 60)}」放回收件箱：${why}`, meta: { released: true } });
    const fresh = this.d.store.getItem(item.id);
    if (fresh) this.deliver(fresh, now);
  }

  // 心智给一条还开着的条目重新定档（nudge_item）：换档、换时限、把压后的端回来。算一次新的"问"，之前看没看过不作数
  nudge(itemId: string, tier: number, seeBy: string | null | undefined, why: string, now: Date): { ok: true; wanted: number; delivered: number; note?: string } | { ok: false; rejected: string } {
    const i = this.d.store.getItem(itemId);
    if (!i) return { ok: false, rejected: `条目 ${itemId} 不存在` };
    if (i.status === 'reacted' || i.status === 'dropped') return { ok: false, rejected: `条目 ${itemId} 已经 ${i.reaction ?? i.status}，不用再投` };
    const due = parseSeeBy(seeBy);
    if (due === false) return { ok: false, rejected: 'see_by 不是合法 ISO 时间' };
    const wanted = Math.max(0, Math.min(i.badges.includes('旁路') ? 2 : 4, Math.round(tier)));
    this.d.store.updateItem(itemId, {
      status: 'published', nudge: wanted as Nudge, nudgedAt: now.toISOString(), delivered: 0, heldUntil: null, whyNow: why.trim() || i.whyNow,
      ...(i.status === 'held' ? { reaction: null, reactedAt: null } : {}), ...(due !== undefined ? { seeBy: due } : {}),
    });
    this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: itemId, text: `心智给「${i.title.slice(0, 60)}」重新定档：第 ${wanted} 档${due ? `，最晚 ${due} 要被看到` : ''}${i.status === 'held' ? '，从压后放回' : ''}。${why}`, meta: { nudge: wanted } });
    const delivered = this.deliver(this.d.store.getItem(itemId)!, now);
    this.render();
    return { ok: true, wanted, delivered, ...(delivered < wanted ? { note: pendingNote(wanted, delivered) } : {}) };
  }

  // 用户看了收件箱（all）、点开了菜单栏（menu：只算菜单里列出来的那几条），或在 tell 的回音里看到了其中几条（给 id）。状态类条目看过即关（product-design §6.2）
  markSeen(now: Date, scope: 'all' | 'menu' | string[] = 'all'): number {
    const ts = now.toISOString();
    const ids = scope === 'all' ? null : new Set(scope === 'menu' ? this.menuIds : scope);
    let n = 0;
    for (const i of this.d.store.listItems({ status: ['published', 'held'] })) {
      if (ids && !ids.has(i.id)) continue;
      if (i.type === 'status' && i.status === 'published') this.d.store.updateItem(i.id, { status: 'reacted', reaction: 'seen', reactedAt: ts, seenAt: ts });
      else this.d.store.updateItem(i.id, { seenAt: ts });
      n++;
    }
    return n;
  }

  // 三个出口各写各的文件；alive 是给菜单栏看的心跳（daemon 死了它就不再更新）
  render(): void {
    const now = new Date();
    for (const i of this.d.store.listItems({ status: ['published'] })) if (!seenSinceAsk(i) && wantedTier(i, now) > (i.delivered ?? 0)) this.deliver(i, now, { loud: false });
    const open = this.d.store.listItems({ status: ['published'] }).sort(byUrgency);
    const held = this.d.store.listItems({ status: ['held'] }).sort(byUrgency);
    const halted = !!this.d.halted?.();
    const lang: Lang = this.d.lang ? this.d.lang() : readLanguage(dirname(this.d.stateDir));
    const zh = lang === 'zh';
    const ambient = open.filter((i) => (i.delivered ?? 0) >= 1);
    const fresh = open.filter((i) => (i.delivered ?? 0) >= 2 && !seenSinceAsk(i));
    const badge = halted
      ? (zh ? `antevoro 紧急停止中（antevoro resume 解除）${ambient.length ? `；收件箱：${countsText(ambient, lang)}` : ''}` : `antevoro halted (antevoro resume to clear)${ambient.length ? `; Inbox: ${countsText(ambient, lang)}` : ''}`)
      : ambient.length
        ? (zh ? `antevoro 收件箱：${countsText(ambient, lang)}（antevoro inbox）` : `antevoro Inbox: ${countsText(ambient, lang)} (antevoro inbox)`)
        : '';
    const line = !halted && fresh.length
      ? (zh ? `antevoro：${countsText(fresh, lang)}等你看（菜单栏图标，或 antevoro inbox）` : `antevoro: ${countsText(fresh, lang)} waiting (menubar icon, or antevoro inbox)`)
      : '';
    const shown = open.slice(0, MENU_MAX);
    this.menuIds = shown.map((i) => i.id);
    const counts: Record<string, number> = { decide: 0, question: 0, finding: 0, candidate: 0, status: 0 };
    for (const i of open) counts[i.type] = (counts[i.type] ?? 0) + 1;
    try {
      mkdirSync(this.d.stateDir, { recursive: true });
      writeFileSync(join(this.d.stateDir, 'badge.txt'), badge + (badge ? '\n' : ''));
      writeFileSync(join(this.d.stateDir, 'line.txt'), line + (line ? '\n' : ''));
      writeFileSync(join(this.d.stateDir, 'menubar.txt'), renderMenubar({ items: shown, more: open.length - shown.length, held, ambient: ambient.length, halted, cli: this.d.cli ?? 'antevoro', ceiling: ceilingAt(this.d.guard.values(), now), trust: this.d.guard.values().trustMode, lang }));
      writeFileSync(join(this.d.stateDir, 'alive'), `${now.toISOString()}\n`);
    } catch { /* 写不了就下一拍再写 */ }
    this.d.onChange?.(badge, counts);
  }
}

export const pendingNote = (wanted: number, delivered: number): string =>
  `想要第 ${wanted} 档，此刻只能投到第 ${delivered} 档（用户专注，或今天这一档的次数用完，或这个空档刚响过一次）；差的那截身体记着，在下一个空档（他回来、解锁、开终端）补投，他看过就不再投。不用为这个再发一条`;

// undefined：没给，保持原样；null：清掉；false：给了但不是时间
export function parseSeeBy(v: string | null | undefined): string | null | undefined | false {
  if (v === undefined) return undefined;
  if (v === null || !String(v).trim()) return null;
  const t = new Date(String(v));
  return Number.isNaN(t.getTime()) ? false : t.toISOString();
}

import type { Store } from '../store/repo.ts';
import type { SignalBus } from './bus.ts';
import type { Hand, HandScale, InboxItem } from '../shared/types.ts';
import { parseRecipe, rebaseOnto, resetRebase, branchHead, type GitMergeRecipe } from './landing/index.ts';
import { describeVerification, verificationBadge } from './verify.ts';
import { HALT_DENIAL } from './halt.ts';
import { localTime } from '../shared/time.ts';

// 落地跟上基线（architecture-v3 §7.3，D72）。手准备的是"某一刻的目标分支加我的改动"，用户点头往往在几小时、几天之后，
// 这中间他自己一直在提交，快进合并就做不成了（真实运行里点头的延迟是 28 小时到 17 天）。
// 身体的做法：把手的提交变基到现在的目标分支上，在同一个 worktree 里重跑验证，过了就还是一次快进。
// 两个时刻做：用户点头的那一刻（必做）；用户离开时把收件箱里过期的先跟上（省得他回来点头时等）。
// 跟不上（冲突，或跟上之后验证红了）不落地，条目带徽章、发一条 decide.stale 叫醒心智去重做。

export const BADGE_CONFLICT = '基线冲突';
const VERIFY_BADGES = ['机器✓', '机器✗', '机器△', '未机器验证'];

export type RefreshOutcome = { ok: true; note: string | null } | { ok: false; why: string };

export interface RefreshDeps {
  store: Store;
  bus: SignalBus;
  log: (line: string) => void;
  // 在手的 worktree 里按它的权限档重跑验证，改动与规模按新基线重算；这只手没有 worktree 就返回 null
  reverify: (hand: Hand) => Promise<{ verification: Hand['verification']; changes: Hand['changes']; scale: HandScale | null } | null>;
  halted?: () => boolean;
  onChange?: () => void;
}

const isOpen = (item: InboxItem): boolean => ['pending', 'published', 'held'].includes(item.status);

const mergeRecipe = (item: InboxItem): GitMergeRecipe | null => {
  const r = item.type === 'decide' ? parseRecipe(item.landing ?? null) : null;
  return r?.kind === 'git.merge' ? r : null;
};

export class Refresher {
  private d: RefreshDeps;
  private inflight = new Map<string, Promise<RefreshOutcome>>();
  private failedAt = new Map<string, string>();                           // 条目 → 上次没跟上时目标分支的位置：基线没再动就不重试
  private failedHead = new Map<string, { head: string; why: string }>();  // 回退失败时的兜底：分支仍停在该失败提交上时不放行
  private sweeping = false;
  constructor(deps: RefreshDeps) { this.d = deps; }

  // 同一条同时只跟一次：用户点头时正好在跟，就等那一次的结果
  refresh(item: InboxItem): Promise<RefreshOutcome> {
    const running = this.inflight.get(item.id);
    if (running) return running;
    const p = this.run(item).finally(() => this.inflight.delete(item.id));
    this.inflight.set(item.id, p);
    return p;
  }

  // 用户不在时：把收件箱里开着的、基线已经前进的决定一条条跟上。在这条基线上已经试过没成的不重试
  async sweep(): Promise<number> {
    if (this.sweeping || this.d.halted?.()) return 0;
    this.sweeping = true;
    let n = 0;
    try {
      for (const { id } of this.d.store.listItems({ status: ['published', 'held'] })) {
        if (this.d.halted?.()) break;
        const item = this.d.store.getItem(id);   // 前面那条可能验证了几分钟，这条也许已经处理过（E 接手的分支归用户，不能再变基）
        const recipe = item && isOpen(item) ? mergeRecipe(item) : null;
        if (!item || !recipe) continue;
        const base = branchHead(recipe.repo, recipe.into);
        if (base && this.failedAt.get(item.id) === base) continue;
        const r = await this.refresh(item);
        if (!r.ok || r.note) n++;
      }
    } finally { this.sweeping = false; }
    return n;
  }

  private async run(item: InboxItem): Promise<RefreshOutcome> {
    if (this.d.halted?.()) return { ok: false, why: HALT_DENIAL };
    const recipe = mergeRecipe(item);
    if (!recipe) return { ok: true, note: null };
    const r = rebaseOnto(recipe);
    if (r.ok && !r.moved) {
      const stuck = this.failedHead.get(item.id);
      if (stuck) {
        if (branchHead(recipe.repo, recipe.branch) === stuck.head) return { ok: false, why: stuck.why };
        this.failedHead.delete(item.id);
      }
      return { ok: true, note: null };
    }
    const now = new Date();
    const cur = this.d.store.getItem(item.id) ?? item;
    if (!r.ok) {
      const tried = `跟上 ${recipe.into} 没成`;
      const already = (cur.detail ?? '').includes(`${tried}（`) && (cur.detail ?? '').includes(`：${r.why}`);   // 同一个原因只说一次
      if (!already) {
        this.d.store.updateItem(item.id, { detail: `${cur.detail ?? ''}\n\n${tried}（${localTime(now)}）：${r.why}`.trim(), badges: r.conflict ? [...cur.badges.filter((b) => b !== BADGE_CONFLICT), BADGE_CONFLICT] : cur.badges });
        if (!this.d.halted?.()) this.stale(item, `${r.why}。在新的 ${recipe.into} 上重派一只手重做并 publish(replaces: ${item.id})，或 drop_item`);
        this.d.onChange?.();
        this.d.log(`[refresh] ${item.id}: ${r.why}`);
      }
      const base = branchHead(recipe.repo, recipe.into);
      if (base) this.failedAt.set(item.id, base);
      return { ok: false, why: r.why };
    }
    this.failedAt.delete(item.id);
    this.failedHead.delete(item.id);

    const hand = cur.handId ? this.d.store.getHand(cur.handId) : null;
    let re: Awaited<ReturnType<RefreshDeps['reverify']>> = null;
    let reverifyErr: string | null = null;
    if (hand) {
      try { re = await this.d.reverify(hand); } catch (e) {
        reverifyErr = e instanceof Error ? e.message : String(e);
        this.d.log(`[refresh] ${item.id}: reverify failed: ${reverifyErr}`);
      }
    }
    const fresh = this.d.store.getItem(item.id) ?? cur;
    if (!isOpen(fresh)) return { ok: false, why: `条目在重跑验证时已经处理过（${fresh.reaction ?? fresh.status}）` };
    const v = re?.verification ?? null;
    const red = !!v && !v.ok && !v.limited;
    if ((red && v) || reverifyErr !== null) {
      const rolledBack = resetRebase(recipe, r.was, r.head);
      const baseShort = r.base.slice(0, 7);
      const why = red && v
        ? `跟上 ${recipe.into}（${baseShort}）之后验证没过：${describeVerification(v)}`
        : `跟上 ${recipe.into}（${baseShort}）之后重跑验证出错：${reverifyErr}`;
      this.failedAt.set(item.id, r.base);
      if (!rolledBack) {
        this.failedHead.set(item.id, { head: r.head, why });
        this.d.log(`[refresh] ${item.id}: failed to reset ${recipe.branch} back to ${r.was.slice(0, 7)}`);
      }
      if (hand && re) {
        this.d.store.updateHand(hand.id, rolledBack
          ? { verification: v }
          : { verification: v, changes: re.changes ?? hand.changes, scale: re.scale ?? hand.scale ?? null, baseSha: r.base });
      }
      const badges = fresh.badges.filter((b) => b !== BADGE_CONFLICT).map((b) => (re && VERIFY_BADGES.includes(b) ? verificationBadge(v) : b));
      const detailText = fresh.detail ?? '';
      const already = detailText.includes(`${recipe.into} 前进到 ${baseShort}`) && (
        red && v
          ? detailText.includes(`机器✗ ${v.command}`) && (!v.tail || detailText.includes(v.tail))
          : detailText.includes(`重跑验证出错：${reverifyErr}`)
      );
      if (!already) {
        const rollbackNote = rolledBack ? `；已回退分支到 ${r.was.slice(0, 7)}` : '；回退分支失败，已禁止自动合并';
        const note = red && v
          ? `跟上基线（${localTime(now)}）：${recipe.into} 前进到 ${baseShort}，改动已变基到其上（${r.was.slice(0, 7)} → ${r.head.slice(0, 7)}）；重新验证：${describeVerification(v)}${rollbackNote}\n${v.tail}`
          : `跟上基线（${localTime(now)}）：${recipe.into} 前进到 ${baseShort}，改动已变基到其上（${r.was.slice(0, 7)} → ${r.head.slice(0, 7)}）；重跑验证出错：${reverifyErr}${rollbackNote}`;
        this.d.store.updateItem(item.id, { detail: `${detailText}\n\n${note}`.trim(), badges });
        if (!this.d.halted?.()) this.stale(item, `${why}。续派手在这个分支上修好再端，或 drop_item`);
        this.d.onChange?.();
      } else if (badges.join('\0') !== fresh.badges.join('\0')) {
        this.d.store.updateItem(item.id, { badges });
        this.d.onChange?.();
      }
      this.d.log(`[refresh] ${item.id}: rebased onto ${recipe.into} ${baseShort}; ${red && v ? describeVerification(v) : `reverify error: ${reverifyErr}`}${rolledBack ? '; rolled back' : '; rollback failed'}`);
      return { ok: false, why };
    }
    if (hand && re) this.d.store.updateHand(hand.id, { verification: v, changes: re.changes ?? hand.changes, scale: re.scale ?? hand.scale ?? null, baseSha: r.base });
    const badges = fresh.badges.filter((b) => b !== BADGE_CONFLICT).map((b) => (re && VERIFY_BADGES.includes(b) ? verificationBadge(v) : b));
    const note = `跟上基线（${localTime(now)}）：${recipe.into} 前进到 ${r.base.slice(0, 7)}，改动已变基到其上（${r.was.slice(0, 7)} → ${r.head.slice(0, 7)}）；重新验证：${re ? describeVerification(v) : '没有重跑（这条不是手的 worktree）'}`;
    this.d.store.updateItem(item.id, { detail: `${fresh.detail ?? ''}\n\n${note}`.trim(), badges });
    this.d.onChange?.();
    this.d.log(`[refresh] ${item.id}: rebased onto ${recipe.into} ${r.base.slice(0, 7)}; ${re ? describeVerification(v) : 'not re-verified'}`);
    return { ok: true, note: `已先跟上 ${recipe.into}（${r.base.slice(0, 7)}）${re ? `并重跑验证：${describeVerification(v)}` : ''}` };
  }

  private stale(item: InboxItem, summary: string): void {
    this.d.bus.emit({ id: `stale-${item.id}-${Date.now().toString(36)}`, ts: new Date().toISOString(), source: 'system', type: 'decide.stale', key: item.id, summary: `收件箱里的「${item.title.slice(0, 50)}」（${item.id}）跟不上基线：${summary}`, salience: 2 });
  }
}

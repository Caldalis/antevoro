import { dirname, join } from 'node:path';
import type { Store } from '../store/repo.ts';
import type { Guard } from './guard.ts';
import type { InboxPort } from './tools/types.ts';
import { FIXED_OPTIONS, isFixedOption, splitOption } from '../shared/options.ts';
import type { InboxItem, Attention, Nudge, Capability, RLevel, Level } from '../shared/types.ts';
import type { Lang } from '../shared/lang.ts';
import { BADGE_BYPASS } from '../shared/types.ts';
import { assessRisk } from './risk.ts';
import { validateBranchDelete, validatePush, validateShell, validateHttp, validateLarkSend, validateAgent, pushPreview, parseRecipe, describeRecipe, formatPluginParams, recipeCapability, defaultRLevel, type Recipe, type LarkRunner } from './landing/index.ts';
import { describeVerification, verificationBadge } from './verify.ts';
import { bumpRecord, levelFor, levelNeeded, levelRank, downgrade, consecutiveAccepts } from './record.ts';
import type { Workspace } from './workspace.ts';
import type { NudgeDeliverer } from './nudge.ts';
import { repoOfWorktree } from './worktree.ts';
import { CopyManager } from './copydir.ts';
import type { Hand } from '../shared/types.ts';
import { needsReview, type Adversary, type Evidence } from './adversary.ts';
import { execFileSync } from 'node:child_process';
import { withinScope, changedFiles, describeScope, scopeFor } from './scope.ts';
import { Delivery, pendingNote, parseSeeBy } from './delivery.ts';
import { itemBusy } from './item-lock.ts';

// 收件箱（architecture-v3 §8）：条目只能经心智的工具进来；decide 的落地配方由这里附，心智造不出来。
// 条目的一生：pending →（机器 / 对手验证）→ 徽章就绪 → published → 用户 react。

export interface InboxDeps {
  store: Store;
  guard: Guard;
  attention: () => Attention;
  workspace: Workspace;
  stateDir: string;
  allowedHosts: string[];
  deniedHosts?: string[];                                // http 配方永远不许请求的主机，优先于允许名单
  snapshotRoot?: string;                                 // fs.apply 落地前的快照放哪
  lark?: LarkRunner;                                     // lark.send 的校验与发送经它
  plugins?: { actions(): Array<{ name: string; label: string; actions: Array<{ op: string; about: string; effect: 'draft' | 'send' | 'other'; reversible: boolean }> }> };   // 插件动作的声明：等级和效果从这里盖章
  log: (line: string) => void;
  discardHand?: (handId: string, why: string) => void;   // 撤掉 decide 条目时顺手清它的 worktree
  nudger?: NudgeDeliverer | null;                        // 梯子第 3、4 档的投递
  adversary?: Adversary | null;                          // 对手复核
  autoLand?: (item: InboxItem, now: string, nod?: 'auto' | 'bypass') => Promise<{ ok: boolean; detail: string; queued?: boolean }>;   // L4：R1 动作不问就落地
  halted?: () => boolean;                                // 紧急停止中：不自动落地
  deniedApps?: string[];                                 // agent 配方永远不许操作的应用（名字或 bundle id），含感知的不记名单，优先于允许名单
  allowedApps?: string[];                                // agent 配方允许操作的应用（bundle id）
  accessibility?: () => boolean | null;                  // 感知助手有没有辅助功能权限（agent 配方要）
  onChange?: (badge: string, counts: Record<string, number>) => void;   // 徽章变了：推给订阅的壳
  lang?: () => Lang;
}

export const IGNORED_AFTER_MS = 24 * 3_600_000;   // 用户看到之后这么久都没反应，撤掉时算一次"被无视"，进战绩
const PROMOTE_AFTER = 5;

type Prepared = { recipe: Recipe; rLevel: RLevel; capability: Capability | null; badges: string[]; detail: string; evidence: Pick<Evidence, 'intent' | 'diff' | 'verification' | 'cwd'> };

export class Inbox implements InboxPort {
  private d: InboxDeps;
  readonly delivery: Delivery;
  constructor(deps: InboxDeps) {
    this.d = deps;
    this.delivery = new Delivery({ store: deps.store, guard: deps.guard, attention: deps.attention, stateDir: deps.stateDir, nudger: deps.nudger ?? null, halted: deps.halted, lang: deps.lang, onChange: deps.onChange });
  }

  async publish(input: Parameters<InboxPort['publish']>[0]) {
    const now = new Date();
    const bad = (rejected: string) => ({ ok: false as const, rejected });
    if (!input.title.trim()) return bad('title 不能为空');
    if (!input.whyNow.trim()) return bad('why_now 必填：这是你的时机判断，用户要看到');
    if (input.goalId && !this.d.store.getGoal(input.goalId)) return bad(`目标 ${input.goalId} 不存在`);
    const seeBy = parseSeeBy(input.seeBy ?? null);
    if (seeBy === false) return bad('see_by 不是合法 ISO 时间');
    let replaced = input.replaces ? this.d.store.getItem(input.replaces) : null;
    if (input.replaces && !replaced) return bad(`replaces 指向的 ${input.replaces} 不存在`);
    const cannotReplace = () => {
      const why = replaced ? this.untouchable(replaced.id) : null;
      return why ? bad(`${why}，不能被取代。先看它的结果，还需要端就不带 replaces 再发`) : null;
    };
    const early = cannotReplace();
    if (early) return early;
    const badges: string[] = [];
    let landing: string | null = null;
    let rLevel: RLevel | null = null;
    let capability: Capability | null = null;
    let detail = input.detail;
    let handId = input.handId;
    let prepared: Prepared | null = null;
    // 条目挂在哪个目标上决定战绩记给谁：心智没写就随手
    const goalId = input.goalId ?? (handId ? this.d.store.getHand(handId)?.goalId ?? null : null);

    const sidecarHand = handId ? this.d.store.getHand(handId)?.isolation === 'sidecar' : false;
    if (sidecarHand && input.type === 'decide') return bad('旁路手的产物只能是 finding：它看的是用户正在改的东西，不能变成要用户点头的动作（product-design §2.3）。要准备改动就另派 worktree 的手');
    if (input.type === 'decide' && input.action) {
      if (handId) return bad('decide 的 hand_id 和 action 只能给一个');
      const p = await this.prepareAction(input, goalId);
      if (!p.ok) return bad(p.why);
      prepared = p.prepared;
    } else if (input.type === 'decide' && input.landing) {
      // daemon 自己的工具附的配方：goal.patch、guard.set。改的是账本不是世界，R1，不占能力
      const r = parseRecipe(input.landing);
      if (!r || (r.kind !== 'goal.patch' && r.kind !== 'guard.set' && r.kind !== 'workspace.add' && r.kind !== 'hand.grant')) return bad('不认识的内部配方');
      if (r.kind === 'hand.grant') { const v = this.checkGrant(r); if (!v.ok) return bad(v.why); }
      landing = input.landing;
      if (this.d.guard.values().trustMode === 'bypass') detail = `${detail ?? ''}\n\n（现在是落地不问档，但改你给它的权限、守卫、工作区目录这一类仍然要你点头）`.trim();
      rLevel = r.kind === 'hand.grant' && r.credential ? 'R3' : 'R1';
      if (r.kind === 'workspace.add' && this.d.store.listItems({ status: ['pending', 'published', 'held'] }).some((i) => i.type === 'decide' && i.landing === input.landing)) return bad('同样的加目录提议已经有一条在等用户决定：同一个意图只端一条');
      badges.push(rLevel, r.kind === 'goal.patch' ? '改目标' : r.kind === 'guard.set' ? '改守卫' : r.kind === 'hand.grant' ? '放行' : '加目录');
    } else if (input.type === 'decide') {
      if (!handId) return bad('decide 必须带 hand_id 或 action：要用户决定的只能是一只手准备好的东西，或 daemon 能直接执行的动作');
      const p = this.prepareMerge(input, handId);
      if (!p.ok) return bad(p.why);
      prepared = p.prepared;
    }
    if (prepared) {
      landing = JSON.stringify(prepared.recipe);
      const open = this.d.store.listItems({ status: ['pending', 'published', 'held'] }).filter((i) => i.type === 'decide' && i.id !== replaced?.id);
      const dup = open.find((i) => i.landing === landing);
      if (dup) return bad(`同样的动作已经有一条在等用户决定（${dup.id}「${dup.title.slice(0, 40)}」）：同一个意图只端一条，要换说法先 drop_item 旧的`);
      // 落地失败后换个法子重端：心智常忘记带 replaces（回放 8 次 0 收敛），由身体替它把旧的那条换掉，不再拒绝
      replaced ??= failedTwinOf(open, prepared.recipe);
      const busy = cannotReplace();
      if (busy) return busy;
      rLevel = prepared.rLevel;
      capability = prepared.capability;
      badges.push(...prepared.badges);
      detail = prepared.detail;
    }
    if (input.type === 'finding') {
      if (!handId && !input.source && !input.memoryIds.length) badges.push('未验证');
      if (handId) {
        const h = this.d.store.getHand(handId);
        if (!h) return bad(`手 ${handId} 不存在`);
        badges.push(h.isolation === 'sidecar' ? '旁路' : '手');
      }
    }
    if (input.type === 'candidate') {
      const g = this.d.guard.values();
      const ctx = this.d.guard.context(now, this.d.attention());
      if (ctx.candidatesToday >= g.maxCandidatesPerDay) return bad(`今天的候选目标已达上限 ${g.maxCandidatesPerDay}`);
    }
    // 等级不拦准备，也不拦用户的点头（D73）。等级不够这个动作要的那一级，说明这个目标第一次要做这类动作、或上次出过事被降了级：
    // 端给用户之前先过对手（§7.2）。此外 R3 必过，R2 抽检，R1 只在该目标快要升级时
    let adversary: InboxItem['adversary'] = null;
    const spent = (tokens: number): void => this.d.store.insertLedgerEntry(new Date().toISOString(), 'tokens', goalId, tokens, `adversary:${input.title.trim().slice(0, 40)}`);   // 对手花的，来一笔记一笔
    if (prepared && rLevel && capability) {
      const promotable = consecutiveAccepts(this.d.store, goalId ?? 'goal-help') >= PROMOTE_AFTER - 1;
      const probation = levelRank(levelFor(this.d.store, goalId, capability).own) < levelRank(levelNeeded(rLevel));
      if (needsReview(rLevel, this.d.guard.values().adversaryR2Rate, promotable, probation)) {
        if (!this.d.adversary) {
          if (rLevel === 'R3') return bad('R3 的动作必须经对手复核，但对手还没接上');
        } else {
          const g = goalId ? this.d.store.getGoal(goalId) : this.d.store.getGoal('goal-help');
          const r = await this.d.adversary.review({ title: input.title.trim(), goal: g ? { statement: g.statement, hypothesis: g.hypothesis, authority: g.authority } : null, recipe: describeRecipe(prepared.recipe), rLevel, capability, ...prepared.evidence }, spent);
          if (!r.ok) {
            if (rLevel === 'R3') return bad(`R3 的动作必须经对手复核，这次没复核成：${r.why}。稍后再 publish 一次`);
            badges.push('对手未裁');
          } else {
            adversary = r.verdict;
            badges.push(r.verdict.verdict === 'approve' ? '对手✓' : '对手✗');
            detail = `${detail ?? ''}\n\n对手（${r.verdict.model}，${Math.round(r.verdict.durationMs / 1000)} 秒${probation && rLevel !== 'R3' ? '；这个目标第一次要做这类动作，或上次出过事，所以先过对手' : ''}）：${r.verdict.verdict === 'approve' ? '通过' : '不通过'}\n${r.verdict.reasons.map((x) => `- ${x}`).join('\n')}${r.verdict.unverifiable.length ? `\n验不了：${r.verdict.unverifiable.join('；')}` : ''}`.trim();
            if (r.verdict.verdict === 'reject') {
              // 复核不过：R3 不能端出去；R2、R1 也不端，战绩记一次、相关能力降一级（product-design §5.3）：下一次同类动作仍要先过对手
              bumpRecord(this.d.store, goalId, 'adversaryReject', now.toISOString());
              const notes = downgrade(this.d.store, goalId, capability, `对手复核不过：${r.verdict.reasons[0] ?? ''}`, now.toISOString());
              this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: handId ?? null, text: `对手否决了「${input.title.slice(0, 60)}」：${r.verdict.reasons.join('；').slice(0, 400)}${notes.length ? `。权威降级：${notes.join('，')}` : ''}`, meta: { adversary: r.verdict } });
              return { ok: false as const, rejected: `对手复核不过，没有端给用户：${r.verdict.reasons.join('；').slice(0, 600)}${notes.length ? `。权威已降级：${notes.join('，')}（下一次同类动作仍会先过对手）` : ''}。修好再发，或 discard_hand`, adversary: r.verdict };
            }
            // shell 有撤销命令才算 R2 的前提是对手认可那条撤销命令；对手通过即认可
          }
        }
      }
      if (rLevel === 'R3' && !adversary) {
        // 抽不到的情形只会是 R2/R1；R3 到这里必有裁决。保险起见再挡一次
        return bad('R3 的动作没有对手裁决，不能端出去');
      }
    }

    if (rLevel === 'R3' && !prepared && landing) {
      const gr = parseRecipe(landing);
      if (gr?.kind === 'hand.grant') {
        if (!this.d.adversary) return bad('凭据类放行必须经对手复核，但对手还没接上');
        const gh = this.d.store.getHand(gr.handId);
        const gg = goalId ? this.d.store.getGoal(goalId) : this.d.store.getGoal('goal-help');
        const rv = await this.d.adversary.review({ title: input.title.trim(), goal: gg ? { statement: gg.statement, hypothesis: gg.hypothesis, authority: gg.authority } : null, recipe: describeRecipe(gr), rLevel: 'R3', capability: null, intent: `${gh?.what ?? ''}\n为什么：${gh?.why ?? ''}`, diff: `被挡住的手的报告：\n${(gh?.report ?? '').slice(0, 1500)}`, verification: null, cwd: null }, spent);
        if (!rv.ok) return bad(`凭据类放行必须经对手复核，这次没复核成：${rv.why}。稍后再申请一次`);
        adversary = rv.verdict;
        badges.push(rv.verdict.verdict === 'approve' ? '对手✓' : '对手✗');
        detail = `${detail ?? ''}\n\n对手（${rv.verdict.model}，${Math.round(rv.verdict.durationMs / 1000)} 秒）：${rv.verdict.verdict === 'approve' ? '通过' : '不通过'}\n${rv.verdict.reasons.map((x) => `- ${x}`).join('\n')}${rv.verdict.unverifiable.length ? `\n验不了：${rv.verdict.unverifiable.join('；')}` : ''}`.trim();
        if (rv.verdict.verdict === 'reject') return { ok: false as const, rejected: `对手复核不过，没有端给用户：${rv.verdict.reasons.join('；').slice(0, 600)}`, adversary: rv.verdict };
      }
    }

    // 上面的校验和对手复核可能花了几分钟，旧的那条这期间用户可能点过：再核一次，从这里到撤掉它之间不再等待
    const late = cannotReplace();
    if (late) return late;

    // 心智给的是想要的档；此刻投到第几档由投递定，差的那截等空档补（D70）。旁路的发现不抢焦点：最高第 2 档
    const nudge = Math.max(0, Math.min(sidecarHand ? 2 : 4, Math.round(input.nudge)));
    const id = `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const item: InboxItem = {
      id, type: input.type, goalId, reportId: null, handId, status: 'published',
      title: input.title.trim(), detail, source: input.source ?? (handId ? `hand:${handId}` : 'chief'), badges, rLevel, capability,
      options: null, whyNow: input.whyNow, nudge: nudge as Nudge, landing, undo: null,
      createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null, undoneAt: null, adversary,
      delivered: 0, seenAt: null, seeBy: seeBy ?? null, nudgedAt: now.toISOString(), heldUntil: null,
    };
    this.d.store.insertItem(item);
    if (handId) this.d.store.updateHand(handId, { disposed: true });
    if (replaced) this.drop(replaced.id, `被新条目 ${id}「${input.title.trim().slice(0, 40)}」取代`);
    this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: id, text: `心智发了 ${input.type}「${input.title.slice(0, 80)}」${rLevel ? `（${rLevel}${adversary ? `，对手${adversary.verdict === 'approve' ? '✓' : '✗'}` : ''}）` : ''}，想要第 ${nudge} 档${seeBy ? `，最晚 ${seeBy} 要被看到` : ''}。为什么现在：${input.whyNow}`, meta: { type: input.type, nudge, rLevel } });
    // L4 自治：这类能力在这个目标上已被用户升到 L4，范围内的 R1 动作不问就做，做完报告（§5.2）；范围外照常端给用户，条目上写明为什么没自动做
    const autoLand = this.d.autoLand;
    const mode = this.d.guard.values().trustMode;
    const irreversibleSend = prepared?.recipe.kind === 'plugin.action' && prepared.recipe.effect === 'send' && !prepared.recipe.reversible;
    const bypass = mode === 'bypass' && input.type === 'decide' && !!prepared && !!capability && !!autoLand && !this.d.halted?.() && !irreversibleSend;
    const l4 = mode === 'auto' && input.type === 'decide' && capability && rLevel === 'R1' && levelFor(this.d.store, goalId, capability, this.d.guard.values(), now).level === 'L4' && !!autoLand && !this.d.halted?.();
    const inScope = l4 && prepared ? withinScope(scopeFor(this.d.store, goalId, capability!), prepared.recipe, prepared.recipe.kind === 'fs.apply' ? [...prepared.recipe.modified, ...prepared.recipe.created, ...prepared.recipe.deleted] : changedFiles(handId ? this.d.store.getHand(handId)?.changes : null)) : null;
    if (l4 && inScope && !inScope.ok) {
      badges.push('L4 范围外');
      this.d.store.updateItem(id, { badges: [...badges], detail: `${detail ?? ''}\n\nL4 但没有自动落地：${inScope.why}。范围：${describeScope(scopeFor(this.d.store, goalId, capability!))}；要放宽：antevoro goal scope ${goalId ?? 'goal-help'} ${capability} '{"paths":["…"]}'`.trim() });
    }
    if (l4 && inScope?.ok) {
      const r = await autoLand!(this.d.store.getItem(id)!, now.toISOString());
      const g = this.d.store.getGoal(goalId ?? 'goal-help');
      this.d.store.insertItem({
        id: `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId, reportId: null, handId: null, status: 'published',
        title: `${r.ok ? 'L4 已自动落地' : 'L4 自动落地失败'}：${input.title.trim().slice(0, 60)}`, detail: `${r.detail}\n\n${g?.note ?? ''}\n不想要就 antevoro undo；觉得范围不对就 antevoro goal authority ${goalId ?? 'goal-help'} ${capability} L3`.trim(),
        source: 'daemon', badges: ['L4'], rLevel: null, capability, options: null, whyNow: '这类动作你已授权不问就做', nudge: nudge as Nudge, landing: null, undo: null,
        createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null, undoneAt: null, adversary: null,
      });
      this.renderBadge();
      return { ok: true as const, itemId: id, nudge, badges, auto_landed: r.ok, detail: r.detail };
    }
    // 落地不问：没有人点头，动作该过的校验（执行范围、对手复核、风险规则）前面都过了；落地后每一次都通知用户
    if (bypass) {
      badges.push(BADGE_BYPASS);
      this.d.store.updateItem(id, { badges: [...badges] });
      const r = await autoLand!(this.d.store.getItem(id)!, now.toISOString(), 'bypass');
      if (!r.ok && !r.queued) {
        const cur = this.d.store.getItem(id);
        if (cur?.badges.includes(BADGE_BYPASS)) {
          const cleaned = cur.badges.filter((b) => b !== BADGE_BYPASS);
          this.d.store.updateItem(id, { badges: cleaned });
          badges.splice(0, badges.length, ...cleaned);
        }
      }
      this.reportBypass(id, input.title.trim(), goalId, capability!, r, now);
      this.renderBadge();
      return { ok: true as const, itemId: id, nudge, badges, auto_landed: r.ok && !r.queued, ...(r.queued ? { queued: true } : {}), detail: r.detail };
    }
    const delivered = this.delivery.deliver(item, now);
    this.renderBadge();
    return { ok: true as const, itemId: id, nudge, delivered, ...(delivered < nudge ? { pending: pendingNote(nudge, delivered) } : {}), badges, r_level: rLevel, ...(rLevel === 'R3' ? { note: 'R3：用户要单独 confirm，批量 Y 不执行' } : {}) };
  }

  // 落地不问没有人点头：每一次落地都留一条状态并投到梯子上，让用户第一时间知道它做了什么、怎么撤
  private reportBypass(itemId: string, title: string, goalId: string | null, capability: Capability, r: { ok: boolean; detail: string; queued?: boolean }, now: Date): void {
    const ts = now.toISOString();
    const head = r.queued ? '落地不问，已确认，等你离开后执行' : r.ok ? '已自动落地（落地不问）' : '自动落地失败（落地不问）';
    const undo = this.d.store.getItem(itemId)?.undo ? '要撤回：antevoro undo。' : '这类动作没有撤销。';
    const status: InboxItem = {
      id: `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId, reportId: null, handId: null, status: 'published',
      title: `${head}：${title.slice(0, 60)}`,
      detail: `${r.detail}\n\n这一条没有等你点头，是权限模式设成了「落地不问」。${undo}不想再这样：antevoro guard mode auto（或 设置 → 权限模式）。`,
      source: 'daemon', badges: [BADGE_BYPASS], rLevel: null, capability, options: null, whyNow: '你设了落地不问：动作没有等你点头，所以每一次都通知你', nudge: 3, landing: null, undo: null,
      createdAt: ts, publishedAt: ts, reaction: null, reactedAt: null, undoneAt: null, adversary: null, delivered: 0, seenAt: null, seeBy: null, nudgedAt: ts, heldUntil: null,
    };
    this.d.store.insertItem(status);
    this.delivery.deliver(status, now);
  }

  // 放行条目发出去之前的校验：手要在、是用户主动派的、已经停了；同一只手不并行两条放行
  private checkGrant(r: Extract<Recipe, { kind: 'hand.grant' }>): { ok: true } | { ok: false; why: string } {
    const h = this.d.store.getHand(r.handId);
    if (!h) return { ok: false, why: `手 ${r.handId} 不存在` };
    if (h.origin !== 'user') return { ok: false, why: '这只手不是用户主动的任务派的：项目自己醒来做的事保持默认权限，没有放行入口' };
    if (h.state === 'working' || h.state === 'queued') return { ok: false, why: `手 ${h.id} 还在跑，等它停了再申请放行` };
    const dup = this.d.store.listItems({ status: ['pending', 'published', 'held'] }).find((i) => { const x = parseRecipe(i.landing); return i.type === 'decide' && x?.kind === 'hand.grant' && x.handId === r.handId; });
    if (dup) return { ok: false, why: `手 ${r.handId} 已经有一条放行在等用户决定（${dup.id}）` };
    return { ok: true };
  }

  // 一只手的实际改动 → git.merge（R1）
  private prepareMerge(input: Parameters<InboxPort['publish']>[0], handId: string): { ok: true; prepared: Prepared } | { ok: false; why: string } {
    const h = this.d.store.getHand(handId);
    if (!h) return { ok: false, why: `手 ${handId} 不存在` };
    if (h.state === 'working' || h.state === 'queued') return { ok: false, why: `手 ${handId} 还在跑` };
    if (h.isolation === 'copy' || h.isolation === 'scratch') return this.prepareFsApply(input, h);
    if (h.isolation === 'sidecar') return { ok: false, why: `手 ${handId} 是旁路手，只能出 finding` };
    if (!h.worktree || !h.branch || !h.baseBranch) return { ok: false, why: `手 ${handId} 是只读的，没有可落地的改动` };
    const repo = h.repo ?? repoOfWorktree(h.worktree);
    if (!repo) return { ok: false, why: `手 ${handId} 的 worktree 找不到所属仓库` };
    const c = h.changes;
    if (!c || (c.modified.length + c.created.length + c.deleted.length + c.commits.length) === 0) return { ok: false, why: `手 ${handId} 没有改动` };
    const risk = assessRisk(c);
    if (risk.decision === 'reject') return { ok: false, why: `手 ${handId} 的改动被风险规则拒绝：${risk.explanation}` };
    const dup = this.d.store.listItems({ status: ['pending', 'published', 'held'] }).find((i) => i.type === 'decide' && i.handId === handId);
    if (dup) return { ok: false, why: `手 ${handId} 已经有一条待决定的条目 ${dup.id}` };
    const recipe: Recipe = { kind: 'git.merge', repo, worktree: h.worktree, branch: h.branch, into: h.baseBranch };
    let diff: string | null = null;
    try { diff = execFileSync('git', ['diff', `${h.baseBranch}...${h.branch}`], { cwd: repo, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }); } catch { /* 拿不到就不给 */ }
    const detail = [
      input.detail ?? '', '', formatChanges(c), '',
      `仓库: ${repo}`, `worktree: ${h.worktree}`, `branch: ${h.branch} → ${h.baseBranch}`, `风险：${risk.explanation}`,
      `机器验证：${describeVerification(h.verification)}${h.verification && !h.verification.ok ? `\n${h.verification.tail}` : ''}`,
      h.report ? `\n手的报告：\n${h.report}` : '',
    ].join('\n').trim();
    return { ok: true, prepared: { recipe, rLevel: 'R1', capability: 'files_code', badges: ['R1', `风险 ${risk.level}`, verificationBadge(h.verification)], detail, evidence: { intent: `${h.what}\n为什么：${h.why}`, diff, verification: h.verification ? `${describeVerification(h.verification)}\n${h.verification.tail}` : null, cwd: h.worktree } } };
  }

  // 普通目录的手的改动 → fs.apply（R1）：副本里改了哪些文件、原目录当时的哈希、快照放哪
  private prepareFsApply(input: Parameters<InboxPort['publish']>[0], h: Hand): { ok: true; prepared: Prepared } | { ok: false; why: string } {
    if (!h.worktree || !h.dir) return { ok: false, why: `手 ${h.id} 的副本不在了` };
    const c0 = h.changes;
    const scratchPick = h.isolation === 'scratch' && input.files?.length ? input.files.map((f) => f.trim().replace(/^\.\//, '')).filter(Boolean) : null;
    const missing = c0 && scratchPick ? scratchPick.filter((f) => !c0.created.includes(f)) : [];
    if (missing.length) return { ok: false, why: `files 里的 ${missing.join('、')} 不在临时目录的新增文件里；现有：${c0!.created.join('、')}` };
    const c = c0 && scratchPick ? { ...c0, created: c0.created.filter((f) => scratchPick.includes(f)) } : c0;
    if (!c || (c.modified.length + c.created.length + c.deleted.length) === 0) return { ok: false, why: `手 ${h.id} 没有改动` };
    const risk = assessRisk(c);
    if (risk.decision === 'reject') return { ok: false, why: `手 ${h.id} 的改动被风险规则拒绝：${risk.explanation}` };
    const dup = this.d.store.listItems({ status: ['pending', 'published', 'held'] }).find((i) => i.type === 'decide' && i.handId === h.id);
    if (dup) return { ok: false, why: `手 ${h.id} 已经有一条待决定的条目 ${dup.id}` };
    const scratch = h.isolation === 'scratch';
    const manifest = scratch ? { files: {} as Record<string, string> } : new CopyManager(dirname(h.worktree), () => []).manifest({ path: h.worktree });
    if (!manifest) return { ok: false, why: `手 ${h.id} 的副本清单读不到，不知道原目录当时的样子` };
    const base: Record<string, string> = {};
    for (const f of [...c.modified, ...c.deleted]) if (manifest.files[f]) base[f] = manifest.files[f]!;
    const recipe: Recipe = { kind: 'fs.apply', from: h.worktree, to: h.dir, modified: c.modified, created: c.created, deleted: c.deleted, base, snapshotDir: join(this.d.snapshotRoot ?? join(dirname(h.worktree), '..', 'snapshots'), h.id) };
    let diff: string | null = null;
    if (!scratch) try { diff = execFileSync('git', ['diff', '--no-index', '--no-color', '--', h.dir, h.worktree], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }); } catch (e) { diff = (e as { stdout?: string }).stdout ?? null; }
    const detail = [
      input.detail ?? '', '', formatChanges(c), '',
      scratch ? `送到: ${h.dir}（只新增文件；那里已有同名文件时这一批不会落地）${c0 && scratchPick ? `；不交付、留在临时目录：${c0.created.filter((f) => !scratchPick.includes(f)).join('、') || '（没有）'}` : ''}` : `目录: ${h.dir}（不是 git 仓库）`, `${scratch ? '临时目录' : '副本'}: ${h.worktree}`, `风险：${risk.explanation.replace('在 git 控制下，落地是快进合并', '落地是把文件搬回原目录，落地前快照')}`,
      `机器验证：${describeVerification(h.verification)}${h.verification && !h.verification.ok ? `\n${h.verification.tail}` : ''}`,
      h.report ? `\n手的报告：\n${h.report}` : '',
    ].join('\n').trim();
    return { ok: true, prepared: { recipe, rLevel: 'R1', capability: 'files_code', badges: ['R1', `风险 ${risk.level}`, verificationBadge(h.verification)], detail, evidence: { intent: `${h.what}\n为什么：${h.why}`, diff, verification: h.verification ? `${describeVerification(h.verification)}\n${h.verification.tail}` : null, cwd: h.worktree } } };
  }

  // 心智请求的 daemon 动作：删分支（R1）、推送（R2/R3）、shell（R2/R3）、http（R3）、lark.send（R2）
  private async prepareAction(input: Parameters<InboxPort['publish']>[0], goalId: string | null): Promise<{ ok: true; prepared: Prepared } | { ok: false; why: string }> {
    const a = input.action!;
    const goal = goalId ? this.d.store.getGoal(goalId) : null;
    const repoFallback = goal?.roots.find((r) => this.d.workspace.repoFor(r)) ?? null;
    const intent = `${input.title.trim()}\n${input.detail ?? ''}\n为什么现在：${input.whyNow}`;
    if (a.kind === 'git.branch.delete') {
      const r = this.d.workspace.resolveRepo(a.repo, repoFallback);
      if (!r.ok) return { ok: false, why: r.why };
      let cur: string | null = null;
      try { cur = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: r.repo.path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* detached */ }
      const v = validateBranchDelete(r.repo.path, a.branch ?? '', cur);
      if (!v.ok) return { ok: false, why: v.why };
      const recipe: Recipe = { kind: 'git.branch.delete', repo: r.repo.path, branch: a.branch!, sha: v.sha };
      return { ok: true, prepared: { recipe, rLevel: 'R1', capability: 'git', badges: ['R1', '删分支'], detail: [input.detail ?? '', '', `落地：${describeRecipe(recipe)}。可撤销：antevoro undo`].join('\n').trim(), evidence: { intent, diff: null, verification: null, cwd: r.repo.path } } };
    }
    if (a.kind === 'git.push') {
      const r = this.d.workspace.resolveRepo(a.repo, repoFallback);
      if (!r.ok) return { ok: false, why: r.why };
      const v = validatePush(r.repo.path, a.remote, a.branch);
      if (!v.ok) return { ok: false, why: v.why };
      const rLevel = defaultRLevel(v.recipe);
      const preview = pushPreview(v.recipe);
      let diff: string | null = null;
      try { diff = execFileSync('git', ['diff', v.recipe.remoteSha ? `${v.recipe.remoteSha}..${v.recipe.localSha}` : `${v.recipe.localSha}~1..${v.recipe.localSha}`], { cwd: r.repo.path, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }); } catch { /* 第一次推或没有父提交 */ }
      return { ok: true, prepared: { recipe: v.recipe, rLevel, capability: 'git', badges: [rLevel, v.recipe.shared ? '共享分支' : '推送'], detail: [input.detail ?? '', '', `落地：${describeRecipe(v.recipe)}`, preview, rLevel === 'R3' ? '\nR3：要你单独 confirm，批量 Y 不执行；共享分支推上去没有撤销' : '\n可撤销：antevoro undo（远端拨回）'].join('\n').trim(), evidence: { intent, diff: `${preview}\n\n${diff ?? ''}`, verification: null, cwd: r.repo.path } } };
    }
    if (a.kind === 'shell') {
      const v = validateShell(this.d.workspace, a.cwd, a.cmd, repoFallback);
      if (!v.ok) return { ok: false, why: v.why };
      const recipe: Recipe = { kind: 'shell', cwd: v.cwd, cmd: String(a.cmd).trim(), undoCmd: a.undo_cmd?.trim() || null, network: !!a.network, expect: a.expect?.trim() || null };
      const rLevel = defaultRLevel(recipe);
      return { ok: true, prepared: { recipe, rLevel, capability: 'terminal', badges: [rLevel, '命令'], detail: [input.detail ?? '', '', `落地：${describeRecipe(recipe)}`, rLevel === 'R3' ? '\nR3（没有撤销命令）：要你单独 confirm，批量 Y 不执行' : '\n有撤销命令，对手认可后按 R2：Y 即执行，antevoro undo 跑撤销命令'].join('\n').trim(), evidence: { intent, diff: null, verification: null, cwd: v.cwd } } };
    }
    if (a.kind === 'lark.send') {
      if (!this.d.lark) return { ok: false, why: 'lark.send 还没接上（lark-cli）' };
      const v = await validateLarkSend(this.d.lark, a);
      if (!v.ok) return { ok: false, why: v.why };
      return { ok: true, prepared: { recipe: v.recipe, rLevel: 'R2', capability: 'messaging', badges: ['R2', '飞书'], detail: [input.detail ?? '', '', `落地：${describeRecipe(v.recipe)}`, '\n可撤销：antevoro undo（发出 24 小时内撤回）'].join('\n').trim(), evidence: { intent, diff: v.recipe.text, verification: null, cwd: null } } };
    }
    if (a.kind === 'agent') {
      const v = validateAgent(this.d.allowedApps ?? [], this.d.accessibility?.() ?? null, a, undefined, this.d.deniedApps ?? []);
      if (!v.ok) return { ok: false, why: v.why };
      return { ok: true, prepared: { recipe: v.recipe, rLevel: 'R3', capability: 'desktop_gui', badges: ['R3', '桌面'], detail: [input.detail ?? '', '', `落地：${describeRecipe(v.recipe)}`, '\nR3：要你单独 confirm，批量 Y 不执行；无撤销。confirm 之后不会立刻跑：等你离开（键鼠 10 分钟没动，屏幕没锁）几分钟后再执行（它会把这个应用带到前台按按钮、打字，你回来它就停手）；现在就要跑：antevoro confirm <n> now，这时你最好在旁边看着，antevoro stop 随时能停'].join('\n').trim(), evidence: { intent, diff: `应用：${v.recipe.appName}（${v.recipe.app}）\n任务：${v.recipe.task}\n后置条件：${v.recipe.expect}`, verification: null, cwd: null } } };
    }
    if (a.kind === 'http') {
      const v = validateHttp(this.d.allowedHosts, a.method, a.url, this.d.deniedHosts ?? []);
      if (!v.ok) return { ok: false, why: v.why };
      const recipe: Recipe = { kind: 'http', method: v.method, url: v.url, body: a.body ?? null, expectStatus: typeof a.expect_status === 'number' ? a.expect_status : null };
      return { ok: true, prepared: { recipe, rLevel: 'R3', capability: 'browser', badges: ['R3', '请求'], detail: [input.detail ?? '', '', `落地：${describeRecipe(recipe)}`, '\nR3：要你单独 confirm，批量 Y 不执行；无撤销'].join('\n').trim(), evidence: { intent, diff: recipe.body, verification: null, cwd: null } } };
    }
    if (a.kind === 'plugin.action') {
      if (!this.d.plugins) return { ok: false, why: '插件没接上，做不了插件动作' };
      const plugin = (a.plugin ?? '').trim(), op = (a.op ?? '').trim();
      const info = this.d.plugins.actions().find((p) => p.name === plugin);
      if (!info) return { ok: false, why: `没有在跑、也没有声明动作的插件 ${plugin}；有动作的：${this.d.plugins.actions().map((p) => p.name).join('、') || '（没有）'}` };
      const decl = info.actions.find((x) => x.op === op);
      if (!decl) return { ok: false, why: `插件 ${info.label}（${plugin}）没有声明动作 ${op}；能做的：${info.actions.map((x) => x.op).join('、') || '（没有）'}` };
      const params = a.params && typeof a.params === 'object' && !Array.isArray(a.params) ? a.params : {};
      // effect 与 reversible 以声明为准，心智在 params 里写的任何东西都不改变等级
      const recipe: Recipe = { kind: 'plugin.action', plugin, op, about: decl.about, effect: decl.effect, reversible: decl.reversible, params };
      const rLevel = defaultRLevel(recipe);
      const tail = rLevel === 'R3' ? '\nR3：要你单独 confirm，批量 Y 不执行；发出去收不回，没有撤销；哪怕开着「落地不问」也只会等你点头' : rLevel === 'R2' ? '\n可撤销：antevoro undo' : '\n不改世界（如存草稿），没有可撤的东西也无所谓';
      return { ok: true, prepared: { recipe, rLevel, capability: 'messaging', badges: [rLevel, `插件 ${info.label}`], detail: [input.detail ?? '', '', `落地：${describeRecipe(recipe)}`, tail].join('\n').trim(), evidence: { intent, diff: formatPluginParams(params), verification: null, cwd: null } } };
    }
    return { ok: false, why: `不认识的 action ${String((a as { kind: string }).kind)}` };
  }

  ask(input: Parameters<InboxPort['ask']>[0]) {
    const now = new Date();
    if (input.goalId) {
      if (!this.d.store.getGoal(input.goalId)) return { ok: false as const, rejected: `目标 ${input.goalId} 不存在` };
      // 定向只做一轮、不来回（D42）：同一目标同时只能有一道开着的问题。答过之后出现新情况可以再问；默认总目标一直在，不能一辈子只问一次
      const open = this.d.store.listItems({ status: ['pending', 'published', 'held'] }).find((i) => i.type === 'question' && i.goalId === input.goalId);
      if (open) return { ok: false as const, rejected: `目标 ${input.goalId} 还有一道没答的问题（${open.id}）；一次只问一道，等它答了再问（D42）` };
    }
    const options = [...input.options.filter((o) => !isFixedOption(splitOption(o).label)), ...FIXED_OPTIONS];
    const seeBy = parseSeeBy(input.seeBy ?? null);
    if (seeBy === false) return { ok: false as const, rejected: 'see_by 不是合法 ISO 时间' };
    const nudge = Math.max(0, Math.min(4, Math.round(input.nudge)));
    const id = `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const item: InboxItem = {
      id, type: 'question', goalId: input.goalId, reportId: null, handId: null, status: 'published',
      title: input.question, detail: input.why, source: 'chief', badges: input.blocking ? ['阻塞'] : [], rLevel: null, capability: null,
      options, whyNow: input.why, nudge: nudge as Nudge, landing: null, undo: null,
      createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null, undoneAt: null, adversary: null,
      delivered: 0, seenAt: null, seeBy: seeBy ?? null, nudgedAt: now.toISOString(), heldUntil: null,
    };
    this.d.store.insertItem(item);
    const delivered = this.delivery.deliver(item, now);
    this.renderBadge();
    this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: id, text: `心智问用户：${input.question}（${options.join(' / ')}）`, meta: {} });
    return { ok: true as const, itemId: id, deliveredTo: 'inbox' as const, options, nudge, delivered, ...(delivered < nudge ? { pending: pendingNote(nudge, delivered) } : {}) };
  }

  // 心智这会儿能不能动这一条：关了的不能；用户点了头正在落地的也不能，它的 worktree 正用着（item-lock.ts）
  private untouchable(itemId: string): string | null {
    const i = this.d.store.getItem(itemId);
    if (!i) return `条目 ${itemId} 不存在`;
    if (i.status === 'reacted' || i.status === 'dropped') return `条目 ${itemId} 已经 ${i.reaction ?? i.status}`;
    return itemBusy(this.d.store, itemId) ? `条目 ${itemId} 正在处理中（用户刚点了头，或正在落地），等有了结果再说` : null;
  }

  // 压到 until：到点身体放回收件箱，按它原来想要的档重新投（之前只改状态，没人放回，压后等于消失）
  hold(itemId: string, until: string, why: string) {
    const no = this.untouchable(itemId);
    if (no) return { ok: false as const, rejected: no };
    const i = this.d.store.getItem(itemId)!;
    const t = new Date(until);
    if (Number.isNaN(t.getTime())) return { ok: false as const, rejected: 'until 不是合法 ISO 时间' };
    this.d.store.updateItem(itemId, { status: 'held', heldUntil: t.toISOString(), detail: `${i.detail ?? ''}\n\n（压到 ${t.toISOString()}：${why}）`.trim() });
    this.renderBadge();
    return { ok: true as const, note: `到 ${t.toISOString()} 身体会把它放回收件箱；想提前就 nudge_item` };
  }

  nudge(itemId: string, nudge: number, seeBy: string | null | undefined, why: string) {
    const no = this.untouchable(itemId);
    return no ? { ok: false as const, rejected: no } : this.delivery.nudge(itemId, nudge, seeBy, why, new Date());
  }

  drop(itemId: string, why: string) {
    const no = this.untouchable(itemId);
    if (no) return { ok: false as const, rejected: no };
    const i = this.d.store.getItem(itemId)!;
    const now = new Date();
    this.d.store.updateItem(itemId, { status: 'dropped', reaction: null });
    // 用户看到了、一天都没理、现在心智自己撤了：这是"被无视"，进目标的战绩（product-design §6.3）。
    // 从没被看到的不算：那是没送到，不是用户不要（真实运行 20 天里记的"被无视"多数是这种）
    const ignored = i.type !== 'status' && !!i.seenAt && now.getTime() - new Date(i.seenAt).getTime() >= IGNORED_AFTER_MS;
    const unseen = i.type !== 'status' && !i.seenAt;
    if (ignored) bumpRecord(this.d.store, i.goalId, 'ignored', now.toISOString());
    this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: itemId, text: `心智撤掉了「${i.title.slice(0, 60)}」：${why}${ignored ? '（用户看到后一天以上没有反应，记为被无视）' : unseen ? '（用户从没看到过它：没送到，不算被无视）' : ''}`, meta: { ignored, unseen } });
    // 撤掉的 decide 对应的 worktree 没人会再落地：一起清掉，不留分支在用户仓库里
    if (i.type === 'decide' && i.handId) this.d.discardHand?.(i.handId, `条目 ${itemId} 被撤：${why}`);
    this.renderBadge();
    return { ok: true as const };
  }

  // 三个出口（菜单栏的数、终端那一行、菜单栏的整份菜单）都由投递渲染
  renderBadge(): void { this.delivery.render(); }
}

export function formatChanges(c: { modified: string[]; created: string[]; deleted: string[]; commits: Array<{ hash: string; message: string }> }): string {
  const L: string[] = [];
  if (c.commits.length) L.push(`提交：\n${c.commits.map((x) => `  ${x.hash.slice(0, 7)} ${x.message}`).join('\n')}`);
  if (c.modified.length) L.push(`改动的文件：${c.modified.join('、')}`);
  if (c.created.length) L.push(`新增的文件：${c.created.join('、')}`);
  if (c.deleted.length) L.push(`删除的文件：${c.deleted.join('、')}`);
  return L.join('\n');
}

// 落地失败后换个法子重端，和失败那条是同一个意图：同类动作、同一个目标（仓库、目录或主机）。回放调章程时 8 次回放没有一次撤旧的，所以做成约束
export function failedTwinOf(open: InboxItem[], recipe: Recipe): InboxItem | null {
  return open.find((i) => i.badges.includes('落地失败') && sameTarget(parseRecipe(i.landing), recipe)) ?? null;
}

function sameTarget(a: Recipe | null, b: Recipe): boolean {
  if (!a || a.kind !== b.kind) return false;
  if (a.kind === 'shell' && b.kind === 'shell') return a.cwd === b.cwd;
  if (a.kind === 'http' && b.kind === 'http') return new URL(a.url).host === new URL(b.url).host;
  if (a.kind === 'fs.apply' && b.kind === 'fs.apply') return a.to === b.to;
  if (a.kind === 'lark.send' && b.kind === 'lark.send') return a.to === b.to;
  if (a.kind === 'agent' && b.kind === 'agent') return a.app === b.app;
  return 'repo' in a && 'repo' in b && a.repo === b.repo;
}

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../store/repo.ts';
import type { Guard } from './guard.ts';
import type { InboxPort } from './tools/types.ts';
import type { InboxItem, Attention, Nudge, Capability } from '../shared/types.ts';
import { assessRisk } from './risk.ts';
import { validateBranchDelete } from './landing.ts';
import { describeVerification, verificationBadge } from './verify.ts';
import { bumpRecord, requireLevel, observeOnly, levelFor } from './record.ts';
import type { Workspace } from './workspace.ts';
import type { NudgeDeliverer } from './nudge.ts';
import { repoOfWorktree } from './worktree.ts';
import { execFileSync } from 'node:child_process';

// 收件箱（architecture-v3 §8）：条目只能经心智的工具进来；decide 的落地配方由这里附，心智造不出来。

export interface InboxDeps {
  store: Store;
  guard: Guard;
  attention: () => Attention;
  workspace: Workspace;
  stateDir: string;
  log: (line: string) => void;
  discardHand?: (handId: string, why: string) => void;   // 撤掉 decide 条目时顺手清它的 worktree
  nudger?: NudgeDeliverer | null;                        // 梯子第 3、4 档的投递
  autoLand?: (item: InboxItem, now: string) => { ok: boolean; detail: string };   // L4：R1 动作不问就落地
}

const FIXED_OPTIONS = ['都不对', '我自己说'];
const IGNORED_AFTER_MS = 24 * 3_600_000;   // 发出去这么久用户都没反应，撤掉时算一次"被无视"，进战绩

export class Inbox implements InboxPort {
  private d: InboxDeps;
  constructor(deps: InboxDeps) { this.d = deps; }

  publish(input: Parameters<InboxPort['publish']>[0]) {
    const now = new Date();
    const bad = (rejected: string) => ({ ok: false as const, rejected });
    if (!input.title.trim()) return bad('title 不能为空');
    if (!input.whyNow.trim()) return bad('why_now 必填：这是你的时机判断，用户要看到');
    if (input.goalId && !this.d.store.getGoal(input.goalId)) return bad(`目标 ${input.goalId} 不存在`);
    const badges: string[] = [];
    let landing: string | null = null;
    let rLevel: InboxItem['rLevel'] = null;
    let capability: Capability | null = null;
    let detail = input.detail;
    let handId = input.handId;
    // 条目挂在哪个目标上决定战绩记给谁：心智没写就随手
    let goalId = input.goalId ?? (handId ? this.d.store.getHand(handId)?.goalId ?? null : null);

    if (input.type === 'decide' && input.action) {
      if (handId) return bad('decide 的 hand_id 和 action 只能给一个');
      if (input.action.kind !== 'git.branch.delete') return bad(`不认识的 action ${String((input.action as { kind: string }).kind)}`);
      const r = this.d.workspace.resolveRepo(input.action.repo);
      if (!r.ok) return bad(r.why);
      let cur: string | null = null;
      try { cur = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: r.repo.path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* detached */ }
      const v = validateBranchDelete(r.repo.path, input.action.branch, cur);
      if (!v.ok) return bad(v.why);
      landing = JSON.stringify({ kind: 'git.branch.delete', repo: r.repo.path, branch: input.action.branch, sha: v.sha });
      rLevel = 'R1';
      capability = 'git';
      badges.push('R1', '删分支');
      detail = [input.detail ?? '', '', `落地：删除 ${r.repo.name} 的分支 ${input.action.branch}（现在在 ${v.sha.slice(0, 7)}）。可撤销：antevoro undo`].join('\n').trim();
    } else if (input.type === 'decide' && input.landing) {
      // daemon 自己的工具附的配方：goal.patch、guard.set。改的是账本不是世界，R1，不占能力
      let kind = '';
      try { kind = String((JSON.parse(input.landing) as { kind?: string }).kind ?? ''); } catch { return bad('内部配方不是合法 JSON'); }
      if (kind !== 'goal.patch' && kind !== 'guard.set') return bad(`不认识的内部配方 ${kind}`);
      landing = input.landing;
      rLevel = 'R1';
      badges.push('R1', kind === 'goal.patch' ? '改目标' : '改守卫');
    } else if (input.type === 'decide') {
      if (!handId) return bad('decide 必须带 hand_id 或 action：要用户决定的只能是一只手准备好的东西，或 daemon 能直接执行的动作');
      const h = this.d.store.getHand(handId);
      if (!h) return bad(`手 ${handId} 不存在`);
      if (h.state === 'working' || h.state === 'queued') return bad(`手 ${handId} 还在跑`);
      if (!h.worktree || !h.branch || !h.baseBranch) return bad(`手 ${handId} 是只读的，没有可落地的改动`);
      const repo = h.repo ?? repoOfWorktree(h.worktree);
      if (!repo) return bad(`手 ${handId} 的 worktree 找不到所属仓库`);
      const c = h.changes;
      if (!c || (c.modified.length + c.created.length + c.deleted.length + c.commits.length) === 0) return bad(`手 ${handId} 没有改动`);
      const risk = assessRisk(c);
      if (risk.decision === 'reject') return bad(`手 ${handId} 的改动被风险规则拒绝：${risk.explanation}`);
      const dup = this.d.store.listItems({ status: ['pending', 'published', 'held'] }).find((i) => i.type === 'decide' && i.handId === handId);
      if (dup) return bad(`手 ${handId} 已经有一条待决定的条目 ${dup.id}`);
      landing = JSON.stringify({ kind: 'git.merge', repo, worktree: h.worktree, branch: h.branch, into: h.baseBranch });
      rLevel = 'R1';
      capability = 'files_code';
      badges.push('R1', `风险 ${risk.level}`, verificationBadge(h.verification));
      detail = [
        input.detail ?? '', '', formatChanges(c), '',
        `仓库: ${repo}`, `worktree: ${h.worktree}`, `branch: ${h.branch} → ${h.baseBranch}`, `风险：${risk.explanation}`,
        `机器验证：${describeVerification(h.verification)}${h.verification && !h.verification.ok ? `\n${h.verification.tail}` : ''}`,
        h.report ? `\n手的报告：\n${h.report}` : '',
      ].join('\n').trim();
    }
    if (input.type === 'finding') {
      if (!handId && !input.source && !input.memoryIds.length) badges.push('未验证');
      if (handId) {
        const h = this.d.store.getHand(handId);
        if (!h) return bad(`手 ${handId} 不存在`);
        badges.push('手');
      }
    }
    if (input.type === 'candidate') {
      const g = this.d.guard.values();
      const ctx = this.d.guard.context(now, this.d.attention());
      if (ctx.candidatesToday >= g.maxCandidatesPerDay) return bad(`今天的候选目标已达上限 ${g.maxCandidatesPerDay}`);
    }
    // 权威（product-design §5.2）：decide 要 L2 以上；全 L0 的目标连建议都不发
    if (input.type === 'decide' && capability) {
      const denied = requireLevel(this.d.store, goalId, capability, 'L2', '端出要你决定的动作');
      if (denied) return bad(denied);
    }
    if ((input.type === 'finding' || input.type === 'candidate') && observeOnly(this.d.store, goalId)) return bad(`目标 ${goalId ?? 'goal-help'} 的权威全是 L0：只能观察，不能建议。用户可以手动调回（antevoro goal authority ${goalId ?? 'goal-help'} files_code L1）`);
    const nudge = this.clampNudge(input.nudge, now);
    const id = `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const item: InboxItem = {
      id, type: input.type, goalId, reportId: null, handId, status: 'published',
      title: input.title.trim(), detail, source: input.source ?? (handId ? `hand:${handId}` : 'chief'), badges, rLevel, capability,
      options: null, whyNow: input.whyNow, nudge: nudge as Nudge, landing, undo: null,
      createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null, undoneAt: null,
    };
    this.d.store.insertItem(item);
    if (handId) this.d.store.updateHand(handId, { disposed: true });
    this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: id, text: `心智发了 ${input.type}「${input.title.slice(0, 80)}」，第 ${nudge} 档。为什么现在：${input.whyNow}`, meta: { type: input.type, nudge } });
    // L4 自治：这类能力在这个目标上已被用户升到 L4，R1 动作不问就做，做完报告（§5.2）
    if (input.type === 'decide' && capability && rLevel === 'R1' && levelFor(this.d.store, goalId, capability).level === 'L4' && this.d.autoLand) {
      const r = this.d.autoLand(this.d.store.getItem(id)!, now.toISOString());
      const g = this.d.store.getGoal(goalId ?? 'goal-help');
      this.d.store.insertItem({
        id: `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId, reportId: null, handId: null, status: 'published',
        title: `${r.ok ? 'L4 已自动落地' : 'L4 自动落地失败'}：${input.title.trim().slice(0, 60)}`, detail: `${r.detail}\n\n${g?.note ?? ''}\n不想要就 antevoro undo；觉得范围不对就 antevoro goal authority ${goalId ?? 'goal-help'} ${capability} L3`.trim(),
        source: 'daemon', badges: ['L4'], rLevel: null, capability, options: null, whyNow: '这类动作你已授权不问就做', nudge: nudge as Nudge, landing: null, undo: null,
        createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null, undoneAt: null,
      });
      this.renderBadge();
      return { ok: true as const, itemId: id, nudge, badges, auto_landed: r.ok, detail: r.detail };
    }
    this.recordNudge(item, nudge, now);
    this.renderBadge();
    return { ok: true as const, itemId: id, nudge, badges };
  }

  ask(input: Parameters<InboxPort['ask']>[0]) {
    const now = new Date();
    if (input.goalId) {
      if (!this.d.store.getGoal(input.goalId)) return { ok: false as const, rejected: `目标 ${input.goalId} 不存在` };
      const prior = this.d.store.listItems().find((i) => i.type === 'question' && i.goalId === input.goalId);
      if (prior) return { ok: false as const, rejected: `目标 ${input.goalId} 已经问过一轮（${prior.id}）；定向只做一轮（D42）` };
    }
    const options = [...input.options.filter((o) => !FIXED_OPTIONS.includes(o)), ...FIXED_OPTIONS];
    const nudge = this.clampNudge(input.nudge, now);
    const id = `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const item: InboxItem = {
      id, type: 'question', goalId: input.goalId, reportId: null, handId: null, status: 'published',
      title: input.question, detail: input.why, source: 'chief', badges: input.blocking ? ['阻塞'] : [], rLevel: null, capability: null,
      options, whyNow: input.why, nudge: nudge as Nudge, landing: null, undo: null,
      createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null, undoneAt: null,
    };
    this.d.store.insertItem(item);
    this.recordNudge(item, nudge, now);
    this.renderBadge();
    this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: id, text: `心智问用户：${input.question}（${options.join(' / ')}）`, meta: {} });
    return { ok: true as const, itemId: id, deliveredTo: 'inbox' as const, options };
  }

  hold(itemId: string, until: string, why: string) {
    const i = this.d.store.getItem(itemId);
    if (!i) return { ok: false as const, rejected: `条目 ${itemId} 不存在` };
    if (i.status === 'reacted' || i.status === 'dropped') return { ok: false as const, rejected: `条目 ${itemId} 已经 ${i.status}` };
    const t = new Date(until);
    if (Number.isNaN(t.getTime())) return { ok: false as const, rejected: 'until 不是合法 ISO 时间' };
    this.d.store.updateItem(itemId, { status: 'held', detail: `${i.detail ?? ''}\n\n（压到 ${t.toISOString()}：${why}）`.trim() });
    this.renderBadge();
    return { ok: true as const };
  }

  drop(itemId: string, why: string) {
    const i = this.d.store.getItem(itemId);
    if (!i) return { ok: false as const, rejected: `条目 ${itemId} 不存在` };
    if (i.status === 'reacted' || i.status === 'dropped') return { ok: false as const, rejected: `条目 ${itemId} 已经 ${i.status}` };
    const now = new Date();
    this.d.store.updateItem(itemId, { status: 'dropped', reaction: null });
    // 发出去一天都没人理、现在心智自己撤了：这是"被无视"，进目标的战绩（product-design §6.3）
    const ignored = i.type !== 'status' && i.publishedAt && now.getTime() - new Date(i.publishedAt).getTime() >= IGNORED_AFTER_MS;
    if (ignored) bumpRecord(this.d.store, i.goalId, 'ignored', now.toISOString());
    this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: itemId, text: `心智撤掉了「${i.title.slice(0, 60)}」：${why}${ignored ? '（发出一天以上没有反应，记为被无视）' : ''}`, meta: { ignored: !!ignored } });
    // 撤掉的 decide 对应的 worktree 没人会再落地：一起清掉，不留分支在用户仓库里
    if (i.type === 'decide' && i.handId) this.d.discardHand?.(i.handId, `条目 ${itemId} 被撤：${why}`);
    this.renderBadge();
    return { ok: true as const };
  }

  // 梯子按注意状态与每日上限截断（§4.4、§8.4）。第 4 档是兜底提醒：只受每日一条限制，用完退到第 3 档再按注意状态截
  private clampNudge(requested: number, now: Date): number {
    const g = this.d.guard.values();
    const attention = this.d.attention();
    const ctx = this.d.guard.context(now, attention);
    let n = Math.max(0, Math.min(4, Math.round(requested)));
    if (n === 4 && ctx.nudgesToday[4] < g.maxNudgesPerDay[4]) return 4;
    n = Math.min(n, 3, g.maxNudgeTierByAttention[attention]);
    if (n === 3 && ctx.nudgesToday[3] >= g.maxNudgesPerDay[3]) n = 2;
    return n;
  }

  private recordNudge(item: InboxItem, tier: number, now: Date): void {
    if (tier < 1) return;
    this.d.store.insertAttention({ ts: now.toISOString(), state: this.d.attention(), source: 'nudge', inboxReadAt: null, nudgeTier: tier as Nudge, nudgeItemId: item.id, reactedAfterMs: null });
    this.d.nudger?.deliver(item, tier as Nudge);
  }

  // 梯子第 1、2 档读的一行（§8.4）
  renderBadge(): void {
    const open = this.d.store.listItems({ status: ['published'] });
    const counts = { decide: 0, question: 0, finding: 0, candidate: 0, status: 0 };
    for (const i of open) counts[i.type]++;
    const parts = [counts.decide ? `${counts.decide} 要你决定` : '', counts.question ? `${counts.question} 问题` : '', counts.finding ? `${counts.finding} 发现` : '', counts.candidate ? `${counts.candidate} 候选目标` : ''].filter(Boolean);
    const line = open.length ? `antevoro 收件箱：${parts.join('，')}（antevoro inbox）` : '';
    try { mkdirSync(this.d.stateDir, { recursive: true }); writeFileSync(join(this.d.stateDir, 'badge.txt'), line + (line ? '\n' : '')); } catch { /* 忽略 */ }
  }
}

export function formatChanges(c: { modified: string[]; created: string[]; deleted: string[]; commits: Array<{ hash: string; message: string }> }): string {
  const L: string[] = [];
  if (c.commits.length) L.push(`提交：\n${c.commits.map((x) => `  ${x.hash.slice(0, 7)} ${x.message}`).join('\n')}`);
  if (c.modified.length) L.push(`改动的文件：${c.modified.join('、')}`);
  if (c.created.length) L.push(`新增的文件：${c.created.join('、')}`);
  if (c.deleted.length) L.push(`删除的文件：${c.deleted.join('、')}`);
  return L.join('\n');
}

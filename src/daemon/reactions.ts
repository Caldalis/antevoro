import type { Store } from '../store/repo.ts';
import type { SignalBus } from './bus.ts';
import type { Guard } from './guard.ts';
import type { InboxItem, ItemStatus, Goal } from '../shared/types.ts';
import { allowedReaction } from '../shared/react-syntax.ts';
import { land, discard, parseLanding, parseBranchDelete, landBranchDelete } from './landing.ts';
import { defaultAuthority } from './tools/goals.ts';
import type { ReactRequest } from './sources/spool.ts';

// 反应的执行（architecture-v3 §8.3）。确定性，不调模型；daemon 是唯一调用者。
// 每个字母都变成经历；心智在整理时把它们提炼成经验（§3.1）。

export interface ReactOutcome { itemId: string; title: string; reaction: string; ok: boolean; detail: string }

const OPEN: ItemStatus[] = ['pending', 'published', 'held'];
const FINDING_LABEL: Record<string, string> = { A: '已知', B: '没用', C: '有用', D: '有用，多来点' };

export interface ReactionDeps { store: Store; bus: SignalBus; guard: Guard; workspaceRoot: string }

export function applyReactions(deps: ReactionDeps, req: ReactRequest): ReactOutcome[] {
  const { store, bus } = deps;
  const now = new Date().toISOString();
  const out: ReactOutcome[] = [];
  for (const p of req.picks) {
    const item = store.getItem(p.itemId);
    const base = { itemId: p.itemId, title: item?.title ?? '', reaction: p.reaction };
    if (!item) { out.push({ ...base, ok: false, detail: '条目不存在' }); continue; }
    if (!OPEN.includes(item.status)) { out.push({ ...base, ok: false, detail: `已经处理过（${item.reaction ?? item.status}）` }); continue; }
    if (!allowedReaction(item.type, p.reaction, item.options?.length ?? 0)) { out.push({ ...base, ok: false, detail: `这类条目（${item.type}）不接受 ${p.reaction}` }); continue; }
    if (item.rLevel === 'R3' && p.reaction === 'Y') { out.push({ ...base, ok: false, detail: 'R3 需要单独确认，批量 Y 不执行' }); continue; }
    const r = applyOne(deps, item, p, now);
    out.push({ ...base, ...r });
    // 成功和失败都记：用户点了 Y 但落不了地（main 前进了、worktree 不干净），正是心智该知道的事
    store.appendEpisode({ ts: now, kind: 'reaction', refId: item.id, text: `用户对「${item.title.slice(0, 80)}」（${item.type}）反应 ${p.reaction}${p.text ? `：${p.text}` : ''}。${r.ok ? r.detail : `没有执行成功：${r.detail}`}`, meta: { reaction: p.reaction, type: item.type, itemId: item.id, goalId: item.goalId, handId: item.handId, ok: r.ok } });
    if (r.ok) {
      const first = store.listAttention(200).find((a) => a.nudgeItemId === item.id && a.reactedAfterMs === null);
      if (first?.id !== undefined) store.recordReactionDelay(first.id, Date.now() - new Date(first.ts).getTime());
    }
  }
  if (req.note.trim()) {
    store.appendEpisode({ ts: now, kind: 'reaction', refId: null, text: `用户的时机反馈：${req.note.trim()}`, meta: { note: req.note.trim() } });
  }
  const meaningful = out.filter((o) => o.ok || /落地失败|无法执行/.test(o.detail));
  if (meaningful.length || req.note.trim()) {
    bus.emit({
      id: `react-${req.id}`, ts: now, source: 'user', type: 'user.reacted',
      summary: [...meaningful.map((o) => `${o.reaction}「${o.title.slice(0, 40)}」${o.ok ? '' : `（${o.detail}）`}`), req.note.trim() ? `时机反馈：${req.note.trim()}` : ''].filter(Boolean).join('；').slice(0, 2000),
      salience: 2,
    });
  }
  return out;
}

function applyOne(deps: ReactionDeps, item: InboxItem, p: ReactRequest['picks'][number], now: string): { ok: boolean; detail: string } {
  const { store } = deps;
  const close = (reaction: string, extra: Partial<InboxItem> = {}) => store.updateItem(item.id, { status: 'reacted', reaction, reactedAt: now, ...extra });

  if (item.type === 'decide') {
    const landing = parseLandingAny(item.landing);
    if (p.reaction === 'L') { store.updateItem(item.id, { status: 'held', reaction: 'L', reactedAt: now }); return { ok: true, detail: '以后再说，心智会另找时间' }; }
    if (p.reaction === 'Y') {
      if (!landing) return { ok: false, detail: '这条没有落地说明，无法执行' };
      if (landing.kind === 'git.merge') {
        const r = land(landing);
        if (!r.ok) { store.updateItem(item.id, { detail: `${item.detail ?? ''}\n\n落地失败（${now.slice(0, 16)}）：${r.why}` }); return { ok: false, detail: `落地失败：${r.why}` }; }
        close('Y', { undo: JSON.stringify(r.undo) });
        if (item.handId) store.updateHand(item.handId, { worktree: null, branch: null, disposed: true });
        bumpRecord(store, item.goalId, 'Y', now);
        return { ok: true, detail: `已落地，${r.detail}` };
      }
      if (landing.kind === 'git.branch.delete') {
        const r = landBranchDelete(landing);
        if (!r.ok) { store.updateItem(item.id, { detail: `${item.detail ?? ''}\n\n落地失败（${now.slice(0, 16)}）：${r.why}` }); return { ok: false, detail: `落地失败：${r.why}` }; }
        close('Y', { undo: JSON.stringify(r.undo) });
        bumpRecord(store, item.goalId, 'Y', now);
        return { ok: true, detail: r.detail };
      }
      if (landing.kind === 'goal.patch') {
        const g = store.getGoal(landing.goalId);
        if (!g) return { ok: false, detail: `目标 ${landing.goalId} 不存在了` };
        store.updateGoal(g.id, { ...landing.patch, history: [...g.history, { ts: now, by: 'user', patch: landing.patch, why: '用户 Y 了心智的提议' }] } as Partial<Goal>);
        close('Y');
        return { ok: true, detail: `目标已改：${JSON.stringify(landing.patch)}` };
      }
      if (landing.kind === 'guard.set') {
        deps.guard.set(landing.key as never, landing.value);
        close('Y');
        return { ok: true, detail: `守卫 ${landing.key} 已改为 ${JSON.stringify(landing.value)}` };
      }
      return { ok: false, detail: `不认识的落地方式 ${String((landing as { kind: string }).kind)}` };
    }
    if (p.reaction === 'N') {
      if (landing?.kind === 'git.merge') discard(landing.repo, landing.worktree, landing.branch);
      if (landing?.kind === 'git.branch.delete') { close('N'); bumpRecord(store, item.goalId, 'N', now); return { ok: true, detail: '不删，分支留着' }; }
      if (item.handId) store.updateHand(item.handId, { worktree: null, branch: null, disposed: true });
      close('N');
      bumpRecord(store, item.goalId, 'N', now);
      return { ok: true, detail: landing?.kind === 'git.merge' ? '已丢弃，worktree 和分支已删除' : '已拒绝' };
    }
    close('E');
    bumpRecord(store, item.goalId, 'E', now);
    return { ok: true, detail: landing?.kind === 'git.merge' ? `交给你：cd ${landing.worktree}（分支 ${landing.branch}）` : '交给你' };
  }

  if (item.type === 'finding') {
    close(p.reaction);
    return { ok: true, detail: `记为「${FINDING_LABEL[p.reaction]}」` };
  }

  if (item.type === 'candidate') {
    if (p.reaction === 'Y') {
      const id = `goal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
      store.insertGoal({
        id, kind: 'top', by: 'user', statement: item.title, hypothesis: null, serves: [], tags: [], dependsOn: [], roots: [], state: 'active', priority: 10,
        budgetTokens: 2_000_000, authority: defaultAuthority(), record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 },
        history: [{ ts: now, by: 'user', patch: { state: 'active' }, why: `用户确认了候选目标（条目 ${item.id}）` }],
        createdAt: now, trialUntil: null, lastReportAt: null, lastAcceptedAt: null, note: null,
      });
      close('Y', { goalId: id });
      return { ok: true, detail: `已确认，新总目标 ${id}` };
    }
    close('N');
    return { ok: true, detail: '已记下不要这个方向' };
  }

  // question：=k 选第 k 项，=0 自己说
  const k = Number(p.reaction.slice(1));
  const answer = k === 0 ? (p.text ?? '').trim() : (item.options?.[k - 1] ?? '');
  if (!answer) return { ok: false, detail: '=0 后面要跟你的答案' };
  close(k === 0 ? `=0:${answer.slice(0, 200)}` : p.reaction, { detail: `${item.detail ?? ''}\n\n答：${answer}`.trim() });
  return { ok: true, detail: `答：${answer}` };
}

type AnyLanding = ReturnType<typeof parseLanding> | ReturnType<typeof parseBranchDelete> | { kind: 'goal.patch'; goalId: string; patch: Record<string, unknown> } | { kind: 'guard.set'; key: string; value: unknown };
function parseLandingAny(raw: string | null | undefined): AnyLanding | null {
  if (!raw) return null;
  const git = parseLanding(raw);
  if (git) return git;
  const del = parseBranchDelete(raw);
  if (del) return del;
  try {
    const l = JSON.parse(raw) as { kind?: string; goalId?: string; patch?: Record<string, unknown>; key?: string; value?: unknown };
    if (l.kind === 'goal.patch' && typeof l.goalId === 'string' && l.patch && typeof l.patch === 'object') return { kind: 'goal.patch', goalId: l.goalId, patch: l.patch };
    if (l.kind === 'guard.set' && typeof l.key === 'string') return { kind: 'guard.set', key: l.key, value: l.value };
  } catch { /* 坏 JSON */ }
  return null;
}

function bumpRecord(store: Store, goalId: string | null, key: 'Y' | 'N' | 'E', now: string): void {
  if (!goalId) return;
  const g = store.getGoal(goalId);
  if (!g) return;
  store.updateGoal(goalId, { record: { ...g.record, [key]: g.record[key] + 1 }, ...(key === 'Y' ? { lastAcceptedAt: now } : {}) });
}

// 用户说一句（goal add）：这就是确认，不用再 Y（product-design §3.3）
export function addUserGoal(store: Store, statement: string, now: string): Goal {
  const id = `goal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  const goal: Goal = {
    id, kind: 'top', by: 'user', statement: statement.trim(), hypothesis: null, serves: [], tags: [], dependsOn: [], roots: [], state: 'active', priority: 10,
    budgetTokens: 2_000_000, authority: defaultAuthority(), record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 },
    history: [{ ts: now, by: 'user', patch: { state: 'active' }, why: '用户说了这句目标' }],
    createdAt: now, trialUntil: null, lastReportAt: null, lastAcceptedAt: null, note: null,
  };
  store.insertGoal(goal);
  store.appendEpisode({ ts: now, kind: 'system', refId: id, text: `用户立了总目标 ${id}：${goal.statement}`, meta: {} });
  return goal;
}

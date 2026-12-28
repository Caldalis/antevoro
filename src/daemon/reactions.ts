import { AsyncLocalStorage } from 'node:async_hooks';
import type { Store } from '../store/repo.ts';
import { localTime } from '../shared/time.ts';
import type { SignalBus } from './bus.ts';
import { validateGuardValue, type Guard } from './guard.ts';
import type { InboxItem, ItemStatus, Goal, HandGrant } from '../shared/types.ts';
import { allowedReaction } from '../shared/react-syntax.ts';
import { splitOption, toPick, isSkipOption, stripRecommendMark } from '../shared/options.ts';
import { parseRecipe, parseUndo, executeRecipe, executeUndo, discardWorktree, describeRecipe, type Executors } from './landing/index.ts';
import { defaultAuthority } from './tools/goals.ts';
import { bumpRecord, downgrade, propagateAuthority, grantOnNod, ceilingBlocks, describeCeiling, levelFor, levelNeeded, levelRank, DOWNGRADE_MEANS } from './record.ts';
import { parseScope, describeScope } from './scope.ts';
import { HALT_DENIAL } from './halt.ts';
import type { ReactRequest, UndoRequest, GoalPatchRequest, ConfirmRequest, GuardSetRequest } from './sources/spool.ts';
import { BADGE_BYPASS, CAPABILITIES, DEFAULT_GUARD, type Capability, type Level, type Attention } from '../shared/types.ts';
import { BADGE_INTERRUPTED, type Takeover } from './takeover.ts';
import type { RefreshOutcome } from './refresh.ts';

// 反应的执行（architecture-v3 §8.3）。确定性，不调模型；daemon 是唯一调用者。
// 每个字母都变成经历；心智在整理时把它们提炼成经验（§3.1）。字母也改战绩与权威（product-design §5.3、§6.3）。

// 谁点的头：user 是用户的 Y 或 confirm；auto 是 L4 的自动落地，等级要够；bypass 是权限模式「落地不问」，没有人点头，也不看等级
export type Nod = 'user' | 'auto' | 'bypass';

export interface ReactOutcome { itemId: string; title: string; reaction: string; ok: boolean; detail: string }

const OPEN: ItemStatus[] = ['pending', 'published', 'held'];
const FINDING_LABEL: Record<string, string> = { A: '已知', B: '没用', C: '有用', D: '有用，多来点' };
const activeItemLocks = new WeakMap<Store, Set<string>>();
const heldItemLocks = new AsyncLocalStorage<Map<Store, Set<string>>>();
const ITEM_BUSY = '这条正在处理中，请勿重复操作';

// 单条目并发互斥锁：按 Store 隔离，防止双击或并发请求重复触发不可逆副作用；同一异步调用链重入直接放行
async function withItemLock<T>(store: Store, itemId: string, fn: () => Promise<T>): Promise<{ busy: true } | { busy: false; value: T }> {
  const held = heldItemLocks.getStore();
  if (held?.get(store)?.has(itemId)) return { busy: false, value: await fn() };
  let set = activeItemLocks.get(store);
  if (!set) { set = new Set(); activeItemLocks.set(store, set); }
  if (set.has(itemId)) return { busy: true };
  set.add(itemId);
  const nextHeld = new Map<Store, Set<string>>();
  if (held) for (const [s, ids] of held) nextHeld.set(s, new Set(ids));
  const owned = nextHeld.get(store) ?? new Set<string>();
  owned.add(itemId);
  nextHeld.set(store, owned);
  try {
    return { busy: false, value: await heldItemLocks.run(nextHeld, fn) };
  } finally {
    set.delete(itemId);
  }
}

// refresh：落地前把手的改动跟上已经前进的目标分支并重跑验证（refresh.ts，D72）；没接上就按老样子直接试快进
export interface ReactionDeps { store: Store; bus: SignalBus; guard: Guard; executors: Executors; onLanded?: (repo: string) => void; addWorkspace?: (dir: string) => { ok: boolean; detail: string }; discardCopy?: (copyPath: string) => void; halted?: () => boolean; takeover?: Takeover; attention?: () => Attention; refresh?: (item: InboxItem) => Promise<RefreshOutcome>; regrant?: (handId: string, grants: HandGrant[]) => Promise<{ ok: boolean; detail: string }> }

export async function applyReactions(deps: ReactionDeps, req: ReactRequest): Promise<ReactOutcome[]> {
  const { store, bus } = deps;
  const now = new Date().toISOString();
  const out: ReactOutcome[] = [];
  for (const p of req.picks) {
    const locked = await withItemLock(store, p.itemId, async (): Promise<ReactOutcome> => {
      const item = store.getItem(p.itemId);
      if (item?.type === 'question') p.reaction = toPick(item.options ?? [], p.reaction);
      const base = { itemId: p.itemId, title: item?.title ?? '', reaction: p.reaction };
      if (!item) return { ...base, ok: false, detail: '条目不存在' };
      if (!OPEN.includes(item.status)) return { ...base, ok: false, detail: `已经处理过（${item.reaction ?? item.status}）` };
      if (!allowedReaction(item.type, p.reaction, item.options?.length ?? 0)) return { ...base, ok: false, detail: `这类条目（${item.type}）不接受 ${p.reaction}` };
      if (item.rLevel === 'R3' && p.reaction === 'Y') return { ...base, ok: false, detail: 'R3 需要单独确认：antevoro confirm <序号>，看完配方、改动和对手意见再 Y 一次' };
      if (item.type === 'decide' && p.reaction === 'Y' && deps.halted?.()) return { ...base, ok: false, detail: HALT_DENIAL };
      const r = await applyOne(deps, item, p, now);
      // 成功和失败都记：用户点了 Y 但落不了地（main 前进了、worktree 不干净），正是心智该知道的事
      store.appendEpisode({ ts: now, kind: 'reaction', refId: item.id, text: `用户对「${item.title.slice(0, 80)}」（${item.type}）反应 ${p.reaction}${p.text ? `：${p.text}` : ''}。${r.ok ? r.detail : `没有执行成功：${r.detail}`}`, meta: { reaction: p.reaction, type: item.type, itemId: item.id, goalId: item.goalId, handId: item.handId, ok: r.ok } });
      if (r.ok) noteReactionDelay(store, item.id);
      return { ...base, ...r };
    });
    if (locked.busy) {
      const cur = store.getItem(p.itemId);
      out.push({ itemId: p.itemId, title: cur?.title ?? '', reaction: p.reaction, ok: false, detail: ITEM_BUSY });
    } else {
      out.push(locked.value);
    }
  }
  if (req.note.trim()) {
    store.appendEpisode({ ts: now, kind: 'reaction', refId: null, text: `用户的时机反馈：${req.note.trim()}`, meta: { note: req.note.trim() } });
  }
  const meaningful = out.filter((o) => o.ok || /落地失败|无法执行|后置条件/.test(o.detail));
  if (meaningful.length || req.note.trim()) {
    bus.emit({
      id: `react-${req.id}`, ts: now, source: 'user', type: 'user.reacted',
      summary: [...meaningful.map((o) => `${o.reaction}「${o.title.slice(0, 40)}」${o.ok ? (o.reaction.startsWith('=') ? `——${o.detail}` : '') : `（${o.detail}）`}`), req.note.trim() ? `时机反馈：${req.note.trim()}` : ''].filter(Boolean).join('；').slice(0, 2000),
      salience: 2,
    });
  }
  return out;
}

// R3 的单独确认（§8.3 confirm）：CLI 已打印配方、改动与对手意见并再读了一次 Y；这里只认 R3 且对手通过的条目
export async function applyConfirm(deps: ReactionDeps, req: ConfirmRequest): Promise<ReactOutcome> {
  const { store, bus } = deps;
  const locked = await withItemLock(store, req.itemId, async (): Promise<ReactOutcome> => {
    const now = new Date().toISOString();
    let item = store.getItem(req.itemId);
    const base = { itemId: req.itemId, title: item?.title ?? '', reaction: 'Y' };
    if (!item) return { ...base, ok: false, detail: '条目不存在' };
    if (!OPEN.includes(item.status)) return { ...base, ok: false, detail: `已经处理过（${item.reaction ?? item.status}）` };
    if (item.type !== 'decide' || item.rLevel !== 'R3') return { ...base, ok: false, detail: '只有 R3 的决定走 confirm；其余用 react' };
    if (item.adversary?.verdict !== 'approve') return { ...base, ok: false, detail: '这条没有对手复核通过的记录，不能执行' };
    if (deps.halted?.()) return { ...base, ok: false, detail: HALT_DENIAL };
    if (item.badges.includes(BADGE_BYPASS)) {
      const badges = item.badges.filter((b) => b !== BADGE_BYPASS);
      store.updateItem(item.id, { badges });
      item = { ...item, badges };
    }
    // 桌面操作（agent）走闲时接管：confirm … now 现在就跑；用户在电脑前、或离开了但屏幕锁着之类，就排队；用户不在又没什么拦着，直接跑、盯着人
    if (parseRecipe(item.landing)?.kind === 'agent' && deps.takeover) {
      if (req.now) { const r = await deps.takeover.runNow(item, new Date(), 'now'); return { ...base, ...r }; }
      const hold = deps.attention?.() !== 'away' ? '你在电脑前' : deps.takeover.holdReason();
      if (hold) {
        // 点头是此刻的事：反应延迟现在记；不叫醒心智（还没有结果），执行完由接管层发 user.reacted
        const detail = deps.takeover.enqueue(item, new Date(), hold);
        noteReactionDelay(store, item.id);
        return { ...base, ok: true, detail };
      }
      const r = await deps.takeover.runNow(item, new Date(), 'away');
      return { ...base, ...r };
    }
    const r = await landConfirmed(deps, item, now, 'confirm');
    bus.emit({ id: `confirm-${req.id}`, ts: now, source: 'user', type: 'user.reacted', summary: `confirm「${item.title.slice(0, 40)}」${r.ok ? '' : `（${r.detail}）`}`, salience: 2 });
    return { ...base, ...r };
  });
  if (locked.busy) {
    const cur = store.getItem(req.itemId);
    return { itemId: req.itemId, title: cur?.title ?? '', reaction: 'Y', ok: false, detail: ITEM_BUSY };
  }
  return locked.value;
}

// confirm 过的条目真正执行：confirm 当场、confirm … now、或用户离开后由接管层来
export async function landConfirmed(deps: ReactionDeps, item: InboxItem, now: string, how: 'confirm' | 'now' | 'takeover'): Promise<{ ok: boolean; detail: string }> {
  const { store } = deps;
  const locked = await withItemLock(store, item.id, async () => {
    const cur = store.getItem(item.id);
    if (cur && !OPEN.includes(cur.status)) return { ok: false, detail: `已经处理过（${cur.reaction ?? cur.status}）` };
    // 仅在闲时接管自动执行且带「落地不问」徽章时按 bypass 判定；用户亲手 confirm / confirm now 始终按 user 授权
    const viaBypass = how === 'takeover' && item.badges.includes(BADGE_BYPASS);
    if (viaBypass && deps.guard.values().trustMode !== 'bypass') {
      store.updateItem(item.id, { badges: item.badges.filter((b) => b !== BADGE_BYPASS) });
      return { ok: false, detail: '权限模式已经不是落地不问，这条没有人点过头，没有执行；留在收件箱等你决定' };
    }
    let target = item;
    if (!viaBypass && target.badges.includes(BADGE_BYPASS)) {
      const badges = target.badges.filter((b) => b !== BADGE_BYPASS);
      store.updateItem(target.id, { badges });
      target = { ...target, badges };
    }
    const r = await applyOne(deps, target, { itemId: target.id, reaction: 'Y' }, now, viaBypass ? 'bypass' : 'user');
    if (r.ok) { noteReactionDelay(store, target.id); if (viaBypass) store.updateItem(target.id, { reaction: 'auto' }); }
    store.appendEpisode({ ts: now, kind: 'reaction', refId: target.id, text: `${viaBypass ? '落地不问，没有人点头，自动执行了' : '用户单独确认了'} R3「${target.title.slice(0, 80)}」${how === 'takeover' ? '，用户离开后执行' : how === 'now' ? '并要求现在就跑' : ''}。${r.ok ? r.detail : `没有执行成功：${r.detail}`}`, meta: { reaction: 'confirm', type: target.type, itemId: target.id, goalId: target.goalId, ok: r.ok, how } });
    return r;
  });
  return locked.busy ? { ok: false, detail: ITEM_BUSY } : locked.value;
}

// nod：这一下是谁点的头。user 是用户的 Y 或 confirm，点头就是授权（D73）；auto 是 L4 的自动落地，没有人点头，等级必须本来就够
async function applyOne(deps: ReactionDeps, item: InboxItem, p: ReactRequest['picks'][number], now: string, nod: Nod = 'user'): Promise<{ ok: boolean; detail: string }> {
  const { store } = deps;
  const close = (reaction: string, extra: Partial<InboxItem> = {}) => store.updateItem(item.id, { status: 'reacted', reaction, reactedAt: now, seenAt: item.seenAt ?? now, ...extra });

  if (item.type === 'decide') {
    const recipe = parseRecipe(item.landing);
    if (p.reaction === 'L') { if (recipe?.kind === 'agent') deps.takeover?.dequeue(item.id, '用户 L'); store.updateItem(item.id, { status: 'held', reaction: 'L', reactedAt: now, seenAt: now, heldUntil: null }); return { ok: true, detail: '以后再说，心智会另找时间' }; }
    if (p.reaction === 'Y') {
      if (!recipe) return { ok: false, detail: '这条没有落地说明，无法执行' };
      if (nod !== 'user' && (recipe.kind === 'goal.patch' || recipe.kind === 'guard.set' || recipe.kind === 'workspace.add' || recipe.kind === 'hand.grant')) return { ok: false, detail: '放行手的权限、改权限、守卫、工作区目录的提议只有用户点头才生效，不自动落地' };
      // 发出去收不回的插件动作（如发到外部邮箱）：只有收件箱里点 Y 或单独 confirm 才执行，落地不问和 L4 都不碰
      if (nod !== 'user' && recipe.kind === 'plugin.action' && recipe.effect === 'send' && !recipe.reversible) return { ok: false, detail: '这个插件动作发出去收不回，只有你点头才执行；落地不问和自动落地都不做。条目留在收件箱里等你决定' };
      // 等级不拦用户的点头；能拦的只有他自己设的阶段门（权威上限）。条目仍开着，解除后再点
      const need = item.capability && item.rLevel && recipe.kind !== 'goal.patch' && recipe.kind !== 'guard.set' ? levelNeeded(item.rLevel) : null;
      if (need && item.capability) {
        const gate = ceilingBlocks(deps.guard.values(), need, new Date(now));
        if (gate) return { ok: false, detail: `你设的阶段门压着：${describeCeiling(gate)}，${item.rLevel} 的动作要 ${need} 才落地。现在就要它落地：antevoro guard ceiling off；条目还开着，解除后再点一次` };
        if (nod === 'auto' && levelRank(levelFor(store, item.goalId, item.capability, deps.guard.values(), new Date(now)).level) < levelRank(need)) return { ok: false, detail: `自动落地要 ${item.capability} 至少 ${need}，现在不够；条目留给用户点头` };
      }
      if (recipe.kind === 'goal.patch') {
        const g = store.getGoal(recipe.goalId);
        if (!g) return { ok: false, detail: `目标 ${recipe.goalId} 不存在了` };
        const change = proposedChange(recipe.patch);
        store.updateGoal(g.id, {
          ...change, ...(change.authority ? { authority: { ...g.authority, ...change.authority } } : {}), ...(change.scopes ? { scopes: { ...g.scopes, ...change.scopes } } : {}),
          history: [...g.history, { ts: now, by: 'user', patch: change, why: '用户 Y 了心智的提议' }],
        } as Partial<Goal>);
        close('Y');
        const notes = change.authority ? propagateAuthority(store, g.id, now, '用户 Y 了升级提议') : [];
        return { ok: true, detail: `目标已改：${JSON.stringify(change)}${notes.length ? `；小目标跟着升：${notes.join('；')}` : ''}` };
      }
      if (recipe.kind === 'guard.set') {
        const invalid = validateGuardValue(recipe.key, recipe.value);
        if (invalid) return { ok: false, detail: invalid };
        deps.guard.set(recipe.key as never, recipe.value, 'chief', `用户 Y 了「${item.title.slice(0, 60)}」`);
        close('Y');
        return { ok: true, detail: `守卫 ${recipe.key} 已改为 ${JSON.stringify(recipe.value)}` };
      }
      if (recipe.kind === 'workspace.add') {
        // 改的是配置不是世界：写进 config.toml 并热加载；失败时条目还开着，用户可以再点
        if (!deps.addWorkspace) return { ok: false, detail: '工作区热加载没接上，加不了目录' };
        const added = deps.addWorkspace(recipe.dir);
        if (!added.ok) return { ok: false, detail: added.detail };
        close('Y');
        return { ok: true, detail: added.detail };
      }
      if (recipe.kind === 'hand.grant') {
        if (!deps.regrant) return { ok: false, detail: '放行没接上，派不出续做的手' };
        const g = await deps.regrant(recipe.handId, recipe.grants);
        if (!g.ok) return { ok: false, detail: g.detail };
        close('Y');
        return { ok: true, detail: g.detail };
      }
      // 目标分支在准备之后前进过：先把改动跟上去、重跑验证，过了才落地；跟不上按落地失败处理（心智会被叫醒去重做）
      const followed = recipe.kind === 'git.merge' && deps.refresh ? await deps.refresh(item) : null;
      const r = followed && !followed.ok ? { ok: false as const, why: followed.why } : await executeRecipe(recipe, deps.executors, item.id);
      if (!r.ok && 'interrupted' in r && r.interrupted) {
        // 被打断不是配方的错：留一个「被打断」，重不重做由用户再 confirm；心智不必换法子重端
        store.updateItem(item.id, { detail: `${item.detail ?? ''}\n\n被打断（${localTime(now)}）：${r.why}\n要重做就再 confirm 一次（会从头做，先看一眼应用里停在哪）；不要了就 N`, badges: [...item.badges.filter((b) => b !== BADGE_INTERRUPTED), BADGE_INTERRUPTED] });
        return { ok: false, detail: `被打断：${r.why}` };
      }
      if (!r.ok) {
        // 条目留在收件箱里（用户可以再 Y、E 或 N），但带上徽章：心智下次醒来看得见它失败过，该换个法子 replaces 它或撤掉它
        const cur = store.getItem(item.id) ?? item;   // 跟基线时条目可能已经被补过说明
        store.updateItem(item.id, { detail: `${cur.detail ?? ''}\n\n落地失败（${localTime(now)}）：${r.why}`, badges: [...cur.badges.filter((b) => b !== '落地失败'), '落地失败'] });
        if ('undone' in r && r.undone) {
          // 落地了又被后置条件打回：算一次撤销，权威降一级（product-design §5.3）
          bumpRecord(store, item.goalId, 'undo', now);
          const notes = downgrade(store, item.goalId, item.capability, `后置条件失败：${r.why}`, now);
          return { ok: false, detail: `落地失败：${r.why}${notes.length ? `；权威降级：${notes.join('，')}（${DOWNGRADE_MEANS}）` : ''}` };
        }
        return { ok: false, detail: `落地失败：${r.why}` };
      }
      close('Y', { undo: r.undo ? JSON.stringify(r.undo) : null });
      // scratch 的临时目录路径要留在手上：撤销后才能照它重新 publish；其余手的副本落地后就不再需要
      const scratchHand = recipe.kind === 'fs.apply' && !!item.handId && store.getHand(item.handId)?.isolation === 'scratch';
      if ((recipe.kind === 'git.merge' || recipe.kind === 'fs.apply') && item.handId) store.updateHand(item.handId, scratchHand ? { disposed: true } : { worktree: null, branch: null, disposed: true });
      // scratch 的临时目录是产物唯一的一份：落地后留着，撤销后还能重新交付，没被选中的文件也在里面，由系统清 tmp；copy 的副本是原目录的镜像，用完即删
      if (recipe.kind === 'fs.apply' && !scratchHand) deps.discardCopy?.(recipe.from);
      bumpRecord(store, item.goalId, 'Y', now);
      if ('repo' in recipe) deps.onLanded?.(recipe.repo);
      if (recipe.kind === 'fs.apply') deps.onLanded?.(recipe.to);
      const granted = nod === 'user' && need && item.capability ? grantOnNod(store, item.goalId, item.capability, need, `用户对「${item.title.slice(0, 40)}」点了头`, now) : [];
      return { ok: true, detail: `已落地，${followed?.ok && followed.note ? `${followed.note}；` : ''}${r.detail}；后置条件：${r.postcondition}。${r.undo ? '撤销：antevoro undo' : '无撤销'}${granted.length ? `。你点了头，等级跟着升：${granted.join('，')}` : ''}` };
    }
    if (recipe?.kind === 'agent') deps.takeover?.dequeue(item.id, `用户 ${p.reaction}`);
    if (p.reaction === 'N') {
      if (recipe?.kind === 'git.merge') discardWorktree(recipe.repo, recipe.worktree, recipe.branch);
      if (recipe?.kind === 'fs.apply') deps.discardCopy?.(recipe.from);
      if (recipe?.kind === 'git.branch.delete') { close('N'); bumpRecord(store, item.goalId, 'N', now); return { ok: true, detail: '不删，分支留着' }; }
      if (item.handId) store.updateHand(item.handId, { worktree: null, branch: null, disposed: true });
      close('N');
      bumpRecord(store, item.goalId, 'N', now);
      return { ok: true, detail: recipe?.kind === 'git.merge' ? '已丢弃，worktree 和分支已删除' : recipe?.kind === 'fs.apply' ? '已丢弃，副本已删除' : '已拒绝' };
    }
    // E 是接手，不是否定：记进战绩（连续 Y 的计数从头数），不动等级。之前一次 E 降一级，后面的 Y 全被等级拒掉
    close('E');
    bumpRecord(store, item.goalId, 'E', now);
    return { ok: true, detail: recipe?.kind === 'git.merge' ? `交给你：cd ${recipe.worktree}（分支 ${recipe.branch}，从 ${recipe.into} 出发）` : recipe?.kind === 'fs.apply' ? `交给你：副本在 ${recipe.from}，原目录 ${recipe.to}` : '交给你' };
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
  const remark = k === 0 ? '' : (p.text ?? '').trim().slice(0, 500);
  const picked = k === 0 ? (p.text ?? '').trim() : stripRecommendMark(splitOption(item.options?.[k - 1] ?? '').label);
  const answer = isSkipOption(picked) ? '暂时不用，这次不做这个决定' : picked === '都不对' ? '都不对，上面的方案都不合适' : picked;
  if (!answer) return { ok: false, detail: '=0 后面要跟你的答案' };
  const said = remark ? `答：${answer}（备注：${remark}）` : `答：${answer}`;
  close(k === 0 ? `=0:${answer.slice(0, 200)}` : p.reaction, { detail: `${item.detail ?? ''}\n\n${said}`.trim() });
  return { ok: true, detail: said };
}

// 一条改目标的提议真正要改的：null 是没给；等级只认它点名的那几类（早先的条目存着提议时的整张等级表，给了范围的才是它要升的）
type GoalChange = Record<string, unknown> & { authority?: Partial<Goal['authority']>; scopes?: Goal['scopes'] };
function proposedChange(patch: Record<string, unknown>): GoalChange {
  const change: GoalChange = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== null));
  const { authority, scopes } = change;
  if (authority && scopes) change.authority = Object.fromEntries(Object.entries(authority).filter(([cap]) => cap in scopes));
  return change;
}

// L4 自治：daemon 替用户 Y。走和 Y 一样的路，反应记 'auto'
export async function landItem(deps: ReactionDeps, item: InboxItem, now: string, nod: 'auto' | 'bypass' = 'auto'): Promise<{ ok: boolean; detail: string; queued?: boolean }> {
  const locked = await withItemLock(deps.store, item.id, async () => {
    if (deps.halted?.()) return { ok: false, detail: HALT_DENIAL };
    const cur = deps.store.getItem(item.id);
    if (cur && !OPEN.includes(cur.status)) return { ok: false, detail: `已经处理过（${cur.reaction ?? cur.status}）` };
    // 落地不问也不抢键鼠：桌面操作和 confirm 走同一条闲时接管，你在电脑前就排队，离开后才动手
    if (nod === 'bypass' && deps.takeover && parseRecipe(item.landing)?.kind === 'agent') {
      const hold = deps.attention?.() !== 'away' ? '你在电脑前' : deps.takeover.holdReason();
      if (hold) return { ok: true, queued: true, detail: deps.takeover.enqueue(item, new Date(now), hold) };
      return deps.takeover.runNow(item, new Date(now), 'away');
    }
    const r = await applyOne(deps, item, { itemId: item.id, reaction: 'Y' }, now, nod);
    if (r.ok) deps.store.updateItem(item.id, { reaction: 'auto' });
    deps.store.appendEpisode({ ts: now, kind: 'reaction', refId: item.id, text: `${nod === 'bypass' ? '落地不问，自动落地' : 'L4 自动落地'}「${item.title.slice(0, 80)}」：${r.ok ? r.detail : `没有成功：${r.detail}`}`, meta: { reaction: 'auto', itemId: item.id, goalId: item.goalId, ok: r.ok } });
    return r;
  });
  return locked.busy ? { ok: false, detail: ITEM_BUSY } : locked.value;
}

// 用户直接改目标账本（product-design §5.3 "你随时可以手动调"）：权威、归档、改状态
export function applyGoalPatch(deps: ReactionDeps, req: GoalPatchRequest): { ok: boolean; detail: string } {
  const { store, bus } = deps;
  const now = new Date().toISOString();
  const g = store.getGoal(req.goalId);
  if (!g) return { ok: false, detail: `目标 ${req.goalId} 不存在` };
  const patch: Partial<Goal> = {};
  const words: string[] = [];
  if (req.authority) {
    const next = { ...g.authority };
    for (const [cap, lvl] of Object.entries(req.authority)) {
      if (!CAPABILITIES.includes(cap as Capability)) return { ok: false, detail: `没有叫 ${cap} 的能力类别；有：${CAPABILITIES.join('、')}` };
      if (!/^L[0-4]$/.test(lvl)) return { ok: false, detail: `${lvl} 不是等级；L0 到 L4` };
      if (cap === 'payments_publishing' && lvl === 'L4') return { ok: false, detail: '支付与发布永远不能到 L4' };
      next[cap as Capability] = lvl as Level;
      words.push(`${cap} ${g.authority[cap as Capability] ?? 'L0'} → ${lvl}`);
    }
    patch.authority = next;
  }
  if (req.scope) {
    const cap = req.scope.capability as Capability;
    if (!CAPABILITIES.includes(cap)) return { ok: false, detail: `没有叫 ${cap} 的能力类别；有：${CAPABILITIES.join('、')}` };
    const sc = parseScope(req.scope.scope);
    if (!sc.ok) return { ok: false, detail: sc.why };
    patch.scopes = { ...(g.scopes ?? {}), [cap]: sc.scope };
    words.push(`${cap} 的 L4 范围 → ${describeScope(sc.scope)}`);
  }
  if (req.state) {
    if (!['active', 'paused', 'archived', 'done'].includes(req.state)) return { ok: false, detail: `状态只能是 active、paused、archived、done` };
    patch.state = req.state as Goal['state'];
    words.push(`state ${g.state} → ${req.state}`);
  }
  if (!words.length) return { ok: false, detail: '没有要改的' };
  store.updateGoal(g.id, { ...patch, history: [...g.history, { ts: now, by: 'user', patch: { ...(patch.authority ? { authority: req.authority } : {}), ...(patch.scopes ? { scopes: patch.scopes } : {}), ...(patch.state ? { state: patch.state } : {}) }, why: req.note || '用户直接改账本' }] });
  if (patch.authority) words.push(...propagateAuthority(store, g.id, now, req.note || '用户直接改账本').map((n) => `小目标 ${n}`));
  store.appendEpisode({ ts: now, kind: 'reaction', refId: g.id, text: `用户改了目标 ${g.id}：${words.join('，')}${req.note ? `。说：${req.note}` : ''}`, meta: { goalId: g.id } });
  bus.emit({ id: `goalpatch-${req.id}`, ts: now, source: 'user', type: 'user.reacted', summary: `用户改了目标「${g.statement.slice(0, 30)}」：${words.join('，')}${req.note ? `；说：${req.note}` : ''}`, salience: 2 });
  return { ok: true, detail: words.join('，') };
}

// 用户直接改守卫（architecture §4.4 表里"谁能改"是"你"的那些）：类型按默认值核对；权威上限只认 L0 到 L4 或空；改了进经历、发 user.configured（只记进摘要，不叫醒心智）
export function applyGuardSet(deps: ReactionDeps, req: GuardSetRequest): { ok: boolean; detail: string } {
  const { guard, bus } = deps;
  const words: string[] = [];
  const checked: Array<[keyof typeof DEFAULT_GUARD, unknown]> = [];
  for (const [key, value] of Object.entries(req.values)) {
    const invalid = validateGuardValue(key, value);
    if (invalid) return { ok: false, detail: invalid };
    checked.push([key as keyof typeof DEFAULT_GUARD, value]);
  }
  const before = guard.values() as unknown as Record<string, unknown>;
  for (const [key, value] of checked) {
    guard.set(key, value, 'user', req.note);
    words.push(`${key} ${JSON.stringify(before[key])} → ${JSON.stringify(value)}`);
  }
  const now = new Date().toISOString();
  bus.emit({ id: `guardset-${req.id}`, ts: now, source: 'user', type: 'user.configured', summary: `用户改了守卫（这是在调设置，不是在给你的做法反馈）：${words.join('，')}${req.note ? `；说：${req.note}` : ''}`, salience: 1 });
  return { ok: true, detail: words.join('，') };
}

// 用户撤销一次已落地的决定（§7.3 撤销表）：拨回、战绩 +undo、权威降一级、进经历、叫醒心智
export async function applyUndo(deps: ReactionDeps, req: UndoRequest): Promise<{ ok: boolean; itemId: string | null; title: string; detail: string }> {
  const { store, bus } = deps;
  const candidate = req.itemId ? store.getItem(req.itemId) : latestLanded(store);
  if (!candidate) return { ok: false, itemId: req.itemId ?? null, title: '', detail: req.itemId ? '条目不存在' : '没有可撤销的落地' };
  const locked = await withItemLock(store, candidate.id, async () => {
    const now = new Date().toISOString();
    const item = store.getItem(candidate.id);
    if (!item) return { ok: false, itemId: candidate.id, title: candidate.title, detail: '条目不存在' };
    if (!['Y', 'auto'].includes(item.reaction ?? '')) return { ok: false, itemId: item.id, title: item.title, detail: '这条没有落地过' };
    if (!item.undo) {
      const parsed = parseRecipe(item.landing);
      const what = parsed ? `${item.rLevel ?? 'R3'}：${describeRecipe(parsed)}` : item.type;
      return { ok: false, itemId: item.id, title: item.title, detail: `这次落地没有撤销（${what}）。要撤更早的一次，用 antevoro undo <序号>` };
    }
    if (item.undoneAt) return { ok: false, itemId: item.id, title: item.title, detail: `已经在 ${localTime(item.undoneAt)} 撤销过了` };
    const u = parseUndo(item.undo);
    if (!u) return { ok: false, itemId: item.id, title: item.title, detail: '撤销说明读不出来' };
    const r = await executeUndo(u, deps.executors);
    store.appendEpisode({ ts: now, kind: 'reaction', refId: item.id, text: `用户撤销了「${item.title.slice(0, 80)}」的落地${req.note ? `：${req.note}` : ''}。${r.ok ? r.detail : `没有撤销成功：${r.why}`}`, meta: { reaction: 'undo', itemId: item.id, goalId: item.goalId, ok: r.ok, note: req.note } });
    if (!r.ok) return { ok: false, itemId: item.id, title: item.title, detail: r.why };
    store.updateItem(item.id, { undoneAt: now });
    bumpRecord(store, item.goalId, 'undo', now);
    const notes = downgrade(store, item.goalId, item.capability, `用户撤销了「${item.title.slice(0, 40)}」`, now);
    if ('repo' in u) deps.onLanded?.(u.repo);
    if (u.kind === 'fs.restore') deps.onLanded?.(u.dir);
    bus.emit({ id: `undo-${req.id}`, ts: now, source: 'user', type: 'user.reacted', summary: `撤销「${item.title.slice(0, 40)}」：${r.detail}${req.note ? `；用户说：${req.note}` : ''}${notes.length ? `；权威降级 ${notes.join('，')}` : ''}`, salience: 3 });
    return { ok: true, itemId: item.id, title: item.title, detail: `${r.detail}${notes.length ? `；权威降级：${notes.join('，')}（${DOWNGRADE_MEANS}）` : ''}` };
  });
  return locked.busy ? { ok: false, itemId: candidate.id, title: candidate.title, detail: ITEM_BUSY } : locked.value;
}

// 最近一次落地，不管有没有撤销：没有撤销的（R3）也要如实告诉用户，不能悄悄跳过去撤更早的
export function latestLanded(store: Store): InboxItem | null {
  return store.listItems({ status: ['reacted'] }).filter((i) => ['Y', 'auto'].includes(i.reaction ?? '') && i.landing && !i.undoneAt && parseRecipe(i.landing)?.kind !== 'goal.patch' && parseRecipe(i.landing)?.kind !== 'guard.set' && parseRecipe(i.landing)?.kind !== 'workspace.add' && parseRecipe(i.landing)?.kind !== 'hand.grant').sort((a, b) => (b.reactedAt ?? '').localeCompare(a.reactedAt ?? ''))[0] ?? null;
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

// 注意力账本：这条是第几档投出去的、用户多久之后反应的（§4.6）。react 与 confirm 都记；第三轮模拟里 confirm 漏记，metrics 的第 3 档反应率少算一次
function noteReactionDelay(store: Store, itemId: string): void {
  const first = store.listAttention(200).find((a) => a.nudgeItemId === itemId && a.reactedAfterMs === null);
  if (first?.id !== undefined) store.recordReactionDelay(first.id, Date.now() - new Date(first.ts).getTime());
}

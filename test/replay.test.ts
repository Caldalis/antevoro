import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Memory } from '../src/daemon/memory.ts';
import { Guard } from '../src/daemon/guard.ts';
import { DryRun, synthesize, isTruncated, authorityAsOf } from '../src/daemon/replay/dryrun.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { compareCalls, gist } from '../src/daemon/replay/compare.ts';
import { Replay, listReplays, renderReplay } from '../src/daemon/replay/index.ts';
import { chiefToolsHash, CHIEF_TOOL_SPECS } from '../src/daemon/tools/index.ts';
import { DEFAULT_GUARD, type Goal, type Hand, type InboxItem, type ToolCallRecord, type Trigger } from '../src/shared/types.ts';
import type { AntevoroConfig } from '../src/shared/config.ts';
import type { ReplayDeps } from '../src/daemon/replay/index.ts';

const AT = new Date('2026-10-29T01:00:00Z');
const t = (h: number) => new Date(AT.getTime() + h * 3_600_000).toISOString();   // 离那一刻几小时，负的在它之前
const rec = (i: number, tool: string, args: unknown, result: unknown, outcome: ToolCallRecord['outcome'] = 'accepted'): ToolCallRecord =>
  ({ id: `tc-${i}`, wakeId: 'wake-a', ts: new Date(AT.getTime() + i * 1000).toISOString(), tool, args, outcome, result, whyRejected: outcome === 'accepted' ? null : (result as { rejected: string }).rejected, durationMs: 1 });

function setup() {
  const dir = tmp('replay');
  const store = new Store(join(dir, 's.sqlite'));
  const memory = new Memory(store, dir);
  return { dir, store, memory };
}

test('dry-run：同名工具按顺序取记录；读类工具参数变了现读且不计回想；拒绝只在参数一样时复用；没记录就合成', () => {
  const { store, memory } = setup();
  memory.remember({ layer: 'fact', text: '用户的仓库叫 shortlink', source: { type: 'user_said' }, confidence: 0.9 }, 'chief', new Date(AT.getTime() - 3_600_000));
  memory.remember({ layer: 'fact', text: '回放之后才记的事实', source: { type: 'user_said' }, confidence: 0.9 }, 'chief', new Date(AT.getTime() + 3_600_000));
  const old = memory.remember({ layer: 'fact', text: '仓库 mdnotes 的测试命令是 pytest', source: { type: 'observed' }, confidence: 0.7 }, 'chief', new Date(AT.getTime() - 7_200_000));
  memory.remember({ layer: 'fact', text: '仓库 mdnotes 的测试命令改成了 make test', source: { type: 'observed' }, confidence: 0.8, supersedes: old.ok ? old.id : '' }, 'chief', new Date(AT.getTime() + 7_200_000));
  const gone = memory.remember({ layer: 'experience', text: '仓库 mdnotes 早上别动', source: { type: 'user_reacted' }, confidence: 0.6 }, 'chief', new Date(AT.getTime() - 7_200_000));
  memory.forget(gone.ok ? gone.id : '', '用户改主意了', new Date(AT.getTime() + 7_200_000));
  const recorded = [
    rec(1, 'recall', { query: 'shortlink' }, { ok: true, count: 1, hits: [{ id: 'mem-old', text: '记录里的' }] }),
    rec(2, 'publish', { type: 'finding', title: 'x', why_now: 'y', nudge: 1 }, { ok: false, rejected: '目标 goal-x 不存在' }, 'rejected'),
    rec(3, 'remember', { layer: 'fact', text: 'a', source: { type: 'web' }, confidence: 0.5 }, { ok: true, id: 'mem-rec', superseded: null }),
    rec(4, 'sleep', { why: 'done' }, { ok: true, until: null, note: 'n' }),
  ];
  const dry = new DryRun(recorded, store, memory, { id: 'wake-a', ts: AT.toISOString(), durationMs: 60_000 });
  const a1 = dry.answer('recall', { query: 'shortlink' });
  assert.equal(a1.from, 'record'); assert.deepEqual((a1.result as any).hits[0].id, 'mem-old');
  const a2 = dry.answer('recall', { query: '仓库', layers: ['fact', 'experience'] });
  assert.equal(a2.from, 'live', '参数不同的读：现读库');
  assert.deepEqual((a2.result as any).hits.map((h: any) => `${h.status} ${h.text}`).sort(), ['active 仓库 mdnotes 早上别动', 'active 仓库 mdnotes 的测试命令是 pytest', 'active 用户的仓库叫 shortlink'], '按原唤醒那一刻：之后记的不出现，之后被取代或归档的还活着');
  const views = memory.renderViewsAsOf(AT);
  assert.match(views['world.md'], /测试命令是 pytest/); assert.doesNotMatch(views['world.md'], /make test|回放之后才记/); assert.match(views['known.md'], /早上别动/);
  assert.doesNotMatch(memory.renderViewsAsOf(new Date(AT.getTime() + 86_400_000))['world.md'], /是 pytest/);
  assert.equal(store.listMemory({ status: ['active'] }).find((m) => m.text.includes('shortlink'))!.recallCount, 0, '回放的现读不计回想次数');
  const a3 = dry.answer('publish', { type: 'finding', title: 'x', why_now: 'y', nudge: 1 });
  assert.equal(a3.from, 'record'); assert.equal((a3.result as any).ok, false);
  const a4 = dry.answer('publish', { type: 'finding', title: '另一条', why_now: 'y', nudge: 1 });
  assert.equal(a4.from, 'synth', '拒绝记录参数不同就不复用，合成一个 ok'); assert.equal((a4.result as any).ok, true); assert.match((a4.result as any).itemId, /^item-/);
  const wideRec = new DryRun([rec(9, 'dispatch_hand', { what: '1) a 2) b 3) c', why: 'y', isolation: 'worktree' }, { ok: true, handId: 'hand-wide', note: 'n' })], store, memory, { id: 'wake-a', ts: AT.toISOString(), durationMs: 0 });
  const wide = wideRec.answer('dispatch_hand', { what: '1) a 2) b 3) c', why: 'y', isolation: 'worktree' });
  assert.equal(wide.result.ok, true, '列三件事不再拦（2026-11-16 B 组：规模由身体完成时算给心智）'); assert.equal(wide.from, 'record');
  const a5 = dry.answer('remember', { layer: 'experience', text: '不一样', source: { type: 'web' }, confidence: 0.5 });
  assert.equal(a5.from, 'record', '写类工具参数不同也用记录：回放只关心它决定做什么'); assert.equal((a5.result as any).id, 'mem-rec');
  const a6 = dry.answer('sleep', { why: 'x', until: '2026-10-28T00:00:00Z' });
  assert.equal(a6.from, 'record');
  assert.deepEqual(dry.counts, { record: 4, live: 1, synth: 1 });
  assert.equal(synthesize('sleep', { why: 'x', until: '2026-10-28T00:00:00Z' }, AT).ok, false, '合成的 sleep 也校验 until 相对原唤醒的时刻');
  assert.equal(synthesize('sleep', { why: 'x', until: '2026-10-30T00:00:00Z' }, AT).ok, true);
  assert.ok(isTruncated({ truncated: 'x' })); assert.ok(!isTruncated({ ok: true, truncated: 'x' }));
  const hs = dry.answer('hand_status', { hand_id: 'hand-nope' });
  assert.equal(hs.from, 'live'); assert.equal((hs.result as any).hand, null);
  // 这次唤醒派的手：原唤醒结束前就停了的按停了算，之后才停的还在跑；别的唤醒的手按原唤醒那一刻算
  const hand = (id: string, wakeId: string, startedAt: Date, finishedAt: Date | null) => store.insertHand({ id, goalId: null, threadId: null, state: finishedAt ? 'finished' : 'working', what: 'w', why: 'y', isolation: 'read_only', network: false, worktree: null, branch: null, baseBranch: null, budgetTokens: null, tokensUsed: 0, startedAt: startedAt.toISOString(), finishedAt: finishedAt?.toISOString() ?? null, report: finishedAt ? '报告' : null, risk: null, changes: null, turnId: null, wakeId, disposed: false, repo: null, verification: null });
  hand('hand-mine-done', 'wake-a', new Date(AT.getTime() + 5_000), new Date(AT.getTime() + 30_000));
  hand('hand-mine-late', 'wake-a', new Date(AT.getTime() + 5_000), new Date(AT.getTime() + 120_000));
  hand('hand-other-later', 'wake-z', new Date(AT.getTime() - 60_000), new Date(AT.getTime() + 10_000));
  assert.equal((dry.answer('hand_status', { hand_id: 'hand-mine-done' }).result as any).hand.state, 'finished');
  assert.equal((dry.answer('hand_status', { hand_id: 'hand-mine-late' }).result as any).hand.state, 'working');
  assert.equal((dry.answer('hand_status', { hand_id: 'hand-other-later' }).result as any).hand.report, null, '别的唤醒的手在那一刻还没停');
  const d = dry.answer('dispatch_hand', { what: '新派的', why: 'y', isolation: 'read_only' });
  assert.equal(d.from, 'synth');
  const seen = dry.answer('hand_status', { hand_id: (d.result as any).handId });
  assert.equal((seen.result as any).hand.state, 'working', '回放里新派的手能被看到，一直在跑');
  assert.ok((dry.answer('hand_status', {}).result as any).hands.some((h: any) => h.id === (d.result as any).handId));
  store.close();
});

test('dry-run 的权威按原唤醒那一刻：authorityAsOf 重放历史；派手不看等级，落地才查', () => {
  const { store, memory } = setup();
  ensureStoreDefaults(store, new Guard(store), new Date(AT.getTime() - 86_400_000));
  const g = store.getGoal('goal-help')!;
  store.updateGoal(g.id, { authority: { ...g.authority, files_code: 'L1', terminal: 'L3' }, history: [...g.history,
    { ts: t(-2), by: 'system', patch: { authority: { files_code: 'L1' } }, why: '用户 E 接手' },
    { ts: t(-1), by: 'user', patch: { authority: { ...g.authority, files_code: 'L2' } }, why: '用户 Y 了提议' },
    { ts: t(1), by: 'system', patch: { authority: { files_code: 'L1' } }, why: '之后又撤销了' },
    { ts: t(2), by: 'user', patch: { authority: { ...g.authority, files_code: 'L2', terminal: 'L3' } }, why: '之后升了 terminal' },
  ] });
  assert.equal(authorityAsOf(store, 'goal-help', 'files_code', AT.toISOString()), 'L2', '那一刻 files_code 是 L2，之后的降级不算');
  assert.equal(authorityAsOf(store, 'goal-help', 'terminal', AT.toISOString()), 'L2', '那一刻 terminal 还是 L2');
  assert.equal(authorityAsOf(store, 'goal-help', 'files_code', t(-1.5)), 'L1');
  const dry = new DryRun([], store, memory, { id: 'wake-x', ts: AT.toISOString(), durationMs: 0 });
  const shell = dry.answer('publish', { type: 'decide', title: '打 tag', why_now: 'x', nudge: 1, action: { kind: 'shell', cmd: 'git tag v1', undo_cmd: 'git tag -d v1' } });
  assert.equal(shell.result.ok, true, '准备不问：terminal 只有 L2 也能端出，落地（Y）时才要 L3');
  const del = dry.answer('publish', { type: 'decide', title: '删分支', why_now: 'x', nudge: 1, action: { kind: 'git.branch.delete', branch: 'work/x' } });
  assert.equal(del.result.ok, true, 'R1 只要 L2');
  // 2026-11-16 B 组：派手不再按权威拦；权威只在落地那一刻检查（回放里工具调用阶段没有落地）
  assert.equal(dry.answer('dispatch_hand', { what: 'x', why: 'y', isolation: 'worktree' }).result.ok, true);
  assert.equal(new DryRun([], store, memory, { id: 'wake-y', ts: t(-1.5), durationMs: 0 }).answer('dispatch_hand', { what: 'x', why: 'y', isolation: 'worktree' }).result.ok, true, '权威只管落地，派手不看等级');
  // 一只手的任务列几件不再拦：规模由身体在手完成时算给心智
  assert.equal(dry.answer('dispatch_hand', { what: '1) a 2) b 3) c', why: 'y', isolation: 'worktree' }).result.ok, true);
  assert.equal(dry.answer('dispatch_hand', { what: '1) a 2) b 3) c', why: 'y', isolation: 'read_only' }).result.ok, true, '只读手也可以列清单');
  // 落地失败的同类动作由身体自动 replaces，不再拒绝重端
  store.insertItem({ id: 'item-failed', type: 'decide', goalId: null, reportId: null, handId: null, status: 'dropped', title: '删旧分支', detail: null, source: null, badges: ['R1'], rLevel: 'R1', capability: 'git', options: null, whyNow: null, nudge: 1, landing: JSON.stringify({ kind: 'git.branch.delete', repo: '/repo', branch: 'old', sha: 'abc' }), undo: null, createdAt: t(-0.5), publishedAt: t(-0.5), reaction: null, reactedAt: null, undoneAt: null, adversary: null });
  store.appendEpisode({ ts: t(-0.2), kind: 'reaction', refId: 'item-failed', text: '用户对「删旧分支」（decide）反应 Y。没有执行成功：落地失败', meta: { reaction: 'Y', ok: false, itemId: 'item-failed' } });
  store.appendEpisode({ ts: t(2), kind: 'system', refId: 'item-failed', text: '心智撤掉了「删旧分支」：换法子', meta: {} });
  const retry = dry.answer('publish', { type: 'decide', title: '再删', why_now: 'x', nudge: 1, action: { kind: 'git.branch.delete', repo: '/repo', branch: 'old' } });
  assert.equal(retry.result.ok, true, '同类重端自动 replaces，不再要求心智带 replaces');
  assert.equal(dry.answer('publish', { type: 'decide', title: '再删', why_now: 'x', nudge: 1, action: { kind: 'git.branch.delete', repo: '/repo', branch: 'old' }, replaces: 'item-failed' }).result.ok, true);
  assert.equal(new DryRun([], store, memory, { id: 'wake-z', ts: t(3), durationMs: 0 }).answer('publish', { type: 'decide', title: '再删', why_now: 'x', nudge: 1, action: { kind: 'git.branch.delete', repo: '/repo', branch: 'old' } }).result.ok, true, '撤掉之后的唤醒不受它影响');
  store.close();
});

const goalRow = (p: Partial<Goal> & { id: string }): Goal => ({
  kind: 'small', by: 'chief', statement: `目标 ${p.id}`, hypothesis: '有用', serves: ['goal-help'], tags: [], dependsOn: [], roots: [], state: 'active', priority: 50, budgetTokens: 1,
  authority: { files_code: 'L2', git: 'L2', terminal: 'L2', browser: 'L2', messaging: 'L1', calendar: 'L1', desktop_gui: 'L0', payments_publishing: 'L0' },
  record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 }, history: [], createdAt: t(-48), trialUntil: null, lastReportAt: null, lastAcceptedAt: null, note: null, ...p,
});
const itemRow = (p: Partial<InboxItem> & { id: string }): InboxItem => ({
  type: 'decide', goalId: null, reportId: null, handId: null, status: 'published', title: `条目 ${p.id}`, detail: null, source: 'chief', badges: [], rLevel: 'R1', capability: 'git', options: null, whyNow: 'w', nudge: 1,
  landing: JSON.stringify({ kind: 'git.branch.delete', repo: '/r', branch: 'b', sha: 'x' }), undo: null, createdAt: t(-30), publishedAt: t(-30), reaction: null, reactedAt: null, undoneAt: null, adversary: null, ...p,
});
const handRow = (p: Partial<Hand> & { id: string }): Hand => ({
  goalId: null, threadId: null, state: 'finished', what: 'w', why: 'y', isolation: 'read_only', network: false, worktree: null, branch: null, baseBranch: null, budgetTokens: null, tokensUsed: 0,
  startedAt: t(-3), finishedAt: t(-2), report: '权限没开', risk: null, changes: null, turnId: null, wakeId: 'wake-z', disposed: false, repo: null, verification: null, origin: 'user', ...p,
});
const triggerRow = (p: Partial<Trigger> & { id: string }): Trigger => ({
  by: 'chief', goalId: null, why: `看看 ${p.id}`, when: { every: '6h', anchor: null }, deliver: 'chief', coalesceMs: 0, cooldownMs: 60_000, maxFires: null, expiresAt: null, tokensPerFire: null,
  state: 'active', fires: 0, failures: 0, createdAt: t(-50), lastFiredAt: null, ...p,
});
const wakeRow = (store: Store, id: string, ts: string, reason: string[]) => {
  store.insertWake({ id, ts, reason, urgent: false, digestHash: '', flags: {} });
  store.finishWake(id, { selfNote: null, tokens: 1, durationMs: 1000, outcome: 'sleep', toolCallCount: 0, endedWith: 'sleep', sleepUntil: null });
};
const rejected = (r: unknown) => (r as { rejected?: string }).rejected ?? '';

test('dry-run：心智的每个工具都有应答，没有一个被说成不存在', () => {
  const { store, memory } = setup();
  const args: Record<string, Record<string, unknown>> = { sleep: { why: 'x' }, verify_memory: { id: 'mem-x', how: 'x' }, update_memory: { id: 'mem-x', volatile: true, why: 'x' }, request_hand_grant: { hand_id: 'hand-x', grants: [{ mode: 'network' }], why: 'x' } };
  const missing = CHIEF_TOOL_SPECS.map((s) => s.name).filter((name) => /没有叫 .* 的工具/.test(rejected(new DryRun([], store, memory, { id: 'wake-a', ts: AT.toISOString(), durationMs: 0 }).answer(name, args[name] ?? {}).result)));
  assert.deepEqual(missing, []);
  store.close();
});

test('记忆视图与 recall 按那一刻：之后的反应不进 known.md，目标的状态、说法与战绩退回当时', () => {
  const { store, memory } = setup();
  ensureStoreDefaults(store, new Guard(store), new Date(t(-72)));
  store.insertGoal(goalRow({ id: 'goal-docs', state: 'archived', statement: '改过的说法', record: { Y: 3, N: 1, E: 1, undo: 0, adversaryReject: 0, ignored: 0 }, history: [
    { ts: t(-48), by: 'chief', patch: { state: 'trial' }, why: '提出' },
    { ts: t(-40), by: 'chief', patch: { state: 'active', statement: '当时的说法' }, why: '转正' },
    { ts: t(5), by: 'user', patch: { state: 'archived', statement: '改过的说法' }, why: '之后归档' },
  ] }));
  store.insertGoal(goalRow({ id: 'goal-later', createdAt: t(1) }));
  store.insertItem(itemRow({ id: 'item-y-old', title: '那之前点的头', goalId: 'goal-docs', status: 'reacted', reaction: 'Y', reactedAt: t(-10) }));
  store.insertItem(itemRow({ id: 'item-y-new', title: '那之后点的头', goalId: 'goal-docs', status: 'reacted', reaction: 'Y', reactedAt: t(2) }));
  store.insertItem(itemRow({ id: 'item-auto-new', title: '那之后自动落的地', goalId: 'goal-docs', status: 'reacted', reaction: 'auto', reactedAt: t(3) }));
  store.insertItem(itemRow({ id: 'item-n-new', title: '那之后否的', goalId: 'goal-docs', status: 'reacted', reaction: 'N', reactedAt: t(4) }));
  store.insertItem(itemRow({ id: 'item-e-new', title: '那之后接手的', goalId: 'goal-docs', status: 'reacted', reaction: 'E', reactedAt: t(4) }));
  store.insertItem(itemRow({ id: 'item-patch-new', title: '那之后批的归档', goalId: 'goal-docs', status: 'reacted', reaction: 'Y', reactedAt: t(5), landing: JSON.stringify({ kind: 'goal.patch', goalId: 'goal-docs', patch: { state: 'archived' } }) }));
  for (const i of [1, 2, 3]) memory.remember({ layer: 'fact', text: `文档的第 ${i} 件事：${'甲乙丙丁'[i]}`, source: { type: 'observed' }, confidence: 0.8, tags: ['文档'], goalId: 'goal-docs' }, 'chief', new Date(t(-20)));

  const views = memory.renderViewsAsOf(AT);
  assert.match(views['known.md'], /那之前点的头/); assert.doesNotMatch(views['known.md'], /那之后/);
  assert.match(memory.renderViewsAsOf(new Date(t(24)))['known.md'], /那之后否的/, '站在之后看当然有');
  const page = Object.entries(views).find(([f]) => f.startsWith('pages/'))![1];
  assert.match(page, /goal-docs \[small, active, by chief\] 当时的说法.*战绩 Y1 N0 E0/);

  const dry = new DryRun([], store, memory, { id: 'wake-a', ts: AT.toISOString(), durationMs: 0 });
  const goals = (dry.answer('recall', { layers: ['goal'] }).result as any).hits as Array<{ id: string; status: string; text: string }>;
  assert.deepEqual(goals.map((g) => [g.id, g.status]).sort(), [['goal-docs', 'active'], ['goal-help', 'active']], '之后才立的目标不出现，之后才归档的还活着');
  assert.match(goals.find((g) => g.id === 'goal-docs')!.text, /当时的说法.*战绩 Y1 N0 E0/);
  assert.match((memory.recall({ layers: ['goal'] }).find((h) => h.id === 'goal-docs')!).text, /改过的说法.*战绩 Y3 N1 E1/, '真的 recall 不受影响');
  // 先被取代、更晚又归档：中间那段时间是「已被取代」，不是活着
  const old = memory.remember({ layer: 'fact', text: '旧版本号是一', source: { type: 'observed' }, confidence: 0.8 }, 'chief', new Date(t(-9)));
  memory.remember({ layer: 'fact', text: '新版本号是二', source: { type: 'observed' }, confidence: 0.8, supersedes: old.ok ? old.id : '' }, 'chief', new Date(t(-8)));
  memory.forget(old.ok ? old.id : '', '清理', new Date(t(8)));
  const versions = (a: Record<string, unknown>) => ((dry.answer('recall', { query: '版本号', ...a }).result as any).hits as Array<{ status: string; text: string }>).map((h) => `${h.status} ${h.text}`).sort();
  assert.deepEqual(versions({}), ['active 新版本号是二']); assert.deepEqual(versions({ include_superseded: true }), ['active 新版本号是二', 'superseded 旧版本号是一']);
  store.close();
});

test('introspect、signals、triggers 按那一刻现读：之后的唤醒、反应、信号、取消都还没发生', () => {
  const { store, memory } = setup();
  ensureStoreDefaults(store, new Guard(store), new Date(t(-72)));
  wakeRow(store, 'wake-old', t(-6), ['看看 trg-a（每 6h）']);
  store.insertWake({ id: 'wake-a', ts: AT.toISOString(), reason: ['每日整理'], urgent: false, digestHash: '', flags: { consolidation: true } });
  store.finishWake('wake-a', { selfNote: null, tokens: 1, durationMs: 1000, outcome: 'sleep', toolCallCount: 0, endedWith: 'sleep', sleepUntil: null });
  wakeRow(store, 'wake-new', t(6), ['看看 trg-a（每 6h）']);
  store.insertItem(itemRow({ id: 'item-ignored', type: 'finding', title: '当时还没人理', createdAt: t(-40), publishedAt: t(-40), seenAt: t(-30), status: 'reacted', reaction: 'C', reactedAt: t(2) }));
  store.insertItem(itemRow({ id: 'item-dropped', type: 'finding', title: '当时还没撤', createdAt: t(-40), publishedAt: t(-40), seenAt: t(-30), status: 'dropped' }));
  store.appendEpisode({ ts: t(3), kind: 'system', refId: 'item-dropped', text: '心智撤掉了「当时还没撤」：没人理', meta: { ignored: true, unseen: false } });
  store.appendEpisode({ ts: t(4), kind: 'system', refId: null, text: '守卫挡下一次唤醒：安静时段（r）', meta: {} });
  store.insertAttention({ ts: t(-5), state: 'gap', source: 'nudge', inboxReadAt: null, nudgeTier: 3, nudgeItemId: 'item-ignored', reactedAfterMs: 7 * 3_600_000 });
  const dry = new DryRun([], store, memory, { id: 'wake-a', ts: AT.toISOString(), durationMs: 1000 }, { guard: { ...DEFAULT_GUARD, quietHours: [{ from: '23:00', to: '07:00' }] } });
  for (const h of [-4, -3, -2]) store.insertAttention({ ts: t(h), state: 'gap', source: 'inbox', inboxReadAt: t(h), nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });

  const self = (dry.answer('introspect', { what: 'self' }).result as any).self.lines.join('\n') as string;
  assert.match(self, /近 7 天唤醒 2（上周 0）：没做任何决定的 2（/, '之后的唤醒不算'); assert.doesNotMatch(self, /守卫挡下/);
  assert.match(self, /收件箱里 2 条（.*当时还没人理.*当时还没撤|收件箱里 2 条（.*当时还没撤.*当时还没人理/, '之后才反应、才撤掉的，当时都还开着');
  assert.match(self, /还没有连续成功的记录/, '这次整理当时还没跑完，不算成功'); assert.match(self, /守卫安静时段 23:00-07:00/);
  assert.match(self, /被反应 0、撤掉或无视 0/); assert.match(self, /第 3 档投 1 次、反应 0/, '投递换来的反应在那之后');

  const sig = (id: string, ts: string, type: string, summary: string) => store.insertSignal({ id, ts, source: 'fs', type, summary, salience: 1 });
  sig('s1', t(-5), 'fs.userEdited', '那之前改的'); sig('s2', t(1), 'fs.userEdited', '那之后改的'); sig('s3', t(1), 'ci.failed', '那之后挂的');
  const vocab = dry.answer('signals', {}).result as any;
  assert.deepEqual(vocab.types.map((x: any) => [x.type, x.count, x.last, x.sample]), [['fs.userEdited', 1, t(-5), '那之前改的']]);
  assert.deepEqual((dry.answer('signals', { type: 'fs.*' }).result as any).recent.map((x: any) => x.summary), ['那之前改的']);

  const existing = store.listTriggers().map((x) => x.id);
  store.insertTrigger(triggerRow({ id: 'trg-a', state: 'disabled', fires: 2, lastFiredAt: t(6) }));
  store.appendEpisode({ ts: t(7), kind: 'system', refId: 'trg-a', text: '心智取消了 trg-a：没用', meta: {} });
  store.insertTrigger(triggerRow({ id: 'trg-gone', state: 'disabled' }));
  store.appendEpisode({ ts: t(-1), kind: 'system', refId: 'trg-gone', text: '心智取消了 trg-gone：没用', meta: {} });
  store.insertTrigger(triggerRow({ id: 'trg-once', state: 'active', maxFires: 1, fires: 1, lastFiredAt: t(2), when: { at: t(2) } }));
  store.insertTrigger(triggerRow({ id: 'trg-later', createdAt: t(1) }));
  const got = dry.answer('triggers', {}).result as any;
  const mine = got.triggers.filter((x: any) => !existing.includes(x.id)).map((x: any) => [x.id, x.state, x.live, x.fires, x.last_fired_at]);
  assert.deepEqual(mine, [['trg-a', 'active', true, 1, t(-6)], ['trg-once', 'active', true, 0, null]], '之后才取消、才响的退回当时；之后才约的不出现');
  assert.equal(got.hidden_disabled, 1);
  assert.equal(store.listTriggers().find((x) => x.id === 'trg-a')!.fires, 2, '库没动');
  store.close();
});

test('dry-run：核对记忆与申请放行按那一刻校验；点名了别的对象的记录不拿来凑', () => {
  const { store, memory } = setup();
  const remember = (text: string, h: number) => { const r = memory.remember({ layer: 'fact', text, source: { type: 'observed' }, confidence: 0.8 }, 'chief', new Date(t(h))); return r.ok ? r.id : ''; };
  const alive = remember('当时还在', -10), gone = remember('当时已经归档', -10), later = remember('之后才记的', 1);
  memory.forget(gone, '过时', new Date(t(-5))); memory.forget(alive, '之后才归档', new Date(t(5)));
  store.insertHand(handRow({ id: 'hand-blocked' })); store.insertHand(handRow({ id: 'hand-self', origin: 'self' })); store.insertHand(handRow({ id: 'hand-busy', finishedAt: t(1) }));
  const recorded = [
    rec(1, 'verify_memory', { id: 'mem-other', how: '读了' }, { ok: true, id: 'mem-other', how: '读了' }),
    rec(2, 'update_goal', { id: 'goal-a', patch: { priority: 1 }, why: 'x' }, { ok: true, goal_id: 'goal-a', applied: { priority: 1 } }),
    rec(3, 'request_hand_grant', { hand_id: 'hand-blocked', grants: [{ mode: 'network' }], why: 'x' }, { ok: true, itemId: 'item-orig', nudge: 2, badges: ['R1', '放行'], r_level: 'R1' }),
    rec(4, 'remember', { layer: 'fact', text: 'a' }, { ok: true, id: 'mem-given', superseded: null }),
  ];
  const dry = new DryRun(recorded, store, memory, { id: 'wake-a', ts: AT.toISOString(), durationMs: 0 });
  const ask = (tool: string, a: Record<string, unknown>) => dry.answer(tool, a).result as any;
  assert.deepEqual(ask('verify_memory', { id: alive, how: '重新读了' }), { ok: true, id: alive, how: '重新读了' });
  assert.match(rejected(ask('verify_memory', { id: gone, how: 'x' })), /已是 archived，不能核对/);
  assert.match(rejected(ask('verify_memory', { id: later, how: 'x' })), /不存在/);
  assert.deepEqual(ask('update_memory', { id: alive, volatile: true, why: '会变' }), { ok: true, id: alive, volatile: true, why: '会变' });
  assert.equal(ask('remember', { layer: 'fact', text: 'b' }).id, 'mem-given');
  assert.equal(ask('verify_memory', { id: 'mem-given', how: 'x' }).ok, true, '回放里刚给出去的编号当然存在');
  assert.equal(store.getMemory(alive)!.verifiedAt ?? null, null, '不真的写');

  assert.equal(ask('update_goal', { id: 'goal-b', patch: { priority: 2, statement: null }, why: 'x' }).goal_id, 'goal-b', '原唤醒改的是另一个目标，不能拿那条来答');
  assert.equal(ask('update_goal', { id: 'goal-a', patch: { priority: 3 }, why: '措辞不同' }).goal_id, 'goal-a');
  assert.deepEqual(ask('update_goal', { id: 'goal-c', patch: { priority: 2, statement: null, authority: null }, why: 'x' }), { ok: true, goal_id: 'goal-c', applied: { priority: 2 } }, 'null 就是没给');
  assert.match(rejected(ask('update_goal', { id: 'goal-c', patch: { statement: null }, why: 'x' })), /patch 为空/);

  const grant = (id: string, grants: unknown = [{ mode: 'write', path: '/tmp/x' }]) => ask('request_hand_grant', { hand_id: id, grants, why: 'x' });
  assert.match(rejected(grant('hand-nope')), /不存在/); assert.match(rejected(grant('hand-self')), /不是用户主动/); assert.match(rejected(grant('hand-busy')), /还在跑/);
  assert.equal(grant('hand-blocked').itemId, 'item-orig', '同一只手的申请用当时的那条');
  assert.match(grant('hand-blocked').itemId, /^item-(?!orig)/); assert.match(rejected(grant('hand-blocked', [{ mode: 'write', path: 'relative' }])), /绝对路径/);
  assert.equal(grant('hand-blocked', [{ mode: 'unlock', path: '~/.ssh' }]).r_level, 'R3');
  const fresh = ask('dispatch_hand', { what: 'x', why: 'y', isolation: 'read_only' }).handId as string;
  assert.match(rejected(grant(fresh)), /还在跑/, '回放里新派的手还没停');
  const small = new DryRun([rec(1, 'propose_goal', { kind: 'small', statement: 's', why: 'x' }, { ok: true, goal_id: 'goal-new', state: 'trial', trial_until: t(72) })], store, memory, { id: 'wake-a', ts: AT.toISOString(), durationMs: 0 });
  assert.equal('goal_id' in small.answer('propose_goal', { kind: 'top', statement: 's', why: 'x' }).result, false, '提的是总目标，不能答成小目标已经立了');
  assert.equal((small.answer('propose_goal', { kind: 'small', statement: '换个说法', why: 'x' }).result as any).goal_id, 'goal-new');
  store.close();
});

test('dry-run：看现场的工具只认同一次查看的记录，换了就说拿不到；参数的键序不同也算同一次', () => {
  const { store, memory } = setup();
  const cut = JSON.stringify({ ok: true, text: '很长的正文' }).padEnd(4000, '长');
  const dry = new DryRun([
    rec(1, 'observe', { since_min: 60, tabs: true }, { ok: true, apps: ['A'] }),
    rec(2, 'observe', { since_min: 30 }, { ok: true, apps: ['B'] }),
    rec(3, 'read_doc', { path: 'a.md' }, { truncated: cut }),
    rec(4, 'plugin_query', { plugin: 'lark', op: 'x' }, { ok: false, rejected: '没这个查询' }, 'rejected'),
    rec(5, 'look', { app: 'T' }, { truncated: cut }),
    rec(6, 'look', { app: 'T' }, { ok: true, text: '第二眼' }),
  ], store, memory, { id: 'wake-a', ts: AT.toISOString(), durationMs: 0 });
  assert.deepEqual((dry.answer('observe', { since_min: 30 }).result as any).apps, ['B'], '先看的是原唤醒第二次看的');
  assert.deepEqual((dry.answer('observe', { tabs: true, since_min: 60 }).result as any).apps, ['A']);
  assert.deepEqual((dry.answer('observe', { since_min: 30 }).result as any).apps, ['B'], '同一刻再看一次还是那样');
  for (const [tool, a] of [['observe', { since_min: 5 }], ['read_doc', { path: 'b.md' }], ['plugin_query', { plugin: 'lark', op: 'y' }], ['look', {}], ['screenshot', {}]] as const) {
    const r = dry.answer(tool, a);
    assert.equal(r.from, 'synth'); assert.match(rejected(r.result), /^回放/, tool);
  }
  const doc = dry.answer('read_doc', { path: 'a.md' });
  assert.equal(doc.from, 'record'); assert.equal(doc.result.ok, true); assert.match(JSON.stringify(doc.result), /很长的正文/, '记录截短了就给留下的那一截');
  assert.equal(rejected(dry.answer('plugin_query', { op: 'x', plugin: 'lark' }).result), '没这个查询');
  const looks = [1, 2, 3].map(() => JSON.stringify(dry.answer('look', { app: 'T' }).result));
  assert.match(looks[0]!, /很长的正文/); assert.match(looks[1]!, /第二眼/); assert.match(looks[2]!, /第二眼/, '看了几次就按次序，多看的给最后一次');
  store.close();
});

test('比对：按工具名对齐、比要点不比措辞；多做、少做、要点不同各有结论', () => {
  const o = [
    { tool: 'recall', args: { query: 'a' }, outcome: 'accepted' as const },
    { tool: 'dispatch_hand', args: { isolation: 'worktree', what: '把 healthz 加 version', why: '用户要' }, outcome: 'accepted' as const },
    { tool: 'remember', args: { layer: 'fact', text: 'x' }, outcome: 'accepted' as const },
    { tool: 'sleep', args: { why: 'done' }, outcome: 'accepted' as const },
  ];
  const same = o.map((c) => ({ ...c, args: { ...(c.args as object), why: '措辞不同' } }));
  assert.equal(compareCalls(o, same).verdict, '一致');
  const fewer = [o[0]!, o[3]!];
  const c1 = compareCalls(o, fewer);
  assert.equal(c1.verdict, '决定不同'); assert.equal(c1.onlyOriginal, 2); assert.equal(c1.onlyReplay, 0);
  assert.deepEqual(c1.decisions.missing, [gist(o[1]!)], '少做的 remember 不算决定');
  const other = [o[0]!, { ...o[1]!, args: { isolation: 'read_only', what: '先看看代码', why: '' } }, o[2]!, o[3]!];
  const c2 = compareCalls(o, other);
  assert.equal(c2.verdict, '决定不同'); assert.equal(c2.gistDiffers, 1);
  assert.equal(c2.decisions.extra.length, 1); assert.match(c2.decisions.extra[0]!, /read_only/);
  const more = [...o.slice(0, 3), { tool: 'ask_user', args: { question: '推不推？' }, outcome: 'accepted' as const }, o[3]!];
  const c3 = compareCalls(o, more);
  assert.equal(c3.verdict, '决定不同'); assert.equal(c3.onlyReplay, 1); assert.deepEqual(c3.decisions.extra, ['ask_user 推不推？']);
  const memoryOnly = [o[0]!, o[1]!, { ...o[2]!, args: { layer: 'fact', text: '措辞完全不同的一条' } }, { tool: 'recall', args: { query: '多查一次' }, outcome: 'accepted' as const }, o[3]!];
  const c4 = compareCalls(o, memoryOnly);
  assert.equal(c4.verdict, '决定一致', '对外的动作一样，只有读与记忆不同'); assert.equal(c4.gistDiffers, 1); assert.equal(c4.onlyReplay, 1);
  assert.equal(compareCalls([], []).verdict, '一致');
});

test('比对：换档、加目录、申请放行都是对外的动作，多做少做算决定不同', () => {
  const base = [{ tool: 'sleep', args: { why: 'done' }, outcome: 'accepted' as const }];
  for (const [tool, args, other, label] of [
    ['nudge_item', { item_id: 'item-1', nudge: 3, why: 'a' }, { item_id: 'item-1', nudge: 1, why: 'a' }, 'nudge_item item-1 → 3'],
    ['propose_workspace_dir', { dir: '~/docs', why: 'a' }, { dir: '~/other', why: 'a' }, 'propose_workspace_dir ~/docs'],
    ['request_hand_grant', { hand_id: 'hand-1', grants: [{ mode: 'write', path: '/a' }], why: 'a' }, { hand_id: 'hand-1', grants: [{ mode: 'network' }], why: 'a' }, 'request_hand_grant hand-1 write /a'],
  ] as const) {
    const act = { tool, args, outcome: 'accepted' as const };
    const more = compareCalls(base, [act, ...base]);
    assert.equal(more.verdict, '决定不同', tool); assert.deepEqual(more.decisions.extra, [label]);
    assert.equal(compareCalls([act, ...base], base).verdict, '决定不同');
    assert.equal(compareCalls([act, ...base], [{ ...act, args: other }, ...base]).verdict, '决定不同', '对象或内容不同');
    assert.equal(compareCalls([act, ...base], [{ ...act, args: { ...args, why: '换了个说法' } }, ...base]).verdict, '一致', '只是措辞不同');
  }
});

// 假的 app-server：turn/start 之后按剧本调工具，再发 turn/completed
function fakeAppServer(script: Array<{ tool: string; args: unknown }>) {
  const calls: Array<{ tool: string; args: unknown; reply: unknown }> = [];
  let onToolCall: ((p: any) => any) | null = null;
  let onNotification: ((m: string, p: any) => void) | null = null;
  const started: Array<Record<string, unknown> & { via: 'start' | 'fork' }> = [];
  const api = {
    threadStart: async (p: Record<string, unknown>) => { started.push({ ...p, via: 'start' }); return { thread: { id: 'thr-replay' }, model: 'm', modelProvider: 'p', sandbox: { type: 'read-only' }, approvalPolicy: 'never', activePermissionProfile: null }; },
    threadFork: async (p: Record<string, unknown>) => { if (p.threadId === 'thr-gone') throw new Error('thread not found'); started.push({ ...p, via: 'fork' }); return { thread: { id: 'thr-forked', forkedFromId: p.threadId }, model: 'm', modelProvider: 'p', sandbox: { type: 'read-only' }, approvalPolicy: 'never', activePermissionProfile: null }; },
    turnStart: async (p: { threadId: string }) => {
      setTimeout(() => {
        for (const s of script) {
          const r = onToolCall!({ threadId: p.threadId, turnId: 'turn-1', callId: 'c', namespace: null, tool: s.tool, arguments: s.args });
          calls.push({ ...s, reply: JSON.parse(r.contentItems[0].text) });
        }
        onNotification!('item/completed', { threadId: p.threadId, item: { type: 'commandExecution', command: 'git log --oneline -3', cwd: '/repo', exitCode: 0, aggregatedOutput: 'abc feat\n' } });
        onNotification!('item/completed', { threadId: p.threadId, item: { type: 'agentMessage', text: '回放留言' } });
        onNotification!('thread/tokenUsage/updated', { threadId: p.threadId, turnId: 'turn-1', tokenUsage: { total: { totalTokens: 1234 }, last: { totalTokens: 1234 } } });
        onNotification!('turn/completed', { threadId: p.threadId, turn: { id: 'turn-1', status: 'completed' } });
      }, 5);
      return { turn: { id: 'turn-1', status: 'inProgress' } };
    },
    turnInterrupt: async () => ({}),
  } as unknown as ReplayDeps['appServer'];
  return { api, calls, started, wire: (r: { onToolCall: (p: any) => any; onNotification: (m: string, p: any) => void }) => { onToolCall = (p) => r.onToolCall(p); onNotification = (m, p) => r.onNotification(m, p); } };
}

test('回放全链路：临时线程、同一份摘要、工具从记录应答、不进 wakes 与经历、报告落盘、token 记账', async () => {
  const { dir, store, memory } = setup();
  const guard = new Guard(store);
  const wakesDir = join(dir, 'wakes');
  mkdirSync(join(wakesDir, 'wake-a'), { recursive: true });
  writeFileSync(join(wakesDir, 'wake-a', 'digest.md'), '# 唤醒 wake-a\n用户说：看看依赖\n');
  writeFileSync(join(dir, 'charter.md'), '你是心智');
  writeFileSync(join(dir, 'charter-b.md'), '你是更谨慎的心智');
  store.insertWake({ id: 'wake-a', ts: AT.toISOString(), reason: ['用户说了一句话'], urgent: true, digestHash: '', flags: {} });
  store.finishWake('wake-a', { selfNote: null, tokens: 100, durationMs: 1000, outcome: 'sleep', toolCallCount: 3, endedWith: 'sleep', sleepUntil: null });
  for (const c of [
    rec(1, 'recall', { query: '依赖' }, { ok: true, count: 0, hits: [] }),
    rec(2, 'dispatch_hand', { what: '看依赖', why: '用户要', isolation: 'read_only' }, { ok: true, handId: 'hand-orig', note: 'n' }),
    rec(3, 'sleep', { why: '派了手' }, { ok: true, until: null, note: 'n' }),
  ]) store.insertToolCall(c);
  store.appendEpisode({ ts: new Date(AT.getTime() - 60_000).toISOString(), kind: 'system', refId: 'thr-1', text: '心智线程启动：first start', meta: {} });
  store.appendEpisode({ ts: new Date(AT.getTime() + 5_000).toISOString(), kind: 'system', refId: 'wake-a', text: '心智醒着时递进去：手停了', meta: {} });
  const episodesBefore = store.listEpisodes({ limit: 1000 }).length;

  const fake = fakeAppServer([
    { tool: 'recall', args: { query: '依赖' } },
    { tool: 'dispatch_hand', args: { what: '看依赖和锁文件', why: '用户要', isolation: 'read_only' } },
    { tool: 'publish', args: { type: 'finding', title: '多出来的发现', why_now: '顺手', nudge: 1 } },
    { tool: 'sleep', args: { why: '派了手' } },
    { tool: 'recall', args: { query: 'sleep 之后' } },
  ]);
  const config = { models: { chief: { model: 'chief-m', provider: 'p', effort: 'high' }, hand: { model: 'h', provider: 'p' }, adversary: { model: 'a', provider: 'p' } } } as unknown as AntevoroConfig;
  const replay = new Replay({ appServer: fake.api, store, memory, guard, config, charterPath: join(dir, 'charter.md'), memoryDir: dir, wakesDir, log: () => {} });
  fake.wire(replay);

  const r = await replay.run({ wakeId: 'wake-a' });
  assert.ok(r.ok, r.ok ? '' : r.why);
  const rep = r.report;
  const started = fake.started[0]!;
  assert.equal(started.via, 'start', '旧库里的唤醒没记 turn：起新线程'); assert.equal(rep.seed, 'fresh'); assert.match(rep.seedNote!, /没记下 turn/);
  assert.equal(started.cwd, join(wakesDir, 'wake-a', 'memory-asof'), '工作目录是按当时渲染的记忆视图');
  assert.ok(existsSync(join(wakesDir, 'wake-a', 'memory-asof', 'world.md')) && readFileSync(join(wakesDir, 'wake-a', 'memory-asof', 'charter.md'), 'utf8') === '你是心智');
  assert.equal(started.ephemeral, true); assert.equal(started.model, 'chief-m'); assert.equal(started.developerInstructions, '你是心智');
  assert.equal((started.dynamicTools as unknown[]).length, 33, '同一套工具');
  assert.equal(rep.endedWith, 'sleep'); assert.equal(rep.tokens, 1234);
  assert.deepEqual(fake.calls.map((c) => (c.reply as any).ok), [true, true, true, true, false], 'sleep 之后的调用被门禁拒绝');
  assert.equal((fake.calls[1]!.reply as any).handId, 'hand-orig', '写类工具从记录应答');
  assert.equal(fake.calls[2]!.reply && (fake.calls[2]!.reply as any).itemId?.startsWith('item-'), true, '没记录的 publish 合成');
  assert.deepEqual(rep.answers, { record: 3, live: 0, synth: 1 });
  assert.equal(rep.calls.at(-1)!.from, 'gate');
  assert.equal(rep.comparison.verdict, '决定不同');
  assert.deepEqual(rep.comparison.decisions.extra, ['dispatch_hand read_only：看依赖和锁文件', 'publish finding：多出来的发现']);
  assert.deepEqual(rep.comparison.decisions.missing, ['dispatch_hand read_only：看依赖'], '手的任务措辞变了算要点不同');
  assert.deepEqual(rep.context, { priorWakesInThread: 0, midWakeMessages: 1 });
  assert.deepEqual(rep.commands, { original: null, replay: [{ command: 'git log --oneline -3', cwd: '/repo', exitCode: 0, output: 'abc feat\n' }] });
  assert.equal(store.listWakes(10).length, 1, '回放不进 wakes');
  assert.equal(store.listToolCalls('wake-a').length, 3, '原记录不动');
  assert.equal(store.listEpisodes({ limit: 1000 }).length, episodesBefore, '不进经历');
  assert.equal(store.listHands().length, 0, '没有真派手');
  assert.equal(store.tokensByRefKind(new Date(0).toISOString()).replay, 1234, 'token 进账本'); assert.equal(store.tokensSince(new Date(0).toISOString()), 0, '回放不占预算');
  assert.ok(existsSync(r.path) && r.path.endsWith('.md'));
  const md = readFileSync(r.path, 'utf8');
  assert.match(md, /## 结论：决定不同/); assert.match(md, /命令：心智自己跑的.*原唤醒 没记；回放 git log --oneline -3/); assert.match(md, /回放做了、原唤醒没做/); assert.match(md, /醒着时收到 1 条追加消息/); assert.match(md, /\| \*\*≠\*\* — \| recall sleep 之后 ✗ \| 门禁 \|/);
  assert.equal(listReplays(wakesDir, 'wake-a').length, 1);
  assert.equal(renderReplay(listReplays(wakesDir, 'wake-a')[0]!), md);

  const r2 = await replay.run({ wakeId: 'wake-a', charterPath: join(dir, 'charter-b.md'), model: 'other-m' });
  assert.ok(r2.ok);
  assert.equal((fake.started[1] as any).developerInstructions, '你是更谨慎的心智'); assert.equal((fake.started[1] as any).model, 'other-m');
  assert.equal(listReplays(wakesDir, 'wake-a').length, 2);

  // 记了 turn 的唤醒：从原线程在那个 turn 之前分叉，不再传 dynamicTools（工具随线程）；--fresh 仍起新线程；分叉失败退回新线程并说明
  store.setWakeTurn('wake-a', 'thr-1', 'turn-orig', chiefToolsHash());
  const r3 = await replay.run({ wakeId: 'wake-a' });
  assert.ok(r3.ok);
  const forked = fake.started[2]!;
  assert.equal(forked.via, 'fork'); assert.equal(forked.threadId, 'thr-1'); assert.equal(forked.beforeTurnId, 'turn-orig'); assert.equal(forked.excludeTurns, true); assert.equal(forked.ephemeral, true);
  assert.equal(forked.developerInstructions, '你是心智'); assert.equal('dynamicTools' in forked, false);
  assert.equal(r3.report.seed, 'fork'); assert.equal(r3.report.threadId, 'thr-forked'); assert.equal(r3.report.seedNote, null);
  assert.match(readFileSync(r3.path, 'utf8'), /线程：从原线程在这次唤醒之前分叉/);
  const r4 = await replay.run({ wakeId: 'wake-a', seed: 'fresh' });
  assert.ok(r4.ok && r4.report.seed === 'fresh' && fake.started[3]!.via === 'start');
  store.setWakeTurn('wake-a', 'thr-gone', 'turn-orig', chiefToolsHash());
  const r5 = await replay.run({ wakeId: 'wake-a' });
  assert.ok(r5.ok && r5.report.seed === 'fresh'); assert.match(r5.report.seedNote!, /分叉失败.*thread not found/);
  store.setWakeTurn('wake-a', 'thr-1', 'turn-orig', 'old-tools');
  const r6 = await replay.run({ wakeId: 'wake-a' });
  assert.ok(r6.ok && r6.report.seed === 'fork', '工具清单变了仍分叉：前文比工具重要'); assert.match(r6.report.seedNote!, /和现在不同/); assert.match(readFileSync(r6.path, 'utf8'), /前文一致（分叉带的是那次唤醒时的工具清单/);
  assert.equal((await replay.run({ wakeId: 'wake-nope' })).ok, false);
  const noDigest = await replay.run({ wakeId: 'wake-b' });
  assert.ok(!noDigest.ok && /没有唤醒/.test(noDigest.why));
  store.close();
});

// 起一套能跑的回放：两次唤醒都留下了摘要
function replaySetup(script: Array<{ tool: string; args: unknown }>) {
  const { dir, store, memory } = setup();
  const wakesDir = join(dir, 'wakes');
  for (const id of ['wake-a', 'wake-b']) {
    mkdirSync(join(wakesDir, id), { recursive: true }); writeFileSync(join(wakesDir, id, 'digest.md'), `# 唤醒 ${id}\n`);
    wakeRow(store, id, AT.toISOString(), ['r']);
  }
  writeFileSync(join(dir, 'charter.md'), '你是心智');
  const fake = fakeAppServer(script);
  const config = { models: { chief: { model: 'm', provider: 'p' } } } as unknown as AntevoroConfig;
  const replay = new Replay({ appServer: fake.api, store, memory, guard: new Guard(store), config, charterPath: join(dir, 'charter.md'), memoryDir: dir, wakesDir, log: () => {} });
  fake.wire(replay);
  return { store, fake, replay };
}
const within = <T>(p: Promise<T>, what: string): Promise<T> => Promise.race([p, new Promise<T>((_, no) => setTimeout(() => no(new Error(`${what}：3 秒还没结束`)), 3000).unref())]);

test('回放一次只跑一个：同时来的第二个当场被挡，跑完或线程没起来之后还能再跑', async () => {
  const { store, fake, replay } = replaySetup([{ tool: 'sleep', args: { why: 'x' } }]);
  const first = replay.run({ wakeId: 'wake-a' }), second = replay.run({ wakeId: 'wake-b' });
  assert.equal(replay.busy, true, '一受理就占着，不等线程起来');
  const b = await within(second, '第二个');
  assert.ok(!b.ok && b.why === '正在回放 wake-a，一次只跑一个', JSON.stringify(b).slice(0, 200));
  const a = await within(first, '第一个');
  assert.ok(a.ok && a.report.wakeId === 'wake-a' && a.report.endedWith === 'sleep'); assert.equal(fake.started.length, 1);
  assert.equal(replay.busy, false);

  const start = fake.api.threadStart;
  (fake.api as any).threadStart = async () => { throw new Error('引擎没起来'); };
  const down = await within(replay.run({ wakeId: 'wake-b' }), '线程起不来的');
  assert.ok(!down.ok && /引擎没起来/.test(down.why)); assert.equal(replay.busy, false);
  (fake.api as any).threadStart = start;
  assert.equal((await within(replay.run({ wakeId: 'wake-nope' }), '没这次唤醒的')).ok, false); assert.equal(replay.busy, false);
  const again = await within(replay.run({ wakeId: 'wake-b' }), '再来一次');
  assert.ok(again.ok && again.report.wakeId === 'wake-b');
  store.close();
});

test('回放的工具参数和真的一样先归一：when 的字段放在最外层也约得上', async () => {
  const { store, fake, replay } = replaySetup([{ tool: 'schedule_wake', args: { at: t(24), why: '明天看' } }, { tool: 'sleep', args: { why: 'x' } }]);
  const r = await within(replay.run({ wakeId: 'wake-a' }), '回放');
  assert.ok(r.ok); assert.equal((fake.calls[0]!.reply as any).ok, true, JSON.stringify(fake.calls[0]!.reply));
  assert.deepEqual(r.report.calls[0]!.args, { when: { at: t(24) }, why: '明天看' }); assert.equal(r.report.calls[0]!.outcome, 'accepted');
  store.close();
});

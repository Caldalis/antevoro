import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/repo.ts';
import { Memory } from '../src/daemon/memory.ts';
import { Guard } from '../src/daemon/guard.ts';
import { DryRun, synthesize, isTruncated, authorityAsOf } from '../src/daemon/replay/dryrun.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { compareCalls, gist } from '../src/daemon/replay/compare.ts';
import { Replay, listReplays, renderReplay } from '../src/daemon/replay/index.ts';
import { chiefToolsHash } from '../src/daemon/tools/index.ts';
import type { ToolCallRecord } from '../src/shared/types.ts';
import type { AntevoroConfig } from '../src/shared/config.ts';
import type { ReplayDeps } from '../src/daemon/replay/index.ts';

const AT = new Date('2026-10-29T01:00:00Z');
const rec = (i: number, tool: string, args: unknown, result: unknown, outcome: ToolCallRecord['outcome'] = 'accepted'): ToolCallRecord =>
  ({ id: `tc-${i}`, wakeId: 'wake-a', ts: new Date(AT.getTime() + i * 1000).toISOString(), tool, args, outcome, result, whyRejected: outcome === 'accepted' ? null : (result as { rejected: string }).rejected, durationMs: 1 });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'antevoro-replay-'));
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
  assert.equal(wide.result.ok, false, '当时接受过的宽任务，现在的约束照样拦：回放答的是现在的规则'); assert.equal(wide.from, 'synth');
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

test('dry-run 的权威按原唤醒那一刻：当时被拒的 decide 回放里也被拒，当时能派的手能派', () => {
  const { store, memory } = setup();
  ensureStoreDefaults(store, new Guard(store), new Date(AT.getTime() - 86_400_000));
  const g = store.getGoal('goal-help')!;
  const t = (h: number) => new Date(AT.getTime() + h * 3_600_000).toISOString();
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
  assert.equal(shell.result.ok, false, 'shell 要 terminal L3，当时只有 L2'); assert.match((shell.result as any).rejected, /terminal 至少 L3/);
  const del = dry.answer('publish', { type: 'decide', title: '删分支', why_now: 'x', nudge: 1, action: { kind: 'git.branch.delete', branch: 'work/x' } });
  assert.equal(del.result.ok, true, 'R1 只要 L2');
  assert.equal(dry.answer('dispatch_hand', { what: 'x', why: 'y', isolation: 'worktree' }).result.ok, true, '那一刻 files_code L2 能派 worktree 手');
  assert.equal(new DryRun([], store, memory, { id: 'wake-y', ts: t(-1.5), durationMs: 0 }).answer('dispatch_hand', { what: 'x', why: 'y', isolation: 'worktree' }).result.ok, false);
  // 和真 daemon 一样的两条约束：worktree 手一件事；落地失败的同类动作要 replaces。失败与撤掉都按原唤醒那一刻从经历里认
  assert.match((dry.answer('dispatch_hand', { what: '1) a 2) b 3) c', why: 'y', isolation: 'worktree' }).result as any).rejected, /一只手一件事/);
  assert.equal(dry.answer('dispatch_hand', { what: '1) a 2) b 3) c', why: 'y', isolation: 'read_only' }).result.ok, true, '只读手可以列清单');
  store.insertItem({ id: 'item-failed', type: 'decide', goalId: null, reportId: null, handId: null, status: 'dropped', title: '删旧分支', detail: null, source: null, badges: ['R1'], rLevel: 'R1', capability: 'git', options: null, whyNow: null, nudge: 1, landing: JSON.stringify({ kind: 'git.branch.delete', repo: '/repo', branch: 'old', sha: 'abc' }), undo: null, createdAt: t(-0.5), publishedAt: t(-0.5), reaction: null, reactedAt: null, undoneAt: null, adversary: null });
  store.appendEpisode({ ts: t(-0.2), kind: 'reaction', refId: 'item-failed', text: '用户对「删旧分支」（decide）反应 Y。没有执行成功：落地失败', meta: { reaction: 'Y', ok: false, itemId: 'item-failed' } });
  store.appendEpisode({ ts: t(2), kind: 'system', refId: 'item-failed', text: '心智撤掉了「删旧分支」：换法子', meta: {} });
  const retry = dry.answer('publish', { type: 'decide', title: '再删', why_now: 'x', nudge: 1, action: { kind: 'git.branch.delete', repo: '/repo', branch: 'old' } });
  assert.match((retry.result as any).rejected, /replaces: "item-failed"/, '当时那条还开着且 Y 过失败：要 replaces');
  assert.equal(dry.answer('publish', { type: 'decide', title: '再删', why_now: 'x', nudge: 1, action: { kind: 'git.branch.delete', repo: '/repo', branch: 'old' }, replaces: 'item-failed' }).result.ok, true);
  assert.equal(new DryRun([], store, memory, { id: 'wake-z', ts: t(3), durationMs: 0 }).answer('publish', { type: 'decide', title: '再删', why_now: 'x', nudge: 1, action: { kind: 'git.branch.delete', repo: '/repo', branch: 'old' } }).result.ok, true, '撤掉之后的唤醒不受它影响');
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
  assert.equal((started.dynamicTools as unknown[]).length, 19, '同一套工具');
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

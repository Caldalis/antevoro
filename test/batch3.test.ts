import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Memory } from '../src/daemon/memory.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { applyGoalPatch, applyReactions, applyConfirm } from '../src/daemon/reactions.ts';
import { dispatchToolCall } from '../src/daemon/tools/index.ts';
import { matchesGlob, parseScope, scopeRequirement, withinScope, scopeFor, describeScope } from '../src/daemon/scope.ts';
import { readHalt, writeHalt } from '../src/daemon/halt.ts';
import { HandManager } from '../src/daemon/hands.ts';
import { WorktreeManager } from '../src/daemon/worktree.ts';
import { CopyManager } from '../src/daemon/copydir.ts';
import { deriveAttention } from '../src/daemon/attention.ts';
import { LarkSources, parseEvents, parseMeetings, isoLocal, describeLarkForDigest, type LarkQuery } from '../src/daemon/sources/lark.ts';
import { renderDigest } from '../src/daemon/digest.ts';
import { DEFAULT_GUARD, type Hand, type InboxItem, type Signal } from '../src/shared/types.ts';
import { getTextContent } from './support/tool-response.ts';
import type { ToolContext } from '../src/daemon/tools/types.ts';
import type { LarkConfig } from '../src/shared/config.ts';

// 阶段 III 第三批：L4 范围机器化、紧急停止、归来即停、飞书信号源

const EXEC = { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }) };
function fresh() {
  const dir = tmp('b3');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  return { dir, store, guard, bus: new SignalBus() };
}
const hand = (id: string, extra: Partial<Hand> = {}): Hand => ({ id, goalId: DEFAULT_GOAL_ID, threadId: 't', state: 'finished', what: 'w', why: 'y', isolation: 'worktree', network: true, worktree: '/tmp/wt-x', branch: 'work/x', baseBranch: 'main', budgetTokens: null, tokensUsed: 0, startedAt: null, finishedAt: null, report: 'r', risk: null, changes: { modified: ['docs/a.md'], created: [], deleted: [], commits: [{ hash: 'abc', message: 'm' }] }, turnId: null, wakeId: null, disposed: false, repo: '/tmp/repo', verification: null, ...extra });

test('glob：** 跨目录、* 不跨、? 一个字符；范围解析拒绝绝对路径与 ..', () => {
  assert.ok(matchesGlob('docs/a/b.md', 'docs/**'));
  assert.ok(matchesGlob('docs/b.md', 'docs/**'));
  assert.ok(matchesGlob('src/i18n/en.json', 'src/i18n/*.json'));
  assert.ok(!matchesGlob('src/i18n/x/en.json', 'src/i18n/*.json'));
  assert.ok(matchesGlob('work/abc', 'work/*') && !matchesGlob('work/a/b', 'work/*'));
  assert.ok(matchesGlob('a.ts', '?.ts') && !matchesGlob('ab.ts', '?.ts'));
  assert.ok(matchesGlob('README.md', '**/*.md') && matchesGlob('x/y/README.md', '**/*.md'));
  assert.ok(!matchesGlob('src/a.ts', 'docs/**'));
  let r = parseScope({ paths: ['docs/**', ' src/*.ts '], branches: 'work/*,tmp/*', note: 'n' });
  assert.ok(r.ok && r.scope.paths.length === 2 && r.scope.branches.length === 2 && r.scope.note === 'n');
  r = parseScope({ paths: ['/etc/**'] }); assert.ok(!r.ok && /相对路径/.test(r.why));
  r = parseScope({ paths: ['docs/../x'] }); assert.ok(!r.ok);
  r = parseScope('docs/**'); assert.ok(!r.ok);
  assert.equal(scopeRequirement('files_code', { paths: [], branches: ['x'], commands: [], repos: [], note: '' })?.includes('scope.paths'), true);
  assert.equal(scopeRequirement('files_code', { paths: ['docs/**'], branches: [], commands: [], repos: [], note: '' }), null);
  assert.match(scopeRequirement('messaging', { paths: [], branches: [], commands: [], repos: [], note: '' }) ?? '', /没有 R1 动作/);
  assert.match(describeScope({ paths: ['docs/**'], branches: [], commands: [], repos: ['web'], note: '只动文档' }), /仓库 web；路径 docs\/\*\*；只动文档/);
});

test('范围核对：git.merge 看改动路径，fs.apply 看搬回的文件，删分支看分支名；没范围或没改动信息都算不在', () => {
  const scope = { paths: ['docs/**'], branches: ['work/*'], commands: [], repos: [], note: '' };
  const merge = { kind: 'git.merge' as const, repo: '/r/web', worktree: '/w', branch: 'work/x', into: 'main' };
  assert.ok(withinScope(scope, merge, ['docs/a.md', 'docs/b/c.md']).ok);
  const out = withinScope(scope, merge, ['docs/a.md', 'src/x.ts']);
  assert.ok(!out.ok && /1 个文件不在范围内（src\/x.ts）/.test(out.why));
  assert.ok(!withinScope(scope, merge, null).ok && !withinScope(scope, merge, []).ok);
  assert.ok(!withinScope(undefined, merge, ['docs/a.md']).ok);
  assert.ok(withinScope(scope, { kind: 'git.branch.delete', repo: '/r/web', branch: 'work/old', sha: 'abc' }, null).ok);
  assert.ok(!withinScope(scope, { kind: 'git.branch.delete', repo: '/r/web', branch: 'main', sha: 'abc' }, null).ok);
  assert.ok(withinScope(scope, { kind: 'fs.apply', from: '/c', to: '/r/notes', modified: ['docs/todo.md'], created: [], deleted: [], base: {}, snapshotDir: '/s' }, ['docs/todo.md']).ok);
  const repoScoped = { ...scope, repos: ['web'] };
  assert.ok(withinScope(repoScoped, merge, ['docs/a.md']).ok);
  assert.ok(!withinScope(repoScoped, { ...merge, repo: '/r/api' }, ['docs/a.md']).ok);
  assert.ok(!withinScope(scope, { kind: 'git.push', repo: '/r', remote: 'origin', branch: 'main', localSha: 'a', remoteSha: null, shared: true }, null).ok, 'R2/R3 不自动落地');
});

test('L4 提议必须带机器能核对的范围；用户 Y 后范围进目标；小目标继承总目标的范围', async () => {
  const { dir, store, guard, bus } = fresh();
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  const ctx: ToolContext = { store, memory: new Memory(store, dir), guard: DEFAULT_GUARD, wakeId: 'w', now: () => new Date(), workspace: new Workspace([dir]), terminalAttached: false, toolCallCount: 0, asleep: false, inbox };
  const getText = async (p: Promise<any>) => (await p).contentItems.find((item: any): item is { type: 'inputText'; text: string } => item.type === 'inputText')!.text;
  const call = async (args: unknown) => JSON.parse(await getText(dispatchToolCall({ threadId: 't', turnId: 'u', callId: 'c', namespace: null, tool: 'update_goal', arguments: args as never }, ctx)));
  // 先到 L3 并攒 5 次 Y
  applyGoalPatch({ store, bus, guard, executors: EXEC }, { kind: 'goal_patch', id: 'p', goalId: DEFAULT_GOAL_ID, authority: { files_code: 'L3' }, state: null, note: '' });
  const now = new Date().toISOString();
  for (let i = 0; i < 5; i++) store.insertItem({ id: `it-${i}`, type: 'decide', goalId: DEFAULT_GOAL_ID, reportId: null, handId: null, status: 'reacted', title: `d${i}`, detail: null, source: null, badges: [], rLevel: 'R1', capability: 'files_code', options: null, whyNow: 'w', nudge: 1, landing: null, undo: null, createdAt: now, publishedAt: now, reaction: 'Y', reactedAt: new Date(Date.now() + i).toISOString(), undoneAt: null, adversary: null });
  let r = await call({ id: DEFAULT_GOAL_ID, patch: { authority: { files_code: 'L4' } }, scope: { note: '只动文档' }, why: 'x' });
  assert.equal(r.ok, false); assert.match(r.rejected, /scope\.paths/);
  r = await call({ id: DEFAULT_GOAL_ID, patch: { authority: { files_code: 'L4' } }, scope: { paths: ['/abs/**'] }, why: 'x' });
  assert.equal(r.ok, false); assert.match(r.rejected, /相对路径/);
  r = await call({ id: DEFAULT_GOAL_ID, patch: { authority: { files_code: 'L4' } }, scope: { paths: ['docs/**'], note: '只动文档' }, why: 'x' });
  assert.equal(r.ok, true, r.rejected);
  const item = store.getItem(r.item_id)!;
  assert.match(item.title, /范围：files_code：路径 docs\/\*\*；只动文档/);
  assert.match(item.detail ?? '', /范围外照常问你/);
  await applyReactions({ store, bus, guard, executors: EXEC }, { kind: 'react', id: 'r', note: '', picks: [{ itemId: item.id, reaction: 'Y' }] });
  const g = store.getGoal(DEFAULT_GOAL_ID)!;
  assert.equal(g.authority.files_code, 'L4');
  assert.deepEqual(g.scopes?.files_code?.paths, ['docs/**']);
  store.insertGoal({ id: 'g-small', kind: 'small', by: 'chief', statement: 's', hypothesis: 'h', serves: [DEFAULT_GOAL_ID], tags: [], dependsOn: [], roots: [], state: 'trial', priority: 50, budgetTokens: 1, authority: { ...g.authority }, record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 }, history: [], createdAt: now, trialUntil: null, lastReportAt: null, lastAcceptedAt: null, note: null });
  assert.deepEqual(scopeFor(store, 'g-small', 'files_code')?.paths, ['docs/**'], '小目标用总目标的范围');
  // 用户手动改范围
  const p = applyGoalPatch({ store, bus, guard, executors: EXEC }, { kind: 'goal_patch', id: 'p2', goalId: DEFAULT_GOAL_ID, authority: null, scope: { capability: 'files_code', scope: { paths: ['docs/**', 'README.md'] } }, state: null, note: '放宽' });
  assert.ok(p.ok && /README\.md/.test(p.detail), p.detail);
  assert.deepEqual(store.getGoal(DEFAULT_GOAL_ID)!.scopes?.files_code?.paths, ['docs/**', 'README.md']);
  assert.ok(!applyGoalPatch({ store, bus, guard, executors: EXEC }, { kind: 'goal_patch', id: 'p3', goalId: DEFAULT_GOAL_ID, authority: null, scope: { capability: 'nope', scope: {} }, state: null, note: '' }).ok);
  store.close();
});

test('L4 自动落地只在范围内：范围内不问就做，范围外照常端出并带「L4 范围外」；紧急停止中不自动落地', async () => {
  const { dir, store, guard, bus } = fresh();
  applyGoalPatch({ store, bus, guard, executors: EXEC }, { kind: 'goal_patch', id: 'p', goalId: DEFAULT_GOAL_ID, authority: { files_code: 'L4' }, state: null, note: '' });
  applyGoalPatch({ store, bus, guard, executors: EXEC }, { kind: 'goal_patch', id: 's', goalId: DEFAULT_GOAL_ID, authority: null, scope: { capability: 'files_code', scope: { paths: ['docs/**'] } }, state: null, note: '' });
  const landed: string[] = [];
  let halted = false;
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {}, halted: () => halted, autoLand: async (item: InboxItem) => { landed.push(item.id); return { ok: true, detail: '已落地（测试）' }; } });
  store.insertHand(hand('h-in'));
  store.insertHand(hand('h-out', { worktree: '/tmp/wt-y', branch: 'work/y', changes: { modified: ['docs/a.md', 'src/x.ts'], created: [], deleted: [], commits: [{ hash: 'd', message: 'm' }] } }));
  store.insertHand(hand('h-halt', { worktree: '/tmp/wt-z', branch: 'work/z' }));
  const a = await inbox.publish({ type: 'decide', title: '范围内', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: 'h-in', source: null, memoryIds: [] });
  assert.ok(a.ok && (a as { auto_landed?: boolean }).auto_landed === true);
  const b = await inbox.publish({ type: 'decide', title: '范围外', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: 'h-out', source: null, memoryIds: [] });
  assert.ok(b.ok && (b as { auto_landed?: boolean }).auto_landed === undefined);
  const outItem = store.getItem(b.ok ? b.itemId : '')!;
  assert.equal(outItem.status, 'published');
  assert.ok(outItem.badges.includes('L4 范围外'), outItem.badges.join(','));
  assert.match(outItem.detail ?? '', /src\/x\.ts.*范围：路径 docs\/\*\*.*antevoro goal scope/s);
  assert.deepEqual(landed, [a.ok ? a.itemId : '']);
  halted = true;
  const c = await inbox.publish({ type: 'decide', title: '停着', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: 'h-halt', source: null, memoryIds: [] });
  assert.ok(c.ok && (c as { auto_landed?: boolean }).auto_landed === undefined && store.getItem(c.itemId)!.status === 'published');
  assert.equal(landed.length, 1);
  store.close();
});

test('紧急停止：状态在库里；Y 与 confirm 不执行、N 照常；派手被拒；resume 后恢复', async () => {
  const { dir, store, guard, bus } = fresh();
  assert.equal(readHalt(store), null);
  writeHalt(store, { at: new Date().toISOString(), why: '测试', by: 'user' });
  assert.equal(readHalt(store)?.why, '测试');
  let halted = true;
  const deps = { store, bus, guard, executors: EXEC, halted: () => halted };
  const now = new Date().toISOString();
  const item = (id: string, extra: Partial<InboxItem> = {}): InboxItem => ({ id, type: 'decide', goalId: DEFAULT_GOAL_ID, reportId: null, handId: null, status: 'published', title: id, detail: null, source: null, badges: [], rLevel: 'R1', capability: 'git', options: null, whyNow: 'w', nudge: 1, landing: JSON.stringify({ kind: 'guard.set', key: 'minTrialDays', value: 1 }), undo: null, createdAt: now, publishedAt: now, reaction: null, reactedAt: null, undoneAt: null, adversary: null, ...extra });
  store.insertItem(item('d1')); store.insertItem(item('d2')); store.insertItem(item('d3', { rLevel: 'R3', adversary: { verdict: 'approve', reasons: [], checked: [], unverifiable: [], model: 'm', durationMs: 1, tokens: null } }));
  let out = await applyReactions(deps, { kind: 'react', id: 'r1', note: '', picks: [{ itemId: 'd1', reaction: 'Y' }, { itemId: 'd2', reaction: 'N' }] });
  assert.equal(out[0]!.ok, false); assert.match(out[0]!.detail, /紧急停止中/);
  assert.equal(out[1]!.ok, true, 'N 照常');
  assert.equal(store.getItem('d1')!.status, 'published', 'Y 没执行，条目还开着');
  const c = await applyConfirm(deps, { kind: 'confirm', id: 'c1', itemId: 'd3' });
  assert.equal(c.ok, false); assert.match(c.detail, /紧急停止中/);
  const ws = join(dir, 'ws'); mkdirSync(ws, { recursive: true });
  const hm = new HandManager({ store, appServer: { turnInterrupt: async () => ({}) } as never, config: { models: { hand: { model: 'm', provider: 'p' } } } as never, worktrees: new WorktreeManager(join(dir, 'wts'), () => []), copies: new CopyManager(join(dir, 'cps'), () => []), workspace: new Workspace([ws]), codexHome: dir, charterPath: join(dir, 'c.md'), bus, guard, attention: () => 'gap', halted: () => halted, log: () => {} });
  const d = await hm.dispatch({ goalId: null, repo: null, dir: null, what: 'w', why: 'y', isolation: 'read_only', network: true, budgetTokens: null, deadline: null, freshThread: false, wakeId: 'w' });
  assert.ok(!d.ok && /紧急停止中/.test(d.rejected));
  halted = false; writeHalt(store, null);
  assert.equal(readHalt(store), null);
  out = await applyReactions(deps, { kind: 'react', id: 'r2', note: '', picks: [{ itemId: 'd1', reaction: 'Y' }] });
  assert.equal(out[0]!.ok, true, out[0]!.detail);
  store.close();
});

test('停全部手与只停旁路手：在跑的被 interrupt、标 stopped、发 hand.finished 信号', async () => {
  const { dir, store, guard, bus } = fresh();
  const interrupted: string[] = [];
  const signals: Signal[] = []; bus.subscribe((s) => signals.push(s));
  const ws = join(dir, 'ws'); mkdirSync(ws, { recursive: true }); writeFileSync(join(dir, 'c.md'), '#');
  const hm = new HandManager({ store, appServer: { turnInterrupt: async (t: string) => { interrupted.push(t); return {}; } } as never, config: { models: { hand: { model: 'm', provider: 'p' } } } as never, worktrees: new WorktreeManager(join(dir, 'wts'), () => []), copies: new CopyManager(join(dir, 'cps'), () => []), workspace: new Workspace([ws]), codexHome: dir, charterPath: join(dir, 'c.md'), bus, guard, attention: () => 'gap', log: () => {} });
  store.insertHand(hand('h-side', { state: 'working', isolation: 'sidecar', threadId: 'thr-s', turnId: 'tu-s', worktree: null }));
  store.insertHand(hand('h-wt', { state: 'working', threadId: 'thr-w', turnId: 'tu-w' }));
  store.insertHand(hand('h-done'));
  let stopped = await hm.stopAll('用户回来了', (h) => h.isolation === 'sidecar', true);
  assert.deepEqual(stopped, ['h-side']);
  assert.deepEqual(interrupted, ['thr-s']);
  assert.equal(store.getHand('h-side')!.state, 'stopped'); assert.match(store.getHand('h-side')!.report ?? '', /用户回来了/);
  assert.equal(store.getHand('h-side')!.disposed, true, '旁路手的快照当场清掉');
  assert.equal(store.getHand('h-wt')!.state, 'working');
  assert.ok(!signals.some((s) => s.type === 'hand.finished' && s.key === 'h-side'), '安静地停：不叫醒心智');
  stopped = await hm.stopAll('紧急停止');
  assert.deepEqual(stopped, ['h-wt']);
  assert.ok(signals.some((s) => s.type === 'hand.finished' && s.key === 'h-wt'));
  assert.equal(store.getHand('h-done')!.state, 'finished');
  store.close();
});

test('注意状态：开会永远算专注；刚回来三分钟内是空档', () => {
  const { store } = fresh();
  const now = new Date('2026-10-31T03:00:00Z');
  const base = { alive: true, reason: null, idleSeconds: 900, locked: false, asleep: false, lastSleepAt: null, lastWakeAt: null, lastUnlockAt: null, browsers: {}, accessibility: null, sampleAt: '2026-10-31T02:59:50Z', front: { app: 'Feishu', bundle: 'f', excluded: false, fullscreen: false, title: null, host: null } };
  assert.equal(deriveAttention(store, now, base).state, 'away', '空闲 15 分钟');
  assert.equal(deriveAttention(store, now, base, true).state, 'focused', '在开会：键盘不动也不算离开');
  assert.equal(deriveAttention(store, now, { ...base, locked: true }, true).state, 'focused');
  store.insertAttention({ ts: '2026-10-31T02:58:30Z', state: 'gap', source: 'return', inboxReadAt: null, nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });
  assert.equal(deriveAttention(store, now, { ...base, idleSeconds: 5 }).state, 'gap', '刚回来');
  store.close();
});

const LARK_CFG: LarkConfig = { enabled: true, calendar: true, meetings: true, mentions: true, calendarLookaheadHours: 36, calendarEveryMin: 15, meetingsEverySec: 120, mentionsEveryMin: 5 };

test('飞书源：日程解析与新增、快开始信号；会议进出切注意；@ 你按 message_id 去重、@所有人低一档；缺 scope 只放一条状态', async () => {
  const { dir, store, bus } = fresh();
  const signals: Signal[] = []; bus.subscribe((s) => signals.push(s));
  const now0 = new Date('2026-10-31T09:00:00+08:00');
  const ts = (iso: string) => String(Math.floor(new Date(iso).getTime() / 1000));
  let agenda: Record<string, unknown> = { events: [
    { event_id: 'e1', summary: '周会', start_time: { timestamp: ts('2026-10-31T10:00:00+08:00') }, end_time: { timestamp: ts('2026-10-31T11:00:00+08:00') }, status: 'confirmed', self_rsvp_status: 'accept', vchat: { vc_type: 'vc', meeting_url: 'https://x' } },
    { event_id: 'e2', summary: '假期', start_time: { date: '2026-11-01' }, end_time: { date: '2026-11-02' }, status: 'confirmed' },
    { event_id: 'e3', summary: '取消的', start_time: { timestamp: ts('2026-10-31T12:00:00+08:00') }, status: 'cancelled' },
  ] };
  let meetings: Record<string, unknown> = { meetings: [] };
  let mentions: Record<string, unknown> = { messages: [] };
  const calls: string[][] = [];
  let scopeMissing = false;
  const query: LarkQuery = async (args) => {
    calls.push(args);
    if (args[0] === 'auth') return { ok: true, data: { identities: { user: { openId: 'ou_me', available: true, status: 'ready' } } }, error: null };
    if (args[1] === '+agenda') return scopeMissing ? { ok: false, data: null, error: { type: 'authorization', subtype: 'missing_scope', message: 'missing', missingScopes: ['calendar:calendar.event:read'] } } : { ok: true, data: agenda, error: null };
    if (args[1] === '+meeting-list-active') return { ok: true, data: meetings, error: null };
    if (args[1] === '+messages-search') return { ok: true, data: mentions, error: null };
    return { ok: false, data: null, error: { type: 'x', subtype: null, message: 'unknown', missingScopes: [] } };
  };
  const src = new LarkSources({ home: dir, config: LARK_CFG, store, bus, log: () => {}, query });
  // 冻住时间：源内部用传入的 now
  await src.start();
  const s0 = src.snapshot();
  assert.equal(s0.openId, 'ou_me');
  const ev = parseEvents(agenda);
  assert.equal(ev.length, 3); assert.equal(ev[1]!.allDay, true); assert.equal(ev[0]!.hasMeeting, true);
  const agendaCall = calls.find((c) => c[1] === '+agenda')!;
  assert.match(agendaCall[agendaCall.indexOf('--start') + 1]!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/, '带本地时区偏移');
  // 第一次拉到的是存量：不发信号
  assert.equal(signals.filter((s) => s.type.startsWith('calendar.')).length, 0);
  // 再拉一次（到点）：多了一场，发 calendar.upcoming；周会 20 分钟内开始发 calendar.starting
  agenda = { events: [...(agenda.events as unknown[]), { event_id: 'e4', summary: '新约的', start_time: { timestamp: ts('2026-10-31T15:00:00+08:00') }, end_time: { timestamp: ts('2026-10-31T16:00:00+08:00') } }] };
  await src.poll(new Date('2026-10-31T09:45:00+08:00'), true);
  assert.equal(signals.filter((s) => s.type === 'calendar.upcoming').length, 1);
  assert.match(signals.find((s) => s.type === 'calendar.upcoming')!.summary, /新约的/);
  assert.equal(signals.filter((s) => s.type === 'calendar.starting').length, 1);
  assert.match(signals.find((s) => s.type === 'calendar.starting')!.summary, /周会.*15 分钟后开始/);
  await src.poll(new Date('2026-10-31T09:50:00+08:00'), true);
  assert.equal(signals.filter((s) => s.type === 'calendar.starting').length, 1, '同一场只发一次');
  assert.ok(src.upcoming(new Date('2026-10-31T11:30:00+08:00')).every((e) => e.id !== 'e1'), '开完的不算接下来的');
  // 会议
  meetings = { meetings: [{ meeting_id: 'm1', topic: '周会', meeting_no: '123456789' }] };
  await src.poll(new Date('2026-10-31T10:01:00+08:00'), true);
  assert.equal(src.inMeeting(), true);
  assert.equal(store.listAttention(3).find((a) => a.source === 'meeting')?.state, 'focused');
  assert.match(signals.find((s) => s.type === 'meeting.started')!.summary, /进了会议「周会」/);
  meetings = { meetings: [] };
  await src.poll(new Date('2026-10-31T10:58:00+08:00'), true);
  assert.equal(src.inMeeting(), false);
  assert.match(signals.find((s) => s.type === 'meeting.ended')!.summary, /开了 57 分钟/);
  // @ 你
  mentions = { messages: [
    { message_id: 'om1', chat_name: '项目群', chat_type: 'group', content: '@周永康 看一下', sender: { id: 'ou_a', name: '甲' }, mentions: [{ id: 'ou_me' }], create_time: '2026-10-31 10:59' },
    { message_id: 'om2', chat_name: '大群', chat_type: 'group', content: '@_all 通知', sender: { id: 'ou_b', name: '乙' }, mentions: [{ id: 'all' }], create_time: '2026-10-31 10:59' },
    { message_id: 'om3', chat_name: '项目群', chat_type: 'group', content: '我自己 @我 的', sender: { id: 'ou_me', name: '我' }, mentions: [{ id: 'ou_me' }], create_time: '2026-10-31 10:59' },
  ] };
  await src.poll(new Date('2026-10-31T11:00:00+08:00'), true);
  const at = signals.filter((s) => s.type === 'lark.mentioned');
  assert.equal(at.length, 1); assert.equal(at[0]!.salience, 2); assert.match(at[0]!.summary, /甲 在「项目群」@你：@周永康 看一下/);
  assert.equal(signals.filter((s) => s.type === 'lark.mentioned_all').length, 1);
  assert.equal(signals.filter((s) => s.type === 'lark.mentioned_all')[0]!.salience, 1);
  for (const s of signals) store.insertSignal(s);   // 主循环会这样入库；去重靠它
  await src.poll(new Date('2026-10-31T11:06:00+08:00'), true);
  assert.equal(signals.filter((s) => s.type === 'lark.mentioned').length, 1, '同一条消息不重发');
  // 缺 scope：一路不跑，收件箱一条
  scopeMissing = true;
  await src.poll(new Date('2026-10-31T12:00:00+08:00'), true);
  await src.poll(new Date('2026-10-31T12:01:00+08:00'), true);
  const s1 = src.snapshot();
  assert.equal(s1.calendar.ok, false); assert.deepEqual(s1.calendar.missingScopes, ['calendar:calendar.event:read']);
  assert.equal(s1.meetings.ok, true, '别的路照跑');
  assert.equal(store.listItems().filter((i) => i.type === 'status' && /缺授权/.test(i.title)).length, 1);
  scopeMissing = false;
  await src.poll(new Date('2026-10-31T13:00:00+08:00'), true);
  assert.equal(store.listItems({ status: ['published'] }).filter((i) => i.badges.includes('飞书授权')).length, 0, '授过权那条自动撤掉');
  scopeMissing = true;
  assert.match(store.listItems().find((i) => i.badges.includes('飞书授权'))!.detail ?? '', /calendar:calendar\.event:read/);
  const lines = describeLarkForDigest(s1, new Date('2026-10-31T12:00:00+08:00'));
  assert.ok(lines.some((l) => /日程信号没在跑：缺授权/.test(l)));
  assert.equal(parseMeetings({ data: { items: [{ meeting_id: '9', topic: 't' }] } }).length, 1, '形状不锁：嵌套也能找到');
  assert.match(isoLocal(new Date('2026-10-31T01:02:03Z')), /^2026-10-31T\d{2}:02:03[+-]\d{2}:\d{2}$/);
  store.close();
});

test('摘要：正在开会与接下来的日程进"用户"一节', () => {
  const { dir, store, guard } = fresh();
  const now = new Date('2026-10-31T09:00:00+08:00');
  const snap = { openId: 'ou_me', calendar: { enabled: true, ok: true, error: null, missingScopes: [], lastAt: now.toISOString(), nextAt: null, lookaheadHours: 36, events: [{ id: 'e', summary: '周会', startAt: new Date('2026-10-31T10:00:00+08:00').toISOString(), endAt: null, allDay: false, status: null, rsvp: null, hasMeeting: true, location: null, link: null }] }, meetings: { enabled: true, ok: true, error: null, missingScopes: [], lastAt: null, nextAt: null, active: { id: 'm', topic: '站会', meetingNo: null, since: new Date('2026-10-31T08:50:00+08:00').toISOString() } }, mentions: { enabled: true, ok: true, error: null, missingScopes: [], lastAt: null, nextAt: null, seen: 0, lastMention: null } };
  const d = renderDigest(store, { wakeId: 'w', now, reasons: ['r'], flags: {}, attention: { state: 'focused', idleMinutes: 0 }, guardCtx: guard.context(now, 'focused'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([dir]), lark: snap });
  assert.match(d, /正在开会：「站会」，第 10 分钟。开会算专注/);
  assert.match(d, /日程（接下来 36 小时 1 场）：「周会」10:00（1 小时 0 分后），视频会议/);
  store.close();
});

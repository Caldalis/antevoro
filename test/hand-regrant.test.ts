import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { WorktreeManager } from '../src/daemon/worktree.ts';
import { CopyManager } from '../src/daemon/copydir.ts';
import { ScratchManager } from '../src/daemon/scratch.ts';
import { HandManager } from '../src/daemon/hands.ts';
import { applyReactions, applyConfirm } from '../src/daemon/reactions.ts';
import type { Hand, HandGrant, InboxItem } from '../src/shared/types.ts';

// 放行后续做：HandManager.regrant、接回时认不认放行项、点 Y 与 confirm

function fakeApp() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const api = {
    threadStart: async (p: Record<string, unknown>) => { calls.push({ method: 'thread/start', params: p }); return { thread: { id: 'thr-new' } }; },
    threadResume: async (p: Record<string, unknown>) => { calls.push({ method: 'thread/resume', params: p }); return { thread: { id: p.threadId } }; },
    turnStart: async (p: Record<string, unknown>) => { calls.push({ method: 'turn/start', params: p }); return { turn: { id: `turn-${calls.length}`, status: 'inProgress' } }; },
    turnInterrupt: async (threadId: string) => { calls.push({ method: 'turn/interrupt', params: { threadId } }); return {}; },
  };
  return { api, calls };
}

function setup() {
  const dir = tmp('hand-regrant');
  const store = new Store(join(dir, 's.sqlite'));
  const charter = join(dir, 'hand-charter.md');
  writeFileSync(charter, '# hand');
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const fake = fakeApp();
  const hm = new HandManager({
    store, appServer: fake.api as never, config: { models: { hand: { model: 'm', provider: 'p' } } } as never,
    worktrees: new WorktreeManager(join(dir, 'wts'), () => []), copies: new CopyManager(join(dir, 'cps'), () => []), scratches: new ScratchManager(join(dir, 'sx'), () => []),
    workspace: new Workspace([ws]), codexHome: dir, charterPath: charter, bus: new SignalBus(), guard: new Guard(store), attention: () => 'gap', log: () => {},
  });
  store.insertWake({ id: 'wake-user', ts: new Date().toISOString(), reason: ['用户说了一句话'], urgent: true, digestHash: '', flags: { userInitiated: true } });
  return { dir, store, fake, hm };
}

const until = async (f: () => boolean, ms = 3000): Promise<void> => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('等超时了'); await new Promise((r) => setTimeout(r, 20)); } };
const hand = (id: string, over: Partial<Hand>): Hand => ({
  id, goalId: null, threadId: 'thr-1', state: 'working', what: '读飞书纪要', why: 'y', isolation: 'scratch', network: false, worktree: null, branch: null, baseBranch: null,
  budgetTokens: null, tokensUsed: 0, startedAt: new Date().toISOString(), finishedAt: null, report: null, risk: null, changes: null, turnId: 'turn-old', wakeId: null, disposed: false,
  repo: null, dir: null, verification: null, ...over,
});

test('放行后续做：另派一只带放行项的手，放行只记在新手上，旧手处置掉，报告带给新手', async () => {
  const { store, fake, hm } = setup();
  store.insertHand(hand('hand-old', { state: 'finished', origin: 'user', wakeId: 'wake-user', report: '权限没开：写不了 /tmp/zz-out' }));
  const grants: HandGrant[] = [{ mode: 'write', path: '/tmp/zz-out' }, { mode: 'network' }];
  const r = await hm.regrant('hand-old', grants);
  assert.equal(r.ok, true, r.detail);
  const next = store.listHands().find((h) => h.id !== 'hand-old')!;
  await until(() => store.getHand(next.id)!.state === 'working');
  const h = store.getHand(next.id)!;
  assert.equal(h.origin, 'user');
  assert.deepEqual(h.grants, grants);
  assert.equal(h.network, true);
  assert.equal(store.getHand('hand-old')!.disposed, true);
  const cfg = fake.calls.find((c) => c.method === 'thread/start')!.params.config as Record<string, unknown>;
  assert.equal((cfg['permissions.hand.filesystem'] as Record<string, string>)['/tmp/zz-out'], 'write');
  assert.equal(cfg['permissions.hand.network.enabled'], true);
  assert.match(JSON.stringify(fake.calls.find((c) => c.method === 'turn/start')!.params.input), /用户已放行/);
  store.close();
});

test('放行续做：项目主动的手、没停的手、旁路手、不存在的手都不放行，不多派手', async () => {
  const { store, hm } = setup();
  store.insertHand(hand('hand-self', { state: 'finished', origin: 'self' }));
  store.insertHand(hand('hand-run', { state: 'working', origin: 'user' }));
  store.insertHand(hand('hand-side', { state: 'finished', origin: 'user', isolation: 'sidecar' }));
  const g: HandGrant[] = [{ mode: 'network' }];
  assert.match((await hm.regrant('hand-self', g)).detail, /不是用户主动/);
  assert.match((await hm.regrant('hand-run', g)).detail, /还在跑/);
  assert.match((await hm.regrant('hand-side', g)).detail, /旁路/);
  assert.match((await hm.regrant('hand-nope', g)).detail, /不存在/);
  assert.equal(store.listHands().length, 3);
  store.close();
});

test('重启接回：用户主动的手带着放行项，项目主动的手即使库里有 grants 也不认', async () => {
  const run = async (origin: Hand['origin']) => {
    const s = setup();
    s.store.insertHand(hand('hand-g', { origin, grants: [{ mode: 'write', path: '/tmp/zz-out' }], worktree: join(s.dir, 'sx', 'sx-g') }));
    await s.hm.reconcile(true);
    const resume = s.fake.calls.find((c) => c.method === 'thread/resume')!;
    const fsCfg = (resume.params.config as Record<string, unknown>)['permissions.hand.filesystem'] as Record<string, string> | undefined;
    s.store.close();
    return fsCfg?.['/tmp/zz-out'];
  };
  assert.equal(await run('user'), 'write');
  assert.equal(await run('self'), undefined);
});

test('放行续做的放行项按文件：禁读目录仍是 none，具体文件加了 read', async () => {
  const { store, fake, hm } = setup();
  store.insertHand(hand('hand-file', { state: 'finished', origin: 'user', wakeId: 'wake-user', report: '权限没开' }));
  const p = join(homedir(), '.lark-cli', 'config.json');
  const r = await hm.regrant('hand-file', [{ mode: 'unlock', path: p }]);
  assert.equal(r.ok, true, r.detail);
  const next = store.listHands().find((h) => h.id !== 'hand-file')!;
  await until(() => store.getHand(next.id)!.state === 'working');
  const cfg = fake.calls.find((c) => c.method === 'thread/start')!.params.config as Record<string, unknown>;
  const fsCfg = cfg['permissions.hand.filesystem'] as Record<string, string>;
  assert.equal(fsCfg[join(homedir(), '.lark-cli')], 'none');
  assert.equal(fsCfg[p], 'read');
  store.close();
});

const item = (id: string, over: Partial<InboxItem>): InboxItem => {
  const ts = new Date().toISOString();
  return {
    id, type: 'decide', goalId: null, reportId: null, handId: null, status: 'published', title: '放行手 hand-a', detail: null, source: 'chief', badges: ['R1', '放行'], rLevel: 'R1', capability: null,
    options: null, whyNow: 'x', nudge: 1, landing: JSON.stringify({ kind: 'hand.grant', handId: 'hand-a', grants: [{ mode: 'write', path: '/tmp/zz-out' }], credential: false }), undo: null,
    createdAt: ts, publishedAt: ts, reaction: null, reactedAt: null, undoneAt: null, adversary: null, delivered: 0, seenAt: null, seeBy: null, nudgedAt: ts, heldUntil: null, ...over,
  };
};
const approve = { verdict: 'approve' as const, reasons: [], checked: [], unverifiable: [], model: 'm', durationMs: 1, tokens: null };

test('点 Y 放行：调续做；续做失败条目留着；凭据类（R3）Y 不执行，confirm 要对手通过才执行', async () => {
  const store = new Store(join(tmp('grant-react'), 's.sqlite'));
  const calls: Array<{ id: string; grants: HandGrant[] }> = [];
  let fail = true;
  const deps = { store, bus: new SignalBus(), guard: new Guard(store), executors: {}, regrant: async (id: string, grants: HandGrant[]) => { calls.push({ id, grants }); return fail ? { ok: false, detail: '派不出' } : { ok: true, detail: '已放行' }; } } as never;
  const react = (itemId: string) => applyReactions(deps, { id: `r-${itemId}`, picks: [{ itemId, reaction: 'Y' }], note: '' } as never);
  store.insertItem(item('item-g1', {}));
  const bad = await react('item-g1');
  assert.equal(bad[0]!.ok, false);
  assert.equal(store.getItem('item-g1')!.status, 'published', '续做失败，条目还开着');
  fail = false;
  const good = await react('item-g1');
  assert.equal(good[0]!.ok, true, good[0]!.detail);
  assert.equal(store.getItem('item-g1')!.reaction, 'Y');
  assert.equal(calls.at(-1)!.id, 'hand-a');
  const before = calls.length;
  const cred = JSON.stringify({ kind: 'hand.grant', handId: 'hand-a', grants: [{ mode: 'unlock', path: '/tmp/zz-home/.lark-cli' }], credential: true });
  store.insertItem(item('item-g2', { rLevel: 'R3', badges: ['R3', '放行'], landing: cred }));
  store.insertItem(item('item-g3', { rLevel: 'R3', badges: ['R3', '放行', '对手✓'], landing: cred, adversary: approve }));
  assert.match((await react('item-g2'))[0]!.detail, /单独确认/);
  assert.match((await applyConfirm(deps, { id: 'c2', itemId: 'item-g2' } as never)).detail, /对手复核/);
  assert.equal(calls.length, before, 'R3 没过对手之前一次也没执行');
  const done = await applyConfirm(deps, { id: 'c3', itemId: 'item-g3' } as never);
  assert.equal(done.ok, true, done.detail);
  assert.equal(calls.length, before + 1);
  store.close();
});

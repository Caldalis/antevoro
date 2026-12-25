import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { ScratchManager } from '../src/daemon/scratch.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { applyReactions, applyUndo } from '../src/daemon/reactions.ts';
import { parseRecipe } from '../src/daemon/landing/index.ts';
import { dispatchHand } from '../src/daemon/tools/hands.ts';
import type { Hand } from '../src/shared/types.ts';

// scratch 手的全链路：派手 → 临时目录里做出新文件 → publish(hand_id) 附 fs.apply → Y 送进 dir、临时目录留着 → undo 删掉新增的、源文件还在，可重新交付

const EXEC = { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }) };

function setup() {
  const root = tmp('scratch-flow');
  const out = join(root, 'out');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'keep.txt'), '原有\n');
  const store = new Store(join(root, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const ws = new Workspace([root]);
  const sm = new ScratchManager(join(root, 'sx'), () => []);
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: ws, stateDir: join(root, 'state'), allowedHosts: [], snapshotRoot: join(root, 'snapshots'), log: () => {} });
  const made = (id: string, files: Record<string, string>): Hand => {
    const s = sm.create(id);
    for (const [f, c] of Object.entries(files)) writeFileSync(join(s.path, f), c);
    const hand: Hand = { id, goalId: DEFAULT_GOAL_ID, threadId: 't', state: 'finished', what: '把图缩小', why: 'y', isolation: 'scratch', network: false, worktree: s.path, branch: null, baseBranch: null, budgetTokens: null, tokensUsed: 0, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), report: '做好了', risk: null, changes: sm.analyzeChanges(s), turnId: null, wakeId: 'w', disposed: false, repo: null, dir: out, verification: null };
    store.insertHand(hand);
    return hand;
  };
  const pub = (handId: string, files?: string[]) => inbox.publish({ type: 'decide', title: `交付 ${handId}`, detail: null, whyNow: 'w', nudge: 1, goalId: null, handId, source: null, memoryIds: [], ...(files ? { files } : {}) });
  const discarded: string[] = [];
  const deps = { store, bus: new SignalBus(), guard, executors: EXEC, discardCopy: (p: string) => { discarded.push(p); sm.cleanup({ path: p }); } };
  return { root, out, store, ws, sm, made, pub, deps, discarded };
}

test('派 scratch 手：dir 可不给；给了原样交给 hands.dispatch', async () => {
  const { root, out, store, ws } = setup();
  const dispatched: Array<Record<string, unknown>> = [];
  const ctx = { store, guard: new Guard(store).values(), wakeId: 'w', now: () => new Date(), workspace: ws, terminalAttached: false, toolCallCount: 0, asleep: false, hands: { dispatch: async (i: Record<string, unknown>) => { dispatched.push(i); return { ok: true as const, handId: 'hand-sx1' }; } } } as never;
  assert.ok((await dispatchHand.handle({ what: '缩图', why: 'y', isolation: 'scratch' }, ctx)).ok);
  assert.ok((await dispatchHand.handle({ what: '缩图', why: 'y', isolation: 'scratch', dir: out }, ctx)).ok);
  assert.deepEqual(dispatched.map((d) => [d.isolation, d.dir]), [['scratch', null], ['scratch', out]]);
  assert.ok(root);
  store.close();
});

test('scratch 手交付：publish 附 fs.apply（只新增）；Y 送进 dir、临时目录留着；undo 删掉新增的、原有文件不动、源文件还在能重新交付', async () => {
  const { out, store, sm, made, pub, deps, discarded } = setup();
  const h = made('hand-sx2', { 'a.txt': 'A\n', 'b.txt': 'B\n' });
  const p = await pub(h.id);
  assert.ok(p.ok, (p as { rejected?: string }).rejected ?? '');
  const item = store.getItem(p.ok ? p.itemId : '')!;
  const recipe = parseRecipe(item.landing);
  assert.equal(recipe?.kind, 'fs.apply');
  assert.ok(recipe?.kind === 'fs.apply' && recipe.modified.length === 0 && recipe.deleted.length === 0 && recipe.created.length === 2);
  assert.equal(item.rLevel, 'R1'); assert.match(item.detail ?? '', /只新增文件/);
  const y = await applyReactions(deps, { kind: 'react', id: 'r', note: '', picks: [{ itemId: item.id, reaction: 'Y' }] });
  assert.ok(y[0]!.ok, y[0]!.detail);
  assert.equal(readFileSync(join(out, 'a.txt'), 'utf8'), 'A\n');
  assert.equal(readFileSync(join(out, 'keep.txt'), 'utf8'), '原有\n');
  assert.deepEqual(discarded, [], 'scratch 的临时目录是产物唯一的一份，落地后不删');
  assert.ok(existsSync(join(h.worktree!, 'a.txt')) && existsSync(join(h.worktree!, 'b.txt')), '落地后临时目录和产物都还在');
  assert.equal(store.getHand(h.id)!.disposed, true);
  assert.equal(store.getHand(h.id)!.worktree, h.worktree, '手上留着临时目录的路径，撤销后才能重新交付');
  const undo = await applyUndo(deps, { kind: 'undo', id: 'u', itemId: item.id, note: '不要' });
  assert.ok(undo.ok, undo.detail);
  assert.ok(!existsSync(join(out, 'a.txt')) && !existsSync(join(out, 'b.txt')), '新增的被删掉');
  assert.equal(readFileSync(join(out, 'keep.txt'), 'utf8'), '原有\n');
  assert.ok(existsSync(join(h.worktree!, 'a.txt')) && existsSync(join(h.worktree!, 'b.txt')), '撤销之后源文件还在');
  const again = await pub(h.id);
  assert.ok(again.ok, (again as { rejected?: string }).rejected ?? '撤销之后能照原来的临时目录重新交付');
  assert.ok(sm);
  store.close();
});

test('scratch 手交付：dir 里已有同名文件就不落地，原文件不动，条目还开着', async () => {
  const { out, store, made, pub, deps } = setup();
  const h = made('hand-sx3', { 'keep.txt': '手写的\n', 'new.txt': 'N\n' });
  const p = await pub(h.id);
  assert.ok(p.ok, (p as { rejected?: string }).rejected ?? '');
  const itemId = p.ok ? p.itemId : '';
  const y = await applyReactions(deps, { kind: 'react', id: 'r', note: '', picks: [{ itemId, reaction: 'Y' }] });
  assert.ok(!y[0]!.ok);
  assert.match(y[0]!.detail, /已经有了/);
  assert.equal(readFileSync(join(out, 'keep.txt'), 'utf8'), '原有\n');
  assert.ok(!existsSync(join(out, 'new.txt')), '这一批整个没落地');
  assert.notEqual(store.getItem(itemId)!.status, 'reacted');
  store.close();
});

test('scratch 手交付：files 只交付挑出的文件，没挑的留在临时目录并写进条目；挑了不存在的文件被拒', async () => {
  const { out, store, made, pub, deps } = setup();
  const h = made('hand-sx4', { 'small.png': 'S', 'gradient.png': 'G' });
  const bad = await pub(h.id, ['nope.png']);
  assert.ok(!bad.ok);
  assert.match((bad as { rejected: string }).rejected, /不在临时目录的新增文件里/);
  const p = await pub(h.id, ['small.png']);
  assert.ok(p.ok, (p as { rejected?: string }).rejected ?? '');
  const item = store.getItem(p.ok ? p.itemId : '')!;
  const recipe = parseRecipe(item.landing);
  assert.ok(recipe?.kind === 'fs.apply' && recipe.created.length === 1 && recipe.created[0] === 'small.png');
  assert.match(item.detail ?? '', /不交付、留在临时目录：gradient\.png/);
  const y = await applyReactions(deps, { kind: 'react', id: 'r', note: '', picks: [{ itemId: item.id, reaction: 'Y' }] });
  assert.ok(y[0]!.ok, y[0]!.detail);
  assert.ok(existsSync(join(out, 'small.png')));
  assert.ok(!existsSync(join(out, 'gradient.png')), '没挑的不搬');
  assert.ok(existsSync(join(h.worktree!, 'gradient.png')), '没挑的还在临时目录');
  store.close();
});

test('scratch 手交付：不给 files 仍搬全部新增文件，条目里没有不交付的说明', async () => {
  const { store, made, pub } = setup();
  const h = made('hand-sx5', { 'a.txt': 'A', 'b.txt': 'B' });
  const p = await pub(h.id);
  assert.ok(p.ok, (p as { rejected?: string }).rejected ?? '');
  const item = store.getItem(p.ok ? p.itemId : '')!;
  const recipe = parseRecipe(item.landing);
  assert.ok(recipe?.kind === 'fs.apply' && recipe.created.length === 2);
  assert.doesNotMatch(item.detail ?? '', /不交付/);
  store.close();
});

test('scratch 手分两批交付：后一批落地不影响前一批的核对，用户改过的那批不撤、文件留着，没改过的照样能撤', async () => {
  const { out, store, made, pub, deps } = setup();
  const h = made('hand-sx6', { 'a.txt': 'A\n', 'b.txt': 'B\n' });
  const land = async (file: string): Promise<string> => {
    const p = await pub(h.id, [file]);
    assert.ok(p.ok, (p as { rejected?: string }).rejected ?? '');
    const itemId = p.ok ? p.itemId : '';
    const y = await applyReactions(deps, { kind: 'react', id: `r-${file}`, note: '', picks: [{ itemId, reaction: 'Y' }] });
    assert.ok(y[0]!.ok, y[0]!.detail);
    return itemId;
  };
  const undo = (itemId: string) => applyUndo(deps, { kind: 'undo', id: `u-${itemId}`, itemId, note: '' });
  const first = await land('a.txt');
  const second = await land('b.txt');
  writeFileSync(join(out, 'a.txt'), 'A\n用户加的一段\n');
  const no = await undo(first);
  assert.ok(!no.ok && /又改过 a\.txt/.test(no.detail), no.detail);
  assert.equal(readFileSync(join(out, 'a.txt'), 'utf8'), 'A\n用户加的一段\n');
  const yes = await undo(second);
  assert.ok(yes.ok, yes.detail);
  assert.deepEqual([existsSync(join(out, 'a.txt')), existsSync(join(out, 'b.txt'))], [true, false]);
  writeFileSync(join(out, 'a.txt'), 'A\n');
  const later = await undo(first);
  assert.ok(later.ok && !existsSync(join(out, 'a.txt')), later.detail);
  store.close();
});

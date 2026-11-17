import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { CopyManager, manifestOf, listFiles } from '../src/daemon/copydir.ts';
import { landFsApply, undoFs, validateLarkSend, landLarkSend, undoLark, parseRecipe, parseUndo, describeRecipe, defaultRLevel, recipeCapability, type LarkRunner, type FsApplyRecipe } from '../src/daemon/landing/index.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { applyReactions, applyUndo, applyGoalPatch } from '../src/daemon/reactions.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { dispatchHand } from '../src/daemon/tools/hands.ts';
import type { Hand } from '../src/shared/types.ts';

const EXEC = { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }) };

function notesDir() {
  const root = tmp('copy');
  const dir = join(root, 'notes');
  mkdirSync(join(dir, 'daily'), { recursive: true });
  mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# 笔记\n');
  writeFileSync(join(dir, 'daily', '2026-10-30.md'), '今天\n');
  writeFileSync(join(dir, 'old.md'), '旧\n');
  writeFileSync(join(dir, 'node_modules', 'x', 'junk.js'), 'x');
  return { root, dir };
}

test('普通目录的副本：建副本按清单、忽略 node_modules；改动按哈希比出来；清理掉副本与清单', () => {
  const { root, dir } = notesDir();
  const cm = new CopyManager(join(root, 'copies'), () => []);
  assert.deepEqual(listFiles(dir), ['README.md', 'daily/2026-10-30.md', 'old.md']);
  const cp = cm.create(dir, 'hand-abc');
  assert.ok(existsSync(join(cp.path, 'README.md')) && !existsSync(join(cp.path, 'node_modules')));
  assert.deepEqual(Object.keys(cm.manifest(cp)!.files).sort(), ['README.md', 'daily/2026-10-30.md', 'old.md']);
  writeFileSync(join(cp.path, 'README.md'), '# 笔记\n改了\n');
  writeFileSync(join(cp.path, 'daily', '2026-10-31.md'), '明天\n');
  rmSync(join(cp.path, 'old.md'));
  assert.deepEqual(cm.analyzeChanges(cp), { modified: ['README.md'], created: ['daily/2026-10-31.md'], deleted: ['old.md'], commits: [] });
  assert.equal(cm.handPermissions(false).base, ':workspace');
  cm.cleanup(cp);
  assert.ok(!existsSync(cp.path) && cm.manifest(cp) === null);
});

test('fs.apply：搬回原目录、落地前快照、后置条件哈希一致；用户动过的文件不覆盖；撤销还原快照、删掉新增的；落地后用户又改过就拒绝自动还原', () => {
  const { root, dir } = notesDir();
  const cm = new CopyManager(join(root, 'copies'), () => []);
  const cp = cm.create(dir, 'hand-fs');
  writeFileSync(join(cp.path, 'README.md'), '# 笔记\n改了\n');
  writeFileSync(join(cp.path, 'daily', '2026-10-31.md'), '明天\n');
  rmSync(join(cp.path, 'old.md'));
  const base = manifestOf(dir);
  const recipe: FsApplyRecipe = { kind: 'fs.apply', from: cp.path, to: dir, modified: ['README.md'], created: ['daily/2026-10-31.md'], deleted: ['old.md'], base: { 'README.md': base['README.md']!, 'old.md': base['old.md']! }, snapshotDir: join(root, 'snap', 'hand-fs') };
  assert.equal(parseRecipe(JSON.stringify(recipe))?.kind, 'fs.apply');
  assert.equal(defaultRLevel(recipe), 'R1'); assert.equal(recipeCapability(recipe), 'files_code');
  assert.match(describeRecipe(recipe), /改 1、新增 1、删 1/);
  // 用户动过就不覆盖
  writeFileSync(join(dir, 'README.md'), '# 笔记\n用户改的\n');
  const blocked = landFsApply(recipe);
  assert.ok(!blocked.ok && /README\.md 改了或没了/.test(blocked.why));
  writeFileSync(join(dir, 'README.md'), '# 笔记\n');
  const r = landFsApply(recipe);
  assert.ok(r.ok, r.ok ? '' : r.why);
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), '# 笔记\n改了\n');
  assert.ok(existsSync(join(dir, 'daily', '2026-10-31.md')) && !existsSync(join(dir, 'old.md')));
  assert.equal(readFileSync(join(recipe.snapshotDir, 'old.md'), 'utf8'), '旧\n', '删掉的文件有快照');
  assert.equal(r.ok && r.undo?.kind, 'fs.restore');
  const u = parseUndo(JSON.stringify(r.ok ? r.undo : null))!;
  assert.equal(u.kind, 'fs.restore');
  // 落地后用户又改了一个文件：不敢自动还原
  writeFileSync(join(dir, 'README.md'), '# 笔记\n改了\n用户又加了一行\n');
  const refused = undoFs(u as never);
  assert.ok(!refused.ok && /又改过 README\.md/.test(refused.why));
  writeFileSync(join(dir, 'README.md'), '# 笔记\n改了\n');
  const ok = undoFs(u as never);
  assert.ok(ok.ok, ok.ok ? '' : ok.why);
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), '# 笔记\n');
  assert.ok(existsSync(join(dir, 'old.md')) && !existsSync(join(dir, 'daily', '2026-10-31.md')));
});

test('copy 手的全链路：dispatch 要 dir 且不在仓库里；publish(hand_id) 附 fs.apply；Y 落地、副本清掉、手处置；undo 还原；N 删副本', async () => {
  const { root, dir } = notesDir();
  const store = new Store(join(root, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const bus = new SignalBus();
  const ws = new Workspace([root]);
  const dispatched: Array<Record<string, unknown>> = [];
  const ctx = { store, guard: guard.values(), wakeId: 'w', now: () => new Date(), workspace: ws, terminalAttached: false, toolCallCount: 0, asleep: false, hands: { dispatch: async (i: Record<string, unknown>) => { dispatched.push(i); return { ok: true as const, handId: 'hand-cp1' }; } } } as never;
  const noDir = await dispatchHand.handle({ what: '把 old.md 并进 README', why: 'y', isolation: 'copy' }, ctx);
  assert.ok(!noDir.ok && /要给 dir/.test((noDir as { rejected: string }).rejected));
  const ok = await dispatchHand.handle({ what: '把 old.md 并进 README', why: 'y', isolation: 'copy', dir }, ctx);
  assert.ok(ok.ok); assert.equal(dispatched[0]!.dir, dir);
  // 模拟手跑完：副本里改了文件，店里记下改动
  const cm = new CopyManager(join(root, 'copies'), () => []);
  const cp = cm.create(dir, 'hand-cp1');
  writeFileSync(join(cp.path, 'README.md'), '# 笔记\n旧\n');
  rmSync(join(cp.path, 'old.md'));
  const hand: Hand = { id: 'hand-cp1', goalId: DEFAULT_GOAL_ID, threadId: 't', state: 'finished', what: '把 old.md 并进 README', why: 'y', isolation: 'copy', network: false, worktree: cp.path, branch: null, baseBranch: null, budgetTokens: null, tokensUsed: 0, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), report: '并好了', risk: null, changes: cm.analyzeChanges(cp), turnId: null, wakeId: 'w', disposed: false, repo: null, dir, verification: null };
  store.insertHand(hand);
  let discarded: string[] = [];
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: ws, stateDir: join(root, 'state'), allowedHosts: [], snapshotRoot: join(root, 'snapshots'), log: () => {} });
  const pub = await inbox.publish({ type: 'decide', title: 'old.md 并进 README', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: 'hand-cp1', source: null, memoryIds: [] });
  assert.ok(pub.ok, (pub as { rejected?: string }).rejected ?? '');
  const item = store.getItem(pub.ok ? pub.itemId : '')!;
  assert.equal(item.rLevel, 'R1'); assert.equal(item.capability, 'files_code'); assert.match(item.detail ?? '', /不是 git 仓库/);
  assert.equal(parseRecipe(item.landing)?.kind, 'fs.apply');
  const deps = { store, bus, guard, executors: EXEC, discardCopy: (p: string) => { discarded.push(p); cm.cleanup({ path: p }); } };
  const y = await applyReactions(deps, { kind: 'react', id: 'r', note: '', picks: [{ itemId: item.id, reaction: 'Y' }] });
  assert.ok(y[0]!.ok, y[0]!.detail);
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), '# 笔记\n旧\n'); assert.ok(!existsSync(join(dir, 'old.md')));
  assert.deepEqual(discarded, [cp.path]); assert.ok(!existsSync(cp.path), '落地后副本清掉');
  assert.equal(store.getHand('hand-cp1')!.disposed, true);
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.record.Y, 1);
  const undo = await applyUndo(deps, { kind: 'undo', id: 'u', itemId: item.id, note: '不要' });
  assert.ok(undo.ok, undo.detail);
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), '# 笔记\n'); assert.ok(existsSync(join(dir, 'old.md')));
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.authority.files_code, 'L1', '撤销降一级');
  // 第二只手，N 掉：副本删除
  applyGoalPatch(deps, { kind: 'goal_patch', id: 'p', goalId: DEFAULT_GOAL_ID, authority: { files_code: 'L2' }, state: null, note: '' });
  const cp2 = cm.create(dir, 'hand-cp2');
  writeFileSync(join(cp2.path, 'README.md'), '# 笔记\n第二次\n');
  store.insertHand({ ...hand, id: 'hand-cp2', worktree: cp2.path, changes: cm.analyzeChanges(cp2), disposed: false });
  const pub2 = await inbox.publish({ type: 'decide', title: '第二次', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: 'hand-cp2', source: null, memoryIds: [] });
  assert.ok(pub2.ok, (pub2 as { rejected?: string }).rejected ?? '');
  const n = await applyReactions(deps, { kind: 'react', id: 'r2', note: '', picks: [{ itemId: pub2.ok ? pub2.itemId : '', reaction: 'N' }] });
  assert.match(n[0]!.detail, /副本已删除/); assert.ok(!existsSync(cp2.path));
  store.close();
});

// 假的 lark-cli：会话列表两条群、一个人；发送返回 message_id；撤回记下
function fakeLark(): { run: LarkRunner; sent: string[][]; recalled: string[] } {
  const sent: string[][] = [], recalled: string[] = [];
  const run: LarkRunner = async (args) => {
    const cmd = args.slice(0, 2).join(' ');
    if (cmd === 'im +chat-list') return { ok: true, data: { chats: [{ chat_id: 'oc_team', name: '团队' }, { chat_id: 'oc_nobot', name: '没机器人' }, { chat_id: 'oc_dup', name: '同名' }, { chat_id: 'oc_dup2', name: '同名' }] }, error: null };
    if (cmd === 'im chats') return args.includes('oc_nobot') ? { ok: false, data: null, error: 'bot not in chat' } : { ok: true, data: { chat_id: args[args.indexOf('--chat-id') + 1] }, error: null };
    if (cmd === 'contact +get-user') return !args.includes('--user-id') ? { ok: true, data: { user: { name: '我', open_id: 'ou_self' } }, error: null } : args.includes('ou_me') ? { ok: true, data: { user: { name: '我' } }, error: null } : { ok: false, data: null, error: 'not found' };
    if (cmd === 'im +messages-send') { sent.push(args); return { ok: true, data: { message_id: `om_${sent.length}`, chat_id: 'oc_team' }, error: null }; }
    if (cmd === 'im messages') { recalled.push(args[args.indexOf('--message-id') + 1]!); return { ok: true, data: {}, error: null }; }
    return { ok: false, data: null, error: `unexpected ${cmd}` };
  };
  return { run, sent, recalled };
}

test('lark.send：收件人要在会话列表里（群名唯一）或按 open_id 查到；发送拿 message_id；撤回只在 24 小时内；全链路 R2 要 messaging L3、Y 发出、undo 撤回', async () => {
  const lark = fakeLark();
  assert.match((await validateLarkSend(lark.run, { chat: '没有的群', text: 'x' }) as { why: string }).why, /没有叫/);
  assert.match((await validateLarkSend(lark.run, { chat: '同名', text: 'x' }) as { why: string }).why, /有 2 个/);
  assert.match((await validateLarkSend(lark.run, { chat_id: 'oc_nope', text: 'x' }) as { why: string }).why, /不在你的会话列表/);
  assert.match((await validateLarkSend(lark.run, { chat: '没机器人', text: 'x' }) as { why: string }).why, /机器人不在群/);
  assert.match((await validateLarkSend(lark.run, { user_id: 'ou_nobody', text: 'x' }) as { why: string }).why, /查不到/);
  assert.match((await validateLarkSend(lark.run, { chat: '团队', user_id: 'ou_me', text: 'x' }) as { why: string }).why, /三者给一个/);
  const v = await validateLarkSend(lark.run, { chat: '团队', text: '今天的进展：lastHitAt 已上线' });
  assert.ok(v.ok); assert.deepEqual(v.ok && v.recipe, { kind: 'lark.send', to: 'oc_team', toName: '团队', toKind: 'chat', text: '今天的进展：lastHitAt 已上线' });
  const vu = await validateLarkSend(lark.run, { user_id: 'ou_me', text: 'hi' });
  assert.ok(vu.ok && vu.recipe.toKind === 'user' && vu.recipe.toName === '我');
  const me = await validateLarkSend(lark.run, { user_id: 'me', text: 'hi' });
  assert.ok(me.ok && me.recipe.to === 'ou_self' && /你自己/.test(me.recipe.toName), 'me 解析成自己的 open_id');
  assert.equal(defaultRLevel(v.ok ? v.recipe : (null as never)), 'R2'); assert.equal(recipeCapability(v.ok ? v.recipe : (null as never)), 'messaging');
  const sent = await landLarkSend(v.ok ? v.recipe : (null as never), lark.run, 'antevoro-item-1');
  assert.ok(sent.ok && sent.undo?.kind === 'lark.recall');
  assert.ok(lark.sent[0]!.includes('--as') && lark.sent[0]![lark.sent[0]!.indexOf('--as') + 1] === 'bot', '以机器人身份发');
  assert.ok(lark.sent[0]!.includes('antevoro-item-1'), '幂等键');
  const u = parseUndo(JSON.stringify(sent.ok ? sent.undo : null))!;
  assert.equal(u.kind, 'lark.recall');
  const late = await undoLark({ ...(u as { kind: 'lark.recall'; messageId: string; to: string; toName: string; sentAt: string }), sentAt: new Date(Date.now() - 25 * 3_600_000).toISOString() }, lark.run);
  assert.ok(!late.ok && /超过 24 小时/.test(late.why));
  const recalled = await undoLark(u as never, lark.run);
  assert.ok(recalled.ok); assert.deepEqual(lark.recalled, ['om_1']);

  // 全链路
  const root = tmp('lark');
  const store = new Store(join(root, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const bus = new SignalBus();
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([root]), stateDir: join(root, 'state'), allowedHosts: [], lark: lark.run, log: () => {} });
  const base = { type: 'decide' as const, title: '给团队发进展', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: null, source: null, memoryIds: [], action: { kind: 'lark.send' as const, chat: '团队', text: '进展：lastHitAt 已上线' } };
  const denied = await inbox.publish(base);
  assert.ok(denied.ok, '准备不问：messaging 默认 L1 也能端出条目');
  const lowY = await applyReactions({ store, bus, guard, executors: { ...EXEC, lark: lark.run } }, { kind: 'react', id: 'rl', note: '', picks: [{ itemId: (denied as { itemId: string }).itemId, reaction: 'Y' }] });
  assert.ok(!lowY[0]!.ok && /至少 L3/.test(lowY[0]!.detail), 'Y 落地时才查：messaging 默认 L1，落地失败、条目还开着');
  store.updateItem((denied as { itemId: string }).itemId, { status: 'dropped' });
  const deps = { store, bus, guard, executors: { ...EXEC, lark: lark.run } };
  applyGoalPatch(deps, { kind: 'goal_patch', id: 'p', goalId: DEFAULT_GOAL_ID, authority: { messaging: 'L3' }, state: null, note: '' });
  const pub = await inbox.publish(base);
  assert.ok(pub.ok, (pub as { rejected?: string }).rejected ?? '');
  const item = store.getItem(pub.ok ? pub.itemId : '')!;
  assert.equal(item.rLevel, 'R2'); assert.equal(item.capability, 'messaging'); assert.ok(item.badges.includes('飞书'));
  const y = await applyReactions(deps, { kind: 'react', id: 'r', note: '', picks: [{ itemId: item.id, reaction: 'Y' }] });
  assert.ok(y[0]!.ok, y[0]!.detail); assert.match(y[0]!.detail, /已发给 团队/);
  assert.equal(lark.sent.length, 2); assert.ok(lark.sent[1]!.includes(`antevoro-${item.id}`), '幂等键是条目 id');
  const undo = await applyUndo(deps, { kind: 'undo', id: 'u', itemId: item.id, note: '发早了' });
  assert.ok(undo.ok, undo.detail); assert.deepEqual(lark.recalled, ['om_1', 'om_2']);
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.authority.messaging, 'L2', '撤回算一次撤销，降一级');
  store.close();
});

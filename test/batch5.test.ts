import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { Events, EVENT_KINDS, type AntevoroEvent } from '../src/daemon/events.ts';
import { SocketServer, socketPath } from '../src/daemon/socket.ts';
import { subscribe, status as socketStatus, type PushedEvent } from '../src/cli/client.ts';
import { parseRequest, parseSignal } from '../src/daemon/sources/spool.ts';
import { Takeover, BADGE_WAITING, BADGE_RUNNING, BADGE_INTERRUPTED, QUEUE_KEY } from '../src/daemon/takeover.ts';
import { applyConfirm, applyReactions, landConfirmed, type ReactionDeps } from '../src/daemon/reactions.ts';
import { GuiAgent } from '../src/daemon/desktop.ts';
import { parseDisplayHeld } from '../src/daemon/power.ts';
import { buildSnapshot } from '../src/daemon/snapshot.ts';
import { Perception } from '../src/daemon/perception.ts';
import type { InboxItem, Attention } from '../src/shared/types.ts';
import type { AgentRecipe, LandResult } from '../src/daemon/landing/index.ts';

// 2026-11-06：闲时接管（agent 配方只在用户离开时执行，回来即停）与 socket 的推送口

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const EXEC = { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }) };
const RECIPE: AgentRecipe = { kind: 'agent', app: 'com.example.fake', appName: '假应用', task: '在输入框里打 36', expect: '36', expectRole: null, maxSteps: 40, timeoutSec: 300 };

function fresh(name: string) {
  const dir = tmp(name);
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  return { dir, store, guard, bus: new SignalBus() };
}

function agentItem(store: Store, id: string, extra: Partial<InboxItem> = {}): InboxItem {
  const now = new Date().toISOString();
  const item: InboxItem = {
    id, type: 'decide', goalId: DEFAULT_GOAL_ID, reportId: null, handId: null, status: 'published', title: `在假应用里打 36（${id}）`, detail: '细节', source: 'chief', badges: ['R3', '桌面', '对手✓'], rLevel: 'R3', capability: 'desktop_gui',
    options: null, whyNow: 'w', nudge: 1, landing: JSON.stringify(RECIPE), undo: null, createdAt: now, publishedAt: now, reaction: null, reactedAt: null, undoneAt: null,
    adversary: { verdict: 'approve', reasons: ['只碰一个输入框'], checked: [], unverifiable: [], model: 'm', durationMs: 1, tokens: null }, ...extra,
  };
  store.insertItem(item);
  return item;
}

test('socket 推送：subscribe 拿快照并按类收事件；同一条连接还能发请求；unsubscribe、断开都停；不认识的类拒绝；status 是结构化快照', async () => {
  const home = tmp('push');
  const events = new Events();
  const snap = { attention: { state: 'gap' }, inbox: { badge: '', items: [] } };
  const srv = new SocketServer({ home, log: () => {}, parseRequest, parseSignal, onRequest: async (r) => ({ ok: true, echo: r.kind }), onSignal: () => ({ ok: true, id: 's' }), events, status: () => snap });
  srv.start();
  await sleep(150);
  const got: PushedEvent[] = []; const all: PushedEvent[] = [];
  const sub = await subscribe(home, ['inbox', 'gui'], (e) => got.push(e));
  assert.ok(sub);
  assert.deepEqual([...sub.kinds].sort(), ['gui', 'inbox']);
  assert.deepEqual(sub.snapshot, snap, '一连上就有快照，壳不用自己读库');
  const subAll = await subscribe(home, [], (e) => all.push(e));
  assert.deepEqual(subAll!.kinds, [...EVENT_KINDS], '不给类就全收');
  assert.equal(srv.subscriberCount, 2);
  events.emit('inbox', { badge: 'antevoro 收件箱：1 要你决定', items: [{ id: 'i' }] });
  events.emit('wake', { phase: 'started', wakeId: 'w' });
  events.emit('gui', { phase: 'step', step: 1 });
  await sleep(120);
  assert.deepEqual(got.map((e) => e.kind), ['inbox', 'gui'], '只收订的两类');
  assert.deepEqual(all.map((e) => e.kind), ['inbox', 'wake', 'gui']);
  assert.ok(got[0]!.ts && got[0]!.data.badge === 'antevoro 收件箱：1 要你决定');
  assert.equal(await subscribe(home, ['nope'], () => {}), null, '不认识的类');
  assert.deepEqual(await socketStatus(home), snap);
  sub.close();
  await sleep(120);
  assert.equal(srv.subscriberCount, 1, '断开的连接不留着');
  events.emit('inbox', { badge: '', items: [] });
  await sleep(80);
  assert.equal(got.length, 2);
  assert.equal(all.length, 4);

  // 桌面壳的用法：一条连接，订阅之后照常发请求，回执与推送都在这条线上
  const lines: Array<Record<string, unknown>> = [];
  const sock = connect(socketPath(home));
  await new Promise<void>((res) => sock.once('connect', () => res()));
  createInterface({ input: sock }).on('line', (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
  const send = (o: unknown) => sock.write(JSON.stringify(o) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'subscribe', params: { kinds: ['halt'] } });
  send({ jsonrpc: '2.0', id: 2, method: 'request', params: { kind: 'resume' } });
  await sleep(120);
  events.emit('halt', { halted: true, why: '测试' });
  await sleep(80);
  send({ jsonrpc: '2.0', id: 3, method: 'unsubscribe' });
  await sleep(80);
  events.emit('halt', { halted: false });
  await sleep(80);
  assert.deepEqual((lines.find((l) => l.id === 1)!.result as { kinds: string[] }).kinds, ['halt']);
  assert.equal((lines.find((l) => l.id === 2)!.result as { echo: string }).echo, 'resume');
  const pushed = lines.filter((l) => l.method === 'event');
  assert.equal(pushed.length, 1, 'unsubscribe 之后不再推');
  assert.deepEqual((pushed[0]!.params as AntevoroEvent).data, { halted: true, why: '测试' });
  send({ jsonrpc: '2.0', id: 4, method: 'nope' });
  await sleep(80);
  assert.match(String((lines.find((l) => l.id === 4)!.error as { message: string }).message), /ping、status、subscribe、unsubscribe、signal、request/);
  sock.destroy();
  subAll!.close();
  srv.stop();
  await sleep(80);
  assert.equal(await subscribe(home, [], () => {}), null, 'daemon 不在跑就没有推送');
});

test('状态快照：注意、心智、手、收件箱、预算、接管队列，能直接序列化', () => {
  const { store, guard } = fresh('snap');
  agentItem(store, 'item-s');
  const s = buildSnapshot({
    store, guard, now: new Date(), attention: { state: 'away', idleMinutes: 12 }, halt: { at: '2026-11-06T04:00:00Z', why: '测试', by: 'user' }, chief: { threadId: 'thr', awake: false },
    perception: null, plugins: [], badge: 'antevoro 收件箱：1 要你决定', takeover: { queued: ['item-s'], running: null }, darkWake: false,
  });
  const round = JSON.parse(JSON.stringify(s)) as Record<string, any>;
  assert.equal(round.attention.state, 'away');
  assert.equal(round.halted.why, '测试');
  assert.equal(round.inbox.items[0].id, 'item-s');
  assert.deepEqual(round.inbox.items[0].badges, ['R3', '桌面', '对手✓']);
  assert.deepEqual(round.takeover, { queued: ['item-s'], running: null });
  assert.ok(typeof round.budget.dailyTokens === 'number' && Array.isArray(round.hands));
  store.close();
});

function takeoverRig(name: string) {
  const { store, guard, bus } = fresh(name);
  const events = new Events(); const seen: AntevoroEvent[] = []; events.on((e) => seen.push(e));
  const st = { attention: 'focused' as Attention, blocked: null as string | null, halted: false, asleep: false, busy: false };
  const ran: Array<{ id: string; watch: boolean }> = []; const stops: string[] = [];
  let exec: (item: InboxItem, watch: boolean) => Promise<{ ok: boolean; detail: string }> = async (item) => { store.updateItem(item.id, { status: 'reacted', reaction: 'Y' }); return { ok: true, detail: '假应用里做完了' }; };
  const takeover = new Takeover({
    store, bus, log: () => {}, events, attention: () => st.attention, asleep: () => st.asleep, halted: () => st.halted, blocked: () => st.blocked,
    gui: { get busy() { return st.busy; }, stopAll: async (why?: string) => { stops.push(why ?? ''); } },
    execute: (item, watch) => { ran.push({ id: item.id, watch }); return exec(item, watch); },
  });
  const deps: ReactionDeps = { store, bus, guard, executors: EXEC, takeover, attention: () => st.attention, halted: () => st.halted };
  return { store, guard, bus, events, seen, st, ran, stops, takeover, deps, setExec: (f: typeof exec) => { exec = f; } };
}
const T0 = new Date('2026-11-06T04:00:00Z').getTime();
const at = (min: number) => new Date(T0 + min * 60_000);

test('闲时接管：在电脑前 confirm 只排队；离开满 3 分钟、没东西拦着才动手并盯人；做完留一条状态并叫醒心智', async () => {
  const r = takeoverRig('tk1');
  agentItem(r.store, 'item-a');
  const c = await applyConfirm(r.deps, { kind: 'confirm', id: 'c1', itemId: 'item-a' });
  assert.ok(c.ok);
  assert.match(c.detail, /已确认，现在不动手：你在电脑前。等你离开.*满 3 分钟 再执行.*confirm <n> now/);
  assert.deepEqual(r.ran, [], '用户在场：不碰他的桌面');
  const queued = r.store.getItem('item-a')!;
  assert.equal(queued.status, 'published');
  assert.ok(queued.badges.includes(BADGE_WAITING));
  assert.equal((JSON.parse(r.store.getChief(QUEUE_KEY)!) as unknown[]).length, 1, '队列在库里，重启不丢');
  assert.equal(r.bus.drain().filter((s) => s.type === 'user.reacted').length, 0, '排队不叫醒心智：还没有结果');
  r.takeover.tick(at(0));
  r.st.attention = 'away';
  r.takeover.tick(at(1));
  r.takeover.tick(at(3));
  assert.deepEqual(r.ran, [], '离开不满 3 分钟');
  r.st.blocked = '屏幕锁着';
  r.takeover.tick(at(5));
  assert.deepEqual(r.ran, [], '离开够久但屏幕锁着：不动手');
  r.st.blocked = null; r.st.halted = true;
  r.takeover.tick(at(6));
  assert.deepEqual(r.ran, [], '紧急停止中不动手');
  r.st.halted = false; r.st.busy = true;
  r.takeover.tick(at(6.2));
  assert.deepEqual(r.ran, [], '另一个 GUI 任务在跑');
  r.st.busy = false;
  r.takeover.tick(at(6.5));
  await sleep(20);
  assert.deepEqual(r.ran, [{ id: 'item-a', watch: true }], '盯着人跑');
  assert.deepEqual(r.takeover.queue(), []);
  const done = r.store.getItem('item-a')!;
  assert.ok(!done.badges.includes(BADGE_RUNNING) && !done.badges.includes(BADGE_WAITING));
  const note = r.store.listItems({ status: ['published'] }).find((i) => i.type === 'status');
  assert.match(note!.title, /^你离开时做完了：/);
  assert.deepEqual(note!.badges, ['桌面', '闲时']);
  const sig = r.bus.drain().find((s) => s.type === 'user.reacted');
  assert.match(sig!.summary, /confirm「.*」（用户离开后执行）：假应用里做完了/);
  assert.deepEqual(r.seen.filter((e) => e.kind === 'gui').map((e) => e.data.phase), ['queued', 'starting', 'finished']);
  r.store.close();
});

test('闲时接管：执行中用户回来就叫停；N、L 出队；紧急停止清队列；离开又回来要重新数 3 分钟', async () => {
  const r = takeoverRig('tk2');
  agentItem(r.store, 'item-b'); agentItem(r.store, 'item-c'); agentItem(r.store, 'item-d');
  for (const id of ['item-b', 'item-c', 'item-d']) await applyConfirm(r.deps, { kind: 'confirm', id: `c-${id}`, itemId: id });
  assert.deepEqual(r.takeover.queue().map((e) => e.itemId), ['item-b', 'item-c', 'item-d']);
  // N 掉一条、L 掉一条
  const n = await applyReactions(r.deps, { kind: 'react', id: 'r1', note: '', picks: [{ itemId: 'item-c', reaction: 'N' }, { itemId: 'item-d', reaction: 'L' }] });
  assert.ok(n.every((o) => o.ok));
  assert.deepEqual(r.takeover.queue().map((e) => e.itemId), ['item-b']);
  assert.ok(!r.store.getItem('item-d')!.badges.includes(BADGE_WAITING));
  // 离开 2 分钟又回来：重新数
  r.st.attention = 'away'; r.takeover.tick(at(0)); r.takeover.tick(at(2));
  r.st.attention = 'gap'; r.takeover.tick(at(2.5));
  r.st.attention = 'away'; r.takeover.tick(at(3)); r.takeover.tick(at(5));
  assert.deepEqual(r.ran, [], '第二段离开才 2 分钟');
  let release: (v: { ok: boolean; detail: string }) => void = () => {};
  r.setExec(() => new Promise((res) => { release = res; }));
  r.takeover.tick(at(6.1));
  await sleep(10);
  assert.deepEqual(r.ran, [{ id: 'item-b', watch: true }]);
  assert.ok(r.store.getItem('item-b')!.badges.includes(BADGE_RUNNING));
  assert.equal(r.takeover.current?.itemId, 'item-b');
  r.takeover.tick(at(6.6));
  assert.deepEqual(r.stops, [], '还离开着：不停');
  r.st.attention = 'focused';
  r.takeover.tick(at(7));
  assert.equal(r.stops.length, 1);
  assert.match(r.stops[0]!, /用户回来了（注意状态 focused）/);
  release({ ok: false, detail: '被打断：用户回来了：键鼠动了，停在第 2 步' });
  await sleep(10);
  assert.equal(r.takeover.current, null);
  assert.ok(!r.store.getItem('item-b')!.badges.includes(BADGE_RUNNING));
  assert.equal(r.store.listItems({ status: ['published'] }).filter((i) => i.type === 'status').length, 0, '没做成不另发状态：那条 decide 自己带着原因');
  // 紧急停止：排着的清掉
  agentItem(r.store, 'item-e');
  await applyConfirm(r.deps, { kind: 'confirm', id: 'c-e', itemId: 'item-e' });
  assert.deepEqual(r.takeover.clear('用户紧急停止'), ['item-e']);
  assert.deepEqual(r.takeover.queue(), []);
  const e = r.store.getItem('item-e')!;
  assert.ok(!e.badges.includes(BADGE_WAITING));
  assert.match(e.detail ?? '', /用户紧急停止：取消了排队，要做再 confirm 一次/);
  r.st.halted = true;
  const denied = await applyConfirm(r.deps, { kind: 'confirm', id: 'c-e2', itemId: 'item-e' });
  assert.ok(!denied.ok && /紧急停止/.test(denied.detail));
  r.store.close();
});

test('闲时接管：confirm … now 现在就跑、不盯人；用户不在时 confirm 直接跑并盯人，被拦着（锁屏）就排队并写明原因；确认压后的条目会拉回来', async () => {
  const r = takeoverRig('tk3');
  agentItem(r.store, 'item-n');
  const now = await applyConfirm(r.deps, { kind: 'confirm', id: 'n1', itemId: 'item-n', now: true });
  assert.ok(now.ok, now.detail);
  assert.deepEqual(r.ran, [{ id: 'item-n', watch: false }], '用户说现在就跑：他在旁边看着，不盯人');
  assert.equal(r.store.listItems({ status: ['published'] }).filter((i) => i.type === 'status').length, 0, '当面跑的不另发状态');
  assert.match(r.bus.drain().find((s) => s.type === 'user.reacted')!.summary, /confirm「.*」：假应用里做完了/);
  r.st.attention = 'away';
  agentItem(r.store, 'item-o');
  const away = await applyConfirm(r.deps, { kind: 'confirm', id: 'o1', itemId: 'item-o' });
  assert.ok(away.ok);
  assert.deepEqual(r.ran.at(-1), { id: 'item-o', watch: true }, '人不在（比如从手机上 confirm）：直接跑，盯着人');
  r.st.blocked = '屏幕锁着';
  agentItem(r.store, 'item-p', { status: 'held' });
  const held = await applyConfirm(r.deps, { kind: 'confirm', id: 'p1', itemId: 'item-p' });
  assert.ok(held.ok);
  assert.match(held.detail, /现在不动手：屏幕锁着/);
  assert.equal(r.ran.length, 2);
  assert.equal(r.store.getItem('item-p')!.status, 'published', '压后的条目确认了就回到收件箱');
  assert.match(r.store.getItem('item-p')!.detail ?? '', /已确认，现在不动手：屏幕锁着/);
  assert.equal(parseRequest({ kind: 'confirm', id: 'x', itemId: 'i', now: true })!.kind, 'confirm');
  assert.equal((parseRequest({ kind: 'confirm', id: 'x', itemId: 'i', now: true }) as { now?: boolean }).now, true);
  assert.equal((parseRequest({ kind: 'confirm', id: 'x', itemId: 'i' }) as { now?: boolean }).now, false);
  r.store.close();
});

test('被打断不是落地失败：留「被打断」等用户再 confirm，不降权威；真失败才是「落地失败」；daemon 重启时正在跑的记被打断', async () => {
  const { store, guard, bus } = fresh('tk4');
  let result: LandResult = { ok: false, why: '用户回来了：键鼠动了，停在第 3 步，界面上没出现「36」', interrupted: true };
  const deps: ReactionDeps = { store, bus, guard, executors: { ...EXEC, agent: async () => result }, attention: () => 'focused' };
  const takeover = new Takeover({ store, bus, log: () => {}, attention: () => 'focused', asleep: () => false, halted: () => false, gui: { busy: false, stopAll: async () => {} }, execute: (item, watch) => landConfirmed(deps, item, new Date().toISOString(), watch ? 'takeover' : 'now') });
  deps.takeover = takeover;
  // 权威只管落地：desktop_gui 默认 L0，先升到 L3 才能 confirm 落地（2026-11-16 B 组）
  const { applyGoalPatch } = await import('../src/daemon/reactions.ts');
  applyGoalPatch(deps, { kind: 'goal_patch', id: 'gp', goalId: DEFAULT_GOAL_ID, authority: { desktop_gui: 'L3' }, state: null, note: '' });
  const before = JSON.stringify(store.getGoal(DEFAULT_GOAL_ID)!.authority);
  agentItem(store, 'item-i');
  const a = await applyConfirm(deps, { kind: 'confirm', id: 'i1', itemId: 'item-i', now: true });
  assert.ok(!a.ok && /^被打断：用户回来了/.test(a.detail));
  let it = store.getItem('item-i')!;
  assert.equal(it.status, 'published');
  assert.ok(it.badges.includes(BADGE_INTERRUPTED) && !it.badges.includes('落地失败') && !it.badges.includes(BADGE_RUNNING), it.badges.join(','));
  assert.match(it.detail ?? '', /要重做就再 confirm 一次（会从头做，先看一眼应用里停在哪）/);
  assert.equal(JSON.stringify(store.getGoal(DEFAULT_GOAL_ID)!.authority), before, '被打断不降权威');
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.record.undo, 0);
  // 再 confirm：这次真失败
  result = { ok: false, why: '界面上没出现「36」（5 步 20 秒；线程说：failed，找不到输入框）' };
  const b = await applyConfirm(deps, { kind: 'confirm', id: 'i2', itemId: 'item-i', now: true });
  assert.ok(!b.ok && /^落地失败/.test(b.detail));
  it = store.getItem('item-i')!;
  assert.ok(it.badges.includes('落地失败') && !it.badges.includes(BADGE_INTERRUPTED), '重跑时旧的「被打断」摘掉');
  // 第三次做成
  result = { ok: true, detail: '假应用里做完了：打了 36（3 步 8 秒）', undo: null, postcondition: '界面上出现了「36」' };
  const c = await applyConfirm(deps, { kind: 'confirm', id: 'i3', itemId: 'item-i', now: true });
  assert.ok(c.ok, c.detail);
  assert.match(c.detail, /已落地.*后置条件：界面上出现了「36」。无撤销/);
  assert.equal(store.getItem('item-i')!.status, 'reacted');
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.record.Y, 1);
  // daemon 重启：上次正在跑的那条
  agentItem(store, 'item-r', { badges: ['R3', '桌面', '对手✓', BADGE_RUNNING] });
  store.setChief(QUEUE_KEY, JSON.stringify([{ itemId: 'item-r', at: 'x' }]));
  takeover.recover(new Date());
  const rec = store.getItem('item-r')!;
  assert.ok(rec.badges.includes(BADGE_INTERRUPTED) && !rec.badges.includes(BADGE_RUNNING) && !rec.badges.includes('落地失败'));
  assert.match(rec.detail ?? '', /daemon 在它执行中重启了/);
  assert.deepEqual(takeover.queue(), []);
  store.close();
});

// 桌面助手的替身：和 perception/desktop.swift 说同一套协议。guard 打开后，碰过 activeAfterTouches 次界面或过了 activeAfterMs 就当"用户回来了"
function fakeHelper(dir: string, cfg: { activeAfterTouches?: number; activeAfterMs?: number }): { bin: string; ops: () => string[] } {
  const bin = join(dir, `fake-helper-${Math.random().toString(36).slice(2, 7)}.js`);
  const log = `${bin}.ops`;
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const CFG = ${JSON.stringify(cfg)};
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let typed = '', touches = 0, armedAt = 0, active = false;
const isActive = () => {
  if (armedAt && !active && ((CFG.activeAfterTouches !== undefined && touches >= CFG.activeAfterTouches) || (CFG.activeAfterMs !== undefined && Date.now() - armedAt >= CFG.activeAfterMs))) active = true;
  return active;
};
say({ id: 'hello', ok: true, ax: true, bundle: process.argv[3] || '', running: true, pid: process.pid });
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  let r; try { r = JSON.parse(line); } catch { return; }
  fs.appendFileSync(${JSON.stringify(log)}, r.op + '\\n');
  if (r.op === 'guard') { armedAt = r.on === false ? 0 : Date.now(); active = false; return say({ id: r.id, ok: true, guard: !!armedAt, idle: 999 }); }
  if (r.op === 'idle') return say({ id: r.id, ok: true, idle: 999, user_active: isActive(), guard: !!armedAt });
  if (['launch', 'activate', 'act', 'type', 'key'].includes(r.op) && isActive()) return say({ id: r.id, ok: false, error: 'user-active' });
  switch (r.op) {
    case 'launch': case 'activate': return say({ id: r.id, ok: true });
    case 'tree': return say({ id: r.id, ok: true, count: 2, tree: '[0] AXWindow "假应用"\\n[0/1] AXTextField "输入" = "' + typed + '"' });
    case 'act': touches++; return say({ id: r.id, ok: true, detail: 'pressed' });
    case 'type': touches++; typed += String(r.text || ''); return say({ id: r.id, ok: true, detail: 'typed' });
    case 'key': touches++; return say({ id: r.id, ok: true, detail: 'sent' });
    case 'check': return say(typed.includes(String(r.contains)) ? { id: r.id, ok: true, found: true, ref: '0/1', role: 'AXTextField', label: '输入', value: typed } : { id: r.id, ok: true, found: false });
    default: return say({ id: r.id, ok: false, error: '不认识的 op ' + r.op });
  }
});
`);
  chmodSync(bin, 0o755);
  return { bin, ops: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) };
}

type ToolReply = { ok?: boolean; rejected?: string; [k: string]: unknown } | null;
type Call = (tool: string, args?: Record<string, unknown>) => Promise<ToolReply>;
function guiRig(cfg: Parameters<typeof fakeHelper>[1], script: (call: Call) => Promise<void>) {
  const { dir, store } = fresh('gui');
  const charter = join(dir, 'desktop.md');
  writeFileSync(charter, '# desktop');
  const helper = fakeHelper(dir, cfg);
  const events = new Events(); const seen: AntevoroEvent[] = []; events.on((e) => seen.push(e));
  const calls: string[] = []; const replies: ToolReply[] = [];
  const env = { locked: false };
  let n = 0;
  const appServer = {
    threadStart: async () => { calls.push('thread/start'); return { thread: { id: `thr-gui-${++n}` } }; },
    turnStart: async (p: { threadId: string }) => {
      calls.push('turn/start');
      const call: Call = async (tool, args = {}) => {
        const r = await gui.onToolCall({ threadId: p.threadId, turnId: 't', callId: 'c', namespace: null, tool, arguments: args as never });
        const parsed = r ? (JSON.parse(r.contentItems[0]!.text) as ToolReply) : null;
        replies.push(parsed);
        return parsed;
      };
      setTimeout(() => { void script(call); }, 5);
      return { turn: { id: 'turn-1' } };
    },
    turnInterrupt: async () => { calls.push('turn/interrupt'); return {}; },
  };
  const gui: GuiAgent = new GuiAgent({ appServer: appServer as never, config: { models: { hand: { model: 'm', provider: 'p' } } } as never, store, charterPath: charter, helperPath: () => helper.bin, repos: () => [], halted: () => false, log: () => {}, events, perception: () => ({ locked: env.locked, asleep: false }) });
  const phases = () => seen.filter((e) => e.kind === 'gui').map((e) => String(e.data.phase));
  return { gui, store, seen, calls, replies, helper, env, phases };
}

test('GUI 执行器：当面跑不盯人，每步推一条事件，后置条件由 daemon 查；一次只做一件', async () => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let running!: () => void;
  const started = new Promise<void>((resolve) => { running = resolve; });
  const r = guiRig({}, async (call) => { await call('gui_tree'); running(); await hold; await call('gui_type', { text: '36' }); await call('gui_check', { contains: '36' }); await call('done', { outcome: 'done', summary: '打了 36' }); });
  const p = r.gui.run(RECIPE, 'item-x');
  await started;   // 第一只已经动手、还没做完：这时再问第二只，不靠 sleep 撞时序
  const second = await r.gui.run(RECIPE, 'item-y');
  assert.ok(!second.ok && /一次只做一件/.test(second.why));
  release();
  const res = await p;
  assert.ok(res.ok, JSON.stringify(res));
  assert.match(res.detail, /假应用 里做完了：打了 36（3 步/);
  assert.match(res.postcondition, /界面上出现了「36」（AXTextField 输入 = 36）/);
  assert.deepEqual(r.phases(), ['started', 'step', 'step', 'step', 'result']);
  assert.ok(!r.helper.ops().includes('guard'), '当面跑：不开盯人');
  assert.deepEqual(r.helper.ops(), ['launch', 'activate', 'tree', 'tree', 'type', 'check', 'check']);
  assert.ok(r.calls.includes('turn/interrupt'));
  assert.equal(r.gui.busy, false);
  assert.match(r.store.listEpisodes({ limit: 3 })[0]!.text, /GUI 任务（假应用）后置条件成立，3 步/);
  r.store.close();
});

test('GUI 执行器盯人：助手说键鼠动了就停手，之后的工具调用一律不再碰界面；停手前已做成的照算做成；还没动手就回来的不动手', async () => {
  // 碰过一次界面之后用户回来
  const a = guiRig({ activeAfterTouches: 1 }, async (call) => { await call('gui_act', { action: 'press', label: '输入' }); await call('gui_type', { text: '36' }); await call('gui_key', { key: 'return' }); await call('done', { outcome: 'failed', summary: '被叫停' }); });
  const ra = await a.gui.run(RECIPE, 'item-a', { watchUser: true });
  assert.ok(!ra.ok && ra.interrupted === true, JSON.stringify(ra));
  assert.match(ra.why, /^用户回来了：键鼠动了，停在第 2 步，界面上没出现「36」。步骤：\n1\. gui_act .*→ ok\n2\. gui_type .*→ 没做：键鼠动了/);
  assert.equal(a.helper.ops()[0], 'guard', '盯人从动手之前开始');
  assert.ok(!a.helper.ops().includes('key'), '停手之后的按键没到助手');
  assert.match(String(a.replies[1]!.rejected), /已停手（用户回来了：键鼠动了）：不要再动/);
  assert.ok(a.phases().includes('aborted'));
  a.store.close();
  // 打完 36 之后用户回来：停手，但后置条件已经成立
  const b = guiRig({ activeAfterTouches: 1 }, async (call) => { await call('gui_type', { text: '36' }); await call('gui_key', { key: 'return' }); });
  const rb = await b.gui.run(RECIPE, 'item-b', { watchUser: true });
  assert.ok(rb.ok, JSON.stringify(rb));
  assert.match(rb.detail, /用户回来了：键鼠动了，但停手前已做成/);
  b.store.close();
  // 还没动手用户就回来了
  const c = guiRig({ activeAfterTouches: 0 }, async () => {});
  const rc = await c.gui.run(RECIPE, 'item-c', { watchUser: true });
  assert.ok(!rc.ok && rc.interrupted === true);
  assert.match(rc.why, /还没开始动手/);
  assert.deepEqual(c.calls, [], '线程都没起');
  c.store.close();
});

test('GUI 执行器盯人：模型在想的时候每秒问一次助手，人回来了、锁屏了就收尾；紧急停止直接杀助手', async () => {
  const a = guiRig({ activeAfterMs: 300 }, async (call) => { await call('gui_tree'); });
  const t0 = Date.now();
  const ra = await a.gui.run(RECIPE, 'item-a', { watchUser: true });
  assert.ok(!ra.ok && ra.interrupted === true);
  assert.match(ra.why, /用户回来了：键鼠动了，停在第 1 步/);
  assert.ok(Date.now() - t0 < 4000, '一两秒内收尾');
  assert.ok(a.helper.ops().includes('idle') && a.helper.ops().at(-1) === 'check', '收尾时照查一次后置条件');
  a.store.close();
  const b = guiRig({}, async (call) => { await call('gui_tree'); b.env.locked = true; });
  const rb = await b.gui.run(RECIPE, 'item-b', { watchUser: true });
  assert.ok(!rb.ok && rb.interrupted === true && /屏幕锁了/.test(rb.why), JSON.stringify(rb));
  b.store.close();
  const c = guiRig({}, async (call) => { await call('gui_tree'); setTimeout(() => { void c.gui.stopAll(); }, 100); });
  const rc = await c.gui.run(RECIPE, 'item-c');
  assert.ok(!rc.ok && rc.interrupted === true && /用户紧急停止/.test(rc.why), JSON.stringify(rc));
  assert.ok(!c.helper.ops().slice(3).includes('check'), '助手已经被杀：不再问它');
  assert.equal(c.gui.busy, false);
  c.store.close();
  // 助手路径不对：说清楚，不抛
  const d = guiRig({}, async () => {});
  (d.gui as unknown as { d: { helperPath: () => string } }).d.helperPath = () => '/nonexistent/antevoro-helper';
  const rd = await d.gui.run(RECIPE, 'item-d');
  assert.ok(!rd.ok && /桌面助手起不来/.test(rd.why), JSON.stringify(rd));
  d.store.close();
});

test('GUI 执行器：起步阶段就被紧急停止时不炸、不碰应用，收尾是「被打断」', async () => {
  const r = guiRig({}, async (call) => { await call('gui_tree'); });
  const p = r.gui.run(RECIPE, 'item-stop');
  await r.gui.stopAll();   // 助手还没 hello 回来：这时只有占位
  const res = await p;
  assert.ok(!res.ok && res.interrupted === true, JSON.stringify(res));
  assert.match(res.why, /用户紧急停止/);
  assert.deepEqual(r.calls, [], '线程都没起');
  assert.deepEqual(r.helper.ops(), [], '还没开始动手：launch、activate 都不发');
  assert.equal(r.gui.busy, false);
  r.store.close();
});

test('GUI 执行器：起线程失败（比如网关 400）不留占位，下一回照常能跑', async () => {
  const r = guiRig({}, async (call) => { await call('gui_type', { text: '36' }); await call('done', { outcome: 'done', summary: '打了 36' }); });
  const inner = (r.gui as unknown as { d: { appServer: { threadStart: (...a: unknown[]) => Promise<unknown> } } }).d.appServer;
  const orig = inner.threadStart.bind(inner);
  let fail = true;
  inner.threadStart = async (...a: unknown[]) => { if (fail) { fail = false; throw new Error('网关 400'); } return orig(...a); };
  const first = await r.gui.run(RECIPE, 'item-f1');
  assert.ok(!first.ok && /GUI 线程起不来/.test(first.why), JSON.stringify(first));
  assert.equal(r.gui.busy, false, '失败不留占位');
  const second = await r.gui.run(RECIPE, 'item-f2');
  assert.ok(second.ok, JSON.stringify(second));
  assert.equal(r.gui.busy, false);
  r.store.close();
});

test('感知推送与屏幕休眠断言：锁屏、解锁、前台变了各推一条（状态是改完之后的）；有应用阻止屏幕休眠时不接管', () => {
  const { dir, store, bus } = fresh('perc5');
  const events = new Events(); const seen: AntevoroEvent[] = []; events.on((e) => seen.push(e));
  const p = new Perception({ home: dir, config: { enabled: true, browser: true, titles: true, excludedApps: [], excludedHosts: [], sampleSeconds: 5, retentionDays: 14, look: { browser: false, terminal: false, editor: false, chat: false, other: false, screen: false } }, store, bus, log: () => {}, events });
  const line = (o: Record<string, unknown>) => JSON.stringify(o);
  p.ingestLine(line({ kind: 'hello', ts: '2026-11-06T04:00:00Z', browsers: {}, locked: false }));
  p.ingestLine(line({ kind: 'sample', ts: '2026-11-06T04:00:05Z', app: 'Cursor', bundle: 'c', idle_s: 1, locked: false, asleep: false }));
  p.ingestLine(line({ kind: 'sample', ts: '2026-11-06T04:00:10Z', app: 'Cursor', bundle: 'c', idle_s: 2, locked: false, asleep: false }));
  p.ingestLine(line({ kind: 'lock', ts: '2026-11-06T04:00:12Z' }));
  p.ingestLine(line({ kind: 'unlock', ts: '2026-11-06T04:20:00Z' }));
  p.ingestLine(line({ kind: 'sample', ts: '2026-11-06T04:20:05Z', app: '终端', bundle: 't', idle_s: 0.4, locked: false, asleep: false }));
  const pushed = seen.filter((e) => e.kind === 'perception').map((e) => [e.data.event, e.data.locked, (e.data.front as { app?: string } | null)?.app]);
  assert.deepEqual(pushed, [['front', false, 'Cursor'], ['lock', true, 'Cursor'], ['unlock', false, 'Cursor'], ['front', false, '终端']]);
  assert.equal(p.snapshot().idleSeconds, 0.4);
  assert.equal(parseDisplayHeld('Assertion status system-wide:\n   PreventUserIdleDisplaySleep    1\n   PreventSystemSleep             0\n'), true, '在放视频、开视频会议');
  assert.equal(parseDisplayHeld('   PreventUserIdleDisplaySleep    0\n   PreventUserIdleSystemSleep     1\n'), false);
  assert.equal(parseDisplayHeld(''), false);
  store.close();
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { ensureStoreDefaults, CONSOLIDATION_TRIGGER_ID, DEEP_CONSOLIDATION_TRIGGER_ID } from '../src/daemon/init.ts';
import { Waker } from '../src/daemon/waker.ts';
import type { WakeBatch } from '../src/daemon/pending.ts';
import type { TellReply } from '../src/daemon/tell.ts';
import type { HaltState } from '../src/daemon/halt.ts';
import type { Reachability } from '../src/daemon/reachability.ts';
import { toldReason } from '../src/daemon/wakes.ts';

// 门禁、排队、补跑、回音合在一起走一遍（D73 之后的 D74、D75）。心智是假的：wake() 只记下被叫醒时带的原因。

const MIN = 60_000;
const batch = (reasons: string[], triggers: string[], urgent = false): WakeBatch => ({ deliver: 'chief', triggers, reasons, urgent });
const told = (text: string) => batch([toldReason(text)], ['builtin:user.told'], true);

function setup(guardOverrides: Record<string, unknown> = {}) {
  const dir = tmp('waker');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store, guardOverrides);
  ensureStoreDefaults(store, guard, new Date());
  const woken: Array<{ reasons: string[]; flags: Record<string, boolean | undefined>; terminalAttached: boolean }> = [];
  const env = { halt: null as HaltState | null, up: true, fail: null as string | null, framing: async (): Promise<string[]> => [] };
  let n = 0;
  const chief = {
    awake: false, current: '',
    async wake(input: { reasons: string[]; flags: Record<string, boolean | undefined>; terminalAttached: boolean }): Promise<string> {
      woken.push({ reasons: input.reasons, flags: input.flags, terminalAttached: input.terminalAttached });
      if (env.fail) throw new Error(env.fail);
      if (!this.awake) {
        this.current = `wake-${++n}`;
        store.insertWake({ id: this.current, ts: new Date().toISOString(), reason: input.reasons, urgent: !!input.flags.urgent, digestHash: '', flags: input.flags });
        this.awake = true;
      }
      return this.current;
    },
  };
  const gateway = { host: 'gw.test', port: 443, check: async () => env.up } as unknown as Reachability;
  const waker = new Waker({
    store, guard, log: () => {}, chief: () => chief as never, gateway, halted: () => env.halt, attention: () => 'gap', sleptAt: () => 0,
    context: () => ({ attention: { state: 'gap' as const, idleMinutes: 1 } }), framing: () => env.framing(), inboxChanged: () => {}, soon: () => {},
  });
  const finish = (endedWith: 'sleep' | 'error', outcome = '', worked = false) => {
    store.finishWake(chief.current, { selfNote: null, tokens: 0, durationMs: 4000, outcome, toolCallCount: 0, endedWith, sleepUntil: null });
    chief.awake = false;
    return waker.ended(chief.current, endedWith, outcome, worked);
  };
  const t0 = Date.now();
  return { store, waker, chief, woken, env, finish, at: (ms: number) => new Date(t0 + ms) };
}

test('一句话到了：过门禁叫醒心智并告诉它有人在等；正常结束算送到，等回音的人拿到结果', async () => {
  const { store, waker, woken, finish, at } = setup();
  const p = waker.tells.wait(toldReason('你好'));
  await waker.process([told('你好')], at(0));
  assert.equal(woken.length, 1);
  assert.equal(woken[0]!.reasons[0], toldReason('你好'));
  assert.match(woken[0]!.reasons[1]!, /用户在终端里等这次唤醒的结果/);
  assert.equal(woken[0]!.terminalAttached, true); assert.equal(woken[0]!.flags.urgent, true);
  assert.equal(waker.pending.inFlight().length, 1);
  assert.equal(finish('sleep', 'sleep：听到了'), null);
  const r = await p;
  assert.equal(r.state, 'done'); assert.equal(r.state === 'done' && r.seconds, 4);
  assert.equal(waker.waiting, 0); assert.equal(waker.pending.inFlight().length, 0);
  // 没人等的唤醒不带那句提示
  await waker.process([batch(['手 hand-1 finished'], ['builtin:hand'])], at(1000));
  assert.deepEqual(woken[1]!.reasons, ['手 hand-1 finished']); assert.equal(woken[1]!.terminalAttached, false);
  store.close();
});

test('心智醒着：新原因递进去，结束时一起算送到；整理是整轮的事，等这次结束再起', async () => {
  const { store, waker, chief, woken, finish, at } = setup();
  await waker.process([batch(['手 hand-1 finished'], ['builtin:hand'])], at(0));
  assert.equal(chief.awake, true);
  await waker.process([told('顺便看下 CI')], at(1000));
  assert.equal(woken.length, 2, '递进醒着的那次');
  assert.equal(waker.pending.inFlight().length, 2);
  await waker.process([batch(['每日整理（每 1d）'], [CONSOLIDATION_TRIGGER_ID])], at(2000));
  assert.equal(woken.length, 2); assert.equal(waker.waiting, 1);
  finish('sleep');
  assert.equal(waker.pending.inFlight().length, 0);
  await waker.process([], at(20_000));
  assert.equal(woken.length, 3); assert.equal(woken[2]!.flags.consolidation, true);
  assert.match(woken[2]!.reasons[0]!, /被推迟的唤醒原因（心智正醒着/);
  store.close();
});

test('唤醒出错：原因放回队里按退避等；下一次不管为什么醒都带上它，写明是补的；只是被推迟的到点才叫', async () => {
  const { store, waker, woken, finish, at } = setup();
  await waker.process([batch(['适配表今天截止，看一眼'], ['trg-alarm'])], at(0));
  const retryAt = finish('error', 'turn interrupted；最后的错误：被打断：8 分钟没有任何进展，模型可能没响应');
  assert.ok(retryAt !== null && retryAt > Date.now() + 9 * MIN, '非紧急的按断线退避（10 分钟）');
  assert.equal(waker.waiting, 1); assert.equal(waker.outage.errors, 1);
  await waker.process([], at(1 * MIN));
  assert.equal(woken.length, 1, '没到点不叫');
  await waker.process([batch(['手 hand-2 finished'], ['builtin:hand'])], at(2 * MIN));
  assert.equal(woken.length, 1, '退避期间新来的非紧急原因也排队');
  assert.equal(waker.waiting, 2);
  await waker.process([told('怎么没动静')], at(3 * MIN));
  assert.equal(woken.length, 2, '用户说话越过退避');
  assert.equal(woken[1]!.reasons[0], toldReason('怎么没动静'));
  assert.match(woken[1]!.reasons[1]!, /上次没处理成，现在补上（wake-1 出错：turn interrupted/);
  assert.equal(woken[1]!.reasons[2], '适配表今天截止，看一眼');
  assert.equal(woken[1]!.reasons.length, 3, '只是被推迟的那条不搭车');
  finish('sleep');
  assert.equal(waker.outage.errors, 0);
  await waker.process([], at(12 * MIN));
  assert.equal(woken.length, 3);
  assert.match(woken[2]!.reasons[0]!, /被推迟的唤醒原因（心智连续 1 次唤醒出错/);
  assert.match(woken[2]!.reasons[1]!, /^手 hand-2 finished（原定 .*，已晚 10 分钟）$/);
  assert.equal(waker.waiting, 0);
  store.close();
});

test('紧急停止中不叫醒，等回音的人被告知；连唤醒都起不来（线程建不了）也按出错收尾、原因不丢', async () => {
  const { store, waker, woken, env, at } = setup();
  env.halt = { at: new Date().toISOString(), why: '我要演示', by: 'user' };
  const p = waker.tells.wait(toldReason('在吗'));
  await waker.process([told('在吗')], at(0));
  assert.equal(woken.length, 0);
  assert.deepEqual(await p, { state: 'halted', why: '我要演示' });
  env.halt = null;
  env.fail = 'thread/start 失败';
  const p2 = waker.tells.wait(toldReason('现在呢'));
  await waker.process([told('现在呢')], at(1000));
  const r = await p2;
  assert.equal(r.state, 'failed'); assert.match(r.state === 'failed' ? r.error : '', /唤醒没起来：thread\/start 失败/);
  assert.equal(waker.waiting, 1); assert.equal(waker.pending.inFlight().length, 0);
  env.fail = null;
  await waker.process([], at(2 * MIN));
  assert.match(woken.at(-1)!.reasons.join('\n'), /现在补上[\s\S]*现在呢/);
  store.close();
});

test('守卫：每小时上限推迟并当场答复；插队的次数用完照普通的排，不丢；安静时段挡新的、留着排队的', async () => {
  const { store, waker, woken, finish, at } = setup({ maxChiefWakesPerHour: 1, maxUrgentWakesPerDay: 1 });
  await waker.process([told('第一句')], at(0));
  finish('sleep');
  const p = waker.tells.wait(toldReason('第二句'));
  await waker.process([told('第二句')], at(1000));
  assert.equal(woken.length, 1, '今天插队的一次已经用掉，本小时也满了');
  const r = await p as Extract<TellReply, { state: 'deferred' }>;
  assert.equal(r.state, 'deferred'); assert.match(r.why, /本小时唤醒已达 1（今天插队的 1 次已用完，这次照普通的排）/);
  assert.equal(waker.waiting, 1, '排着，没有丢');
  await waker.process([], at(61 * MIN));
  assert.equal(woken.length, 2);
  assert.equal(woken[1]!.flags.urgent, false, '照普通的唤醒叫醒');
  assert.match(woken[1]!.reasons[1]!, /^用户说了一句话：第二句（原定 .*，已晚 1 小时 1 分）$/);
  finish('error', 'turn failed：上游 500');
  // 安静时段：新来的照旧挡下；排着队要补的留着，过了安静时段再叫
  waker.release('woke');   // 清掉前面留下的退避与推迟窗口，单看守卫
  const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  store.setGuard('quietHours', JSON.stringify([{ from: hhmm(new Date(Date.now() - 3_600_000)), to: hhmm(new Date(Date.now() + 3_600_000)) }]));
  store.setGuard('maxChiefWakesPerHour', '99');
  const before = woken.length;
  await waker.process([batch(['CI 红了'], ['trg-ci'])], new Date());
  assert.equal(woken.length, before);
  assert.deepEqual(waker.pending.list().map((e) => e.trigger), ['builtin:user.told'], '新的被挡下不排队，要补的还在');
  const quietFollow = waker.tells.follow(toldReason('第二句'), 60_000);
  waker.release('resumed');
  await waker.process([], new Date());
  assert.equal(woken.length, before, '安静时段里到点的补跑也不叫');
  assert.equal(waker.waiting, 1, '但留在队里');
  const quietReply = await quietFollow;
  assert.equal(quietReply?.state, 'deferred', '排队补跑被安静时段暂挡时按推迟通知，不误报 dropped 导致放弃跟进');
  const afterQuiet = waker.tells.follow(toldReason('第二句'), 60_000);
  store.setGuard('quietHours', '[]');
  waker.release('resumed');
  await waker.process([], new Date(Date.now() + 1000));
  assert.equal(woken.length, before + 1);
  assert.match(woken.at(-1)!.reasons.join('\n'), /现在补上[\s\S]*第二句/);
  finish('sleep', 'sleep：安静时段后补上了');
  assert.equal((await afterQuiet)?.state, 'done');
  store.close();
});

test('缺口复现：出错那一刻等回音的人就被答复了，补跑的唤醒没人在等，结果不会再转述', async () => {
  const { store, waker, woken, finish, at } = setup();
  const p = waker.tells.wait(toldReason('查一下纪要'));
  await waker.process([told('查一下纪要')], at(0));
  assert.equal(woken[0]!.terminalAttached, true);
  finish('error', '线程 systemError');
  const r = await p;
  assert.equal(r.state, 'failed');
  assert.ok(r.state === 'failed' && r.retryAt !== null, '已排队，会补跑');
  await waker.process([], at(MIN));
  assert.equal(woken.length, 2);
  assert.match(woken[1]!.reasons.join('\n'), /现在补上[\s\S]*查一下纪要/);
  assert.equal(woken[1]!.terminalAttached, false, '补跑时没人在等');
  store.close();
});

test('出错排了队的那句话：重新登记等回音，补跑时有人在等，结果转述给他；等太久就撤掉登记', async () => {
  const { store, waker, woken, finish, at } = setup();
  const p = waker.tells.wait(toldReason('查一下纪要'));
  await waker.process([told('查一下纪要')], at(0));
  finish('error', '线程 systemError');
  const first = await p;
  assert.ok(first.state === 'failed' && first.retryAt !== null);
  const follow = waker.tells.follow(toldReason('查一下纪要'), 60_000);
  await waker.process([], at(MIN));
  assert.equal(woken.length, 2);
  assert.equal(woken[1]!.terminalAttached, true, '补跑时有人在等');
  finish('sleep');
  const r = await follow;
  assert.equal(r?.state, 'done');
  const gone = await waker.tells.follow(toldReason('没人再提'), 20);
  assert.equal(gone, null);
  assert.equal(waker.tells.expecting([toldReason('没人再提')]), false, '超时后登记被撤掉');
  store.close();
});

test('补跑的那句话被并进另一次新唤醒：照样算有人在等', async () => {
  const { store, waker, woken, finish, at } = setup();
  const p = waker.tells.wait(toldReason('查一下纪要'));
  await waker.process([told('查一下纪要')], at(0));
  finish('error', '线程 systemError');
  await p;
  const follow = waker.tells.follow(toldReason('查一下纪要'), 60_000);
  await waker.process([batch(['CI 红了'], ['trg-ci'])], at(1000));
  assert.equal(woken.length, 2);
  const joined = woken[1]!.reasons.join('\n');
  assert.match(joined, /CI 红了/);
  assert.match(joined, /现在补上[\s\S]*查一下纪要/);
  assert.equal(woken[1]!.terminalAttached, true);
  finish('sleep');
  assert.equal((await follow)?.state, 'done');
  store.close();
});

test('引擎一直重连、网关确实连不上：给出打断的理由；这种错不白插队，网关一回来那一拍就补', async () => {
  const { store, waker, woken, env, finish, at } = setup();
  env.up = false;
  await waker.process([told('演示前提醒我')], at(0));
  assert.equal(woken.length, 1, '用户说话不看网关，先试');
  const why = await waker.offline(at(100_000));
  assert.equal(why, '模型网关 gw.test:443 连不上，引擎一直在重连');
  const retryAt = finish('error', `turn interrupted；最后的错误：被打断：${why}`);
  assert.ok(retryAt !== null && retryAt > Date.now() + 9 * MIN, '不在一分钟后白试一次');
  assert.equal(waker.pending.list()[0]!.urgent, true, '没真的试成过：还是紧急的');
  await waker.process([], at(3 * MIN));
  assert.equal(woken.length, 1);
  env.up = true;
  assert.equal(await waker.offline(at(4 * MIN)), null);
  await waker.process([], at(4 * MIN));
  assert.equal(woken.length, 2, '网关回来的那一拍就补，不等退避走完');
  assert.match(woken[1]!.reasons[0]!, /现在补上（wake-1 出错：turn interrupted；最后的错误：被打断：模型网关 gw\.test:443 连不上/);
  assert.match(woken[1]!.reasons[1]!, /演示前提醒我/);
  finish('sleep');
  assert.equal(waker.waiting, 0);
  store.close();
});

test('每周深整理：带 consolidation+deep 整轮跑；六天内再触发跳过，每日整理不受影响', async () => {
  const { store, waker, woken, finish, at } = setup();
  await waker.process([batch(['每周深度整理（每 7d）'], [DEEP_CONSOLIDATION_TRIGGER_ID])], at(0));
  assert.equal(woken.length, 1);
  assert.equal(woken[0]!.flags.consolidation, true);
  assert.equal(woken[0]!.flags.deep, true);
  finish('sleep', 'ok');
  await waker.process([batch(['每周深度整理（每 7d）'], [DEEP_CONSOLIDATION_TRIGGER_ID])], at(2 * MIN));
  assert.equal(woken.length, 1, '六天内成功过，再触发跳过');
  await waker.process([batch(['每日整理（每 1d）'], [CONSOLIDATION_TRIGGER_ID])], at(3 * MIN));
  assert.equal(woken.length, 2);
  assert.equal(woken[1]!.flags.consolidation, true);
  assert.equal(woken[1]!.flags.deep, false, '每日整理不会被当成深整理');
  store.close();
});

const DAILY = '每日整理（每 1d）', DEEP = '每周深度整理（每 7d）';
const BOTH = [CONSOLIDATION_TRIGGER_ID, DEEP_CONSOLIDATION_TRIGGER_ID];
const trigger = (store: Store, id: string) => store.listTriggers().find((t) => t.id === id)!;

test('每日与每周整理一起到期（机器睡到周日早上）：跑一轮深整理，不会当成每日的做掉、白等七天', async () => {
  const { store, waker, woken, finish, at } = setup();
  await waker.process([batch([DAILY, DEEP, 'CI 红了'], [...BOTH, 'trg-ci'])], at(0));
  assert.equal(woken.length, 1);
  assert.deepEqual([woken[0]!.flags.consolidation, woken[0]!.flags.deep], [true, true]);
  assert.deepEqual(woken[0]!.reasons, [DAILY, DEEP, 'CI 红了']);
  finish('sleep');
  await waker.process([], at(20 * MIN));
  assert.equal(woken.length, 1, '一轮就够，不再补一轮每日的');
  assert.deepEqual(BOTH.map((id) => trigger(store, id).fires), [1, 1]);
  store.close();
});

test('每日整理今天做过了，和深整理一起到期：只跳过每日的，深整理照常带着 deep 跑；反过来也一样', async () => {
  const { store, waker, woken, finish, at } = setup();
  await waker.process([batch([DAILY], [CONSOLIDATION_TRIGGER_ID])], at(0)); finish('sleep');
  await waker.process([batch([DAILY, DEEP], BOTH)], at(MIN));
  assert.equal(woken.length, 2);
  assert.deepEqual(woken[1]!.reasons, [DEEP]);
  assert.deepEqual([woken[1]!.flags.consolidation, woken[1]!.flags.deep], [true, true]);
  finish('sleep');
  await waker.process([batch([DAILY, DEEP, 'CI 红了'], [...BOTH, 'trg-ci'])], at(2 * MIN));
  assert.deepEqual(woken[2]!.reasons, ['CI 红了'], '两种都做过了：只为别的原因醒');
  assert.deepEqual([woken[2]!.flags.consolidation, woken[2]!.flags.deep], [false, false]);
  store.close();

  const b = setup();
  await b.waker.process([batch([DEEP], [DEEP_CONSOLIDATION_TRIGGER_ID])], b.at(0)); b.finish('sleep');
  await b.waker.process([batch([DAILY, DEEP], BOTH)], b.at(MIN));
  assert.deepEqual(b.woken[1]!.reasons, [DAILY]);
  assert.deepEqual([b.woken[1]!.flags.consolidation, b.woken[1]!.flags.deep], [true, false]);
  b.store.close();
});

test('整理失败：各补各的，在队里按退避等；深整理失败不去动每日的触发器', async () => {
  const { store, waker, woken, finish, at } = setup();
  const died = 'turn interrupted；最后的错误：被打断：20 分钟没有任何进展';
  await waker.process([batch([DEEP], [DEEP_CONSOLIDATION_TRIGGER_ID])], at(0));
  finish('error', died);
  assert.deepEqual(waker.pending.list().map((e) => [e.trigger, e.tries]), [[DEEP_CONSOLIDATION_TRIGGER_ID, 1]]);
  assert.equal(trigger(store, CONSOLIDATION_TRIGGER_ID).lastFiredAt, null, '每日的触发器没被碰过');
  await waker.process([], at(MIN));
  assert.equal(woken.length, 1, '退避没到点');
  await waker.process([], at(11 * MIN));
  assert.deepEqual([woken.length, woken[1]!.flags.deep], [2, true], '补跑的仍是深整理');
  finish('sleep');

  await waker.process([batch([DAILY], [CONSOLIDATION_TRIGGER_ID])], at(20 * MIN));
  finish('error', died);
  await waker.process([], at(31 * MIN));
  assert.equal(woken.length, 4);
  assert.deepEqual([woken[3]!.flags.consolidation, woken[3]!.flags.deep], [true, false]);
  assert.match(woken[3]!.reasons.join('\n'), /现在补上[\s\S]*每日整理/);
  store.close();
});

test('整理动过手之后连着出错三次：不再重试，收件箱留一条；第二天到期从头再来', async () => {
  const { store, waker, woken, finish, at } = setup({ maxChiefWakesPerHour: 99 });
  await waker.process([batch([DAILY], [CONSOLIDATION_TRIGGER_ID])], at(0));
  finish('error', '唤醒超过 42 分钟', true);
  for (const k of [1, 2]) { waker.release('woke'); await waker.process([], at(k * 1000)); finish('error', '唤醒超过 42 分钟', true); }
  assert.equal(woken.length, 3); assert.equal(waker.waiting, 0);
  assert.ok(store.listItems().some((i) => i.type === 'status' && /不再自动重试/.test(i.title) && /每日整理/.test(i.detail ?? '')));
  waker.release('woke');
  await waker.process([batch([DAILY], [CONSOLIDATION_TRIGGER_ID])], at(24 * 60 * MIN));
  assert.equal(woken.at(-1)!.flags.consolidation, true);
  store.close();
});

test('整理的唤醒没起来、或做到一半被用户按停：都留着，不丢到下一个周期', async () => {
  const { store, waker, woken, env, finish, at } = setup();
  env.fail = 'thread/start 失败';
  await waker.process([batch([DAILY], [CONSOLIDATION_TRIGGER_ID])], at(0));
  assert.deepEqual(waker.pending.list().map((e) => e.trigger), [CONSOLIDATION_TRIGGER_ID], '线程起不来也要补');
  env.fail = null;
  waker.release('woke');
  await waker.process([], at(1000)); finish('sleep');

  await waker.process([batch([DEEP, 'CI 红了'], [DEEP_CONSOLIDATION_TRIGGER_ID, 'trg-ci'])], at(MIN));
  env.halt = { at: new Date().toISOString(), why: '我要演示', by: 'user' };
  assert.equal(finish('error', 'turn interrupted；最后的错误：被打断：用户紧急停止'), null);
  assert.deepEqual(waker.pending.list().map((e) => [e.trigger, e.tries]), [[DEEP_CONSOLIDATION_TRIGGER_ID, 0]], '按停的不算出错；别的原因照旧不补');
  const n = woken.length;
  await waker.process([], at(2 * MIN));
  assert.equal(woken.length, n, '停着就不醒');
  env.halt = null; waker.release('resumed');
  await waker.process([], at(3 * MIN));
  assert.equal(woken.at(-1)!.flags.deep, true, '解除之后接着做');
  store.close();
});

test('跳过已经做过的整理后又撞上紧急停止：同一批里别的触发器不记成响过，解除后照样响', async () => {
  const { store, waker, env, finish, at } = setup();
  await waker.process([batch([DAILY], [CONSOLIDATION_TRIGGER_ID])], at(0)); finish('sleep');
  store.insertTrigger({ ...trigger(store, CONSOLIDATION_TRIGGER_ID), id: 'trg-ci', why: 'CI', when: { every: '1h', anchor: null }, fires: 0, lastFiredAt: null });
  env.framing = async () => { env.halt = { at: new Date().toISOString(), why: '停', by: 'user' }; return []; };
  await waker.process([batch([DAILY, 'CI 红了'], [CONSOLIDATION_TRIGGER_ID, 'trg-ci'])], at(MIN));
  assert.equal(trigger(store, 'trg-ci').fires, 0);
  assert.equal(trigger(store, CONSOLIDATION_TRIGGER_ID).fires, 2, '跳过的那条算响过，不会每拍再来');
  store.close();
});

test('framing 等待期间旧唤醒结束：新来的用户消息不会被误结算，而是正常起新唤醒并拿到自己的回音', async () => {
  const dir = tmp('waker-race');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const woken: Array<{ id: string; reasons: string[] }> = [];
  let n = 0;
  const chief = {
    awake: false, current: '',
    async wake(input: { reasons: string[]; flags: Record<string, boolean | undefined> }): Promise<string> {
      if (!this.awake) {
        this.current = `wake-${++n}`;
        store.insertWake({ id: this.current, ts: new Date().toISOString(), reason: input.reasons, urgent: !!input.flags.urgent, digestHash: '', flags: input.flags });
        this.awake = true;
      }
      woken.push({ id: this.current, reasons: input.reasons });
      return this.current;
    },
  };
  let releaseFraming: (() => void) | null = null;
  let blockFraming = false;
  const waker = new Waker({
    store, guard, log: () => {}, chief: () => chief as never, gateway: null, halted: () => null, attention: () => 'gap', sleptAt: () => 0,
    context: () => ({ attention: { state: 'gap' as const, idleMinutes: 1 } }),
    framing: () => (blockFraming ? new Promise<string[]>((r) => { releaseFraming = () => r([]); }) : Promise.resolve([])),
    inboxChanged: () => {}, soon: () => {},
  });
  const finish = (outcome: string) => {
    const id = chief.current;
    store.finishWake(id, { selfNote: outcome, tokens: 0, durationMs: 1000, outcome, toolCallCount: 0, endedWith: 'sleep', sleepUntil: null });
    chief.awake = false;
    waker.ended(id, 'sleep', outcome, false);
  };

  // 先起一个巡航唤醒（wake-1）
  await waker.process([batch(['巡航'], ['builtin:cruise'])], new Date());
  assert.equal(chief.awake, true);

  // 新消息进来时 framing 阻塞；就在 framing 期间，旧唤醒 wake-1 结束
  blockFraming = true;
  const p = waker.tells.wait(toldReason('能看到浏览器吗'));
  const inflight = waker.process([told('能看到浏览器吗')], new Date());
  await new Promise((r) => setTimeout(r, 15));
  finish('巡航结束');
  releaseFraming!();
  await inflight;

  // 新消息应当在 wake-2 里被处理，且 waiter 尚未被 wake-1 误结算
  assert.equal(woken.length, 2);
  assert.equal(woken[1]!.id, 'wake-2');
  finish('回答浏览器问题');
  const r = await p;
  assert.equal(r.state, 'done');
  assert.equal(r.state === 'done' && r.wakeId, 'wake-2');
  assert.equal(r.state === 'done' && r.said, '回答浏览器问题');
  store.close();
});

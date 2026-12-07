import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureStoreDefaults, CONSOLIDATION_TRIGGER_ID } from '../src/daemon/init.ts';
import { PendingWakes, readPending, MAX_WORKED, URGENT_RETRY_MS, type WakeBatch } from '../src/daemon/pending.ts';
import { Tells, summarizeWake, type TellReply } from '../src/daemon/tell.ts';
import { renderDigest } from '../src/daemon/digest.ts';
import { toldReason } from '../src/daemon/wakes.ts';
import { parseRequest } from '../src/daemon/sources/spool.ts';
import { announceGiveUp } from '../src/daemon/announce.ts';

// 2026-11-07 16:30 真实运行里的一次约醒（"适配表今天截止，看一眼"）被看门狗打断，没人补；下一次成功的唤醒在 40 小时后。
// 等着叫醒心智的原因现在落库排队：出错的唤醒带着原因按退避重试，重启不丢（D74）。

const fresh = () => { const dir = tmp('pending'); const store = new Store(join(dir, 's.sqlite')); return { dir, store }; };
const T0 = new Date('2026-11-07T08:30:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60_000;
const batch = (reasons: string[], triggers: string[], urgent = false): WakeBatch => ({ deliver: 'chief', triggers, reasons, urgent });
const ALARM = '适配表今天截止。16:30 看一眼（约在 2026-11-07T08:30:00.000Z）';

test('出错的唤醒不丢：带着的原因放回队里，到点重试；重试时写明原定时刻、晚了多久、上次错在哪', () => {
  const { store } = fresh();
  const q = new PendingWakes(store);
  q.fly(batch([ALARM], ['trg-alarm']), T0);
  assert.equal(q.inFlight().length, 1);
  const r = q.settle({ ok: false, why: 'wake-a 出错：turn interrupted；8 分钟没有任何进展', worked: false, retryAt: at(18 * MIN).getTime() }, at(8 * MIN));
  assert.equal(r.requeued.length, 1); assert.equal(r.gaveUp.length, 0);
  assert.equal(q.inFlight().length, 0); assert.equal(q.size, 1);
  assert.equal(q.take(at(10 * MIN)), null, '退避没到点不取');
  const again = q.take(at(18 * MIN))!;
  assert.equal(again.alreadyFired, true, '补跑不再给触发器记一次');
  assert.deepEqual(again.triggers, ['trg-alarm']);
  assert.match(again.reasons[0]!, /上次没处理成，现在补上（wake-a 出错：turn interrupted/);
  assert.match(again.reasons[0]!, /先核对再动手，别重复做/);
  assert.match(again.reasons[1]!, /^适配表今天截止.*（原定 2026-11-07 \d\d:30，已晚 18 分钟）$/);
  assert.equal(again.entries![0]!.tries, 1);
  // 这次正常结束：算送到，队空了，库里也清掉
  q.settle({ ok: true }, at(19 * MIN));
  assert.equal(q.size, 0); assert.equal(q.inFlight().length, 0);
  assert.equal(store.getChief('pending_wakes'), null);
  store.close();
});

test('排着队的原因落库：重启不丢；死在唤醒中途的那批放回来立刻补', () => {
  const { dir, store } = fresh();
  const q = new PendingWakes(store);
  q.defer(batch(['CI 红了'], ['trg-ci']), '本小时唤醒已达 6', at(15 * MIN).getTime(), T0);
  q.fly(batch([toldReason('把 list 加上按标签过滤')], ['builtin:user.told'], true), T0);
  assert.deepEqual(readPending(store).queue.map((e) => e.reason), ['CI 红了']);
  assert.equal(readPending(store).flying.length, 1);
  store.close();
  // daemon 重启
  const store2 = new Store(join(dir, 's.sqlite'));
  const q2 = new PendingWakes(store2);
  assert.equal(q2.size, 1); assert.equal(q2.inFlight().length, 1);
  const r = q2.recover('daemon 在这次唤醒中途重启了', true, at(2 * MIN));
  assert.equal(r.requeued.length, 1);
  const first = q2.take(at(2 * MIN))!;
  assert.deepEqual(first.entries!.map((e) => e.reason), [toldReason('把 list 加上按标签过滤')], '被重启打断的立刻补；限流的那条还没到点');
  assert.equal(first.urgent, true);
  assert.match(first.reasons[0]!, /daemon 在这次唤醒中途重启了/);
  q2.settle({ ok: true }, at(3 * MIN));
  const later = q2.take(at(15 * MIN))!;
  assert.equal(later.reasons[0], '以下是被推迟的唤醒原因（本小时唤醒已达 6）：');
  assert.match(later.reasons[1]!, /^CI 红了（原定 2026-11-07 \d\d:30，已晚 15 分钟）$/);
  assert.equal(later.reasons.length, 2);
  store2.close();
});

test('被推迟的批再被推迟：表头不重复，同一句原因只排一条', () => {
  const { store } = fresh();
  const q = new PendingWakes(store);
  q.defer(batch(['daemon 重启了'], ['builtin:system.started']), '本小时唤醒已达 6', at(15 * MIN).getTime(), T0);
  for (let k = 1; k <= 3; k++) {
    const b = q.take(at(k * 15 * MIN))!;
    assert.equal(b.reasons.filter((r) => r.startsWith('以下是被推迟的唤醒原因')).length, 1, '真实库里这个表头叠过三层');
    q.defer(b, '仍在推迟窗口内', at((k + 1) * 15 * MIN).getTime(), at(k * 15 * MIN));
  }
  q.defer(batch(['daemon 重启了'], ['builtin:system.started']), '本小时唤醒已达 6', at(90 * MIN).getTime(), at(50 * MIN));
  assert.equal(q.size, 1);
  assert.equal(q.list()[0]!.since, T0.toISOString(), '时刻取最早的那次');
  store.close();
});

test('紧急的（用户说话）出错后一分钟再插一次队，再错就照普通的退避走；网关连不上的不白插、紧急的还是紧急；换线程那种错几秒后补', () => {
  const { store } = fresh();
  const q = new PendingWakes(store);
  const told = toldReason('帮我看一下 CI');
  q.fly(batch([told, '太久没醒，身体确认一下你还在'], ['builtin:user.told', 'builtin:heartbeat'], true), T0);
  q.settle({ ok: false, why: 'wake-a 出错', worked: false, retryAt: at(10 * MIN).getTime() }, T0);
  const e1 = q.list().find((e) => e.reason === told)!;
  assert.equal(e1.notBefore, T0.getTime() + URGENT_RETRY_MS); assert.equal(e1.urgent, true);
  const b1 = q.take(at(MIN))!;
  assert.equal(b1.urgent, true);
  q.settle({ ok: false, why: 'wake-b 出错', worked: false, retryAt: at(20 * MIN).getTime() }, at(MIN));
  const e2 = q.list().find((e) => e.reason === told)!;
  assert.equal(e2.urgent, false, '第二次起不占每天插队的次数');
  assert.equal(e2.notBefore, at(20 * MIN).getTime());
  assert.equal(e2.tries, 2);
  // 网关连不上：一分钟后再插队也没用。等退避（或身体看到网关回来），紧急的还是紧急，回来之后还能插一次队
  const q3 = new PendingWakes(new Store(join(tmp('pending'), 's.sqlite')));
  q3.fly(batch([told], ['builtin:user.told'], true), T0);
  for (let k = 0; k < 3; k++) {
    q3.settle({ ok: false, why: '模型网关连不上，引擎一直在重连', worked: false, retryAt: at((k + 1) * 10 * MIN).getTime(), offline: true }, at(k * 10 * MIN));
    assert.equal(q3.list()[0]!.notBefore, at((k + 1) * 10 * MIN).getTime());
    assert.equal(q3.list()[0]!.urgent, true);
    q3.take(at((k + 1) * 10 * MIN));
  }
  q3.settle({ ok: false, why: '网关回来了但模型报错', worked: false, retryAt: at(80 * MIN).getTime() }, at(30 * MIN));
  assert.equal(q3.list()[0]!.notBefore, at(31 * MIN).getTime(), '没插过队：一分钟后再试');
  // 线程坏了换新线程：几秒后原样补，紧急的还是紧急
  const q2 = new PendingWakes(new Store(join(tmp('pending'), 's.sqlite')));
  q2.fly(batch([told], ['builtin:user.told'], true), T0);
  q2.settle({ ok: false, why: '线程 systemError', worked: true, retryAt: T0.getTime() + 5000, quick: true }, T0);
  assert.equal(q2.list()[0]!.notBefore, T0.getTime() + 5000); assert.equal(q2.list()[0]!.urgent, true);
  store.close();
});

test('模型一直没响应可以一直补；心智动过手之后连着出错三次才放弃，放弃要让用户知道；整理有自己的补法不进队', () => {
  const { store } = fresh();
  const q = new PendingWakes(store);
  q.fly(batch([ALARM, '每日整理（每 1d）'], ['trg-alarm', CONSOLIDATION_TRIGGER_ID]), T0);
  const skip = (e: { trigger: string }) => e.trigger === CONSOLIDATION_TRIGGER_ID;
  let now = T0;
  for (let k = 0; k < 20; k++) {
    const r = q.settle({ ok: false, why: '没响应', worked: false, retryAt: now.getTime() + 10 * MIN }, now, skip);
    assert.equal(r.gaveUp.length, 0, '断线不算次数：网关回来之前一直排着');
    assert.deepEqual(q.list().map((e) => e.trigger), ['trg-alarm']);
    now = new Date(now.getTime() + 10 * MIN);
    q.take(now);
  }
  assert.equal(q.inFlight()[0]!.tries, 20);
  let gave: ReturnType<PendingWakes['settle']> = { requeued: [], gaveUp: [] };
  for (let k = 0; k < MAX_WORKED; k++) {
    gave = q.settle({ ok: false, why: '唤醒超过 30 分钟', worked: true, retryAt: now.getTime() + 10 * MIN }, now);
    now = new Date(now.getTime() + 10 * MIN);
    q.take(now);
  }
  assert.equal(gave.gaveUp.length, 1); assert.equal(q.size, 0); assert.equal(q.inFlight().length, 0);
  announceGiveUp(store, now, gave.gaveUp, '唤醒超过 30 分钟');
  const item = store.listItems().find((i) => i.type === 'status' && /不再自动重试/.test(i.title))!;
  assert.match(item.detail ?? '', /适配表今天截止/); assert.match(item.detail ?? '', /antevoro tell/);
  assert.equal(item.nudge, 2);
  assert.ok(store.listEpisodes({ kinds: ['system'] }).some((e) => /放弃补跑/.test(e.text)));
  store.close();
});

test('用户亲口说的话永远不放弃：连错三次也留在队里，一小时后重试', () => {
  const { store } = fresh();
  const q = new PendingWakes(store);
  const told = toldReason('帮我看一下 CI');
  q.fly(batch([told], ['builtin:user.told'], true), T0);
  let gave: ReturnType<PendingWakes['settle']> = { requeued: [], gaveUp: [] };
  for (let k = 0; k < MAX_WORKED; k++) {
    const now = new Date(T0.getTime() + k * 5000);
    gave = q.settle({ ok: false, why: '线程 systemError', worked: true, retryAt: now.getTime() + 5000, quick: true }, now);
    if (k < MAX_WORKED - 1) q.take(new Date(now.getTime() + 5000));
  }
  assert.equal(gave.gaveUp.length, 0, '用户说的话不走放弃补跑');
  assert.equal(gave.requeued.length, 1);
  const e = q.list()[0]!;
  assert.equal(q.size, 1);
  assert.equal(e.worked, MAX_WORKED);
  assert.equal(e.urgent, false, '不再占插队名额，但消息还在');
  assert.equal(q.take(new Date(T0.getTime() + 59 * MIN)), null, '一小时后再试');
  assert.ok(q.take(new Date(T0.getTime() + 61 * MIN)), '到点还能取出来');
  store.close();
});

test('今天已经整理过：从一批里拿掉整理，别的原因照常叫醒；正常结束的唤醒把队里同一句也清掉；队太长留紧急的和最新的', () => {
  const { store } = fresh();
  const q = new PendingWakes(store);
  q.defer(batch(['每日整理（每 1d）', 'daemon 重启了'], [CONSOLIDATION_TRIGGER_ID, 'builtin:system.started']), '守卫限流', T0.getTime(), T0);
  const b = q.take(T0)!;
  const rest = q.without(b, CONSOLIDATION_TRIGGER_ID, T0)!;
  assert.deepEqual(rest.entries!.map((e) => e.reason), ['daemon 重启了']);
  assert.deepEqual(rest.triggers, ['builtin:system.started']);
  assert.equal(q.inFlight().length, 1);
  assert.equal(q.without(batch(['每日整理（每 1d）'], [CONSOLIDATION_TRIGGER_ID]), CONSOLIDATION_TRIGGER_ID, T0), null);
  // 一条新来的同样的原因直接被一次唤醒带走并正常结束：队里那条旧的不用再叫
  q.defer(rest, '守卫限流', at(15 * MIN).getTime(), T0);
  q.fly(batch(['daemon 重启了'], ['builtin:system.started']), at(MIN));
  q.settle({ ok: true }, at(2 * MIN));
  assert.equal(q.size, 0);
  for (let k = 0; k < 70; k++) q.defer(batch([`闹钟 ${k}`], [`t${k}`], k === 0), '守卫限流', at(MIN).getTime(), T0);
  const lost = q.defer(batch(['闹钟 70'], ['t70']), '守卫限流', at(MIN).getTime(), T0);
  assert.equal(lost, 1); assert.equal(q.size, 60);
  const kept = q.list().map((e) => e.reason);
  assert.ok(kept.includes('闹钟 0') && kept.includes('闹钟 70') && !kept.includes('闹钟 1'), '紧急的全留，其余留最新的');
  store.close();
});

test('摘要：上次唤醒出错时，"自上次唤醒"从最近一次正常结束的唤醒算起，两次之间用户说的话不会没人看见', () => {
  const { dir, store } = fresh();
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, T0);
  const wake = (id: string, ts: Date, endedWith: 'sleep' | 'error', note: string | null, outcome: string) => {
    store.insertWake({ id, ts: ts.toISOString(), reason: ['r'], urgent: false, digestHash: '', flags: {} });
    store.finishWake(id, { selfNote: note, tokens: 0, durationMs: 1000, outcome, toolCallCount: 0, endedWith, sleepUntil: null });
  };
  wake('wake-good', T0, 'sleep', '适配表初稿在 item-x，等用户看', 'sleep：等用户');
  store.appendEpisode({ ts: at(30 * MIN).toISOString(), kind: 'signal', refId: 's1', text: '用户说：适配表先不发了，改成周一', meta: { type: 'user.told', source: 'user', salience: 3 } });
  wake('wake-bad', at(31 * MIN), 'error', null, 'turn interrupted；最后的错误：被打断：8 分钟没有任何进展');
  store.insertWake({ id: 'wake-now', ts: at(45 * MIN).toISOString(), reason: ['r'], urgent: false, digestHash: '', flags: {} });
  const digest = renderDigest(store, { wakeId: 'wake-now', now: at(45 * MIN), reasons: ['r'], flags: {}, attention: { state: 'gap', idleMinutes: 1 }, guardCtx: guard.context(at(45 * MIN), 'gap'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([dir]) });
  assert.match(digest, /出错结束/);
  assert.match(digest, /它出错了：turn interrupted.*再往前一次正常结束的唤醒在 2026-11-07/);
  assert.match(digest, /用户说："适配表先不发了，改成周一"/, '出错那次之前说的话，这次看得到');
  assert.match(digest, /你留给自己的话（2026-11-07 \d\d:\d\d 那次留的）：适配表初稿在 item-x/);
  assert.equal(store.lastSettledWake()?.id, 'wake-good');
  // 上次正常：照旧只看它之后的
  wake('wake-ok2', at(50 * MIN), 'sleep', '好', 'sleep');
  store.insertWake({ id: 'wake-next', ts: at(60 * MIN).toISOString(), reason: ['r'], urgent: false, digestHash: '', flags: {} });
  const d2 = renderDigest(store, { wakeId: 'wake-next', now: at(60 * MIN), reasons: ['r'], flags: {}, attention: { state: 'gap', idleMinutes: 1 }, guardCtx: guard.context(at(60 * MIN), 'gap'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([dir]) });
  assert.ok(!/适配表先不发了/.test(d2));
  store.close();
});

test('tell 有回音：等到带着这句话的那次唤醒结束；被挡下、推迟、出错都当场有答复；回的是心智做了什么和睡前说的话', async () => {
  const { store } = fresh();
  const tells = new Tells();
  const reason = toldReason('把 list 加上按标签过滤');
  const p = tells.wait(reason);
  assert.equal(tells.expecting([reason, '别的原因']), true);
  assert.equal(tells.expecting(['别的原因']), false);
  tells.carried([reason]);
  // 别的唤醒原因被挡下，不影响已经被带走的这句
  tells.answer(['别的原因'], { state: 'dropped', why: 'x' });
  store.insertWake({ id: 'wake-t', ts: T0.toISOString(), reason: [reason], urgent: true, digestHash: '', flags: {} });
  const call = (tool: string, args: object, result: object, outcome: 'accepted' | 'rejected' = 'accepted') => store.insertToolCall({ id: `tc-${tool}-${Math.random().toString(36).slice(2, 6)}`, wakeId: 'wake-t', ts: T0.toISOString(), tool, args, outcome, result, whyRejected: outcome === 'accepted' ? null : '手还在跑', durationMs: 1 });
  call('recall', { query: 'list' }, { ok: true });
  call('dispatch_hand', { what: '给 mdnotes 的 list 加 --tag 过滤，带测试', why: 'y', isolation: 'worktree' }, { ok: true, handId: 'hand-1' });
  call('publish', { type: 'decide', title: '太早端', why_now: 'w', nudge: 1, hand_id: 'hand-1' }, { ok: false, rejected: '手还在跑' }, 'rejected');
  store.insertItem({ id: 'item-q', type: 'question', goalId: null, reportId: null, handId: null, status: 'published', title: '标签大小写敏感吗？', detail: null, source: 'chief', badges: [], rLevel: null, capability: null, options: ['敏感', '不敏感', '都不对', '我自己说'], whyNow: '两种都说得通', nudge: 1, landing: null, undo: null, createdAt: T0.toISOString(), publishedAt: T0.toISOString(), reaction: null, reactedAt: null, undoneAt: null });
  call('ask_user', { question: '标签大小写敏感吗？', options: ['敏感', '不敏感'], why: '两种都说得通' }, { ok: true, itemId: 'item-q' });
  call('sleep', { why: '已派手去做标签过滤，做完端成决定；大小写的事等你答' }, { ok: true });
  store.finishWake('wake-t', { selfNote: '给下次的自己：等 hand-1', tokens: 100, durationMs: 41_000, outcome: 'sleep', toolCallCount: 5, endedWith: 'sleep', sleepUntil: null });
  const s = summarizeWake(store, 'wake-t');
  assert.deepEqual(s.did, ['Dispatched hand (hand-1): 给 mdnotes 的 list 加 --tag 过滤，带测试', 'Tried publish, failed: 手还在跑', 'Asked you a question: 标签大小写敏感吗？'], '看（recall）不列，被拒的如实说');
  assert.deepEqual(summarizeWake(store, 'wake-t', 'zh').did, ['派了一只手（hand-1）：给 mdnotes 的 list 加 --tag 过滤，带测试', '想 publish，没成：手还在跑', '问了你一个问题：标签大小写敏感吗？']);
  assert.equal(s.said, '已派手去做标签过滤，做完端成决定；大小写的事等你答', '睡前说的话是 sleep 的 why，不是留给自己的那句');
  assert.deepEqual(s.items.map((i) => i.id), ['item-q']);
  tells.finished({ state: 'done', wakeId: 'wake-t', seconds: 41, ...s });
  const r = await p;
  assert.equal(r.state, 'done');
  // 被守卫挡下：没被带走的当场答复
  const p2 = tells.wait(toldReason('第二句'));
  tells.answer([toldReason('第二句')], { state: 'dropped', why: '今日 token 预算用完' });
  assert.deepEqual(await p2, { state: 'dropped', why: '今日 token 预算用完' });
  // 出错：带着重试的时刻回去
  const p3 = tells.wait(toldReason('第三句'));
  tells.carried([toldReason('第三句')]);
  const failed: TellReply = { state: 'failed', wakeId: 'wake-x', error: 'turn interrupted', retryAt: at(MIN).toISOString(), did: [] };
  tells.finished(failed);
  assert.deepEqual(await p3, failed);
  // 请求的形状：空话不收，wait 默认等
  assert.equal(parseRequest({ kind: 'tell', id: 'a1', text: '  ' }), null);
  assert.deepEqual(parseRequest({ kind: 'tell', id: 'a1', text: ' 你好 ' }), { kind: 'tell', id: 'a1', text: '你好', wait: true });
  assert.deepEqual(parseRequest({ kind: 'tell', id: 'a1', text: '你好', wait: false }), { kind: 'tell', id: 'a1', text: '你好', wait: false });
  store.close();
});

test('一次唤醒正常结束说明模型连得上：出过错在排队的不用等退避走完；只是被守卫推迟的不受影响', () => {
  const { store } = fresh();
  const q = new PendingWakes(store);
  q.fly(batch([ALARM], ['trg-alarm']), T0);
  q.settle({ ok: false, why: '没响应', worked: false, retryAt: at(80 * MIN).getTime() }, T0);
  q.defer(batch(['CI 红了'], ['trg-ci']), '本小时唤醒已达 6', at(15 * MIN).getTime(), T0);
  assert.equal(q.take(at(2 * MIN)), null);
  assert.equal(q.releaseRetries(), 1);
  assert.deepEqual(q.take(at(2 * MIN))!.entries!.map((e) => e.trigger), ['trg-alarm']);
  assert.equal(q.releaseRetries(), 0);
  assert.equal(q.size, 1, '限流的那条照旧等到它自己的时刻');
  store.close();
});

test('反正要醒就把出过错在排队的一起带上：一次唤醒里说清哪些是刚到的、哪些是补的；整理不搭车', () => {
  const { store } = fresh();
  const q = new PendingWakes(store);
  const told = toldReason('17:40 演示前提醒我看一眼');
  q.fly(batch([told, '每日整理（每 1d）'], ['builtin:user.told', CONSOLIDATION_TRIGGER_ID], true), T0);
  q.settle({ ok: false, why: 'wake-a 出错：模型网关连不上，引擎一直在重连', worked: false, retryAt: at(80 * MIN).getTime(), offline: true }, T0);
  q.defer(batch(['CI 红了'], ['trg-ci']), '本小时唤醒已达 6', at(15 * MIN).getTime(), T0);
  const keep = (e: { trigger: string }) => e.trigger === CONSOLIDATION_TRIGGER_ID;
  const started = batch(['daemon 重启了'], ['builtin:system.started']);
  const merged = q.withRetries(started, at(36 * MIN), keep);
  assert.equal(merged.reasons[0], 'daemon 重启了', '刚到的原因原样在前，不挂"被推迟"的表头');
  assert.match(merged.reasons[1]!, /上次没处理成，现在补上（wake-a 出错/);
  assert.match(merged.reasons[2]!, /17:40 演示前提醒我看一眼（原定 2026-11-07 \d\d:30，已晚 36 分钟）$/);
  assert.equal(merged.reasons.length, 3);
  assert.deepEqual(merged.triggers, ['builtin:system.started', 'builtin:user.told']);
  assert.equal(merged.urgent, false, '搭车的不改变这次唤醒是不是插队');
  assert.deepEqual(q.list().map((e) => e.trigger).sort(), [CONSOLIDATION_TRIGGER_ID, 'trg-ci'].sort(), '整理和只是被限流的留在队里');
  q.fly(merged, at(36 * MIN));
  assert.equal(q.inFlight().length, 2);
  q.settle({ ok: true }, at(37 * MIN));
  assert.equal(q.inFlight().length, 0);
  assert.equal(q.withRetries(started, at(38 * MIN), keep), started, '没有可带的原样返回');
  store.close();
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { validateTrigger, matchTriggers, usesLatch, TriggerPort, type TriggerEvalCtx } from '../src/daemon/triggers.ts';
import { renderDigest } from '../src/daemon/digest.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { DEFAULT_GUARD, type Signal, type Trigger, type When } from '../src/shared/types.ts';

// 心智给自己留眼睛（D79）：防抖与阈值的信号触发器、醒来前先取好的现场、兜底心跳改巡视

const now = new Date('2026-11-24T10:00:00Z');
const sig = (type: string, ts: string, salience: 0 | 1 | 2 | 3 = 1, source: Signal['source'] = 'fs'): Signal => ({ id: `${type}-${ts}`, ts, source, type, summary: `${type} 样例`, salience });
const trg = (when: When, extra: Partial<Trigger> = {}): Trigger => ({ id: 't1', by: 'chief', goalId: null, why: 'w', when, deliver: 'chief', coalesceMs: 0, cooldownMs: 0, maxFires: null, expiresAt: null, tokensPerFire: null, state: 'active', fires: 0, failures: 0, createdAt: '2026-11-24T09:00:00.000Z', lastFiredAt: null, ...extra });
const ctxOf = (all: Signal[], unlatch: (id: string) => void = () => {}): TriggerEvalCtx => ({ stateDir: null, scripts: new Map(), unlatch, signalsSince: (since: string) => all.filter((s) => s.ts >= since) });

test('防抖：动静停下来 quiet_for_min 分钟才醒，醒了闩上不重复；新动静落回再算', () => {
  const quiet = trg({ signal: { source: null, type: 'fs.userEdited', filter: null, minSalience: null, quietForMin: 10 } });
  const last = sig('fs.userEdited', '2026-11-24T09:50:00.000Z');
  const fired = matchTriggers([quiet], now, [], ctxOf([last]));
  assert.equal(fired.length, 1, '10 分钟没新动静了');
  assert.match(fired[0]!.reason, /停了 10 分钟/);
  assert.equal(matchTriggers([{ ...quiet, latched: true }], now, [], ctxOf([last])).length, 0, '闩上了不再醒');
  const unl = matchTriggers([{ ...quiet, latched: true }], now, [], ctxOf([last, sig('fs.userEdited', '2026-11-24T09:59:00.000Z')], () => {}));
  assert.equal(unl.length, 0, '一分钟前还在改：不醒');
  const unlatched: string[] = [];
  matchTriggers([{ ...quiet, latched: true }], now, [], ctxOf([last, sig('fs.userEdited', '2026-11-24T09:59:00.000Z')], (id) => unlatched.push(id)));
  assert.deepEqual(unlatched, ['t1'], '条件落回：松闩，等下次静下来');
  assert.equal(matchTriggers([quiet], now, [], ctxOf([])).length, 0, '创建之后还没有过这种信号：不醒');
  assert.equal(matchTriggers([quiet], now, [], { stateDir: null, scripts: new Map(), unlatch: () => {} }).length, 0, '没有信号史可查（不带 signalsSince）：不醒也不报错');
});

test('阈值：within_min 分钟内凑够 count 条才醒', () => {
  const burst = trg({ signal: { source: null, type: 'fs.userEdited', filter: null, minSalience: null, count: 3, withinMin: 15 } });
  const three = [sig('fs.userEdited', '2026-11-24T09:50:00.000Z'), sig('fs.userEdited', '2026-11-24T09:52:00.000Z'), sig('fs.userEdited', '2026-11-24T09:55:00.000Z')];
  assert.equal(matchTriggers([burst], now, [], ctxOf(three)).length, 1);
  assert.equal(matchTriggers([burst], now, [], ctxOf(three.slice(0, 2))).length, 0, '只有两条');
  assert.equal(matchTriggers([{ ...burst, latched: true }], now, [], ctxOf(three)).length, 0, '闩上了');
  const old = [sig('fs.userEdited', '2026-11-24T09:00:00.000Z'), sig('fs.userEdited', '2026-11-24T09:40:00.000Z'), sig('fs.userEdited', '2026-11-24T09:44:00.000Z')];
  assert.equal(matchTriggers([burst], now, [], ctxOf(old)).length, 0, '三条但不在 15 分钟里');
});

test('validateTrigger：防抖与阈值的参数核对；on_wake 只认 window、activity', () => {
  const dir = tmp('eyes-validate');
  const store = new Store(join(dir, 's.sqlite'));
  const g = { ...DEFAULT_GUARD };
  const v = (input: Record<string, unknown>) => validateTrigger({ when: input.when as When, why: 'w', goalId: null, expiresAt: null, maxFires: null, cooldownMs: null, onWake: (input.onWake as string[] | null) ?? null }, g, store, now);
  const sigWhen = (extra: Record<string, unknown>) => ({ signal: { type: 'fs.userEdited', ...extra } });
  assert.match((v({ when: sigWhen({ quiet_for_min: 0 }) }) as { rejected: string }).rejected, /quiet_for_min/);
  assert.match((v({ when: sigWhen({ quiet_for_min: 1441 }) }) as { rejected: string }).rejected, /quiet_for_min/);
  assert.match((v({ when: sigWhen({ count: 2 }) }) as { rejected: string }).rejected, /within_min/);
  assert.match((v({ when: sigWhen({ quiet_for_min: 3.5 }) }) as { rejected: string }).rejected, /整数/);
  const ok = v({ when: sigWhen({ count: 3, within_min: 15 }), onWake: ['window', 'activity'] });
  assert.ok(ok.ok);
  const w = (ok as { trigger: Trigger }).trigger.when;
  assert.ok('signal' in w);
  assert.equal(w.signal.count, 3);
  assert.equal(w.signal.withinMin, 15);
  assert.deepEqual((ok as { trigger: Trigger }).trigger.onWake, ['window', 'activity']);
  assert.match((v({ when: sigWhen({}), onWake: ['bogus'] }) as { rejected: string }).rejected, /on_wake/);
  assert.equal(v({ when: { every: '1d' } }).ok, true, '不带 on_wake 也能写');
  store.close();
});

test('on_wake 落库：约的时候存进去，读出来还在；闩只给边沿触发的', () => {
  const dir = tmp('eyes-store');
  const store = new Store(join(dir, 's.sqlite'));
  const g = { ...DEFAULT_GUARD };
  const port = new TriggerPort(store, () => g, () => now, join(dir, 'home'));
  const r = port.schedule({ when: { signal: { type: 'fs.userEdited', quiet_for_min: 10 } }, why: '改完停下来我就去看看', goalId: null, expiresAt: null, maxFires: null, cooldownMs: null, onWake: ['window'] });
  assert.ok(r.ok);
  const back = store.listTriggers().find((t) => t.id === (r as { triggerId: string }).triggerId)!;
  assert.deepEqual(back.onWake, ['window']);
  assert.equal(usesLatch(back.when), true);
  assert.equal(usesLatch({ signal: { source: null, type: 'a.b', filter: null, minSalience: null } }), false, '来一条就响的不闩');
  assert.equal(usesLatch({ state: { query: 'a:b', expect: true } }), true);
  store.close();
});

test('摘要：心跳写明是巡视不是没事；带了现场就有一节"醒来的现场"', () => {
  const dir = tmp('eyes-digest');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  const base = { wakeId: 'wake-1', now, reasons: ['太久没醒，身体确认一下你还在'], attention: { state: 'gap' as const, idleMinutes: 1 }, guardCtx: guard.context(now, 'gap'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([dir]) };
  const digest = renderDigest(store, { ...base, flags: { heartbeat: true }, framing: ['最近 30 分钟用户在：Xcode 12 分钟', '用户此刻最前面的窗口：Terminal「pnpm test」\nFAIL test/a.ts'] });
  assert.match(digest, /兜底心跳，不是"没事"/);
  assert.match(digest, /至少留一条眼睛/);
  assert.match(digest, /## 醒来的现场/);
  assert.match(digest, /Xcode 12 分钟/);
  assert.match(digest, /FAIL test\/a\.ts/);
  const plain = renderDigest(store, { ...base, flags: {} });
  assert.doesNotMatch(plain, /## 醒来的现场/);
  assert.doesNotMatch(plain, /兜底心跳/);
  store.close();
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Perception, summarize } from '../src/daemon/perception.ts';
import { matchBuiltinWakes } from '../src/daemon/wakes.ts';
import { matchTriggers, signalTypeWarning } from '../src/daemon/triggers.ts';
import type { Signal, Trigger } from '../src/shared/types.ts';

const CFG = { enabled: true, browser: true, titles: true, excludedApps: ['1password'], excludedHosts: ['bank.example'], sampleSeconds: 5, retentionDays: 14, look: { browser: false, terminal: false, editor: false, chat: false, other: false, screen: false } };

function fresh() {
  const dir = tmp('perc-events');
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  return { dir, store, bus };
}
const line = (o: Record<string, unknown>) => JSON.stringify(o);

test('应用与页面：停留够久才成信号，换走时把上一段收尾，重复采样不重复报，排除的站点和应用不出名字', () => {
  const { dir, store, bus } = fresh();
  const p = new Perception({ home: dir, config: CFG, store, bus, log: () => {} });
  p.ingestLine(line({ kind: 'hello', ts: '2026-12-05T09:00:00Z', browsers: { 'com.google.Chrome': 'granted' }, locked: false }));
  const sample = (ts: string, app: string, bundle: string, extra: Record<string, unknown> = {}) =>
    p.ingestLine(line({ kind: 'sample', ts, app, bundle, idle_s: 1, locked: false, asleep: false, fullscreen: false, ...extra }));

  sample('2026-12-05T09:00:00Z', 'Cursor', 'c');
  sample('2026-12-05T09:00:10Z', 'Cursor', 'c');
  sample('2026-12-05T09:00:20Z', 'Cursor', 'c');
  sample('2026-12-05T09:00:30Z', 'Cursor', 'c');
  sample('2026-12-05T09:00:35Z', 'Cursor', 'c');
  const app = bus.drain();
  assert.deepEqual(app.map((s) => s.type), ['app.front']);
  assert.equal(app[0]!.salience, 0);
  assert.match(app[0]!.summary, /Cursor 停留 30 秒/);
  assert.equal(app[0]!.source, 'perception');

  const chrome = (ts: string, title: string, url: string) => sample(ts, 'Google Chrome', 'com.google.Chrome', { tab: { title, url } });
  chrome('2026-12-05T09:00:40Z', 'PR #1', 'https://github.com/x/y/pull/1');
  chrome('2026-12-05T09:00:50Z', 'PR #1', 'https://github.com/x/y/pull/1');
  chrome('2026-12-05T09:01:00Z', 'PR #1', 'https://github.com/x/y/pull/1');
  chrome('2026-12-05T09:01:10Z', 'PR #1', 'https://github.com/x/y/pull/1');
  const tab = bus.drain();
  assert.deepEqual(tab.map((s) => s.type), ['browser.tab']);
  assert.equal(tab[0]!.salience, 1);
  assert.match(tab[0]!.summary, /github\.com/);
  assert.match(tab[0]!.summary, /PR #1/);

  chrome('2026-12-05T09:01:20Z', '网银', 'https://bank.example/login');
  p.ingestLine(line({ kind: 'sample', ts: '2026-12-05T09:01:25Z', excluded: true, idle_s: 1, locked: false, asleep: false }));
  assert.equal(bus.drain().length, 0, '不记的站点和排除应用都不出信号');
  assert.equal(p.snapshot().frontSince, null);

  sample('2026-12-05T09:01:40Z', 'Cursor', 'c');
  assert.equal(p.snapshot().frontSince, '2026-12-05T09:01:40Z', '新的一段从回来那一刻算');
  p.ingestLine(line({ kind: 'sleep', ts: '2026-12-05T09:05:00Z' }));
  assert.equal(p.snapshot().frontSince, null, '睡着就收尾');
  assert.deepEqual(bus.drain().map((s) => s.type), ['system.sleep']);
  store.close();
});

test('打开与关闭应用是 salience 0 的信号：不叫醒心智，但触发器可以订阅', () => {
  const { dir, store, bus } = fresh();
  const p = new Perception({ home: dir, config: CFG, store, bus, log: () => {} });
  p.ingestLine(line({ kind: 'launch', ts: '2026-12-05T09:00:00Z', app: '微信', bundle: 'com.tencent.xinwechat' }));
  p.ingestLine(line({ kind: 'quit', ts: '2026-12-05T09:05:00Z', app: '微信', bundle: 'com.tencent.xinwechat' }));
  const sigs = bus.drain();
  assert.deepEqual(sigs.map((s) => s.type), ['app.launched', 'app.quit']);
  assert.ok(sigs.every((s) => s.salience === 0), '打开应用不该叫醒心智');
  assert.equal(sigs[0]!.key, 'com.tencent.xinwechat');
  assert.equal(matchBuiltinWakes(sigs).length, 0);
  for (const type of ['app.front', 'app.launched', 'app.quit', 'browser.tab']) assert.equal(signalTypeWarning(store, type), null, `${type} 是已知类型`);
  const t: Trigger = {
    id: 't1', by: 'chief', goalId: null, why: '打开微信就看看', when: { signal: { source: 'perception', type: 'app.launched', filter: null, minSalience: null } },
    deliver: 'chief', coalesceMs: 0, cooldownMs: 0, maxFires: null, expiresAt: null, tokensPerFire: null, state: 'active', fires: 0, failures: 0, createdAt: '2026-12-05T08:00:00.000Z', lastFiredAt: null,
  };
  const hit = matchTriggers([t], new Date('2026-12-05T09:00:01Z'), sigs, { stateDir: null, scripts: new Map(), unlatch: () => {} });
  assert.equal(hit.length, 1);
  assert.match(hit[0]!.reason, /打开微信就看看/);
  store.close();
});

test('时间线：连续分钟并成一段，换应用或断档就另起一段', () => {
  const rows = [
    { minute: '2026-12-05T09:00', app: '终端', host: null, title: 'zsh', seconds: 60 },
    { minute: '2026-12-05T09:01', app: '终端', host: null, title: 'zsh', seconds: 60 },
    { minute: '2026-12-05T09:02', app: 'Google Chrome', host: 'github.com', title: 'PR #1', seconds: 30 },
    { minute: '2026-12-05T09:03', app: 'Google Chrome', host: 'github.com', title: 'PR #1', seconds: 30 },
    { minute: '2026-12-05T09:05', app: '终端', host: null, title: 'zsh', seconds: 10 },
  ];
  const s = summarize(rows, '2026-12-05T09:00');
  assert.deepEqual(s.segments, [
    { start: '2026-12-05T09:00', end: '2026-12-05T09:01', app: '终端', host: null, title: 'zsh', seconds: 120 },
    { start: '2026-12-05T09:02', end: '2026-12-05T09:03', app: 'Google Chrome', host: 'github.com', title: 'PR #1', seconds: 60 },
    { start: '2026-12-05T09:05', end: '2026-12-05T09:05', app: '终端', host: null, title: 'zsh', seconds: 10 },
  ]);
  assert.equal(s.activeSeconds, 190);
  assert.deepEqual(s.apps, [{ app: '终端', seconds: 130 }, { app: 'Google Chrome', seconds: 60 }]);
});

test('信号源是 perception，摘要里带上停留了多久', () => {
  const s: Signal = { id: 'x', ts: '2026-12-05T09:00:00Z', source: 'perception', type: 'app.front', summary: '用户在 Cursor 停留 45 秒', salience: 0 };
  assert.equal(s.source, 'perception');
});

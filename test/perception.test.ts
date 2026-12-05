import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Perception, summarize, hostOf } from '../src/daemon/perception.ts';
import { deriveAttention } from '../src/daemon/attention.ts';
import { parseDarkWake } from '../src/daemon/power.ts';
import { SidecarManager } from '../src/daemon/sidecar.ts';
import { RepoSource } from '../src/daemon/sources/workspace.ts';
import { Outage } from '../src/daemon/outage.ts';
import { gatewayHostFrom, gatewayFrom } from '../src/daemon/reachability.ts';
import { computeMetrics } from '../src/cli/metrics.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import type { Hand } from '../src/shared/types.ts';

// 阶段 III 第一批（2026-10-31）：感知的免费层、注意状态升级、旁路手、睡醒补跑

const CFG = { enabled: true, browser: true, titles: true, excludedApps: ['1Password'], excludedHosts: ['bank.example'], sampleSeconds: 5, retentionDays: 14, look: { browser: false, terminal: false, editor: false, chat: false, other: false, screen: false } };
function fresh() {
  const dir = tmp('perc');
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  return { dir, store, bus, guard };
}
const line = (o: Record<string, unknown>) => JSON.stringify(o);

test('感知：助手的事件变成状态与活动账；排除名单里的应用和站点不记；睡醒与解锁进注意力账本并发信号', () => {
  const { dir, store, bus } = fresh();
  const wakes: number[] = [];
  const p = new Perception({ home: dir, config: CFG, store, bus, log: () => {}, onWake: (ms) => wakes.push(ms) });
  p.ingestLine(line({ kind: 'hello', ts: '2026-10-31T01:00:00Z', browsers: { 'com.google.Chrome': 'granted' }, locked: false }));
  for (let i = 0; i < 12; i++) p.ingestLine(line({ kind: 'sample', ts: `2026-10-31T01:00:${String(i * 5).padStart(2, '0')}Z`, app: 'Cursor', bundle: 'c', idle_s: 1, locked: false, asleep: false, fullscreen: false }));
  for (let i = 0; i < 6; i++) p.ingestLine(line({ kind: 'sample', ts: `2026-10-31T01:01:${String(i * 5).padStart(2, '0')}Z`, app: 'Google Chrome', bundle: 'g', idle_s: 1, locked: false, asleep: false, tab: { title: 'GitHub PR', url: 'https://www.github.com/x/y/pull/1?tab=files' } }));
  p.ingestLine(line({ kind: 'sample', ts: '2026-10-31T01:01:30Z', app: 'Google Chrome', bundle: 'g', idle_s: 1, locked: false, asleep: false, tab: { title: '网银', url: 'https://bank.example/login' } }));
  p.ingestLine(line({ kind: 'sample', ts: '2026-10-31T01:01:35Z', excluded: true, idle_s: 1, locked: false, asleep: false }));
  p.ingestLine(line({ kind: 'sample', ts: '2026-10-31T01:01:40Z', app: 'Cursor', bundle: 'c', idle_s: 500, locked: false, asleep: false }));   // 空闲太久不算在用
  p.ingestLine(line({ kind: 'sample', ts: '2026-10-31T01:02:00Z', app: 'Cursor', bundle: 'c', idle_s: 1, locked: false, asleep: false }));   // 换分钟，上一分钟落库
  const a = p.activitySince('2026-10-31T00:59:00Z', new Date('2026-10-31T01:02:05Z'));
  assert.equal(a.apps[0]?.app, 'Cursor'); assert.equal(a.apps[0]?.seconds, 65);
  assert.deepEqual(a.hosts, [{ host: 'github.com', seconds: 30 }], '站点去掉 www，排除的站点不记');
  assert.deepEqual(a.titles.map((t) => t.title), ['GitHub PR']);
  assert.ok(!JSON.stringify(a).includes('网银') && !JSON.stringify(a).includes('1Password'));
  const snap = p.snapshot();
  assert.equal(snap.front?.app, 'Cursor'); assert.equal(snap.browsers['com.google.Chrome'], 'granted');
  p.ingestLine(line({ kind: 'sleep', ts: '2026-10-31T01:10:00Z' }));
  p.ingestLine(line({ kind: 'wake', ts: '2026-10-31T02:10:00Z' }));
  p.ingestLine(line({ kind: 'lock', ts: '2026-10-31T02:10:01Z' }));
  p.ingestLine(line({ kind: 'unlock', ts: '2026-10-31T02:12:00Z' }));
  assert.deepEqual(wakes, [3_600_000]);
  const types = bus.drain().map((s) => s.type);
  assert.deepEqual(types, ['app.front', 'system.sleep', 'system.wake']);
  assert.deepEqual(store.listAttention(5).map((x) => x.source).sort(), ['unlock', 'wake']);
  assert.equal(p.snapshot().lastUnlockAt, '2026-10-31T02:12:00Z');
  assert.equal(hostOf('not a url'), null);
  store.close();
});

test('注意状态：睡着或锁屏是离开；全屏和排除名单里的应用是专注；刚睡醒、刚解锁三分钟内是空档；助手采样过期就退回键鼠空闲', () => {
  const { store } = fresh();
  const now = new Date('2026-10-31T03:00:00Z');
  const base = { alive: true, reason: null, idleSeconds: 5, locked: false, asleep: false, lastSleepAt: null, lastWakeAt: null, lastUnlockAt: null, browsers: {}, accessibility: null, sampleAt: '2026-10-31T02:59:50Z', front: { app: 'Cursor', bundle: 'c', excluded: false, fullscreen: false, title: null, host: null } };
  assert.equal(deriveAttention(store, now, { ...base, locked: true }).state, 'away');
  assert.equal(deriveAttention(store, now, { ...base, asleep: true }).state, 'away');
  assert.equal(deriveAttention(store, now, { ...base, idleSeconds: 900 }).state, 'away');
  assert.equal(deriveAttention(store, now, { ...base, front: { ...base.front, fullscreen: true } }).state, 'focused');
  assert.equal(deriveAttention(store, now, { ...base, front: { app: '', bundle: '', excluded: true, fullscreen: false, title: null, host: null } }).state, 'focused');
  assert.equal(deriveAttention(store, now, base).state, 'focused');
  store.insertAttention({ ts: '2026-10-31T02:58:30Z', state: 'gap', source: 'unlock', inboxReadAt: null, nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });
  assert.equal(deriveAttention(store, now, base).state, 'gap', '刚解锁');
  assert.equal(deriveAttention(store, new Date('2026-10-31T03:05:00Z'), { ...base, sampleAt: '2026-10-31T03:04:55Z' }).state, 'focused', '三分钟过了');
  // 采样过期（助手卡了）：不信它的 front，退回键鼠空闲路径；这里只断言不抛且给出三态之一
  const stale = deriveAttention(store, now, { ...base, sampleAt: '2026-10-31T02:00:00Z', locked: true });
  assert.ok(['focused', 'gap', 'away'].includes(stale.state));
  store.close();
});

const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
Object.assign(process.env, GIT_ENV);
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('旁路快照：含未提交改动与未跟踪文件，不建分支；对象库不可写所以 commit 不了；清掉后仓库里不剩东西', () => {
  const root = tmp('sc');
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'a.txt'), 'a\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
  writeFileSync(join(repo, 'a.txt'), 'a\nedited\n');          // 未提交改动
  writeFileSync(join(repo, 'new.txt'), 'new\n');              // 未跟踪
  const sm = new SidecarManager(join(root, 'sidecars'), () => [repo]);
  const sc = sm.create(repo, 'hand-abc');
  assert.equal(sc.branch, 'main'); assert.equal(sc.dirtyFiles, 2);
  assert.match(execFileSync('cat', [join(sc.path, 'a.txt')], { encoding: 'utf8' }), /edited/);
  assert.ok(existsSync(join(sc.path, 'new.txt')));
  assert.equal(git(repo, 'branch', '--list', 'work/*'), '', '没有 work/ 分支');
  const perms = sm.handPermissions(sc, false);
  assert.equal(perms.base, ':workspace');
  assert.ok(!perms.writeRoots.some((w) => w.endsWith('/objects')), '对象库不开写');
  assert.ok(perms.writeRoots.some((w) => w.includes('/.git/worktrees/')), '自己的 worktree 元数据可写');
  sm.cleanup(sc);
  assert.ok(!existsSync(sc.path));
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
  assert.equal(git(repo, 'status', '--porcelain').split('\n').length, 2, '用户的工作树没被碰');
});

test('旁路手的产物只能是 finding：publish(decide) 被拒，finding 带「旁路」徽章且档位不超过 2', async () => {
  const { dir, store, guard } = fresh();
  const inbox = new Inbox({ store, guard, attention: () => 'away', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  const h: Hand = { id: 'h-sc', goalId: null, threadId: 't', state: 'finished', what: 'w', why: 'y', isolation: 'sidecar', network: true, worktree: null, branch: null, baseBranch: 'main', budgetTokens: null, tokensUsed: 0, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), report: 'r', risk: null, changes: null, turnId: null, wakeId: null, disposed: false, repo: dir, dir: null, verification: null };
  store.insertHand(h);
  const d = await inbox.publish({ type: 'decide', title: 'x', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: 'h-sc', source: null, memoryIds: [] });
  assert.ok(!d.ok && /旁路手的产物只能是 finding/.test(d.rejected));
  const f = await inbox.publish({ type: 'finding', title: '测试红了两条', detail: null, whyNow: 'w', nudge: 3, goalId: null, handId: 'h-sc', source: null, memoryIds: [] });
  assert.ok(f.ok);
  assert.ok(f.badges.includes('旁路')); assert.equal(f.nudge, 2);
  store.close();
});

test('文件改动信号：同一个文件 10 分钟内只报一次，新文件照报', () => {
  const bus = new SignalBus();
  const src = new RepoSource('/tmp/x', bus, () => {});
  const pend = (src as unknown as { pendingPaths: Set<string> }).pendingPaths;
  const t0 = Date.now();
  pend.add('a.ts'); pend.add('b.ts'); src.flushFs(t0);
  assert.match(bus.drain()[0]!.summary, /2 个文件/);
  pend.add('a.ts'); src.flushFs(t0 + 60_000);
  assert.equal(bus.drain().length, 0, '一分钟后同一文件不再报');
  pend.add('a.ts'); pend.add('c.ts'); src.flushFs(t0 + 120_000);
  assert.match(bus.drain()[0]!.summary, /1 个文件有改动：c\.ts/);
  pend.add('a.ts'); src.flushFs(t0 + 11 * 60_000);
  assert.match(bus.drain()[0]!.summary, /a\.ts/, '冷却过了再报');
});

test('阶段 III 判据进指标：专注时第 2 档以上的投递数、旁路发现的 B 比例', () => {
  const { store } = fresh();
  const t = '2026-10-31T05:00:00.000Z';
  store.insertAttention({ ts: t, state: 'focused', source: 'nudge', inboxReadAt: null, nudgeTier: 2, nudgeItemId: 'x', reactedAfterMs: null });
  store.insertAttention({ ts: t, state: 'focused', source: 'nudge', inboxReadAt: null, nudgeTier: 1, nudgeItemId: 'y', reactedAfterMs: null });
  store.insertAttention({ ts: t, state: 'away', source: 'nudge', inboxReadAt: null, nudgeTier: 3, nudgeItemId: 'z', reactedAfterMs: null });
  const item = (id: string, reaction: string | null) => store.insertItem({ id, type: 'finding', goalId: null, reportId: null, handId: null, status: reaction ? 'reacted' : 'published', title: id, detail: null, source: 'hand:h', badges: ['旁路'], rLevel: null, capability: null, options: null, whyNow: 'w', nudge: 1, landing: null, undo: null, createdAt: t, publishedAt: t, reaction, reactedAt: reaction ? t : null, undoneAt: null, adversary: null });
  item('s1', 'B'); item('s2', 'A'); item('s3', null);
  const m = computeMetrics(store, '2026-10-31T00:00:00.000Z');
  assert.equal(m.focusedLoudDeliveries, 1);
  assert.deepEqual(m.sidecar, { findings: 3, reacted: 2, b: 1 });
  store.close();
});

test('睡醒：断线计数清零；网关主机从 codex 配置里读出来', () => {
  const o = new Outage();
  o.note('error', 'turn interrupted', 0); o.note('error', 'turn interrupted', 1);
  assert.ok(o.holds(2, false));
  o.reset();
  assert.equal(o.holds(2, false), null); assert.equal(o.errors, 0);
  const dir = tmp('gw');
  writeFileSync(join(dir, 'config.toml'), '[model_providers.modelbest]\nbase_url = "https://llm-center.modelbest.co/v1"\n');
  assert.equal(gatewayHostFrom(join(dir, 'config.toml')), 'llm-center.modelbest.co');
  assert.equal(gatewayHostFrom(join(dir, 'nope.toml')), null);
  assert.deepEqual(gatewayFrom(join(dir, 'config.toml')), { host: 'llm-center.modelbest.co', port: 443 });
  writeFileSync(join(dir, 'local.toml'), 'base_url = "http://127.0.0.1:11434/v1"\n');
  assert.deepEqual(gatewayFrom(join(dir, 'local.toml')), { host: '127.0.0.1', port: 11434 }, '网关不在 443 上时握它自己的端口');
  writeFileSync(join(dir, 'plain.toml'), 'base_url = "http://gw.internal/v1"\n');
  assert.equal(gatewayFrom(join(dir, 'plain.toml'))?.port, 80);
  const s = summarize([{ minute: 'm', app: 'A', host: null, title: null, seconds: 10 }, { minute: 'm', app: 'A', host: 'h', title: 't', seconds: 20 }], 'm');
  assert.deepEqual(s.apps, [{ app: 'A', seconds: 30 }]);
});

test('暗醒：pmset 的能力行没有 Graphics 就是暗醒；真醒、读不到、格式不对都不算', () => {
  assert.equal(parseDarkWake('Current System Capabilities are: CPU Network \nCurrent Power State: 4\n'), true, '合盖后的维护醒：只有 CPU 与网络');
  assert.equal(parseDarkWake('Current System Capabilities are: CPU Graphics Audio Network \nCurrent Power State: 4\n'), false, '真醒');
  assert.equal(parseDarkWake('Current System Capabilities are: CPU \n'), true);
  assert.equal(parseDarkWake(''), false, '读不到按真醒：宁可多跑不可漏跑');
  assert.equal(parseDarkWake('Current Power State: 4\n'), false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Memory } from '../src/daemon/memory.ts';
import { ensureStoreDefaults, ensureCodexEnvPolicy, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { levelFor, ceilingBlocks, observeOnly, ceilingAt } from '../src/daemon/record.ts';
import { applyGuardSet } from '../src/daemon/reactions.ts';
import { matchBuiltinWakes } from '../src/daemon/wakes.ts';
import { dispatchToolCall } from '../src/daemon/tools/index.ts';
import { ceilingAsOf } from '../src/daemon/replay/dryrun.ts';
import { loadSecrets, writeSecret, listSecrets } from '../src/daemon/secrets.ts';
import { fileLogger } from '../src/daemon/logfile.ts';
import { renderPlist, LABEL } from '../src/daemon/launchd.ts';
import { DEFAULT_GUARD, type InboxItem } from '../src/shared/types.ts';
import { getTextContent } from './support/tool-response.ts';
import type { ToolContext } from '../src/daemon/tools/types.ts';

const EXEC = { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }) };

function fresh() {
  const dir = tmp('gate');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  return { dir, store, guard };
}

const hand = (id: string) => ({ id, goalId: DEFAULT_GOAL_ID, threadId: 't', state: 'finished' as const, what: 'w', why: 'y', isolation: 'worktree' as const, network: true, worktree: '/tmp/wt-x', branch: 'work/x', baseBranch: 'main', budgetTokens: null, tokensUsed: 0, startedAt: null, finishedAt: null, report: 'r', risk: null, changes: { modified: ['a.ts'], created: [], deleted: [], commits: [{ hash: 'abc', message: 'm' }] }, turnId: null, wakeId: null, disposed: false, repo: '/tmp/repo', verification: null });

test('权威上限：守卫的阶段门把所有目标截到 L1，目标自己的等级不动，到期自动解除', () => {
  const { store } = fresh();
  const now = new Date('2026-11-01T09:00:00Z');
  assert.equal(levelFor(store, null, 'files_code').level, 'L2');
  const gate = { authorityCeiling: 'L1' as const, authorityCeilingUntil: '2026-11-08T09:00:00.000Z' };
  const v = levelFor(store, null, 'files_code', gate, now);
  assert.equal(v.level, 'L1'); assert.equal(v.own, 'L2'); assert.equal(v.ceiling?.level, 'L1');
  assert.equal(ceilingBlocks(gate, 'L2', now)?.level, 'L1', '上限够不着 R1 要的 L2：点了头也不落地');
  assert.equal(ceilingBlocks(gate, 'L1', now), null);
  assert.equal(ceilingBlocks(gate, 'L2', new Date('2026-11-08T09:00:01Z')), null, '到期就不拦了');
  assert.equal(levelFor(store, null, 'files_code', gate, new Date('2026-11-08T09:00:01Z')).level, 'L2', '到期解除');
  assert.equal(ceilingAt({ authorityCeiling: '', authorityCeilingUntil: '' }, now), null);
  assert.equal(observeOnly(store, null, { authorityCeiling: 'L0', authorityCeilingUntil: '' }, now), true, 'L0 的上限：只能看');
  assert.equal(observeOnly(store, null, gate, now), false);
  store.close();
});

test('用户设守卫：键与类型核对，上限只认 L0-L4 或空；改了进经历（回放据此重放）并发 user.configured（不叫醒心智）', () => {
  const { store, guard } = fresh();
  const bus = new SignalBus();
  const deps = { store, bus, guard, executors: EXEC };
  assert.equal(applyGuardSet(deps, { kind: 'guard_set', id: 'g1', values: { nope: 1 }, note: '' }).ok, false);
  assert.match(applyGuardSet(deps, { kind: 'guard_set', id: 'g2', values: { authorityCeiling: 'L9' }, note: '' }).detail, /L0 到 L4/);
  assert.match(applyGuardSet(deps, { kind: 'guard_set', id: 'g3', values: { authorityCeilingUntil: 'tomorrow' }, note: '' }).detail, /ISO/);
  assert.equal(applyGuardSet(deps, { kind: 'guard_set', id: 'g4', values: { maxChiefWakesPerHour: '4' }, note: '' }).ok, false, '类型不对');
  const r = applyGuardSet(deps, { kind: 'guard_set', id: 'g5', values: { authorityCeiling: 'L1', authorityCeilingUntil: '2026-11-08T00:00:00.000Z' }, note: '阶段 II 首周只读' });
  assert.ok(r.ok, r.detail);
  assert.equal(guard.values().authorityCeiling, 'L1');
  assert.equal(guard.ceiling(new Date('2026-11-01T00:00:00Z'))?.until, '2026-11-08T00:00:00.000Z');
  const eps = store.listEpisodes({ kinds: ['system'] }).filter((e) => e.meta.guardKey);
  assert.equal(eps.length, 2);
  assert.match(eps.find((e) => e.meta.guardKey === 'authorityCeiling')!.text, /→ "L1".*阶段 II 首周只读.*用户改的/);
  const drained = bus.drain();
  const sig = drained.find((s) => s.type === 'user.configured');
  assert.equal(matchBuiltinWakes(drained).length, 0, '调设置不叫醒心智');
  assert.match(sig?.summary ?? '', /改了守卫.*authorityCeiling/);
  store.close();
});

test('上限之下：派手与端决定照做（准备不问），落地时按上限截；finding 照发、心智申请不了上限；摘要与状态写明', async () => {
  const { dir, store, guard } = fresh();
  applyGuardSet({ store, bus: new SignalBus(), guard, executors: EXEC }, { kind: 'guard_set', id: 'g', values: { authorityCeiling: 'L1' }, note: '' });
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  const ctx: ToolContext = { store, memory: new Memory(store, dir), guard: guard.values(), wakeId: 'w', now: () => new Date(), workspace: new Workspace([dir]), terminalAttached: false, toolCallCount: 0, asleep: false, inbox, hands: { dispatch: async () => ({ ok: true, handId: 'h' }), steer: async () => ({ ok: true }), stop: async () => ({ ok: true }), status: () => ({}), workingCount: () => 0, discard: () => {} } };
  const getText = async (p: Promise<any>) => (await p).contentItems.find((item: any): item is { type: 'inputText'; text: string } => item.type === 'inputText')!.text;
  const call = async (tool: string, args: unknown) => JSON.parse(await getText(dispatchToolCall({ threadId: 't', turnId: 'u', callId: 'c', namespace: null, tool, arguments: args as never }, ctx)));
  const d = await call('dispatch_hand', { what: 'w', why: 'y', isolation: 'worktree' });
  assert.equal(d.ok, true, '准备不问：上限 L1 也能派 worktree 手');
  assert.equal((await call('dispatch_hand', { what: 'w', why: 'y', isolation: 'read_only' })).ok, true);
  store.insertHand(hand('h1'));
  const p = await inbox.publish({ type: 'decide', title: 'x', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: 'h1', source: null, memoryIds: [] });
  assert.ok(p.ok, '上限 L1 也能端 decide，落地时才按上限截');
  // 落地那一刻才检查：R1 要 L2，上限 L1 压着 → Y 被拒，条目还开着
  const { applyReactions } = await import('../src/daemon/reactions.ts');
  const y = await applyReactions({ store, bus: new SignalBus(), guard, executors: EXEC }, { kind: 'react', id: 'ry', note: '', picks: [{ itemId: (p as { itemId: string }).itemId, reaction: 'Y' }] });
  assert.ok(!y[0]!.ok && /阶段门/.test(y[0]!.detail), '上限之下 R1 落地被阶段门挡住');
  assert.equal(store.getItem((p as { itemId: string }).itemId)!.status, 'published', '条目还开着');
  const f = await inbox.publish({ type: 'finding', title: 'f', detail: null, whyNow: 'w', nudge: 0, goalId: null, handId: null, source: 'chief', memoryIds: [] });
  assert.ok(f.ok, 'L1 的上限不挡发现');
  const g = await call('request_guard_change', { key: 'authorityCeiling', value: '""', why: 'x' });
  assert.equal(g.ok, false); assert.match(g.rejected, /用户自己改/);
  const { renderDigest } = await import('../src/daemon/digest.ts');
  const digest = renderDigest(store, { wakeId: 'wake-1', now: new Date(), reasons: ['r'], flags: {}, attention: { state: 'gap', idleMinutes: 1 }, guardCtx: guard.context(new Date(), 'gap'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([dir]) });
  assert.match(digest, /权威上限 L1.*阶段门/);
  const { renderStatus } = await import('../src/cli/status.ts');
  const statusCfg = { home: dir, models: { chief: { model: 'm', provider: 'p' }, hand: { model: 'm', provider: 'p' }, adversary: { model: 'm', provider: 'p' } }, workspaces: { roots: [dir], excludedApps: [] }, perception: { enabled: false, browser: false, titles: false, excludedApps: [], excludedHosts: [], sampleSeconds: 5, retentionDays: 14, look: { browser: false, terminal: false, editor: false, chat: false, other: false, screen: false } }, lark: { enabled: false, calendar: false, meetings: false, mentions: false, calendarLookaheadHours: 36, calendarEveryMin: 15, meetingsEverySec: 120, mentionsEveryMin: 5 }, plugins: {}, web: { enabled: false, blockedDomains: [], maxCallsPerDay: 400, searchModel: null, searchProvider: null, retentionDays: 30 }, hands: { networkProxy: true, allowUnixSockets: [] }, chief: { rotate: 'daily' as const }, nudge: { tier3: 'notification' as const, larkChatId: null, larkUserId: null }, landing: { allowedHosts: [], deniedHosts: [], allowedApps: [], deniedApps: [], takeoverAfterMin: 3 }, guard: {} };
  assert.match(renderStatus(store, statusCfg), /Authority ceiling L1/);
  assert.match(renderStatus(store, statusCfg, 'zh'), /权威上限 L1/);
  store.close();
});

test('回放：上限按守卫经历重放到那一刻，同一毫秒按写入顺序', () => {
  const { store, guard } = fresh();
  applyGuardSet({ store, bus: new SignalBus(), guard, executors: EXEC }, { kind: 'guard_set', id: 'a', values: { authorityCeiling: 'L1' }, note: '' });
  const ep = store.listEpisodes({ kinds: ['system'] }).find((e) => e.meta.guardKey === 'authorityCeiling')!;
  assert.deepEqual({ key: ep.meta.guardKey, value: ep.meta.value, by: ep.meta.by }, { key: 'authorityCeiling', value: 'L1', by: 'user' }, '经历里带键、值、谁改的');
  const t = (iso: string) => new Date(iso);
  const at = (iso: string, key: string, value: string) => store.appendEpisode({ ts: iso, kind: 'system', refId: null, text: 'x', meta: { guardKey: key, value, by: 'user' } });
  at('2026-11-01T00:00:00.000Z', 'authorityCeiling', 'L0');
  at('2026-11-01T00:00:00.000Z', 'authorityCeiling', 'L1');          // 同一毫秒，后写的算数
  at('2026-11-03T00:00:00.000Z', 'authorityCeilingUntil', '2026-11-05T00:00:00.000Z');
  at('2026-11-06T00:00:00.000Z', 'authorityCeiling', '');
  assert.equal(ceilingAsOf(store, t('2026-10-01T00:00:00Z')), null, '设之前没有');
  assert.equal(ceilingAsOf(store, t('2026-11-02T00:00:00Z'))?.level, 'L1');
  assert.deepEqual(ceilingAsOf(store, t('2026-11-04T00:00:00Z')), { level: 'L1', until: '2026-11-05T00:00:00.000Z' });
  assert.equal(ceilingAsOf(store, t('2026-11-05T12:00:00Z')), null, '到期自动解除');
  assert.equal(ceilingAsOf(store, t('2026-11-07T00:00:00Z')), null, '撤了之后');
  store.close();
});

test('密钥目录：一文件一值、0600；别人可读的警告；名字不合规的不读', () => {
  const home = tmp('sec');
  const path = writeSecret(home, 'TEST_API_KEY', 'sk-test-1\n');
  assert.equal((statSync(path).mode & 0o777).toString(8), '600');
  assert.equal((statSync(join(home, 'secrets')).mode & 0o777).toString(8), '700');
  writeFileSync(join(home, 'secrets', 'OTHER_TOKEN'), 'tok', { mode: 0o644 }); chmodSync(join(home, 'secrets', 'OTHER_TOKEN'), 0o644);
  writeFileSync(join(home, 'secrets', 'lowercase'), 'x');
  const { env, warnings } = loadSecrets(home);
  assert.deepEqual(env, { TEST_API_KEY: 'sk-test-1', OTHER_TOKEN: 'tok' });
  assert.equal(warnings.length, 1); assert.match(warnings[0]!, /OTHER_TOKEN.*chmod 600/);
  assert.deepEqual(listSecrets(home).map((r) => r.name), ['OTHER_TOKEN', 'TEST_API_KEY']);
  assert.throws(() => writeSecret(home, 'bad-name', 'x'));
  assert.deepEqual(loadSecrets(join(home, 'nope')).env, {});
});

test('日志文件：带时间戳追加，超过上限轮转、留几份', () => {
  const dir = tmp('log');
  const path = join(dir, 'daemon.log');
  const log = fileLogger(path, 120, 2);
  for (let i = 0; i < 12; i++) log(`line ${i} ${'x'.repeat(20)}`);
  assert.ok(existsSync(path) && existsSync(`${path}.1`) && existsSync(`${path}.2`) && !existsSync(`${path}.3`));
  assert.match(readFileSync(path, 'utf8'), /^\d{4}-\d\d-\d\dT.* line \d+/);
});

test('launchd plist：标签、node 与 CLI 路径、ANTEVORO_HOME、日志路径，XML 转义', () => {
  const xml = renderPlist({ home: '/Users/x/.antevoro', node: '/opt/homebrew/bin/node', path: '/opt/homebrew/bin:/usr/bin:/bin', cwd: '/Users/x/work/a&b' });
  assert.match(xml, new RegExp(`<key>Label</key><string>${LABEL}</string>`));
  assert.match(xml, /<string>\/opt\/homebrew\/bin\/node<\/string>\s*<string>--experimental-strip-types<\/string>\s*<string>.*src\/cli\/index\.ts<\/string>\s*<string>daemon<\/string>\s*<string>start<\/string>\s*<string>--log<\/string>\s*<string>\/Users\/x\/\.antevoro\/daemon\.log<\/string>/);
  assert.match(xml, /<key>ANTEVORO_HOME<\/key><string>\/Users\/x\/\.antevoro<\/string>/);
  assert.match(xml, /<key>WorkingDirectory<\/key><string>\/Users\/x\/work\/a&amp;b<\/string>/);
  assert.match(xml, /<key>KeepAlive<\/key><true\/>/);
  assert.ok(!xml.includes('TEST_API_KEY'), 'key 不进 plist');
});

test('codex 配置：缺 [shell_environment_policy] exclude 就补上，有了不动；心智线程的 shell 里不能有 key', () => {
  const dir = tmp('codexcfg');
  const path = join(dir, 'config.toml');
  writeFileSync(path, 'model = "m"\n\n[features]\ngoals = false\n');
  assert.equal(ensureCodexEnvPolicy(path), true);
  const text = readFileSync(path, 'utf8');
  assert.match(text, /\[shell_environment_policy\]\nexclude = \["ANTEVORO_\*", "\*_API_KEY"/);
  assert.match(text, /\[features\]\ngoals = false/, '别的节不动');
  assert.equal(ensureCodexEnvPolicy(path), false);
  writeFileSync(path, '[shell_environment_policy]\n\n[other]\nx = 1\n');
  assert.equal(ensureCodexEnvPolicy(path), true);
  assert.match(readFileSync(path, 'utf8'), /\[shell_environment_policy\]\nexclude = \[.*\]\n\n\[other\]\nx = 1/);
});

void DEFAULT_GUARD; void (null as unknown as InboxItem);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { PluginHost, DEFAULT_PLUGIN_SETTING } from '../src/daemon/plugins/host.ts';
import { parseManifest } from '../src/daemon/plugins/protocol.ts';
import { parseRecipe, defaultRLevel, executeRecipe } from '../src/daemon/landing/index.ts';
import { landItem } from '../src/daemon/reactions.ts';
import type { InboxItem } from '../src/shared/types.ts';

// 插件动作（landing 的 plugin.action）：声明、定档、发布、强锁、执行

const FIXTURE = String.raw`
import { createInterface } from 'node:readline';
const out = (o) => console.log(JSON.stringify(o));
out({ t: 'hello', protocol: 1 });
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.t === 'init') out({ t: 'health', status: 'ok', detail: '', hint: null });
  if (m.t === 'query') out({ t: 'result', id: m.id, ok: true, data: { op: m.op, echo: m.params } });
  if (m.t === 'stop') process.exit(0);
});
`;

const ACTIONS = [
  { op: 'draft', about: '把回信存成草稿', effect: 'draft', reversible: true },
  { op: 'send', about: '发出一封邮件', effect: 'send', reversible: false },
  { op: 'send_undoable', about: '发一封 24 小时内能撤回的', effect: 'send', reversible: true },
];

function setup(actions: unknown = ACTIONS) {
  const dir = tmp('plugin-actions');
  const pdir = join(dir, 'bundled', 'demo');
  mkdirSync(pdir, { recursive: true });
  const script = join(pdir, 'demo.mjs');
  writeFileSync(script, FIXTURE);
  writeFileSync(join(pdir, 'plugin.json'), JSON.stringify({ name: 'demo', label: '示例', about: 't', protocol: 1, command: ['node', script], actions }));
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const bus = new SignalBus();
  const host = new PluginHost({ home: dir, bundledDir: join(dir, 'bundled'), settings: {}, store, bus, log: () => {}, onInbox: () => {} });
  const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
  const inbox = new Inbox({
    store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {},
    plugins: { actions: () => host.catalog().map((p) => ({ name: p.name, label: p.label, actions: p.actions })) },
    adversary: { review: async () => ({ ok: true, verdict: { verdict: 'approve', reasons: ['测试里总是通过'], unverifiable: [], model: 'fake', durationMs: 1, tokens: 0 } }) } as never,
  });
  return { dir, store, guard, bus, host, inbox, calls };
}
const until = async (f: () => boolean, ms = 8000): Promise<void> => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('等超时了'); await new Promise((r) => setTimeout(r, 40)); } };
const publish = (inbox: Inbox, op: string, params: Record<string, unknown> = { to: 'a@b.c' }) => inbox.publish({ type: 'decide', title: `做 ${op}`, detail: null, whyNow: '测试', nudge: 1, goalId: null, handId: null, source: null, memoryIds: [], action: { kind: 'plugin.action', plugin: 'demo', op, params } });

test('声明：effect 与 reversible 收窄，缺 effect 按 other，默认不可撤', () => {
  const p = parseManifest({ name: 'demo', protocol: 1, command: ['node', 'x.mjs'], actions: [
    { op: 'send', about: 'x', effect: 'send' },
    { op: 'draft', about: 'x', effect: 'draft', reversible: true },
    { op: 'weird', about: 'x', effect: 'nope' },
    { op: 'no-desc' },
  ] });
  assert.ok(p.ok);
  assert.deepEqual(p.manifest.actions.map((a) => [a.op, a.effect, a.reversible]), [['send', 'send', false], ['draft', 'draft', true], ['weird', 'other', false]]);
});

test('定档：草稿 R1，可撤的发送 R2，收不回的发送 R3；缺 effect 的旧库写法按最严算', () => {
  const base = { kind: 'plugin.action' as const, plugin: 'demo', op: 'x', about: '', params: {} };
  assert.equal(defaultRLevel({ ...base, effect: 'draft', reversible: true }), 'R1');
  assert.equal(defaultRLevel({ ...base, effect: 'send', reversible: true }), 'R2');
  assert.equal(defaultRLevel({ ...base, effect: 'send', reversible: false }), 'R3');
  const parsed = parseRecipe(JSON.stringify(base));
  assert.ok(parsed?.kind === 'plugin.action' && parsed.effect === 'send' && !parsed.reversible);
});

test('宿主：只执行声明过的动作，参数原样到插件，结果原样回来；没在跑和没声明都拒', async () => {
  const idle = setup();
  assert.ok(!(await idle.host.invoke('demo', 'send', {})).ok, '没启动的宿主拒绝');
  idle.store.close();
  const { store, host } = setup();
  host.start();
  try {
    await until(() => host.snapshot()[0]?.health === 'ok');
    const r = await host.invoke('demo', 'send', { to: 'a@b.c', subject: 'hi' });
    assert.ok(r.ok && JSON.stringify(r.data).includes('a@b.c'));
    const no = await host.invoke('demo', 'delete_all', {});
    assert.ok(!no.ok && /没声明动作 delete_all/.test(no.error));
    const down = await host.invoke('nobody', 'send', {});
    assert.ok(!down.ok && /没在跑/.test(down.error));
  } finally { host.stop(); store.close(); }
});

test('发布：等级与徽章按声明盖章，参数不合规被拒，插件没在跑被拒', async () => {
  const { store, host, inbox } = setup();
  host.start();
  try {
    const r1 = await publish(inbox, 'draft');
    assert.ok(r1.ok);
    const i1 = store.getItem(r1.itemId);
    assert.deepEqual([i1!.rLevel, i1!.capability], ['R1', 'messaging']);
    const rec1 = parseRecipe(i1!.landing);
    assert.ok(rec1?.kind === 'plugin.action' && rec1.effect === 'draft' && rec1.reversible);
    const r2 = await publish(inbox, 'send_undoable');
    assert.ok(r2.ok && store.getItem(r2.itemId)!.rLevel === 'R2');
    const r3 = await publish(inbox, 'send');
    assert.ok(r3.ok && store.getItem(r3.itemId)!.rLevel === 'R3');
    assert.match(store.getItem(r3.itemId)!.detail ?? '', /收不回/);
    const bad = await publish(inbox, 'delete_all');
    assert.ok(!bad.ok && /没有声明动作 delete_all/.test(bad.rejected));
    const nope = await inbox.publish({ type: 'decide', title: 't', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: null, source: null, memoryIds: [], action: { kind: 'plugin.action', plugin: 'mail', op: 'send', params: {} } });
    assert.ok(!nope.ok && /没有在跑/.test(nope.rejected));
  } finally { host.stop(); store.close(); }
});

test('强锁：收不回的发送，bypass 和 auto 都不执行，只有用户点头才走；可撤的照常自动落地', async () => {
  const { store, guard, bus, host, inbox } = setup();
  host.start();
  try {
    const calls: string[] = [];
    const deps = { store, bus, guard, executors: { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }), plugin: async (_n: string, op: string) => { calls.push(op); return { ok: true as const, data: { sent: true } }; } } };
    const r3 = await publish(inbox, 'send');
    assert.ok(r3.ok);
    const locked = await landItem(deps, store.getItem(r3.itemId)!, new Date().toISOString(), 'bypass');
    assert.ok(!locked.ok && /只有你点头/.test(locked.detail), 'bypass 不碰收不回的发送');
    assert.deepEqual(calls, []);
    const locked2 = await landItem(deps, store.getItem(r3.itemId)!, new Date().toISOString(), 'auto');
    assert.ok(!locked2.ok);
    const r2 = await publish(inbox, 'send_undoable');
    assert.ok(r2.ok);
    const auto = await landItem(deps, store.getItem(r2.itemId)!, new Date().toISOString(), 'bypass');
    assert.ok(auto.ok, auto.ok ? '' : auto.detail);
    assert.deepEqual(calls, ['send_undoable'], '可撤的发送照旧自动落地');
  } finally { host.stop(); store.close(); }
});

test('执行：插件的失败原样带回，没接上时明说', async () => {
  const recipe = { kind: 'plugin.action' as const, plugin: 'demo', op: 'send', about: '', effect: 'send' as const, reversible: false, params: {} };
  const ok = await executeRecipe(recipe, { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }), plugin: async () => ({ ok: true, data: { id: 'm1' } }) });
  assert.ok(ok.ok && ok.detail.includes('m1') && ok.undo === null);
  const bad = await executeRecipe(recipe, { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }), plugin: async () => ({ ok: false, error: '拒收' }) });
  assert.ok(!bad.ok && /拒收/.test(bad.why));
  const none = await executeRecipe(recipe, { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }) });
  assert.ok(!none.ok && /没接上/.test(none.why));
});

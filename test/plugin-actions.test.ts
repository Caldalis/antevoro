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
import { parseRecipe, defaultRLevel, describeRecipe, formatPluginParams, formatPluginAction, executeRecipe, type PluginActionRecipe } from '../src/daemon/landing/index.ts';
import { renderConfirm } from '../src/cli/confirm.ts';
import { Queries } from '../src/desktop/bridge/queries.ts';
import { Adversary, type Evidence } from '../src/daemon/adversary.ts';
import { loadConfig } from '../src/shared/config.ts';
import { ensureInitialized } from '../src/daemon/init.ts';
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

test('展示与确认：describeRecipe 优先展示收件人与主题；renderConfirm 与桌面端 confirm 完整展示超长参数不截断', async () => {
  const longBody = `第一段开头\n\n${'正文内容。'.repeat(600)}\nTAIL_MARKER_END`;
  // 故意把超长 body 放在 to/subject 之前，验证不会把收件人与主题挤出视野
  const recipe: PluginActionRecipe = {
    kind: 'plugin.action',
    plugin: 'gmail',
    op: 'send',
    about: '直接发出这封邮件',
    effect: 'send',
    reversible: false,
    params: {
      body: longBody,
      extra: { threadId: 't-42', flags: ['urgent'] },
      subject: 'Q4 复盘与交付计划',
      to: 'alice@example.com, bob@example.com',
    },
  };

  // 1. describeRecipe 摘要（中英文）：即使正文 > 3000 字且排在最前，收件人与主题仍排在前面不被截断，正文按 500 字符摘要
  const descZh = describeRecipe(recipe, 'zh');
  const descEn = describeRecipe(recipe, 'en');
  assert.ok(descZh.includes('to: alice@example.com, bob@example.com'));
  assert.ok(descZh.includes('subject: Q4 复盘与交付计划'));
  assert.ok(descZh.includes('…') && descZh.includes('发出去收不回，没有撤销'));
  assert.ok(!descZh.includes('TAIL_MARKER_END'), '摘要保持 500 字符预览');
  assert.ok(descEn.includes('to: alice@example.com, bob@example.com'));
  assert.ok(descEn.includes('subject: Q4 复盘与交付计划'));
  assert.ok(descEn.includes('…') && descEn.includes('Irreversible once sent'));

  // 边界：空参数、空白字符串、孤立 \r 转义、emoji 代理对边界不截半
  assert.equal(formatPluginParams({}, 'zh'), '（无参数）');
  assert.equal(formatPluginParams({}, 'en'), '(no parameters)');
  assert.equal(formatPluginParams({ to: 'safe@a.co\revil@b.co', empty: '', spaces: '  ', n: 3, ok: true, nil: null }), 'to: safe@a.co\\revil@b.co\nempty: ""\nspaces: "  "\nn: 3\nok: true\nnil: null');
  const emojiRecipe: PluginActionRecipe = { ...recipe, params: { body: `${'a'.repeat(493)}🎉tail` } };
  const emojiDesc = describeRecipe(emojiRecipe, 'en');
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emojiDesc), '500 字符预览不截断 UTF-16 代理对');

  // 2. CLI renderConfirm（中英文）：有专有 plugin.action 展示段，完整输出收件人、主题、嵌套字段与超长正文尾标
  const now = new Date().toISOString();
  const item: InboxItem = {
    id: 'item-mail', type: 'decide', goalId: null, reportId: null, handId: null, status: 'published',
    title: '发一封重要邮件', detail: `落地：${descZh}`, source: 'chief', badges: ['R3', '插件 邮件', '对手✓'],
    rLevel: 'R3', capability: 'messaging', options: null, whyNow: '客户在等回复', nudge: 2,
    landing: JSON.stringify(recipe), undo: null, createdAt: now, publishedAt: now,
    reaction: null, reactedAt: null, undoneAt: null,
    adversary: { verdict: 'approve', reasons: ['ok'], checked: ['to'], unverifiable: [], model: 'fake', durationMs: 1000, tokens: 10 },
  };
  const cfZh = renderConfirm(item, 'zh');
  const cfEn = renderConfirm(item, 'en');
  assert.match(cfZh, /## 插件动作\n插件：gmail\.send（直接发出这封邮件）\n撤销：发出去收不回，没有撤销\nto: alice@example\.com, bob@example\.com\nsubject: Q4 复盘与交付计划/);
  assert.ok(cfZh.includes('TAIL_MARKER_END'), 'CLI 中文 confirm 必须看到完整正文');
  assert.ok(cfZh.includes('"threadId": "t-42"'), 'CLI confirm 完整展示嵌套对象参数');
  assert.match(cfEn, /## Plugin action\nPlugin: gmail\.send \(直接发出这封邮件\)\nUndo: Irreversible once sent\nto: alice@example\.com, bob@example\.com\nsubject: Q4 复盘与交付计划/);
  assert.ok(cfEn.includes('TAIL_MARKER_END'), 'CLI 英文 confirm 必须看到完整正文');

  // 3. 桌面端 Queries.inbox() 的 confirmParts（中英文）：同样带完整 plugin.action 展示段
  const home = tmp('plugin-confirm-desk');
  ensureInitialized(home);
  const store = new Store(join(home, 'store.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  store.insertItem(item);
  store.close();
  const deskEn = new Queries(home, () => 'en').inbox().open.find((x) => x.id === 'item-mail')!;
  const deskZh = new Queries(home, () => 'zh').inbox().open.find((x) => x.id === 'item-mail')!;
  assert.deepEqual(deskEn.confirm?.map((p) => p.label), ['Exact action', 'Plugin action']);
  assert.equal(deskEn.confirm![1]!.text, formatPluginAction(recipe, 'en'));
  assert.ok(deskEn.confirm![1]!.text.includes('TAIL_MARKER_END'));
  assert.deepEqual(deskZh.confirm?.map((p) => p.label), ['它会原样执行', '插件动作']);
  assert.equal(deskZh.confirm![1]!.text, formatPluginAction(recipe, 'zh'));
  assert.ok(deskZh.confirm![1]!.text.includes('TAIL_MARKER_END'));
});

test('对手审查：plugin.action 的 evidence.diff 不再截断在 2000 字符；超出 60000 上限时无工作目录不误导', async () => {
  const dir = tmp('plugin-adv-evidence');
  ensureInitialized(dir);
  const store = new Store(join(dir, 'store.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const seen: Evidence[] = [];
  const inbox = new Inbox({
    store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {},
    plugins: { actions: () => [{ name: 'gmail', label: '邮件', actions: [{ op: 'send', about: '发邮件', effect: 'send', reversible: false }] }] },
    adversary: {
      review: async (e: Evidence) => {
        seen.push(e);
        return { ok: true as const, verdict: { verdict: 'approve' as const, reasons: ['ok'], checked: ['body'], unverifiable: [], model: 'fake', durationMs: 1, tokens: 0 } };
      },
    } as never,
  });

  const body5k = `${'X'.repeat(4500)}\nTAIL_AFTER_4500`;
  const pub = await inbox.publish({
    type: 'decide', title: '发长邮件', detail: null, whyNow: '现在', nudge: 1, goalId: null, handId: null, source: null, memoryIds: [],
    action: { kind: 'plugin.action', plugin: 'gmail', op: 'send', params: { body: body5k, subject: '长主题', to: 'user@example.com' } },
  });
  assert.ok(pub.ok);
  assert.equal(seen.length, 1);
  const ev = seen[0]!;
  assert.ok((ev.diff?.length ?? 0) > 4500, 'evidence.diff 不应被截断在 2000 字符');
  assert.ok(ev.diff!.startsWith('to: user@example.com\nsubject: 长主题\nbody:\n'));
  assert.ok(ev.diff!.includes('TAIL_AFTER_4500'), '对手必须看到 2000 字符之后的完整正文');

  // 验证 Adversary 端到端拼装 prompt：5k 完整透传；超过 DIFF_CAP(60000) 且 cwd=null 时准确标注无工作目录
  const prompts: string[] = [];
  const cfg = loadConfig(dir);
  const charter = join(dir, 'adv.md');
  writeFileSync(charter, 'review');
  let adv!: Adversary;
  const appServer = {
    threadStart: async () => ({ thread: { id: `th-${prompts.length + 1}` } }),
    turnStart: async ({ threadId, input }: { threadId: string; input: Array<{ text: string }> }) => {
      prompts.push(input[0]!.text);
      queueMicrotask(() => adv.onToolCall({ threadId, tool: 'verdict', arguments: { verdict: 'approve', reasons: ['ok'], checked: [], unverifiable: [] } }));
      return { turn: { id: 'turn-1', status: 'inProgress' } };
    },
  };
  adv = new Adversary({ appServer: appServer as never, config: cfg, charterPath: charter, log: () => {} });
  const r5k = await adv.review(ev);
  assert.ok(r5k.ok && prompts[0]!.includes('TAIL_AFTER_4500') && prompts[0]!.includes('to: user@example.com'));
  const r70k = await adv.review({ ...ev, diff: formatPluginParams({ body: 'Y'.repeat(70_000), to: 'user@example.com', subject: '超大邮件' }), cwd: null });
  assert.ok(r70k.ok);
  assert.ok(prompts[1]!.includes('to: user@example.com'));
  assert.ok(prompts[1]!.includes('超出展示上限，没有工作目录可查'));
  assert.ok(!prompts[1]!.includes('完整内容在工作目录里'));
  store.close();
});

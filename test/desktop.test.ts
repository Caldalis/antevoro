import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureInitialized, ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { SocketServer } from '../src/daemon/socket.ts';
import { parseRequest, parseSignal } from '../src/daemon/sources/spool.ts';
import { parseToml } from '../src/shared/toml.ts';
import { loadConfig } from '../src/shared/config.ts';
import { applyChanges, editConfig, validateChange } from '../src/desktop/bridge/configfile.ts';
import { createHandlers } from '../src/desktop/bridge/handlers.ts';
import { needsDesktopBuild, openRunningDesktop } from '../src/cli/desktop.ts';

// 桌面端的桥接层：读出来的形状对不对，发给 daemon 的请求过不过它自己的校验，配置文件改得对不对。

const approve = { review: async () => ({ ok: true as const, verdict: { verdict: 'approve' as const, reasons: ['没找到反例'], checked: ['命令只读'], unverifiable: [], model: 'fake', durationMs: 1200 } }) };

async function seeded() {
  const home = tmp('desk');
  ensureInitialized(home);
  const ws = join(home, 'ws'); mkdirSync(ws);
  writeFileSync(join(home, 'config.toml'), readFileSync(join(home, 'config.toml'), 'utf8').replace('roots = ["~/work"]', `roots = [${JSON.stringify(ws)}]`));
  const store = new Store(join(home, 'store.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  guard.set('adversaryR2Rate', 0);
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([ws]), stateDir: join(home, 'state'), allowedHosts: [], log: () => {}, adversary: approve as never });
  const base = { detail: null, whyNow: '现在正好', nudge: 1 as const, goalId: null, handId: null, source: null, memoryIds: [] };
  const r2 = await inbox.publish({ ...base, type: 'decide', title: '可撤销的命令', action: { kind: 'shell', cwd: ws, cmd: 'true', undo_cmd: 'true' } });
  const r3 = await inbox.publish({ ...base, type: 'decide', title: '不可撤销的命令', action: { kind: 'shell', cwd: ws, cmd: 'true' } });
  const finding = await inbox.publish({ ...base, type: 'finding', title: '一条发现', source: 'chief' });
  assert.ok(r2.ok && r3.ok && finding.ok, JSON.stringify([r2, r3, finding]));
  const now = new Date().toISOString();
  store.insertItem({ id: 'item-q', type: 'question', goalId: null, reportId: null, handId: null, status: 'published', title: '选哪个', detail: null, source: null, badges: [], rLevel: null, capability: null, options: ['甲', '乙', '都不对', '我自己说'], whyNow: null, nudge: 1, landing: null, undo: null, createdAt: now, publishedAt: now, reaction: null, reactedAt: null, undoneAt: null });
  store.insertItem({ id: 'item-landed', type: 'decide', goalId: DEFAULT_GOAL_ID, reportId: null, handId: null, status: 'reacted', title: '已落地的', detail: null, source: null, badges: ['R1'], rLevel: 'R1', capability: 'files_code', options: null, whyNow: null, nudge: 1, landing: null, undo: '{"kind":"shell.undo","cwd":"/tmp","cmd":"true","network":false}', createdAt: now, publishedAt: now, reaction: 'Y', reactedAt: now, undoneAt: null });
  store.insertWake({ id: 'wake-1', ts: now, reason: ['用户说了一句话：看看'], urgent: true, digestHash: '', flags: {} });
  store.finishWake('wake-1', { selfNote: null, tokens: 10, durationMs: 1000, outcome: 'ok', toolCallCount: 1, endedWith: 'sleep', sleepUntil: null });
  store.insertToolCall({ id: 'tc-1', wakeId: 'wake-1', ts: now, tool: 'publish', args: {}, outcome: 'accepted', result: { ok: true }, whyRejected: null, durationMs: 1 });
  store.insertMemory({ id: 'mem-old', layer: 'fact', text: '用户用 npm', sourceType: 'observed', sourceRef: null, confidence: 0.6, by: 'chief', goalId: null, tags: [], status: 'superseded', supersedes: null, supersededBy: 'mem-new', createdAt: now, archivedAt: null, archivedWhy: null, recallCount: 0, lastRecalledAt: null });
  store.insertMemory({ id: 'mem-new', layer: 'fact', text: '用户习惯用 pnpm，不用 npm', sourceType: 'user_said', sourceRef: null, confidence: 0.9, by: 'chief', goalId: null, tags: ['偏好'], status: 'active', supersedes: 'mem-old', supersededBy: null, createdAt: now, archivedAt: null, archivedWhy: null, recallCount: 0, lastRecalledAt: null });
  const ids = { r2: r2.ok ? r2.itemId : '', r3: r3.ok ? r3.itemId : '', finding: finding.ok ? finding.itemId : '' };
  return { home, ws, store, guard, ids };
}

test('桌面端读：总览、收件箱（配方、R3 的确认全貌、可撤销、阶段门）、目标、活动、记忆、守卫', async () => {
  const { home, store, guard, ids } = await seeded();
  const h = createHandlers(home);
  const o = await h.overview(null);
  assert.equal(o.hasData, true); assert.equal(o.daemon.up, false);
  assert.equal(o.inbox.open, 4); assert.deepEqual(o.inbox.byType, { decide: 2, finding: 1, question: 1 });
  assert.equal(o.goals.top, 1); assert.equal(o.halt, null); assert.equal(o.chief.awake, false); assert.equal(o.chief.lastWake?.id, 'wake-1');
  assert.equal(o.week.wakes, 1);

  let inbox = await h['inbox.list'](null);
  assert.deepEqual(inbox.open.map((i) => i.type), ['decide', 'decide', 'question', 'finding'], '要你决定的排在前面');
  const r2 = inbox.open.find((i) => i.id === ids.r2)!, r3 = inbox.open.find((i) => i.id === ids.r3)!;
  assert.equal(r2.rLevel, 'R2'); assert.equal(r2.recipe?.kind, 'shell'); assert.ok(r2.recipe!.describe.length > 0); assert.equal(r2.confirm, null); assert.equal(r2.gatedBy, null);
  assert.equal(r3.rLevel, 'R3'); assert.equal(r3.adversary?.verdict, 'approve');
  assert.deepEqual(r3.confirm?.map((p) => p.label), ['Exact action', 'Command'], 'R3 带着确认前要看的全貌');
  assert.match(r3.confirm![1]!.text, /\$ true\nNo undo command/);
  assert.deepEqual(inbox.open.find((i) => i.id === 'item-q')!.options, ['甲', '乙', '都不对', '我自己说']);
  assert.deepEqual(inbox.recent.map((i) => [i.id, i.canUndo]), [['item-landed', true]]);
  guard.set('authorityCeiling', 'L1');
  inbox = await h['inbox.list'](null);
  assert.equal(inbox.open.find((i) => i.id === ids.r2)!.gatedBy, 'L1', '上限压着的动作标出来，界面不给一个必然失败的按钮');
  assert.equal(inbox.open.find((i) => i.id === ids.finding)!.gatedBy, null);
  assert.equal((await h['guard.get'](null)).ceiling?.level, 'L1');
  await assert.rejects(async () => h['inbox.diff']({ itemId: ids.r2 }), /not a file change/);

  const goals = await h['goals.list'](null);
  assert.equal(goals.goals[0]!.id, DEFAULT_GOAL_ID); assert.equal(goals.ceiling?.level, 'L1');
  const act = await h.activity(null);
  assert.equal(act.wakes[0]!.id, 'wake-1'); assert.ok(act.triggers.length >= 1 && act.triggers.every((t) => typeof t.kind === 'string'));
  const wake = await h['wakes.get']({ id: 'wake-1' });
  assert.equal(wake?.toolCalls[0]?.tool, 'publish'); assert.equal(await h['wakes.get']({ id: 'nope' }), null);
  assert.deepEqual((await h['memory.list']({ query: '', layer: 'all', includeInactive: false })).map((m) => m.id), ['mem-new']);
  assert.equal((await h['memory.list']({ query: '', layer: 'all', includeInactive: true })).length, 2);
  assert.deepEqual((await h['memory.list']({ query: 'pnpm', layer: 'fact', includeInactive: false })).map((m) => m.id), ['mem-new']);
  assert.deepEqual((await h['memory.get']({ id: 'mem-new' }))?.chain.map((m) => m.id), ['mem-old']);
  assert.equal(store.getMemory('mem-new')!.recallCount, 0, '在界面上看记忆不算回想');
  assert.equal((await h.metrics({ days: 7 })).wakes, 1);
  store.close();

  const blank = createHandlers(tmp('desk-empty'));
  assert.equal((await blank.overview(null)).hasData, false);
  assert.deepEqual(await blank['inbox.list'](null), { open: [], recent: [] });
  assert.equal((await blank['guard.get'](null)).values.maxChiefWakesPerHour, 4);
});

test('桌面端写：每一种请求都过 daemon 自己的校验；daemon 不在时点头不排队，停止与守卫排队', async () => {
  const { home, store } = await seeded();
  store.close();
  const h = createHandlers(home);
  const spooled = () => (existsSync(join(home, 'spool')) ? readdirSync(join(home, 'spool')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(home, 'spool', f), 'utf8')) as Record<string, unknown>) : []);

  const off = await h['inbox.react']({ itemId: 'item-q', reaction: '=1' });
  assert.equal(off.ok, false); assert.match(off.detail, /did not execute/);
  assert.equal((await h['inbox.confirm']({ itemId: 'item-x', now: false })).ok, false);
  assert.deepEqual([(await h.resume(null)).ok, (await h.resume(null)).queued], [false, false]);
  assert.deepEqual([(await h['perception.grant']({ what: 'accessibility' })).ok, (await h['perception.grant']({ what: 'browser' })).ok], [false, false]);
  assert.equal(spooled().length, 0, '几天后才落地的点头、解除停止、权限弹窗不排队');
  const g = await h['guard.set']({ values: { maxChiefWakesPerHour: 6 }, note: '多醒几次' });
  assert.deepEqual([g.ok, g.queued], [false, true]);
  assert.equal((await h.halt({ why: '先停一下' })).queued, true);
  assert.deepEqual(spooled().map((r) => r.kind).sort(), ['guard_set', 'halt']);
  assert.deepEqual(await h.tell({ text: '看看依赖' }), { state: 'queued' });
  assert.ok(spooled().some((r) => r.type === 'user.told' && r.summary === '看看依赖'), '说的话留在队列里，daemon 一起来就叫醒心智');

  const seen: Array<Record<string, unknown>> = []; const signals: Array<Record<string, unknown>> = [];
  const srv = new SocketServer({
    home, log: () => {}, parseRequest, parseSignal,
    onSignal: (s) => { signals.push(s as unknown as Record<string, unknown>); return { ok: true, id: 'sig-1' }; },
    onRequest: async (r) => {
      seen.push(r as unknown as Record<string, unknown>);
      if (r.kind === 'react') return r.picks.map((p) => ({ reaction: p.reaction, title: '条目', ok: true, detail: '已落地' }));
      if (r.kind === 'tell') return { state: 'done', wakeId: 'wake-9', seconds: 12, did: ['派了一只手'], said: '在看了', items: [{ id: 'item-1', type: 'finding', title: '发现', whyNow: null, options: null, rLevel: null, badges: [] }] };
      if (r.kind === 'goal_add') return { ok: true, goalId: 'goal-new' };
      if (r.kind === 'undo' && r.note === '炸') return [{ itemId: '', title: '', reaction: '', ok: false, detail: 'daemon 出错：库锁住了' }];
      return { ok: true, detail: `收到 ${r.kind}` };
    },
  });
  srv.start();
  await new Promise((r) => setTimeout(r, 150));
  try {
    const live = await h.overview(null);
    assert.equal(live.daemon.pid, process.pid);
    assert.equal(live.daemon.version, live.appVersion);
    assert.deepEqual(await h['inbox.react']({ itemId: 'item-q', reaction: '=0', text: '都不是，用丙' }), { reaction: '=0', title: '条目', ok: true, detail: '已落地' });
    assert.equal((await h['inbox.confirm']({ itemId: 'item-r3', now: true })).detail, '收到 confirm');
    assert.equal((await h['inbox.undo']({ itemId: 'item-landed', note: '改主意了' })).ok, true);
    assert.equal((await h['goals.add']({ statement: '保持依赖最新' })).ok, true);
    assert.equal((await h['goals.patch']({ goalId: DEFAULT_GOAL_ID, authority: { git: 'L3' }, note: '我信它' })).ok, true);
    assert.equal((await h['goals.patch']({ goalId: DEFAULT_GOAL_ID, scope: { capability: 'files_code', scope: { paths: ['docs/**'] } }, note: '' })).ok, true);
    assert.equal((await h['goals.patch']({ goalId: DEFAULT_GOAL_ID, state: 'archived', note: '' })).ok, true);
    assert.equal((await h['guard.set']({ values: { quietHours: [{ from: '23:00', to: '07:00' }], authorityCeiling: 'L1', authorityCeilingUntil: '' }, note: '' })).ok, true);
    assert.equal((await h.halt({ why: '停' })).ok, true); assert.equal((await h.resume(null)).ok, true);
    assert.equal((await h['perception.grant']({ what: 'accessibility' })).ok, true);
    const told = await h.tell({ text: '看看依赖' });
    assert.deepEqual(told, { state: 'done', wakeId: 'wake-9', seconds: 12, did: ['派了一只手'], said: '在看了', items: [{ id: 'item-1', type: 'finding', title: '发现' }] });
    await h['inbox.seen']({ ids: ['item-a', 'item-b'] });
    assert.deepEqual(signals.map((s) => [s.type, s.key]), [['inbox.read', 'ids:item-a,item-b']], '看到了哪几条记给投递的账');
    assert.deepEqual(seen.map((r) => r.kind), ['react', 'confirm', 'undo', 'goal_add', 'goal_patch', 'goal_patch', 'goal_patch', 'guard_set', 'halt', 'resume', 'perception_grant', 'tell'], '没有一条被 daemon 的校验挡掉');
    assert.deepEqual(seen[0]!.picks, [{ itemId: 'item-q', reaction: '=0', text: '都不是，用丙' }]);
    assert.deepEqual([seen[1]!.itemId, seen[1]!.now], ['item-r3', true]);
    assert.deepEqual(seen[4]!.authority, { git: 'L3' });
    assert.deepEqual(seen[5]!.scope, { capability: 'files_code', scope: { paths: ['docs/**'] } });
    assert.equal(seen[6]!.state, 'archived');
    assert.deepEqual((seen[7]!.values as Record<string, unknown>).quietHours, [{ from: '23:00', to: '07:00' }]);
    assert.deepEqual(await h['inbox.undo']({ itemId: 'item-landed', note: '炸' }), { ok: false, detail: 'daemon 出错：库锁住了' }, 'daemon 自己出错时回的是数组，错误原因不能丢');
  } finally { srv.stop(); }

  // 兼容旧版 daemon（ping 不带 version 字段）与版本落后 daemon：overview 能识别出版本不一致
  for (const pingReply of [{ ok: true, pid: 42424 }, { ok: true, pid: 42424, version: '0.0.1' }]) {
    const legacy = createServer((sock) => {
      createInterface({ input: sock }).on('line', (line) => {
        const m = JSON.parse(line) as { id?: unknown; method?: unknown };
        if (m.method === 'ping') sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: pingReply })}\n`);
      });
    });
    await new Promise<void>((resolve) => legacy.listen(join(home, 'antevoro.sock'), () => resolve()));
    try {
      const ov = await h.overview(null);
      assert.equal(ov.daemon.up, true);
      assert.equal(ov.daemon.pid, 42424);
      assert.equal(ov.daemon.version, 'version' in pingReply ? pingReply.version : null);
      assert.notEqual(ov.daemon.version, ov.appVersion);
    } finally {
      await new Promise<void>((resolve) => legacy.close(() => resolve()));
    }
  }
});

test('桌面端改配置：只换被改的值，注释和别的键原样；类型不对、不认识的键被拒；密钥 0600 且不回显', async () => {
  const home = tmp('desk-cfg');
  ensureInitialized(home);
  const h = createHandlers(home);
  const before = readFileSync(join(home, 'config.toml'), 'utf8');
  let cfg = await h['config.get'](null);
  assert.equal(cfg.error, null); assert.equal(cfg.models.chief.model, ''); assert.equal(cfg.models.chief.provider, ''); assert.equal(cfg.models.chief.effort, null); assert.deepEqual(cfg.workspaces.roots, ['~/work'], '给的是文件里写的样子，不展开 ~；模板里没有默认模型');

  cfg = await h['config.set']({ changes: [
    { section: 'models.chief', key: 'model', value: 'another-model' },
    { section: 'models.chief', key: 'effort', value: null },
    { section: 'workspaces', key: 'roots', value: ['~/work', '~/code'] },
    { section: 'perception', key: 'titles', value: false },
    { section: 'nudge', key: 'lark_user_id', value: 'ou_abc' },
    { section: 'landing', key: 'takeover_after_min', value: 10 },
  ] });
  assert.equal(cfg.models.chief.model, 'another-model'); assert.equal(cfg.models.chief.effort, null);
  assert.deepEqual(cfg.workspaces.roots, ['~/work', '~/code']); assert.equal(cfg.perception.titles, false); assert.equal(cfg.nudge.lark_user_id, 'ou_abc'); assert.equal(cfg.landing.takeover_after_min, 10);
  const after = readFileSync(join(home, 'config.toml'), 'utf8');
  assert.equal(readFileSync(join(home, 'config.toml.bak'), 'utf8'), before, '改之前留一份');
  const changed = (a: string, b: string) => { const A = a.split('\n'), B = new Set(b.split('\n')); return A.filter((l) => !B.has(l)); };
  assert.deepEqual(changed(before, after).sort(), ['roots = ["~/work"]', 'takeover_after_min = 3', 'titles = true'].sort(), '别的行一行没动');
  assert.deepEqual(changed(after, before).sort(), ['[models.chief]', 'lark_user_id = "ou_abc"', 'model = "another-model"', 'roots = ["~/work", "~/code"]', 'takeover_after_min = 10', 'titles = false'].sort());
  assert.match(after, /\[models\.chief\]\nmodel = "another-model"\n$/, '模板里没有 models 节时新起一节；effort 是删除操作，不新增行');
  assert.match(after, /tier3 = "notification"\nlark_user_id = "ou_abc"\n# lark_user_id = "ou_xxx"/, '新键跟在这一节最后一个键后面');
  assert.equal(loadConfig(home).models.chief.model, 'another-model', 'daemon 读配置的那份代码读到的也是新值');
  assert.equal((parseToml(after).guard as Record<string, unknown>).daily_tokens, 20_000_000, '界面不碰的节原样');

  await assert.rejects(async () => h['config.set']({ changes: [{ section: 'guard', key: 'daily_tokens', value: 1 }] }), /not editable from Settings/);
  await assert.rejects(async () => h['config.set']({ changes: [{ section: 'perception', key: 'titles', value: 'yes' }] }), /must be true or false/);
  await assert.rejects(async () => h['config.set']({ changes: [{ section: 'landing', key: 'takeover_after_min', value: 999 }] }), /must be an integer between/);
  assert.equal(readFileSync(join(home, 'config.toml'), 'utf8'), after, '被拒的修改不动文件');
  assert.equal(validateChange({ section: 'models.hand', key: 'effort', value: 'max' }), 'effort must be one of: low, medium, high, xhigh');
  assert.equal(validateChange({ section: 'plugins.gmail', key: 'poll_every_min', value: 0 }), 'poll_every_min must be an integer between 1 and 60');
  assert.equal(validateChange({ section: 'plugins.gmail', key: 'token_file', value: null }), null, 'token 文件可以留空（清掉这一项）');
  assert.equal(validateChange({ section: 'plugins.gmail', key: 'token_file', value: '~/.antevoro/gmail-token.json' }), null);
  assert.equal(validateChange({ section: 'plugins.gmail', key: 'max_per_hour', value: 30 }), null);
  // 飞书的设置全部写 [plugins.lark]：开关、三路、间隔、限流、排除名单
  assert.equal(validateChange({ section: 'plugins.lark', key: 'calendar_every_min', value: 241 }), 'calendar_every_min must be an integer between 1 and 240');
  assert.equal(validateChange({ section: 'plugins.lark', key: 'meetings_every_sec', value: 20 }), 'meetings_every_sec must be an integer between 30 and 3600');
  assert.equal(validateChange({ section: 'plugins.lark', key: 'calendar_lookahead_hours', value: 721 }), 'calendar_lookahead_hours must be an integer between 1 and 720');
  assert.equal(validateChange({ section: 'plugins.lark', key: 'calendar_lookahead_hours', value: 168 }), null, '往后看一周是合理的');
  assert.equal(validateChange({ section: 'plugins.lark', key: 'mentions', value: false }), null);
  assert.equal(validateChange({ section: 'plugins.lark', key: 'exclude', value: ['八卦群'] }), null);
  assert.match(validateChange({ section: 'lark', key: 'enabled', value: false }) ?? '', /not editable from Settings/, '旧段不再由界面写');
  assert.match(validateChange({ section: 'lark', key: 'enabled', value: false }, 'zh') ?? '', /不是界面能改的配置项/);

  const multi = 'a = 1\n[perception]\n# 说明\nexcluded_apps = [\n  "1Password",  # 密码\n  "Wallet",\n]\ntitles = true  # 要辅助功能权限\n\n# 下一节的说明\n[chief]\nrotate = "daily"\n';
  const out = applyChanges(multi, [{ section: 'perception', key: 'excluded_apps', value: ['微信'] }, { section: 'perception', key: 'titles', value: false }, { section: 'perception', key: 'browser', value: true }, { section: 'lark', key: 'enabled', value: false }]);
  assert.equal(out, 'a = 1\n[perception]\n# 说明\nexcluded_apps = ["微信"]\ntitles = false  # 要辅助功能权限\nbrowser = true\n\n# 下一节的说明\n[chief]\nrotate = "daily"\n\n[lark]\nenabled = false\n', '多行数组整体换掉、行尾注释留着、新键不插到下一节的说明后面、没有的节补在文件末尾');
  assert.equal(editConfig('[hands]\nallow_unix_sockets = ["~/.docker/run"]\n', [{ section: 'hands', key: 'allow_unix_sockets', value: [] }]), '[hands]\nallow_unix_sockets = []\n');

  assert.deepEqual(await h['secrets.list'](null), []);
  const rows = await h['secrets.set']({ name: 'TEST_API_KEY', value: ' sk-test-123 \n' });
  assert.deepEqual(rows.map((r) => [r.name, r.mode]), [['TEST_API_KEY', '600']]);
  assert.ok(!JSON.stringify(rows).includes('sk-test'), '列表里没有密钥的值');
  assert.equal(readFileSync(join(home, 'secrets', 'TEST_API_KEY'), 'utf8').trim(), 'sk-test-123');
  assert.equal((statSync(join(home, 'secrets', 'TEST_API_KEY')).mode & 0o777).toString(8), '600');
  await assert.rejects(async () => h['secrets.set']({ name: 'bad-name', value: 'x' }));
  await assert.rejects(async () => h['secrets.set']({ name: 'OK_NAME', value: '  ' }), /empty/);

  // 全新的数据目录：还没有配置文件时改设置，先按默认建出来再改
  const fresh = tmp('desk-fresh');
  const made = await createHandlers(fresh)['config.set']({ changes: [{ section: 'workspaces', key: 'roots', value: ['~/code'] }] });
  assert.deepEqual(made.workspaces.roots, ['~/code']); assert.equal(made.models.chief.model, '', '没有默认模型：模板里不含模型配置');
  assert.match(readFileSync(join(fresh, 'config.toml'), 'utf8'), /^# antevoro configuration/, '默认配置连同注释都在');
});

test('桌面端外观偏好：不认识的键丢掉，不在可选范围里的值退回默认', () => {
  const { clean } = createRequire(import.meta.url)('../src/desktop/shell/prefs.cjs') as { clean(raw: unknown): Record<string, unknown> };
  const defaults = { theme: 'system', palette: 'classic', accent: 'graphite', fontSize: 14, font: 'system', motion: true, language: 'en', quitBehavior: 'ask' };
  assert.deepEqual(clean(null), defaults);
  assert.deepEqual(clean('dark'), defaults);
  const all = { theme: 'dark', palette: 'paper', accent: 'blue', fontSize: 18, font: 'serif', motion: false, language: 'zh', quitBehavior: 'all' };
  assert.deepEqual(clean(all), all, '可选范围里的值原样留下');
  assert.deepEqual(clean({ theme: 'neon', palette: 'rainbow', accent: '#ff0000', fontSize: '18', font: 'Comic Sans', motion: 'yes', language: 'fr', quitBehavior: 'force' }), defaults, '范围外的值、类型不对的值都退回默认');
  assert.deepEqual(clean({ theme: 'light', path: '/etc/passwd', fontSize: 17, quitBehavior: 'ui' }), { ...defaults, theme: 'light', quitBehavior: 'ui' }, '不认识的键不进文件');
});

test('桌面端控制通道与按需构建：路由校验、Unix Socket 唤起跳转、死 socket 不卡住、前端未改时不重编', async () => {
  const control = createRequire(import.meta.url)('../src/desktop/shell/control.cjs') as {
    cleanRoute(raw: unknown): string;
    parseRouteArg(argv: string[]): string;
    startControlServer(sockPath: string, onOpen: (route: string) => void): { stop(): void };
  };
  assert.equal(control.cleanRoute('#/inbox/item-1/diff/'), 'inbox/item-1/diff');
  assert.equal(control.cleanRoute('overview'), 'overview');
  assert.equal(control.cleanRoute('../etc/passwd'), '');
  assert.equal(control.cleanRoute('javascript:alert(1)'), '');
  assert.equal(control.parseRouteArg(['electron', 'main.cjs', '--route=settings/service']), 'settings/service');
  assert.equal(control.parseRouteArg(['electron', 'main.cjs']), '');

  const home = tmp('desk-ctrl');
  const sock = join(home, 'desktop.sock');
  assert.equal(await openRunningDesktop(sock, 'inbox', 200), false, '没有 socket 时立刻返回 false');
  writeFileSync(sock, 'stale');
  assert.equal(await openRunningDesktop(sock, 'inbox', 200), false, '残留的死文件不会卡住');

  const received: string[] = [];
  const srv = control.startControlServer(sock, (r) => received.push(r));
  await new Promise((r) => setTimeout(r, 80));
  try {
    assert.equal((statSync(sock).mode & 0o777).toString(8), '600', '控制 socket 只允许本用户连');
    assert.equal(await openRunningDesktop(sock, 'inbox/item-a/diff'), true);
    assert.equal(await openRunningDesktop(sock, ''), true);
    assert.deepEqual(received, ['inbox/item-a/diff', '']);
  } finally { srv.stop(); }
  assert.equal(existsSync(sock), false, '退出时清理 socket 文件');

  const root = tmp('desk-build');
  mkdirSync(join(root, 'src', 'desktop', 'ui'), { recursive: true });
  mkdirSync(join(root, 'dist', 'desktop'), { recursive: true });
  writeFileSync(join(root, 'src', 'desktop', 'api.ts'), 'export {};\n');
  writeFileSync(join(root, 'src', 'desktop', 'ui', 'App.tsx'), 'export {};\n');
  assert.equal(needsDesktopBuild(root), true, '没构建过时需要构建');
  const distHtml = join(root, 'dist', 'desktop', 'index.html');
  writeFileSync(distHtml, '<html></html>');
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(root, 'src', 'desktop', 'api.ts'), old, old);
  utimesSync(join(root, 'src', 'desktop', 'ui', 'App.tsx'), old, old);
  utimesSync(join(root, 'src', 'desktop', 'ui'), old, old);
  assert.equal(needsDesktopBuild(root), false, '源码比产物旧时跳过构建');
  const newer = new Date(Date.now() + 60_000);
  utimesSync(join(root, 'src', 'desktop', 'ui', 'App.tsx'), newer, newer);
  assert.equal(needsDesktopBuild(root), true, '源码有更新时重新构建');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Look, lookKind, enabledKinds, pageDueForAutoLook, type LookKind } from '../src/daemon/look.ts';
import type { PerceptionConfig } from '../src/shared/config.ts';
import type { PerceptionSnapshot } from '../src/daemon/perception.ts';
import { CHIEF_TOOL_SPECS } from '../src/daemon/tools/index.ts';

const OFF = { browser: false, terminal: false, editor: false, chat: false, other: false, screen: false };
const cfg = (on: LookKind[], extra: Partial<PerceptionConfig> = {}): PerceptionConfig => ({ enabled: true, browser: true, titles: true, excludedApps: ['1Password'], excludedHosts: ['bank.example'], sampleSeconds: 5, retentionDays: 14, look: { ...OFF, ...Object.fromEntries(on.map((k) => [k, true])) } as typeof OFF, ...extra });
const snap = (bundle: string | null): PerceptionSnapshot => ({ alive: true, reason: null, front: bundle ? { app: 'X', bundle, excluded: false, fullscreen: false, title: null, host: null } : null, idleSeconds: 1, locked: false, asleep: false, lastSleepAt: null, lastWakeAt: null, lastUnlockAt: null, browsers: {}, accessibility: true, sampleAt: null });

function make(on: LookKind[], reply: Record<string, unknown>, front: string | null = null, extra: Partial<PerceptionConfig> = {}) {
  const calls: string[][] = [];
  const look = new Look({ config: () => cfg(on, extra), helperPath: () => '/bin/helper', snapshot: () => snap(front), run: async (_h, args) => { calls.push(args); return `${JSON.stringify({ kind: 'look', ...reply })}\n`; } });
  return { look, calls };
}

test('分类：常见浏览器、终端、编辑器、聊天按 bundle 认，大小写不敏感，JetBrains 全家算编辑器，其余算其他', () => {
  assert.equal(lookKind('com.google.Chrome'), 'browser');
  assert.equal(lookKind('com.apple.Terminal'), 'terminal');
  assert.equal(lookKind('com.microsoft.VSCode'), 'editor');
  assert.equal(lookKind('com.jetbrains.intellij'), 'editor');
  assert.equal(lookKind('com.electron.lark'), 'chat');
  assert.equal(lookKind('com.apple.iCal'), 'other');
  assert.deepEqual(enabledKinds(cfg(['terminal', 'chat'])), ['terminal', 'chat']);
  assert.deepEqual(enabledKinds(cfg(['terminal'], { enabled: false })), [], '感知关着就一类都不算开');
});

test('没打开的那类：能先认出来就连读都不读；认不出来的读完再挡，内容不给', async () => {
  let m = make(['terminal'], { ok: true, app: 'Chrome', bundle: 'com.google.Chrome', text: 'secret' }, 'com.google.Chrome');
  let r = await m.look.look({});
  assert.equal(r.ok, false); assert.match((r as { rejected: string }).rejected, /浏览器.*打开了的：终端/);
  assert.equal(m.calls.length, 0, '前台是浏览器、浏览器没开：不调助手');
  m = make(['terminal'], { ok: true, app: 'Chrome', bundle: 'com.google.Chrome', text: 'secret' });
  r = await m.look.look({ app: 'Chrome' });
  assert.equal(r.ok, false); assert.equal(JSON.stringify(r).includes('secret'), false, '读到了也不给');
  m = make([], { ok: true });
  assert.match(((await m.look.look({})) as { rejected: string }).rejected, /一类可以主动看/);
  assert.equal(m.calls.length, 0);
});

test('终端默认给尾巴（最近的输出），其余从头；offset 翻页；排除名单传给助手', async () => {
  const text = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n');
  let m = make(['terminal'], { ok: true, app: 'Terminal', bundle: 'com.apple.Terminal', title: 'zsh', text });
  let r = (await m.look.look({ max_chars: 1000 })) as unknown as { text: string; offset: number; next_offset: number | null; prev_offset: number; kind: string };
  assert.equal(r.kind, 'terminal'); assert.ok(r.text.endsWith('line 2999')); assert.equal(r.next_offset, null); assert.equal(r.prev_offset, r.offset - 1000);
  assert.deepEqual(m.calls[0], ['--look', '--exclude', '1password']);
  m = make(['editor'], { ok: true, app: 'Code', bundle: 'com.microsoft.VSCode', text });
  r = (await m.look.look({ app: 'com.microsoft.VSCode', max_chars: 1000, offset: 1000 })) as never;
  assert.equal(r.offset, 1000); assert.equal(r.next_offset, 2000);
  assert.deepEqual(m.calls[0]!.slice(0, 3), ['--look', '--app', 'com.microsoft.VSCode']);
});

test('不记的站点不读；助手的错误说成人话；没权限、没在跑、排除名单', async () => {
  let m = make(['browser'], { ok: true, app: 'Chrome', bundle: 'com.google.Chrome', url: 'https://www.bank.example/acct', text: 'balance' });
  let r = await m.look.look({});
  assert.match((r as { rejected: string }).rejected, /不记的站点/); assert.equal(JSON.stringify(r).includes('balance'), false);
  for (const [error, want] of [['no-accessibility', /辅助功能权限/], ['not-running', /没在运行/], ['excluded', /排除名单/], ['no-window', /没有打开的窗口/]] as const) {
    m = make(['other'], { ok: false, error });
    r = await m.look.look({ app: 'Something' });
    assert.match((r as { rejected: string }).rejected, want);
  }
  const off = new Look({ config: () => cfg(['other']), helperPath: () => null, snapshot: () => null });
  assert.match(((await off.look({})) as { rejected: string }).rejected, /助手没在跑/);
});

test('心智有 look 工具；摘要告诉它打开了哪几类', async () => {
  assert.ok(CHIEF_TOOL_SPECS.some((t) => (t as { name: string }).name === 'look'));
  const { renderDigest } = await import('../src/daemon/digest.ts');
  const { Store } = await import('../src/store/repo.ts');
  const { Guard } = await import('../src/daemon/guard.ts');
  const { Workspace } = await import('../src/daemon/workspace.ts');
  const { tmp } = await import('./support/tmp.ts');
  const { join } = await import('node:path');
  const dir = tmp('look-digest');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  const base = { wakeId: 'wake-1', now: new Date(), reasons: ['r'], flags: {}, attention: { state: 'gap' as const, idleMinutes: 1 }, guardCtx: guard.context(new Date(), 'gap'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([dir]), perception: snap('com.apple.Terminal') };
  assert.match(renderDigest(store, { ...base, look: ['terminal', 'browser'] }), /用 look，用户打开了：终端、浏览器/);
  assert.match(renderDigest(store, { ...base, look: [] }), /一类都没打开/);
  store.close();
});

test('页面正文自动读：浏览器停留两分钟、用户没关这一类、同一页三十分钟内只读一次', () => {
  const now = new Date('2026-12-05T10:00:00Z');
  const front = { app: 'Google Chrome', bundle: 'com.google.Chrome', excluded: false, fullscreen: false, title: 'PR #1', host: 'github.com', doc: null };
  const base = { front, config: cfg(['browser']), frontSince: new Date(now.getTime() - 120_000).toISOString(), locked: false, asleep: false, lastKey: null, lastAt: null, now };
  assert.equal(pageDueForAutoLook(base), true);
  assert.equal(pageDueForAutoLook({ ...base, frontSince: new Date(now.getTime() - 119_000).toISOString() }), false, '不到两分钟');
  assert.equal(pageDueForAutoLook({ ...base, config: cfg([]) }), false, '用户没开浏览器这一类');
  assert.equal(pageDueForAutoLook({ ...base, locked: true }), false, '锁屏不读');
  assert.equal(pageDueForAutoLook({ ...base, asleep: true }), false, '睡着不读');
  assert.equal(pageDueForAutoLook({ ...base, front: { ...front, host: null } }), false, '不是浏览器页面');
  assert.equal(pageDueForAutoLook({ ...base, front: { ...front, excluded: true } }), false, '排除名单');
  assert.equal(pageDueForAutoLook({ ...base, lastKey: 'github.com|PR #1', lastAt: now.getTime() - 60_000 }), false, '同一页不重复读');
  assert.equal(pageDueForAutoLook({ ...base, lastKey: 'github.com|别的页', lastAt: now.getTime() - 60_000 }), true, '换了页面就再读');
});

test('屏幕上的密钥在给心智之前洗掉', async () => {
  const m = make(['terminal'], { ok: true, app: 'Terminal', bundle: 'com.apple.Terminal', text: '$ cat .env\nOPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456\nok' });
  const r = (await m.look.look({})) as unknown as { text: string };
  assert.equal(r.text.includes('sk-abcdefghijklmnop'), false);
  assert.match(r.text, /已隐去/);
});

test('截图和 look 同一套授权：整屏要"整个屏幕"开着、前台是排除应用不截；截某个应用按它那一类，找到窗口号才截', async () => {
  let m = make(['terminal'], {});
  let g = await m.look.screenshotGate(null);
  assert.equal(g.ok, false); assert.match((g as { rejected: string }).rejected, /整个屏幕.*终端/);
  const withScreen = (front: string | null, excluded = false) => new Look({ config: () => ({ ...cfg(['terminal']), look: { ...OFF, terminal: true, screen: true } }), helperPath: () => '/bin/helper', snapshot: () => { const s = snap(front); if (s.front && excluded) s.front.excluded = true; return s; } });
  g = await withScreen('com.apple.Terminal').screenshotGate(null);
  assert.deepEqual(g, { ok: true, app: null, bundle: null, window: null });
  g = await withScreen('com.agilebits.onepassword7', true).screenshotGate(null);
  assert.match((g as { rejected: string }).rejected, /排除名单/);
  m = make(['terminal'], { ok: true, app: '终端', bundle: 'com.apple.Terminal', window: 42 });
  g = await m.look.screenshotGate('Terminal');
  assert.deepEqual(g, { ok: true, app: '终端', bundle: 'com.apple.Terminal', window: 42 });
  assert.deepEqual(m.calls[0]!.slice(0, 3), ['--window-id', '--app', 'Terminal']);
  m = make(['terminal'], { ok: true, app: 'Chrome', bundle: 'com.google.Chrome', window: 7 });
  assert.match(((await m.look.screenshotGate('Chrome')) as { rejected: string }).rejected, /浏览器/);
  m = make(['terminal'], { ok: true, app: '终端', bundle: 'com.apple.Terminal' });
  assert.match(((await m.look.screenshotGate('Terminal')) as { rejected: string }).rejected, /没有窗口/);
});

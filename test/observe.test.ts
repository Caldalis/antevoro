import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Observer } from '../src/daemon/observe.ts';
import { observe } from '../src/daemon/tools/observe.ts';
import { CHIEF_TOOL_SPECS } from '../src/daemon/tools/index.ts';
import type { PerceptionSnapshot, ActivitySummary } from '../src/daemon/perception.ts';
import type { ToolContext } from '../src/daemon/tools/types.ts';

const CFG = { enabled: true, browser: true, titles: true, excludedApps: ['1password'], excludedHosts: ['bank.example'], sampleSeconds: 5, retentionDays: 14, look: { browser: true, terminal: false, editor: false, chat: false, other: false, screen: false } };
const now = new Date('2026-12-05T10:00:00Z');
const snapshot: PerceptionSnapshot = {
  alive: true, reason: null,
  front: { app: 'Google Chrome', bundle: 'com.google.Chrome', excluded: false, fullscreen: false, title: 'PR #1', host: 'github.com', doc: null },
  frontSince: '2026-12-05T09:57:00.000Z', idleSeconds: 5, locked: false, asleep: false,
  lastSleepAt: null, lastWakeAt: null, lastUnlockAt: null,
  browsers: { 'com.google.Chrome': 'granted', 'com.apple.Safari': 'not-running' }, accessibility: true, sampleAt: '2026-12-05T09:59:59.000Z',
};
const activity: ActivitySummary = {
  sinceMinute: '2026-12-05T09:00', activeSeconds: 3600,
  apps: [{ app: '终端', seconds: 1800 }], hosts: [{ host: 'github.com', seconds: 900 }], titles: [],
  segments: [{ start: '2026-12-05T09:00', end: '2026-12-05T09:30', app: '终端', host: null, title: 'zsh', seconds: 1800 }],
};

function make(runImpl: (args: string[]) => Promise<string>, over: Record<string, unknown> = {}) {
  const calls: string[][] = [];
  const o = new Observer({
    config: () => CFG, helperPath: () => '/bin/helper', snapshot: () => snapshot, activitySince: (_since) => activity, now: () => now,
    run: async (_h, args) => { calls.push(args); return runImpl(args); }, ...over,
  });
  return { o, calls };
}

const helper = async (args: string[]) => {
  if (args[0] === '--running-apps') return JSON.stringify([{ bundle: 'com.apple.Terminal', name: '终端' }, { bundle: 'com.tencent.xinwechat', name: '微信' }]);
  if (args[0] === '--windows') return JSON.stringify({ kind: 'windows', ok: true, windows: [{ app: '终端', bundle: 'com.apple.Terminal', title: 'antevoro — zsh', x: 0, y: 0, w: 1200, h: 800 }] });
  if (args[0] === '--tabs') return [
    JSON.stringify({ kind: 'tabs', browser: 'Google Chrome', bundle: 'com.google.Chrome', ok: true, tabs: [
      { window: 1, index: 1, title: 'PR #1', url: 'https://github.com/x/y/pull/1?tab=files#diff' },
      { window: 1, index: 2, title: '网银', url: 'https://bank.example/login' },
      { window: 1, index: 3, title: '本地', url: 'http://localhost:3000/a/b?x=1' },
    ] }),
    JSON.stringify({ kind: 'tabs', browser: 'Safari', bundle: 'com.apple.Safari', ok: false, error: 'not-running' }),
  ].join('\n') + '\n';
  return '';
};

test('主动观察：默认只给应用名和时间线；窗口、全部标签要显式打开；不记的站点和 URL 参数不出现', async () => {
  let sinceSeen = '';
  const { o, calls } = make(helper, { activitySince: (since: string) => { sinceSeen = since; return activity; } });
  const r = await o.observe({});
  assert.equal(r.ok, true);
  const body = r as unknown as { front: { seconds: number }; apps: Array<{ name: string }>; windows: unknown; tabs: unknown; activity: ActivitySummary; helper: boolean };
  assert.equal(body.front.seconds, 180);
  assert.equal(body.apps[0]!.name, '终端');
  assert.equal(body.windows, null, '默认不列窗口标题');
  assert.equal(body.tabs, null, '默认不列全部标签');
  assert.equal(body.activity.segments.length, 1);
  assert.equal(body.helper, true);
  assert.equal(sinceSeen, new Date(now.getTime() - 60 * 60_000).toISOString(), '默认回看一小时');
  assert.deepEqual(calls.map((a) => a[0]), ['--running-apps'], '默认只问应用名');

  const full = await o.observe({ tabs: true, windows: true, since_min: 90 });
  const b = full as unknown as { windows: Array<{ title: string }>; tabs: Array<{ browser: string; tabs: Array<{ title: string; host: string; url: string }> }>; activity: { window_minutes: number } };
  assert.equal(b.windows[0]!.title, 'antevoro — zsh');
  assert.deepEqual(b.tabs.map((x) => x.browser), ['Google Chrome', 'Safari']);
  assert.deepEqual(b.tabs[0]!.tabs.map((t) => t.title), ['PR #1', '本地'], '不记的站点丢掉');
  assert.equal(b.tabs[0]!.tabs[0]!.host, 'github.com');
  assert.equal(b.tabs[0]!.tabs[0]!.url, 'https://github.com/x/y/pull/1', '去掉查询参数和锚点');
  assert.equal(b.tabs[0]!.tabs[1]!.url, 'http://localhost:3000/a/b');
  assert.equal(b.activity.window_minutes, 90);
  assert.ok(calls.some((a) => a[0] === '--windows') && calls.some((a) => a[0] === '--tabs'));
  assert.ok(calls[0]!.join(' ').includes('1password'), '排除名单传给助手');
});

test('主动观察：助手没在跑时仍给时间线；窗口没权限、标签没授权都变成 warnings，不吞掉别的', async () => {
  const noHelper = new Observer({ config: () => CFG, helperPath: () => null, snapshot: () => snapshot, activitySince: () => activity, now: () => now });
  const r = await noHelper.observe({});
  assert.equal(r.ok, true);
  const b = r as unknown as { helper: boolean; windows: unknown; tabs: unknown; activity: ActivitySummary; warnings: string[] };
  assert.equal(b.helper, false);
  assert.equal(b.windows, null); assert.equal(b.tabs, null);
  assert.equal(b.activity.segments.length, 1);
  assert.match(b.warnings.join('；'), /助手没在跑/);

  const { o } = make(async (args) => {
    if (args[0] === '--running-apps') return '[]';
    if (args[0] === '--windows') return JSON.stringify({ kind: 'windows', ok: false, error: 'no-accessibility' });
    if (args[0] === '--tabs') return JSON.stringify({ kind: 'tabs', browser: 'Google Chrome', bundle: 'com.google.Chrome', ok: false, error: 'denied' });
    return '';
  });
  const w = await o.observe({ windows: true, tabs: true }) as unknown as { ok: boolean; warnings: string[] };
  assert.equal(w.ok, true);
  assert.match(w.warnings.join('；'), /辅助功能|no-accessibility/);
  assert.match(w.warnings.join('；'), /没给自动化|denied/);
});

test('主动观察：感知关着就拒绝；回看窗口有上下限', async () => {
  const off = new Observer({ config: () => ({ ...CFG, enabled: false }), helperPath: () => '/bin/helper', snapshot: () => snapshot, activitySince: () => activity, now: () => now, run: async (_h, args) => helper(args) });
  const r = await off.observe({});
  assert.equal(r.ok, false);
  assert.match((r as { rejected: string }).rejected, /感知关着/);
  const { o } = make(helper);
  const big = await o.observe({ since_min: 1000 }) as unknown as { activity: { window_minutes: number } };
  assert.equal(big.activity.window_minutes, 480);
});

test('心智有 observe 工具；window_text 显式要正文时才走 look，正文是数据', async () => {
  assert.ok(CHIEF_TOOL_SPECS.some((t) => (t as { name: string }).name === 'observe'));
  let looked: Record<string, unknown> | null = null;
  const ctx = {
    observe: { observe: async () => ({ ok: true, at: now.toISOString(), front: null, apps: [], windows: null, tabs: null, activity, warnings: [] }) },
    look: { look: async (a: Record<string, unknown>) => { looked = a; return { ok: true, app: 'Google Chrome', title: 'PR #1', text: '正文', total_chars: 2 }; }, enabledKinds: () => ['browser'], screenshotGate: async () => ({ ok: false as const, rejected: 'x' }) },
  } as unknown as ToolContext;
  const plain = await observe.handle({}, ctx);
  assert.equal(plain.ok, true);
  assert.equal(looked, null, '没要正文就不读');
  const withText = await observe.handle({ window_text: true }, ctx) as unknown as { ok: boolean; window_text: { text: string } };
  assert.equal(withText.ok, true);
  assert.equal(withText.window_text.text, '正文');
  assert.deepEqual(looked, { app: null, max_chars: 2000 });
  const none = await observe.handle({}, {} as ToolContext);
  assert.equal(none.ok, false);
});

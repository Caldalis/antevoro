import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { PluginHost, DEFAULT_PLUGIN_SETTING, type PluginSetting } from '../src/daemon/plugins/host.ts';
import type { TellReply } from '../src/daemon/tell.ts';
import type { Signal } from '../src/shared/types.ts';

// 插件把用户的话交给宿主：清单声明 tell 且设置里开了 allow_tell 才收；同一条去重；每小时有上限；心智的回音经 reply 交回插件

const FIXTURE = String.raw`
import { createInterface } from 'node:readline';
const out = (o) => console.log(JSON.stringify(o));
out({ t: 'hello', protocol: 1, version: '0' });
let ticks = 0;
let replied = 0;
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.t === 'init') out({ t: 'health', status: 'ok', detail: '', hint: null });
  if (m.t === 'tick' && ticks++ === 0) {
    out({ t: 'tell', id: 'om_1', text: '看看依赖', from: 'ou_me' });
    out({ t: 'tell', id: 'om_1', text: '重复', from: 'ou_me' });
  }
  if (m.t === 'query' && m.op === 'flood') {
    for (let i = 0; i < 22; i++) out({ t: 'tell', id: 'f' + i, text: 'n' + i });
    out({ t: 'result', id: m.id, ok: true, data: {} });
  }
  if (m.t === 'reply') out({ t: 'signal', type: 'demo.replied', key: 'r-' + m.id + '-' + (++replied), summary: m.id + ' ' + m.text, salience: 1 });
  if (m.t === 'stop') process.exit(0);
});
`;

const DONE: TellReply = { state: 'done', wakeId: 'w1', seconds: 3, did: ['派了一只手（h1）：查依赖'], said: '依赖都是新的', items: [] };
const ON: Record<string, PluginSetting> = { demo: { ...DEFAULT_PLUGIN_SETTING, options: { allow_tell: true } } };
const until = async (f: () => boolean, ms = 8000): Promise<void> => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('等超时了'); await new Promise((r) => setTimeout(r, 40)); } };
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function setup(settings: Record<string, PluginSetting>, manifestTell: boolean, hooks: { first?: TellReply; follow?: (plugin: string, text: string) => Promise<TellReply | null> } = {}) {
  const dir = tmp('plugin-tell');
  const bundled = join(dir, 'bundled');
  const pdir = join(bundled, 'demo');
  mkdirSync(pdir, { recursive: true });
  const script = join(pdir, 'demo.mjs');
  writeFileSync(script, FIXTURE);
  writeFileSync(join(pdir, 'plugin.json'), JSON.stringify({ name: 'demo', label: '示例', about: '测试用', protocol: 1, command: ['node', script], queries: [{ op: 'flood', about: 'flood' }], ...(manifestTell ? { tell: true } : {}) }));
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const signals: Signal[] = [];
  bus.subscribe((s) => signals.push(s));
  const logs: string[] = [];
  const told: Array<{ plugin: string; text: string }> = [];
  const host = new PluginHost({ home: dir, bundledDir: bundled, settings, store, bus, log: (l) => logs.push(l), onInbox: () => {}, onTell: async (plugin, text) => { told.push({ plugin, text }); return hooks.first ?? DONE; }, ...(hooks.follow ? { onFollow: hooks.follow } : {}) });
  const replies = (): Signal[] => signals.filter((s) => s.type === 'demo.replied');
  return { store, host, logs, told, replies };
}

test('tell：清单声明且设置里开了才收；同一条去重；叫醒时标明经哪个插件；心智的回音经 reply 交回插件', async () => {
  const { store, host, told, replies } = setup(ON, true);
  host.start();
  try {
    host.tick(new Date());
    await until(() => replies().length >= 1);
    await pause(300);
    assert.deepEqual(told, [{ plugin: 'demo', text: '（经示例）看看依赖' }], '重复的那条没有再叫醒一次');
    assert.equal(replies().length, 1);
    const r = replies()[0]!.summary;
    assert.ok(r.includes('om_1') && r.includes('依赖都是新的') && r.includes('派了一只手'), r);
    assert.equal(host.snapshot()[0]!.tell, true);
  } finally { host.stop(); store.close(); }
});

test('tell：每小时最多 20 句，多的不叫醒，只回一句让它晚点再说', async () => {
  const { store, host, told, replies } = setup(ON, true);
  host.start();
  try {
    const q = await host.query('demo', 'flood', {});
    assert.ok(q.ok);
    await until(() => replies().length >= 22);
    assert.equal(told.length, 20);
    const limited = replies().filter((s) => s.summary.includes('已经说了 20 句'));
    assert.equal(limited.length, 2);
    assert.equal(replies().length - limited.length, 20);
  } finally { host.stop(); store.close(); }
});

test('tell：已排队要补的，宿主跟着等补跑的结果并转述；等太久就说一声，不再等', async () => {
  const failed: TellReply = { state: 'failed', wakeId: 'w1', error: '线程 systemError', retryAt: new Date().toISOString(), did: [] };
  const cases: Array<{ follow: TellReply | null; want: RegExp }> = [
    { follow: DONE, want: /补上了：依赖都是新的/ },
    { follow: null, want: /等了一阵还没轮到它/ },
  ];
  for (const c of cases) {
    const calls: string[] = [];
    const { store, host, replies } = setup(ON, true, { first: failed, follow: async (_p, text) => { calls.push(text); return c.follow; } });
    host.start();
    try {
      host.tick(new Date());
      await until(() => replies().length >= 2);
      assert.match(replies()[0]!.summary, /这句话已排队，稍后自动补上/);
      assert.match(replies()[1]!.summary, c.want);
      assert.deepEqual(calls, ['（经示例）看看依赖']);
    } finally { host.stop(); store.close(); }
  }
});

test('tell：清单没声明，或设置里没开 allow_tell，插件交来的话一律丢掉，不叫醒也不回话', async () => {
  const cases: Array<{ settings: Record<string, PluginSetting>; manifestTell: boolean }> = [
    { settings: ON, manifestTell: false },
    { settings: {}, manifestTell: true },
  ];
  for (const c of cases) {
    const { store, host, logs, told, replies } = setup(c.settings, c.manifestTell);
    host.start();
    try {
      host.tick(new Date());
      await until(() => logs.some((l) => l.includes('没声明 tell')));
      await pause(200);
      assert.equal(told.length, 0);
      assert.equal(replies().length, 0);
      assert.equal(host.snapshot()[0]!.tell, false);
    } finally { host.stop(); store.close(); }
  }
});

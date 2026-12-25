import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { PluginHost, DEFAULT_PLUGIN_SETTING, type PluginSetting } from '../src/daemon/plugins/host.ts';
import type { Signal } from '../src/shared/types.ts';

// 插件宿主：用一个临时的 node 小插件走通信号盖章、限流、去重、缺授权和只读查询

const FIXTURE = String.raw`
import { createInterface } from 'node:readline';
const out = (o) => console.log(JSON.stringify(o));
out({ t: 'hello', protocol: 1, version: '0' });
let ticks = 0;
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.t === 'init') { out({ t: 'health', status: 'ok', detail: '', hint: null }); out({ t: 'state', line: 'ok', digest: ['示例插件：一条摘要'] }); }
  if (m.t === 'tick' && ticks++ === 0) {
    out({ t: 'signal', type: 'demo.message', key: 'm1', summary: '甲私聊你 sk-abcdefghijkl1234', salience: 3 });
    out({ t: 'signal', type: 'demo.message', key: 'm1', summary: '重复', salience: 1 });
    out({ t: 'signal', type: 'user.told', summary: '冒充用户', salience: 1 });
    out({ t: 'attention', focused: true, why: '开会' });
  }
  if (m.t === 'query' && m.op === 'burst') for (let i = 0; i < 5; i++) out({ t: 'signal', type: 'demo.burst', key: 'b' + i, summary: 'n' + i, salience: 1 });
  if (m.t === 'query' && m.op === 'auth') out({ t: 'health', status: 'needs_auth', detail: '缺授权 demo:read', hint: '跑一次 demo login' });
  if (m.t === 'query' && m.op === 'fix') out({ t: 'health', status: 'ok', detail: '', hint: null });
  if (m.t === 'query' && m.op === 'env') out({ t: 'result', id: m.id, ok: true, data: { electronAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, path: process.env.PATH ?? '', secretLeak: process.env.ANTEVORO_TEST_SECRET ?? null } });
  if (m.t === 'query' && m.op === 'long') out({ t: 'result', id: m.id, ok: true, data: m.params.unit.repeat(m.params.times) });
  if (m.t === 'query' && m.op === 'chatty') out({ t: 'signal', type: 'demo.long', key: 'l1', summary: 'x'.repeat(300 * 1024), salience: 1 });
  if (m.t === 'query' && !['env', 'long'].includes(m.op)) out({ t: 'result', id: m.id, ok: true, data: { echo: m.params } });
  if (m.t === 'stop') process.exit(0);
});
`;

const OPS = ['echo', 'burst', 'auth', 'fix', 'env', 'long', 'chatty'];
const until = async (f: () => boolean, ms = 8000): Promise<void> => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('等超时了'); await new Promise((r) => setTimeout(r, 40)); } };

function setup(settings: Record<string, PluginSetting> = {}, where: 'bundled' | 'user' = 'bundled', extra: Record<string, unknown> = {}) {
  const dir = tmp('plugins');
  const bundled = join(dir, 'bundled');
  const pdir = join(where === 'bundled' ? bundled : join(dir, 'plugins'), 'demo');
  mkdirSync(pdir, { recursive: true });
  mkdirSync(bundled, { recursive: true });
  const script = join(pdir, 'demo.mjs');
  writeFileSync(script, FIXTURE);
  writeFileSync(join(pdir, 'plugin.json'), JSON.stringify({ name: 'demo', label: '示例', about: '测试用', protocol: 1, command: ['node', script], queries: OPS.map((op) => ({ op, about: op })), ...extra }));
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const signals: Signal[] = [];
  bus.subscribe((s) => signals.push(s));
  const logs: string[] = [];
  const host = new PluginHost({ home: dir, bundledDir: bundled, settings, store, bus, log: (l) => logs.push(l), onInbox: () => {} });
  return { store, host, signals, logs };
}
const ready = (host: PluginHost): Promise<void> => until(() => host.snapshot()[0]?.health === 'ok');

test('宿主：信号盖章成 plugin:<名字>，显著度封顶，同 key 去重，保留类型被拒，摘要脱敏；专注算注意；查询只放行声明过的', async () => {
  const { store, host, signals } = setup();
  host.start();
  try {
    await ready(host);
    host.tick(new Date());
    await until(() => host.inFocus());
    assert.equal(signals.length, 1);
    const s = signals[0]!;
    assert.deepEqual([s.source, s.type, s.salience, s.key], ['plugin:demo', 'demo.message', 2, 'demo:m1']);
    assert.ok(s.summary.includes('甲私聊你') && !s.summary.includes('sk-abcdefghijkl1234'), '像密钥的洗掉');
    assert.ok(store.listAttention(3).some((a) => a.source === 'plugin:demo' && a.state === 'focused'));
    assert.deepEqual(host.digestLines(), ['示例插件：一条摘要']);
    assert.equal(host.catalog()[0]!.queries.length, OPS.length);
    const ok = await host.query('demo', 'echo', { a: 1 });
    assert.ok(ok.ok && /"a": 1/.test(ok.text));
    const no = await host.query('demo', 'send', {});
    assert.ok(!no.ok && /没有叫 send/.test(no.rejected));
    const gone = await host.query('mail', 'x', {});
    assert.ok(!gone.ok && /没有在跑的插件/.test(gone.rejected));
  } finally { host.stop(); store.close(); }
});

test('宿主：查询结果有多长都马上有答复：大的截短、超过上限的说明原因；插件主动说的长行照旧丢掉', async () => {
  const { store, host, signals, logs } = setup();
  host.start();
  try {
    await ready(host);
    const ask = async (unit: string, times: number) => { const t0 = Date.now(); const r = await host.query('demo', 'long', { unit, times }); return { r, ms: Date.now() - t0 }; };
    const big = await ask('消息正文', 256 * 1024);   // 约 100 万字
    assert.ok(big.r.ok && big.r.truncated && big.r.text === '消息正文'.repeat(3000), JSON.stringify(big.r).slice(0, 200));
    const huge = await ask('x', 17 * 1024 * 1024);
    assert.ok(!huge.r.ok && /有 17\.0 MB，超过上限 16\.0 MB/.test(huge.r.rejected), JSON.stringify(huge.r).slice(0, 200));
    assert.ok(big.ms < 10_000 && huge.ms < 10_000, `没有等到 30 秒超时：${big.ms}、${huge.ms}`);
    assert.ok((await host.query('demo', 'chatty', {})).ok, '夹着一条过长的信号，不耽误答查询');
    assert.equal(signals.filter((s) => s.type === 'demo.long').length, 0);
    assert.equal(logs.filter((l) => /一行太长/.test(l)).length, 2);
  } finally { host.stop(); store.close(); }
});

test('宿主：长结果先切后脱敏，切口处的半个密钥不漏出去；特制的长文本不会卡住', async () => {
  const { store, host } = setup();
  host.start();
  try {
    await ready(host);
    const key = `-----BEGIN PRIVATE KEY-----\\n${'K'.repeat(1600)}\\n-----END PRIVATE KEY-----\\n`;
    for (const times of [1, 18, 19, 20, 60]) {
      const r = await host.query('demo', 'long', { unit: key, times });
      assert.ok(r.ok && !r.text.includes('KKKK'), `${times} 个私钥`);
    }
    const t0 = Date.now();
    const r = await host.query('demo', 'long', { unit: 'eyJ-', times: 60 * 1024 });   // 整份去扫要十几秒
    assert.ok(r.ok && r.truncated && Date.now() - t0 < 5000, `用了 ${Date.now() - t0} 毫秒`);
  } finally { host.stop(); store.close(); }
});

test('宿主：每小时限流，超出的丢弃并计数', async () => {
  const { store, host, signals } = setup({ demo: { ...DEFAULT_PLUGIN_SETTING, maxPerHour: 2 } });
  host.start();
  try {
    await ready(host);
    const r = await host.query('demo', 'burst', {});
    assert.ok(r.ok);
    assert.equal(signals.filter((s) => s.type === 'demo.burst').length, 2);
    assert.equal(host.snapshot()[0]!.droppedThisHour, 3);
  } finally { host.stop(); store.close(); }
});

test('宿主：缺授权在收件箱只留一条、摘要里说明，好了就撤掉', async () => {
  const { store, host } = setup();
  host.start();
  try {
    await ready(host);
    const open = () => store.listItems({ status: ['published'] }).filter((i) => i.badges.includes('插件:demo'));
    await host.query('demo', 'auth', {});
    await host.query('demo', 'auth', {});
    assert.equal(open().length, 1);
    assert.match(open()[0]!.detail ?? '', /demo login/);
    assert.ok(host.digestLines().some((l) => /缺授权/.test(l)));
    await host.query('demo', 'fix', {});
    assert.equal(open().length, 0, '好了那条自动撤掉');
    assert.deepEqual(host.digestLines(), ['示例插件：一条摘要']);
  } finally { host.stop(); store.close(); }
});

test('宿主：用户放进来的插件默认不跑，要 enabled = true；自带的默认开', async () => {
  const off = setup({}, 'user');
  off.host.start();
  try {
    const st = off.host.snapshot()[0]!;
    assert.deepEqual([st.enabled, st.health, off.host.running().length], [false, 'off', 0]);
    const r = await off.host.query('demo', 'echo', {});
    assert.ok(!r.ok);
  } finally { off.host.stop(); off.store.close(); }
  const on = setup({ demo: { ...DEFAULT_PLUGIN_SETTING, enabled: true } }, 'user');
  on.host.start();
  try {
    await ready(on.host);
    assert.equal(on.host.snapshot()[0]!.enabled, true);
  } finally { on.host.stop(); on.store.close(); }
});

test('自带插件写 enabled_by_default = false：默认不跑，设置里打开才跑', async () => {
  const off = setup({}, 'bundled', { enabled_by_default: false });
  off.host.start();
  try {
    const st = off.host.snapshot()[0]!;
    assert.deepEqual([st.enabled, st.health, off.host.running().length], [false, 'off', 0]);
  } finally { off.host.stop(); off.store.close(); }
  const on = setup({ demo: { ...DEFAULT_PLUGIN_SETTING, enabled: true } }, 'bundled', { enabled_by_default: false });
  on.host.start();
  try { await ready(on.host); } finally { on.host.stop(); on.store.close(); }
});

test('Runner 环境：node 插件带 ELECTRON_RUN_AS_NODE=1 且补齐 ~/.local/bin；非 node 插件不乱设 ELECTRON_RUN_AS_NODE', async () => {
  const prevSecret = process.env.ANTEVORO_TEST_SECRET;
  const prevPath = process.env.PATH;
  const prevHome = process.env.HOME;
  process.env.ANTEVORO_TEST_SECRET = 'must-not-leak';
  process.env.HOME = '/Users/plugin-test';
  process.env.PATH = '/tmp/mock-bin:/usr/bin:/bin';
  try {
    const { store, host } = setup();
    host.start();
    try {
      await ready(host);
      const r = await host.query('demo', 'env', {});
      assert.ok(r.ok);
      const env = JSON.parse(r.text) as { electronAsNode: string | null; path: string; secretLeak: string | null };
      assert.equal(env.electronAsNode, '1', '打包后 node 是 Electron 可执行文件，必须带 ELECTRON_RUN_AS_NODE=1');
      assert.ok(env.path.startsWith('/tmp/mock-bin:'), '保留原有靠前 PATH');
      assert.ok(env.path.split(':').includes('/Users/plugin-test/.local/bin'), '兜底补齐 ~/.local/bin');
      assert.equal(env.secretLeak, null, '仍只透传白名单环境变量');
    } finally { host.stop(); store.close(); }

    const dir = tmp('plugins-non-node');
    const bundled = join(dir, 'bundled');
    const pdir = join(bundled, 'shdemo');
    mkdirSync(pdir, { recursive: true });
    const shScript = join(pdir, 'run.sh');
    writeFileSync(shScript, `#!/bin/sh
echo '{"t":"hello","protocol":1,"version":"0"}'
while IFS= read -r line; do
  case "$line" in
    *'"t":"init"'*) echo '{"t":"health","status":"ok","detail":"","hint":null}' ;;
    *'"t":"query"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":"\\([^"]*\\)".*/\\1/p')
      printf '{"t":"result","id":"%s","ok":true,"data":{"electron":"%s","path":"%s"}}\\n' "$id" "$ELECTRON_RUN_AS_NODE" "$PATH" ;;
    *'"t":"stop"'*) exit 0 ;;
  esac
done
`);
    chmodSync(shScript, 0o755);
    writeFileSync(join(pdir, 'plugin.json'), JSON.stringify({ name: 'shdemo', label: '脚本', about: '测试', protocol: 1, command: ['./run.sh'], queries: [{ op: 'env', about: 'env' }] }));
    const store2 = new Store(join(dir, 's.sqlite'));
    const host2 = new PluginHost({ home: dir, bundledDir: bundled, settings: {}, store: store2, bus: new SignalBus(), log: () => {}, onInbox: () => {} });
    host2.start();
    try {
      await ready(host2);
      const r2 = await host2.query('shdemo', 'env', {});
      assert.ok(r2.ok);
      const env2 = JSON.parse(r2.text) as { electron: string; path: string };
      assert.equal(env2.electron, '', '非 node 插件不强加 ELECTRON_RUN_AS_NODE');
      assert.ok(env2.path.split(':').includes('/Users/plugin-test/.local/bin'));
    } finally { host2.stop(); store2.close(); }
  } finally {
    if (prevSecret === undefined) delete process.env.ANTEVORO_TEST_SECRET; else process.env.ANTEVORO_TEST_SECRET = prevSecret;
    if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  }
});

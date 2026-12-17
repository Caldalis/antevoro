import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { Takeover } from '../src/daemon/takeover.ts';
import { applyReactions, applyConfirm, applyUndo, landItem, landConfirmed, type ReactionDeps } from '../src/daemon/reactions.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { Waker } from '../src/daemon/waker.ts';
import { toldReason } from '../src/daemon/wakes.ts';
import { SpoolSource } from '../src/daemon/sources/spool.ts';
import { parseEvents, describeWhen } from '../plugins/lark/cli.ts';
import { BADGE_BYPASS, type Attention, type InboxItem } from '../src/shared/types.ts';

const APPROVE = {
  verdict: 'approve' as const,
  reasons: ['ok'],
  checked: ['ok'],
  unverifiable: [],
  model: 'fake',
  durationMs: 1,
  tokens: 0,
};

function makeItem(id: string, over: Partial<InboxItem> = {}): InboxItem {
  const now = new Date().toISOString();
  return {
    id, type: 'decide', goalId: DEFAULT_GOAL_ID, reportId: null, handId: null, status: 'published',
    title: `条目 ${id}`, detail: null, source: 'chief', badges: ['R3'], rLevel: 'R3', capability: 'terminal',
    options: null, whyNow: 'now', nudge: 1,
    landing: JSON.stringify({ kind: 'shell', cwd: '/tmp', cmd: 'true', undoCmd: null, network: false, expect: null }),
    undo: null, createdAt: now, publishedAt: now, reaction: null, reactedAt: null, undoneAt: null, adversary: APPROVE,
    ...over,
  };
}

test('Takeover.tick() 不误杀 confirm now，仅在机器休眠或 away 模式用户回来时中止', async () => {
  const dir = tmp('p1-takeover-now');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const bus = new SignalBus();
  const stops: string[] = [];
  let attention: Attention = 'focused';
  let asleep = false;
  let finishExec: ((r: { ok: boolean; detail: string }) => void) | undefined;

  const agentLanding = JSON.stringify({ kind: 'agent', app: 'com.apple.calculator', appName: '计算器', task: '1+1', expect: '2', expectRole: null, maxSteps: 5, timeoutSec: 30 });
  store.insertItem(makeItem('item-now', { capability: 'desktop_gui', badges: ['R3', '桌面'], landing: agentLanding }));
  store.insertItem(makeItem('item-away', { capability: 'desktop_gui', badges: ['R3', '桌面'], landing: agentLanding }));

  const takeover = new Takeover({
    store, bus, log: () => {},
    attention: () => attention,
    asleep: () => asleep,
    halted: () => false,
    gui: { busy: false, stopAll: async (why?: string) => { stops.push(why ?? ''); } },
    execute: () => new Promise((res) => { finishExec = res; }),
  });

  // 1. confirm now 在用户在场时执行，多拍 tick 不会触发 stopAll
  const pNow = takeover.runNow(store.getItem('item-now')!, new Date(), 'now');
  takeover.tick(new Date(Date.now() + 1_000));
  takeover.tick(new Date(Date.now() + 31_000));
  assert.deepEqual(stops, [], 'confirm now 期间用户在线不应触发 stopAll');

  // 机器休眠时仍应中止
  asleep = true;
  takeover.tick(new Date(Date.now() + 32_000));
  assert.deepEqual(stops, ['机器睡了']);
  (finishExec as (r: { ok: boolean; detail: string }) => void)({ ok: false, detail: '被打断' });
  await pNow;

  // 2. mode === 'away' 离开执行时，用户回来仍立即中止
  stops.length = 0;
  asleep = false;
  attention = 'away';
  const pAway = takeover.runNow(store.getItem('item-away')!, new Date(), 'away');
  takeover.tick(new Date(Date.now() + 40_000));
  assert.deepEqual(stops, [], '仍在 away 不中止');
  attention = 'focused';
  takeover.tick(new Date(Date.now() + 41_000));
  assert.equal(stops.length, 1);
  assert.match(stops[0]!, /用户回来了/);
  (finishExec as (r: { ok: boolean; detail: string }) => void)({ ok: false, detail: '被打断' });
  await pAway;

  store.close();
});

test('reactions.ts 单条目并发锁：拦截重复 confirm/react/undo，同时允许 confirm->takeover->landConfirmed 重入', async () => {
  const dir = tmp('p1-item-lock');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const bus = new SignalBus();
  let pluginCalls = 0;
  let shellCalls = 0;
  let agentCalls = 0;

  store.insertItem(makeItem('item-send', {
    capability: 'messaging',
    landing: JSON.stringify({ kind: 'plugin.action', plugin: 'gmail', op: 'send', about: 'send', effect: 'send', reversible: false, params: {} }),
  }));
  store.insertItem(makeItem('item-r2', {
    rLevel: 'R2', badges: ['R2'], capability: 'terminal',
    landing: JSON.stringify({ kind: 'shell', cwd: dir, cmd: 'true', undoCmd: 'true', network: false, expect: null }),
  }));
  store.insertItem(makeItem('item-undo', {
    status: 'reacted', reaction: 'Y', rLevel: 'R2', badges: ['R2'], capability: 'terminal',
    landing: JSON.stringify({ kind: 'shell', cwd: dir, cmd: 'true', undoCmd: 'true', network: false, expect: null }),
    undo: JSON.stringify({ kind: 'shell.undo', cwd: dir, cmd: 'true', network: false }),
  }));
  store.insertItem(makeItem('item-agent', {
    capability: 'desktop_gui', badges: ['R3', '桌面'],
    landing: JSON.stringify({ kind: 'agent', app: 'com.apple.calculator', appName: '计算器', task: '1+1', expect: '2', expectRole: null, maxSteps: 5, timeoutSec: 30 }),
  }));

  const deps: ReactionDeps = {
    store, bus, guard,
    attention: () => 'focused',
    executors: {
      shell: async () => { shellCalls++; await new Promise((r) => setTimeout(r, 30)); return { exitCode: 0, stdout: '', stderr: '', durationMs: 30, timedOut: false }; },
      plugin: async () => { pluginCalls++; await new Promise((r) => setTimeout(r, 30)); return { ok: true, data: { id: 'm1' } }; },
      agent: async () => { agentCalls++; await new Promise((r) => setTimeout(r, 20)); return { ok: true, detail: 'ok', undo: null, postcondition: 'ok' }; },
    },
  };
  deps.takeover = new Takeover({
    store, bus, log: () => {}, attention: () => 'focused', asleep: () => false, halted: () => false,
    gui: { busy: false, stopAll: async () => {} },
    execute: (item, watch) => landConfirmed(deps, item, new Date().toISOString(), watch ? 'takeover' : 'now'),
  });

  // 1. 并发 confirm 同一不可逆插件动作：仅执行一次
  const [c1, c2] = await Promise.all([
    applyConfirm(deps, { kind: 'confirm', id: 'c1', itemId: 'item-send' }),
    applyConfirm(deps, { kind: 'confirm', id: 'c2', itemId: 'item-send' }),
  ]);
  assert.equal(pluginCalls, 1);
  assert.equal([c1.ok, c2.ok].filter(Boolean).length, 1);
  assert.match((c1.ok ? c2.detail : c1.detail), /正在处理中/);

  // 2. 并发 react Y 和 react N 同一条目：互斥，仅 Y 执行成功
  const [r1, r2] = await Promise.all([
    applyReactions(deps, { kind: 'react', id: 'r1', note: '', picks: [{ itemId: 'item-r2', reaction: 'Y' }] }),
    applyReactions(deps, { kind: 'react', id: 'r2', note: '', picks: [{ itemId: 'item-r2', reaction: 'N' }] }),
  ]);
  assert.equal(shellCalls, 1);
  assert.equal(r1[0]!.ok, true);
  assert.equal(r2[0]!.ok, false);
  assert.match(r2[0]!.detail, /正在处理中/);
  assert.equal(store.getItem('item-r2')!.reaction, 'Y');

  // 3. 并发 undo（无 itemId，同时命中 latestLanded）：仅执行一次撤销，战绩只记 1 次
  shellCalls = 0;
  const [u1, u2] = await Promise.all([
    applyUndo(deps, { kind: 'undo', id: 'u1', itemId: 'item-undo', note: '' }),
    applyUndo(deps, { kind: 'undo', id: 'u2', itemId: 'item-undo', note: '' }),
  ]);
  assert.equal(shellCalls, 1);
  assert.equal([u1.ok, u2.ok].filter(Boolean).length, 1);
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.record.undo, 1);

  // 4. applyConfirm -> Takeover.runNow -> landConfirmed 同一异步链重入不自锁，而外部并发 confirm 被拦截
  const [a1, a2] = await Promise.all([
    applyConfirm(deps, { kind: 'confirm', id: 'a1', itemId: 'item-agent', now: true }),
    applyConfirm(deps, { kind: 'confirm', id: 'a2', itemId: 'item-agent', now: true }),
  ]);
  assert.equal(agentCalls, 1);
  assert.equal(a1.ok, true, a1.detail);
  assert.equal(a2.ok, false);
  assert.match(a2.detail, /正在处理中/);

  store.close();
});

test('bypass 下不可逆 plugin.action 不贴落地不问徽章、不发错误失败状态，且用户可正常手动 confirm', async () => {
  const dir = tmp('p1-bypass-plugin');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  guard.set('trustMode', 'bypass');
  const bus = new SignalBus();
  let pluginCalls = 0;
  let shellShouldFail = true;

  const deps: ReactionDeps = {
    store, bus, guard,
    executors: {
      shell: async () => ({ exitCode: shellShouldFail ? 1 : 0, stdout: '', stderr: shellShouldFail ? 'fail' : '', durationMs: 1, timedOut: false }),
      plugin: async () => { pluginCalls++; return { ok: true, data: { id: 'msg-1' } }; },
    },
  };
  const inbox = new Inbox({
    store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'),
    allowedHosts: [], log: () => {},
    plugins: { actions: () => [{ name: 'gmail', label: 'Gmail', actions: [{ op: 'send', about: '发邮件', effect: 'send', reversible: false }] }] },
    adversary: { review: async () => ({ ok: true as const, verdict: APPROVE }) } as never,
    autoLand: (item, now, nod) => landItem(deps, item, now, nod),
  });

  // 1. 不可逆插件发送：不走 bypass，直接按 R3 投递，用户手动 confirm 成功
  const pub = await inbox.publish({
    type: 'decide', title: '给外部发邮件', detail: null, whyNow: 'w', nudge: 2,
    goalId: null, handId: null, source: null, memoryIds: [],
    action: { kind: 'plugin.action', plugin: 'gmail', op: 'send', params: { to: 'a@b.c' } },
  });
  assert.ok(pub.ok);
  const item = store.getItem(pub.itemId)!;
  assert.ok(!item.badges.includes(BADGE_BYPASS), '不可逆发信不应带落地不问徽章');
  assert.equal(store.listItems().filter((i) => i.type === 'status').length, 0, '不产生虚假自动落地失败状态');
  assert.equal(pluginCalls, 0);

  const cf = await applyConfirm(deps, { kind: 'confirm', id: 'cf1', itemId: pub.itemId });
  assert.ok(cf.ok, cf.detail);
  assert.equal(pluginCalls, 1);
  assert.equal(store.getItem(pub.itemId)!.reaction, 'Y');

  // 2. bypass 下普通 R3 动作自动落地失败时摘掉 BADGE_BYPASS；即便切回 auto，用户手动 confirm 一次即成功
  const pubShell = await inbox.publish({
    type: 'decide', title: '执行命令', detail: null, whyNow: 'w', nudge: 1,
    goalId: null, handId: null, source: null, memoryIds: [],
    action: { kind: 'shell', cwd: dir, cmd: 'false' },
  });
  assert.ok(pubShell.ok);
  assert.ok(!store.getItem(pubShell.itemId)!.badges.includes(BADGE_BYPASS), 'bypass 落地失败后应清除落地不问徽章');

  // 3. 兼容历史残留 BADGE_BYPASS 条目：takeover 自动执行切回 auto 时仍拦截，用户亲手 confirm 则成功
  store.insertItem(makeItem('item-legacy-bypass', { badges: ['R3', BADGE_BYPASS] }));
  guard.set('trustMode', 'auto');
  shellShouldFail = false;
  const blockedTakeover = await landConfirmed(deps, store.getItem('item-legacy-bypass')!, new Date().toISOString(), 'takeover');
  assert.equal(blockedTakeover.ok, false);
  assert.match(blockedTakeover.detail, /没有人点过头/);

  store.insertItem(makeItem('item-legacy-confirm', { badges: ['R3', BADGE_BYPASS] }));
  const manualConfirm = await applyConfirm(deps, { kind: 'confirm', id: 'cf2', itemId: 'item-legacy-confirm' });
  assert.ok(manualConfirm.ok, manualConfirm.detail);
  assert.equal(store.getItem('item-legacy-confirm')!.reaction, 'Y');

  store.close();
});

test('Waker 唤醒成功与 release(resumed) 均清零 deferredUntil，不阻挡后续补跑与非紧急唤醒', async () => {
  const dir = tmp('p1-waker-defer');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const woken: string[][] = [];
  let seq = 0;
  const chief = {
    awake: false, current: '',
    async wake(input: { reasons: string[]; flags: Record<string, boolean | undefined> }) {
      woken.push(input.reasons);
      if (!this.awake) {
        this.current = `wake-${++seq}`;
        store.insertWake({ id: this.current, ts: new Date().toISOString(), reason: input.reasons, urgent: !!input.flags.urgent, digestHash: '', flags: input.flags });
        this.awake = true;
      }
      return this.current;
    },
  };
  const waker = new Waker({
    store, guard, log: () => {}, chief: () => chief as never, gateway: null, halted: () => null, attention: () => 'gap', sleptAt: () => 0,
    context: () => ({ attention: { state: 'gap' as const, idleMinutes: 1 } }), framing: async () => [], inboxChanged: () => {}, soon: () => {},
  });

  const t0 = Date.now();
  // 1. 普通唤醒失败进入退避，下一条非紧急唤醒命中退避并设置 deferredUntil
  await waker.process([{ deliver: 'chief', triggers: ['trg-1'], reasons: ['r1'], urgent: false }], new Date(t0));
  chief.awake = false;
  waker.ended(chief.current, 'error', 'upstream 500', false);
  await waker.process([{ deliver: 'chief', triggers: ['trg-2'], reasons: ['r2'], urgent: false }], new Date(t0 + 60_000));
  assert.equal(woken.length, 1);

  // 2. 紧急 tell 成功 -> 清退避与 deferredUntil
  await waker.process([{ deliver: 'chief', triggers: ['builtin:user.told'], reasons: [toldReason('hi')], urgent: true }], new Date(t0 + 120_000));
  chief.awake = false;
  waker.ended(chief.current, 'sleep', 'ok', true);
  assert.equal(woken.length, 2);

  // 3. 随后非紧急唤醒立刻放行，不再被旧 deferredUntil 拦截
  await waker.process([{ deliver: 'chief', triggers: ['trg-3'], reasons: ['r3'], urgent: false }], new Date(t0 + 125_000));
  assert.equal(woken.length, 3, '成功唤醒后旧 deferredUntil 已清零');
  chief.awake = false;
  waker.ended(chief.current, 'sleep', 'ok', true);

  // 4. 构造限流推迟窗口后调 release('resumed')，并放宽限流，非紧急唤醒立即可执行
  store.setGuard('maxChiefWakesPerHour', '1');
  await waker.process([{ deliver: 'chief', triggers: ['trg-4'], reasons: ['r4'], urgent: false }], new Date(t0 + 130_000));
  assert.equal(woken.length, 3, '限流触发 deferredUntil');
  store.setGuard('maxChiefWakesPerHour', '99');
  waker.release('resumed');
  await waker.process([], new Date(t0 + 131_000));
  assert.equal(woken.length, 4, 'release(resumed) 应清零 deferredUntil');

  store.close();
});

test('Lark 全天日程按本地日历日期解析与展示，且非法时间不抛错', () => {
  const events = parseEvents({
    events: [
      { event_id: 'e-today', summary: '今天假期', start_time: { date: '2026-11-01' }, end_time: { date: '2026-11-02' } },
      { event_id: 'e-tomorrow', summary: '明天出差', start_time: { date: '2026-11-02' }, end_time: { date: '2026-11-03' } },
      { event_id: 'e-str', summary: '纯字符串全天', start_time: '2026-11-01', end_time: '2026-11-02' },
      { event_id: 'e-bad', summary: '坏时间', start_time: { timestamp: 'not-a-number' } },
    ],
  });
  assert.equal(events.length, 3, '非法时间戳条目应安全跳过不抛错');

  const morning = new Date(2026, 10, 1, 9, 0, 0);   // 本地 2026-11-01 09:00
  const night = new Date(2026, 10, 1, 23, 30, 0);    // 本地 2026-11-01 23:30
  assert.equal(describeWhen(events[0]!, morning), '今天 全天');
  assert.equal(describeWhen(events[0]!, night), '今天 全天');
  assert.equal(describeWhen(events[1]!, morning), '11-02 全天');
  assert.equal(describeWhen(events[2]!, morning), '今天 全天');
  assert.equal(events[0]!.startAt, events[2]!.startAt, '对象 date 与纯字符串 YYYY-MM-DD 解析结果应一致');
});

test('SpoolSource 同名信号文件重复投递生成唯一信号 ID，不撞主键', () => {
  const dir = tmp('p1-spool-id');
  const spoolDir = join(dir, 'spool');
  mkdirSync(spoolDir, { recursive: true });
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const spool = new SpoolSource(spoolDir, bus);

  const payload = JSON.stringify({ source: 'user', type: 'shell.opened', summary: 'open', salience: 0 });
  writeFileSync(join(spoolDir, 'same-shell.json'), payload);
  spool.poll();
  writeFileSync(join(spoolDir, 'same-shell.json'), payload);
  spool.poll();

  const sigs = bus.drain();
  assert.equal(sigs.length, 2);
  assert.notEqual(sigs[0]!.id, sigs[1]!.id);
  assert.doesNotThrow(() => { for (const s of sigs) store.insertSignal(s); });
  store.close();
});

test('updater.cjs 放行 fc/fd 开头公网域名、拦截真 IPv6 私有地址，且在途 check 不覆写活跃 download 状态', async () => {
  const updaterMod = createRequire(import.meta.url)('../src/desktop/shell/updater.cjs') as {
    isSafeUrl(rawUrl: string, allowLocalhost?: boolean): boolean;
    createUpdater(opts: Record<string, unknown>): {
      getState(): { status: string; downloadedBytes: number; installerPath: string | null; release: { version: string } | null };
      check(params?: { manual?: boolean }): Promise<{ status: string }>;
      download(): Promise<{ status: string; installerPath: string | null; release: { version: string } | null }>;
      stop(): void;
    };
  };

  // 1. fc/fd 开头公网域名放行；真正 IPv6 私有/链路本地/未指定地址拦截
  assert.equal(updaterMod.isSafeUrl('https://fcdn.example.com/Antevoro.dmg'), true);
  assert.equal(updaterMod.isSafeUrl('https://fd-assets.fastly.net/Antevoro.dmg'), true);
  assert.equal(updaterMod.isSafeUrl('https://fc.github.io/Antevoro.dmg'), true);
  assert.equal(updaterMod.isSafeUrl('https://[2606:4700::1]/Antevoro.dmg'), true);
  assert.equal(updaterMod.isSafeUrl('https://[::]/Antevoro.dmg'), false);
  assert.equal(updaterMod.isSafeUrl('https://[::1]/Antevoro.dmg'), false);
  assert.equal(updaterMod.isSafeUrl('https://[fc00::1]/Antevoro.dmg'), false);
  assert.equal(updaterMod.isSafeUrl('https://[fd12:3456::1]/Antevoro.dmg'), false);
  assert.equal(updaterMod.isSafeUrl('https://[fe80::1]/Antevoro.dmg'), false);
  assert.equal(updaterMod.isSafeUrl('https://[febf::1]/Antevoro.dmg'), false);
  assert.equal(updaterMod.isSafeUrl('https://[::ffff:127.0.0.1]/Antevoro.dmg'), false);

  // 2. check 在途期间启动 download，即便 fetch 忽略 AbortSignal，在途 check 返回新版也不覆写 downloading 状态
  const dir = tmp('p1-updater-race');
  let releaseCheck: (() => void) | undefined;
  let releaseDownload: (() => void) | undefined;
  let checkCount = 0;
  let checkAborted = false;

  const fakeFetch = async (url: string, init?: { signal?: AbortSignal }) => {
    if (url.includes('releases/latest')) {
      checkCount++;
      if (checkCount === 1) {
        return new Response(JSON.stringify({
          tag_name: 'v0.0.3',
          assets: [{ name: 'Antevoro-0.0.3-arm64.dmg', browser_download_url: 'https://github.com/Caldalis/antevoro/releases/download/v0.0.3/Antevoro-0.0.3-arm64.dmg', size: 100 }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      init?.signal?.addEventListener('abort', () => { checkAborted = true; });
      await new Promise<void>((r) => { releaseCheck = r; });
      // 模拟忽略 signal 的响应，故意返回更新版本号 v0.0.4 验证不会被偷换
      return new Response(JSON.stringify({
        tag_name: 'v0.0.4',
        assets: [{ name: 'Antevoro-0.0.4-arm64.dmg', browser_download_url: 'https://github.com/Caldalis/antevoro/releases/download/v0.0.4/Antevoro-0.0.4-arm64.dmg', size: 200 }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(20));
        releaseDownload = () => { controller.enqueue(new Uint8Array(80)); controller.close(); };
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-length': '100' } });
  };

  const u = updaterMod.createUpdater({
    currentVersion: '0.0.2',
    packaged: true,
    userDataDir: join(dir, 'userData'),
    downloadsDir: join(dir, 'downloads'),
    arch: 'arm64',
    fetchImpl: fakeFetch,
    openPath: async () => '',
  });
  try {
    await u.check({ manual: true });
    const pCheck2 = u.check({ manual: false });
    await new Promise((r) => setTimeout(r, 10));
    const pDl = u.download();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(checkAborted, true, '开始下载应主动中止在途 check');
    assert.equal(u.getState().status, 'downloading');

    (releaseCheck as () => void)();
    await pCheck2;
    assert.equal(u.getState().status, 'downloading', '在途 check 返回不得覆写 downloading 状态');
    assert.equal(u.getState().release?.version, '0.0.3', '在途 check 返回不得偷换正在下载的 release');

    (releaseDownload as () => void)();
    const done = await pDl;
    assert.equal(done.status, 'downloaded');
    assert.equal(done.release?.version, '0.0.3');
    assert.ok(done.installerPath);
  } finally {
    u.stop();
  }
});

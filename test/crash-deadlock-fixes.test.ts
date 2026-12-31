import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { gzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { mkzip } from './support/mkzip.ts';
import { parseMarkdown } from '../src/desktop/ui/markdown-parse.ts';
import { ZipFile, MAX_ENTRY_BYTES } from '../src/daemon/readers/zip.ts';
import { elements } from '../src/daemon/readers/xml.ts';
import { readXlsx } from '../src/daemon/readers/xlsx.ts';
import { readPptx } from '../src/daemon/readers/office.ts';
import { htmlToText } from '../src/daemon/web/html.ts';
import { safeGet } from '../src/daemon/web/net.ts';
import { Store } from '../src/store/repo.ts';
import { Guard, nextLocalTime, validateGuardValue } from '../src/daemon/guard.ts';
import { Memory } from '../src/daemon/memory.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Chief } from '../src/daemon/chief.ts';
import { HandManager } from '../src/daemon/hands.ts';
import { WorktreeManager } from '../src/daemon/worktree.ts';
import { CopyManager } from '../src/daemon/copydir.ts';
import { Replay } from '../src/daemon/replay/index.ts';
import { GuiAgent } from '../src/daemon/desktop.ts';
import { SocketServer, socketPath, probeLiveSocket } from '../src/daemon/socket.ts';
import { RepoSource } from '../src/daemon/sources/workspace.ts';
import { parseRequest, parseSignal } from '../src/daemon/sources/spool.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { requestGuardChange } from '../src/daemon/tools/guard.ts';
import { applyGuardSet, applyUndo } from '../src/daemon/reactions.ts';
import { ping, request } from '../src/cli/client.ts';
import { AppServer } from '../src/codex/appserver.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('Markdown 解析：带特殊符号围栏语言与空标题不死循环', () => {
  const src = [
    '```c++',
    'int main() { return 0; }',
    '```',
    '## ',
    '#   ',
    '```ts title="app.ts"',
    'export const x = 1;',
    '```',
    '普通段落',
  ].join('\n');
  const blocks = parseMarkdown(src);
  assert.equal(blocks[0]?.kind, 'code');
  assert.equal(blocks[0]?.kind === 'code' && blocks[0].lang, 'c++');
  assert.ok(blocks.some((b) => b.kind === 'code' && b.lang === 'ts title="app.ts"'));
  assert.ok(blocks.some((b) => b.kind === 'p' && b.lines.includes('普通段落')));
});

test('XLSX/ZIP/XML/HTML：超长列名不死循环，重复引用去重，stored 越界拒读，未闭合标签呈线性时间', () => {
  const dir = tmp('readers-safety');

  // 1) 超长列名（此前 220 个 A 让 colNo 溢出为 Infinity，colName(Infinity) 死循环 OOM）
  const badColSheet = `<worksheet><sheetData><row r="1"><c r="${'A'.repeat(300)}1"><v>1</v></c><c r="A1"><v>42</v></c></row></sheetData></worksheet>`;
  const xlsxPath = mkzip(dir, 'overflow.xlsx', {
    'xl/workbook.xml': '<workbook xmlns:r="r"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/><sheet name="Dup" sheetId="2" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="t" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': badColSheet,
  });
  const x = readXlsx(ZipFile.open(xlsxPath));
  assert.equal(x.stats.sheets, 1, '重复引用的工作表路径应去重');
  assert.match(x.text, /1 \| 42/);

  // 2) pptx 重复 r:id 去重
  const pptxPath = mkzip(dir, 'dup.pptx', {
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="1" r:id="r1"/><p:sldId id="2" r:id="r1"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="r1" Type="t" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Hello</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
  });
  const p = readPptx(ZipFile.open(pptxPath));
  assert.equal(p.stats.slides, 1);

  // 3) stored 伪造 size=0 且 compressedSize > MAX_ENTRY_BYTES 被拦截
  const smallZip = mkzip(dir, 'fake.zip', { 'a.txt': 'hi' });
  const z = ZipFile.open(smallZip);
  const idx = (z as unknown as { index: Map<string, { method: number; size: number; compressedSize: number }> }).index;
  const entry = idx.get('a.txt')!;
  entry.method = 0;
  entry.size = 0;
  entry.compressedSize = MAX_ENTRY_BYTES + 1;
  assert.throws(() => z.read('a.txt'), /不读/);

  // 4) 未闭合 XML 与 HTML 标签线性时间（不再 O(N^2)）
  const t0 = Date.now();
  const xmlHits = elements('<w:p>'.repeat(20_000) + '<w:p>ok</w:p>', 'w:p');
  assert.equal(xmlHits.length, 1);
  assert.ok(Date.now() - t0 < 500, 'XML 线性扫描应在 500ms 内完成');

  const t1 = Date.now();
  const page = htmlToText('<html><body>' + '<script>'.repeat(20_000) + '<p>可见正文</p></body></html>', 'https://example.com');
  assert.match(page.text, /可见正文/);
  assert.ok(Date.now() - t1 < 500, 'HTML 线性扫描应在 500ms 内完成');
});

test('Chief：swap / interrupt 失败不再永久死锁；多 turn 注入不提前收尾且重置 asleep；rotate 与 wake 串行化', async () => {
  const dir = tmp('chief-deadlock');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const memoryDir = join(dir, 'memory'); mkdirSync(memoryDir);
  writeFileSync(join(memoryDir, 'charter.md'), '# charter');
  const ws = join(dir, 'ws'); mkdirSync(ws);

  let thrSeq = 0;
  let turnSeq = 0;
  let releaseRotate: (() => void) | undefined;
  let holdNextThreadStart = false;
  let interruptThrows = false;
  const startedTurns: Array<{ threadId: string; turnId: string }> = [];

  const makeServer = () => ({
    threadStart: async () => {
      if (holdNextThreadStart) {
        holdNextThreadStart = false;
        await new Promise<void>((r) => { releaseRotate = r; });
      }
      return { thread: { id: `thr-${++thrSeq}` } };
    },
    threadResume: async (p: { threadId: string }) => ({ thread: { id: p.threadId } }),
    turnStart: async (p: { threadId: string }) => {
      const id = `turn-${++turnSeq}`;
      startedTurns.push({ threadId: p.threadId, turnId: id });
      return { turn: { id, status: 'inProgress' } };
    },
    turnInterrupt: async () => {
      if (interruptThrows) throw new Error('turn not found');
      return {};
    },
  });

  const chief = new Chief({
    store, memory: new Memory(store, memoryDir), guard, appServer: makeServer() as never,
    config: { home: dir, models: { chief: { model: 'm', provider: 'p' } }, chief: { rotate: 'daily' } } as never,
    charterPath: join(memoryDir, 'charter.md'), memoryDir, workspace: new Workspace([ws]), wakesDir: join(dir, 'wakes'),
    hands: {} as never, inbox: {} as never, wakes: {} as never, log: () => {},
  });
  const wakeInput = (reasons: string[]) => ({ reasons, flags: {}, attention: { state: 'gap' as const, idleMinutes: 1 }, guardCtx: guard.context(new Date(), 'gap'), terminalAttached: false });

  await chief.ensureThread();

  // 1) swap() 时立刻收尾僵尸 active，不永久假死
  const w1 = await chief.wake(wakeInput(['测试 swap']));
  assert.equal(chief.awake, true);
  chief.swap(makeServer() as never, {} as never);
  assert.equal(chief.awake, false);
  assert.equal(store.getWake(w1)?.endedWith, 'error');

  // 2) interrupt() 调用 turnInterrupt 抛错时自动收尾，不永久死锁
  await chief.ensureThread();
  const w2 = await chief.wake(wakeInput(['测试 interrupt 抛错']));
  interruptThrows = true;
  await chief.interrupt('看门狗超时');
  interruptThrows = false;
  assert.equal(chief.awake, false);
  assert.equal(store.getWake(w2)?.endedWith, 'error');

  // 3) 醒着时注入 Turn 2：Turn 1 调了 sleep 且先 completed，不能提前结束，Turn 2 照常可调工具
  await chief.wake(wakeInput(['首轮消息']));
  const t1 = startedTurns.at(-1)!.turnId;
  const sleepRes = await chief.onToolCall({ threadId: chief.threadId!, turnId: t1, callId: 'c1', namespace: null, tool: 'sleep', arguments: { why: 'done' } });
  assert.match(sleepRes!.contentItems[0]!.type === 'inputText' ? sleepRes!.contentItems[0]!.text : '', /"ok":true/);
  await chief.wake(wakeInput(['追问消息']));
  const t2 = startedTurns.at(-1)!.turnId;
  assert.notEqual(t1, t2);
  chief.onNotification('turn/completed', { threadId: chief.threadId!, turn: { id: t1, status: 'completed' } });
  assert.equal(chief.awake, true, 'Turn 1 结束但 Turn 2 仍在跑，唤醒不能提前结束');
  const toolInT2 = await chief.onToolCall({ threadId: chief.threadId!, turnId: t2, callId: 'c2', namespace: null, tool: 'recall', arguments: { query: 'x' } });
  assert.match(toolInT2!.contentItems[0]!.type === 'inputText' ? toolInT2!.contentItems[0]!.text : '', /"ok":true/, '注入 Turn 2 后 asleep 已重置，工具应可用');
  chief.onNotification('turn/completed', { threadId: chief.threadId!, turn: { id: t2, status: 'completed' } });
  assert.equal(chief.awake, false, 'Turn 2 结束后整次唤醒才结束');

  // 4) rotate() 进行中并发 wake() 会等待换线完成并使用新线程
  holdNextThreadStart = true;
  const rot = chief.rotate('每日换新');
  const w4 = chief.wake(wakeInput(['换线期间到来的消息']));
  await sleep(20);
  assert.ok(releaseRotate, 'rotate 应正在等待 threadStart');
  (releaseRotate as () => void)();
  await Promise.all([rot, w4]);
  assert.equal(startedTurns.at(-1)!.threadId, chief.threadId, 'wake 必须落在新线程上，不能用旧线程');
  store.close();
});

test('SocketServer 单实例保护：不删除活着的 daemon socket；能恢复崩溃残留死 socket', async () => {
  const home = tmp('sock-single');
  const mk = () => new SocketServer({
    home, log: () => {}, parseRequest, parseSignal,
    onRequest: async () => ({ ok: true }),
    onSignal: () => ({ ok: true, id: 's' }),
  });

  const s1 = mk();
  s1.start();
  await sleep(120);
  assert.equal(await probeLiveSocket(home), true);
  assert.equal((await ping(home))?.pid, process.pid);

  // 第二个实例尝试启动：不得删掉 s1 的 socket，且 stop() 也不得误删
  const s2 = mk();
  s2.start();
  await sleep(150);
  assert.equal((await ping(home))?.pid, process.pid, 's1 的 socket 仍存活');
  s2.stop();
  await sleep(50);
  assert.equal((await ping(home))?.pid, process.pid, 's2.stop() 不得误删 s1 的 socket');
  s1.stop();

  // 模拟崩溃残留的死 socket 文件：新实例应自动清理并监听成功
  const staleHome = tmp('sock-stale');
  const raw = createNetServer();
  await new Promise<void>((r) => raw.listen(socketPath(staleHome), r));
  // 拷贝路径保留死节点：手动建一个普通文件占住 socket 路径模拟无法连接的残留
  raw.close();
  writeFileSync(socketPath(staleHome), '');
  assert.equal(await probeLiveSocket(staleHome), false);
  const s3 = new SocketServer({
    home: staleHome, log: () => {}, parseRequest, parseSignal,
    onRequest: async () => ({ ok: true }),
    onSignal: () => ({ ok: true, id: 's' }),
  });
  s3.start();
  await sleep(150);
  assert.equal((await ping(staleHome))?.pid, process.pid);
  s3.stop();
});

test('Guard 强校验：拒绝 null / 畸形数组 / 非法 consolidationAt，读库脏值安全回退；applyUndo 候选条目不抛 TypeError', async () => {
  const dir = tmp('guard-valid');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const deps = { store, bus: new SignalBus(), guard, executors: { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }) } };

  for (const [k, v] of [
    ['cruiseEveryMin', null],
    ['maxHandsByAttention', {}],
    ['maxNudgesPerDay', { 3: 1 }],
    ['quietHours', [null]],
    ['quietHours', [{ from: '25:00', to: '07:00' }]],
    ['consolidationAt', 'invalid'],
    ['consolidationAt', '24:00'],
    ['maxChiefWakesPerHour', -1],
    ['adversaryR2Rate', 2],
    ['__proto__', {}],
  ] as Array<[string, unknown]>) {
    assert.ok(validateGuardValue(k, v) !== null, `应拒绝 ${k}=${JSON.stringify(v)}`);
    assert.equal(applyGuardSet(deps, { kind: 'guard_set', id: 'g', values: { [k]: v }, note: '' }).ok, false);
  }

  const toolRes = await requestGuardChange.handle({ key: 'cruiseEveryMin', value: 'null', why: 'test' }, {} as never);
  assert.equal(toolRes.ok, false);

  // 即使库里已有脏数据，Guard.values() 与 nextLocalTime 也安全兜底不崩溃
  store.setGuard('cruiseEveryMin', 'null');
  store.setGuard('consolidationAt', '"not-a-time"');
  assert.equal(guard.values().cruiseEveryMin.away, 20);
  assert.equal(guard.values().consolidationAt, '03:30');
  assert.equal(Number.isNaN(nextLocalTime('invalid', new Date()).getTime()), false);

  // applyUndo 对已确认但无 landing 的 candidate 不抛 TypeError
  const now = new Date().toISOString();
  store.insertItem({
    id: 'item-cand', type: 'candidate', goalId: null, reportId: null, handId: null, status: 'reacted',
    title: '候选目标', detail: null, source: 'chief', badges: [], rLevel: null, capability: null,
    options: null, whyNow: null, nudge: 1, landing: null, undo: null,
    createdAt: now, publishedAt: now, reaction: 'Y', reactedAt: now, undoneAt: null,
  });
  const u = await applyUndo(deps, { kind: 'undo', id: 'u1', itemId: 'item-cand', note: '' });
  assert.equal(u.ok, false);
  assert.match(u.detail, /没有撤销/);
  store.close();
});

test('web/net.ts：gzip 响应流中途对端重置连接，正常 reject 不触发 uncaughtException', async () => {
  const srv = createServer((_req, res) => {
    const gz = gzipSync(Buffer.alloc(64_000, 'x'));
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
    res.write(gz.subarray(0, 64));
    setTimeout(() => { res.socket?.destroy(); }, 20);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const lookup = (_h: string, o: { all?: boolean }, cb: (e: null, a: unknown, f?: number) => void) =>
    (o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4));

  const uncaught: Error[] = [];
  const onUncaught = (e: Error) => { uncaught.push(e); };
  process.on('uncaughtException', onUncaught);
  try {
    await assert.rejects(safeGet(`http://pub.test:${port}/broken-gzip`, { maxBytes: 100_000, timeoutMs: 3000, blocked: [], lookup: lookup as never }));
    await sleep(50);
    assert.equal(uncaught.length, 0, `不应触发 uncaughtException: ${uncaught[0]?.message ?? ''}`);
  } finally {
    process.off('uncaughtException', onUncaught);
    srv.close();
  }
});

test('GuiAgent：助手启动失败不泄漏占位锁；未调 done 直接 turn/completed 立刻收尾', async () => {
  const dir = tmp('gui-fix');
  const store = new Store(join(dir, 's.sqlite'));
  const charter = join(dir, 'desktop.md');
  writeFileSync(charter, '# desktop');
  const recipe = { kind: 'agent' as const, app: 'com.apple.calculator', appName: '计算器', task: 't', expect: '36', expectRole: null, maxSteps: 5, timeoutSec: 300 };

  // 1) 不存在的助手二进制：迅速失败且不留占位锁
  const guiBad = new GuiAgent({
    appServer: {} as never, config: { home: dir, models: { hand: { model: 'm', provider: 'p' } } } as never,
    store, charterPath: charter, helperPath: () => join(dir, 'no-such-helper'), repos: () => [], halted: () => false, log: () => {},
  });
  const t0 = Date.now();
  const rBad = await guiBad.run(recipe, 'ref-1');
  assert.equal(rBad.ok, false);
  assert.equal(guiBad.busy, false, '失败后绝不能残留 placeholder');
  assert.ok(Date.now() - t0 < 2000, '不存在的助手应立刻失败而非等 10 秒');

  // 2) 假助手返回 hello+ok，模型未调 done 直接 turn/completed -> 立刻结束而不等 300 秒
  const fakeBin = join(dir, 'fake-helper.mjs');
  writeFileSync(fakeBin, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
console.log(JSON.stringify({ id: 'hello', ok: true, ax: true }));
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.op === 'check') console.log(JSON.stringify({ id: m.id, ok: true, found: false }));
  else console.log(JSON.stringify({ id: m.id, ok: true, tree: '' }));
});
`, { mode: 0o755 });
  let gui!: GuiAgent;
  const fakeApp = {
    threadStart: async () => ({ thread: { id: 'thr-gui-1' } }),
    turnStart: async () => {
      setTimeout(() => gui.onNotification('turn/completed', { threadId: 'thr-gui-1', turn: { id: 'turn-1', status: 'completed' } }), 30);
      return { turn: { id: 'turn-1', status: 'inProgress' } };
    },
    turnInterrupt: async () => ({}),
  };
  gui = new GuiAgent({
    appServer: fakeApp as never, config: { home: dir, models: { hand: { model: 'm', provider: 'p' } } } as never,
    store, charterPath: charter, helperPath: () => fakeBin, repos: () => [], halted: () => false, log: () => {},
  });
  const t1 = Date.now();
  const r2 = await gui.run(recipe, 'ref-2');
  assert.equal(r2.ok, false);
  assert.match(r2.why, /未调 done/);
  assert.equal(gui.busy, false);
  assert.ok(Date.now() - t1 < 5000, '应立即结束而不僵死 300 秒');
  store.close();
});

test('HandManager：急停后 launch 不覆写回 working；steer 更新 turnId；reconcile 可判卡死的 launching 超时', async () => {
  const dir = tmp('hands-fix');
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const charter = join(dir, 'hand.md');
  writeFileSync(charter, '# hand');
  const ws = join(dir, 'ws'); mkdirSync(join(ws, 'notes'), { recursive: true });
  let halted = false;
  let releaseStart: (() => void) | undefined;
  let turnN = 0;
  const fakeApp = {
    threadStart: async () => {
      await new Promise<void>((r) => { releaseStart = r; });
      return { thread: { id: 'thr-h1' } };
    },
    threadResume: async (p: { threadId: string }) => ({ thread: { id: p.threadId } }),
    turnStart: async () => ({ turn: { id: `turn-h${++turnN}`, status: 'inProgress' } }),
    turnInterrupt: async () => ({}),
  };
  const hm = new HandManager({
    store, appServer: fakeApp as never, config: { home: dir, models: { hand: { model: 'm', provider: 'p' } } } as never,
    worktrees: new WorktreeManager(join(dir, 'wts'), () => []), copies: new CopyManager(join(dir, 'cps'), () => []),
    workspace: new Workspace([ws]), codexHome: dir, charterPath: charter, bus, guard: new Guard(store),
    attention: () => 'gap', halted: () => halted, log: () => {},
  });

  // 1) dispatch 后 launch 卡在 threadStart 期间被紧急停止，恢复后不得变成 working
  const d = await hm.dispatch({ goalId: null, repo: join(ws, 'notes'), dir: null, what: 'w', why: 'y', isolation: 'read_only', network: false, budgetTokens: null, deadline: null, freshThread: false, wakeId: 'w1' });
  assert.ok(d.ok);
  await sleep(20);
  halted = true;
  await hm.stopAll('用户紧急停止');
  (releaseStart as () => void)();
  await sleep(30);
  assert.equal(store.getHand((d as { handId: string }).handId)?.state, 'stopped', '急停后 launch 不得覆写为 working');

  // 2) steer 更新 DB 的 turnId
  halted = false;
  store.insertHand({
    id: 'hand-steer', goalId: null, threadId: 'thr-s', state: 'working', what: 'w', why: 'y', isolation: 'read_only',
    network: false, worktree: null, branch: null, baseBranch: null, budgetTokens: null, tokensUsed: 0,
    startedAt: new Date().toISOString(), finishedAt: null, report: null, risk: null, changes: null, turnId: 'turn-old',
    wakeId: null, disposed: false, repo: null, dir: null, verification: null,
  });
  const sr = await hm.steer('hand-steer', '改一下');
  assert.equal(sr.ok, true);
  assert.equal(store.getHand('hand-steer')?.turnId, 'turn-h1', 'steer 后 DB turnId 必须同步更新');
  store.close();
});

test('Replay.swap()：app-server 重启立即中止活跃回放，不再锁死 20 分钟；AppServer 忽略非对象 JSON', async () => {
  const dir = tmp('replay-swap');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const wakesDir = join(dir, 'wakes');
  mkdirSync(join(wakesDir, 'wake-1'), { recursive: true });
  writeFileSync(join(wakesDir, 'wake-1', 'digest.md'), '# digest');
  const charter = join(dir, 'charter.md');
  writeFileSync(charter, '# charter');
  const now = new Date().toISOString();
  store.insertWake({ id: 'wake-1', ts: now, reason: ['test'], urgent: false, digestHash: '', flags: {} });
  store.finishWake('wake-1', { selfNote: null, tokens: 0, durationMs: 100, outcome: 'ok', toolCallCount: 0, endedWith: 'sleep', sleepUntil: null });

  const srv = {
    threadStart: async () => ({ thread: { id: 'thr-r1' } }),
    threadFork: async () => ({ thread: { id: 'thr-r1' } }),
    turnStart: async () => ({ turn: { id: 'turn-r1', status: 'inProgress' } }),
    turnInterrupt: async () => ({}),
  };
  const replay = new Replay({
    appServer: srv as never, store, memory: new Memory(store, join(dir, 'mem')), guard,
    config: { models: { chief: { model: 'm', provider: 'p' } } } as never,
    charterPath: charter, memoryDir: join(dir, 'mem'), wakesDir, log: () => {},
  });

  const p = replay.run({ wakeId: 'wake-1', seed: 'fresh' });
  await sleep(30);
  assert.equal(replay.busy, true);
  replay.swap(srv as never);
  const res = await p;
  assert.equal(res.ok, true);
  if (res.ok) assert.match(res.report.outcome, /重启/);
  assert.equal(replay.busy, false);

  // AppServer onLine 遇到非对象 JSON（如 null / 123 / []）不崩溃
  const app = new AppServer({ codexHome: dir });
  assert.doesNotThrow(() => {
    (app as unknown as { onLine: (l: string) => void }).onLine('null');
    (app as unknown as { onLine: (l: string) => void }).onLine('123');
    (app as unknown as { onLine: (l: string) => void }).onLine('[]');
  });
  store.close();
});

test('RepoSource 切回旧提交信号 ID 不冲突；CLI 离线退回 spool 不阻塞 15 分钟', async () => {
  const dir = tmp('repo-id');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env });
  writeFileSync(join(repo, 'a.txt'), '1\n');
  execFileSync('git', ['add', '.'], { cwd: repo, env });
  execFileSync('git', ['commit', '-qm', 'c1'], { cwd: repo, env });
  execFileSync('git', ['checkout', '-q', '-b', 'feat'], { cwd: repo, env });
  writeFileSync(join(repo, 'a.txt'), '2\n');
  execFileSync('git', ['add', '.'], { cwd: repo, env });
  execFileSync('git', ['commit', '-qm', 'c2'], { cwd: repo, env });

  const bus = new SignalBus();
  const src = new RepoSource(repo, bus, () => {});
  src.start();
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: repo, env });
  src.poll();
  execFileSync('git', ['checkout', '-q', 'feat'], { cwd: repo, env });
  src.poll();
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: repo, env });
  src.poll();
  src.stop();

  const sigs = bus.drain();
  assert.equal(sigs.length, 3);
  assert.equal(new Set(sigs.map((s) => s.id)).size, 3, '切回同一 commit 信号 ID 必须唯一');

  // 确认可全部写入 SQLite 不撞主键
  const store = new Store(join(dir, 's.sqlite'));
  for (const s of sigs) store.insertSignal(s);
  store.close();

  // CLI 离线退回 spool：即使传入 15 分钟超时也应在 ~2s 内快速返回
  const offlineHome = tmp('cli-offline');
  const t0 = Date.now();
  const off = await request(offlineHome, { kind: 'halt', why: 'offline' }, 15 * 60_000);
  assert.equal(off.via, 'spool');
  assert.equal(off.reply, null);
  assert.ok(Date.now() - t0 < 5_000, '离线退回 spool 不得阻塞 15 分钟');
});

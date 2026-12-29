import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../src/store/repo.ts';
import { Guard, nextLocalTime } from '../src/daemon/guard.ts';
import { matchTriggers, validateTrigger, nextDue, parseDuration, coalesce, TriggerPort, isLive, signalTypeWarning } from '../src/daemon/triggers.ts';
import { ScriptTriggers, errorFirst, parseScriptOutput, runTriggerScript, type ScriptOutcome } from '../src/daemon/trigger-script.ts';
import { matchBuiltinWakes } from '../src/daemon/wakes.ts';
import { assessRisk } from '../src/daemon/risk.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { ensureStoreDefaults, ensureCodexFeatures, DEFAULT_GOAL_ID, BOOTSTRAP_TRIGGER_ID, CONSOLIDATION_TRIGGER_ID, DEEP_CONSOLIDATION_TRIGGER_ID, syncConsolidationTrigger } from '../src/daemon/init.ts';
import { parseToml } from '../src/shared/toml.ts';
import { validateBranchDelete, executeRecipe, parseRecipe } from '../src/daemon/landing/index.ts';
import { applyReactions } from '../src/daemon/reactions.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs';
import { tmp } from './support/tmp.ts';
import { DEFAULT_GUARD, type Signal, type Trigger } from '../src/shared/types.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { Outage } from '../src/daemon/outage.ts';

// 测试用执行器：shell 直接本机跑
const EXEC = { shell: async (cwd: string, cmd: string) => { const { execFileSync } = await import('node:child_process'); try { const stdout = execFileSync('/bin/zsh', ['-c', cmd], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); return { exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false }; } catch (e) { const err = e as { status?: number; stdout?: string; stderr?: string }; return { exitCode: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '', durationMs: 1, timedOut: false }; } } };

const fresh = () => { const dir = tmp('unit'); return { dir, store: new Store(join(dir, 's.sqlite')) }; };
const sig = (type: string, salience: 0 | 1 | 2 | 3 = 2, source: Signal['source'] = 'user'): Signal => ({ id: `s-${type}`, ts: new Date().toISOString(), source, type, summary: type, salience });
const trg = (when: Trigger['when'], extra: Partial<Trigger> = {}): Trigger => ({ id: 't1', by: 'chief', goalId: null, why: 'w', when, deliver: 'chief', coalesceMs: 0, cooldownMs: 0, maxFires: null, expiresAt: null, tokensPerFire: null, state: 'active', fires: 0, failures: 0, createdAt: '2026-10-27T00:00:00.000Z', lastFiredAt: null, ...extra });

test('内建唤醒：用户说话、反应、手停了、启动；其余不醒', () => {
  const m = matchBuiltinWakes([sig('user.told', 3), sig('user.reacted'), sig('hand.finished', 2, 'hand'), sig('system.started', 2, 'system'), sig('fs.userEdited', 1, 'fs'), sig('memory.edited', 2, 'fs')]);
  assert.deepEqual(m.map((x) => x.triggerId), ['builtin:user.told', 'builtin:user.reacted', 'builtin:hand', 'builtin:system.started']);
  const batches = coalesce(m);
  assert.equal(batches.length, 1); assert.equal(batches[0]!.urgent, true);
});

test('触发器：at 只触发一次；every 按锚点对齐；signal 按类型与显著度；过期、上限、冷却', () => {
  const now = new Date('2026-10-27T10:00:00Z');
  assert.equal(matchTriggers([trg({ at: '2026-10-27T09:59:00Z' })], now, []).length, 1);
  assert.equal(matchTriggers([trg({ at: '2026-10-27T09:59:00Z' }, { lastFiredAt: '2026-10-27T09:59:30Z' })], now, []).length, 0, 'at 触发过就不再触发');
  assert.equal(matchTriggers([trg({ at: '2026-10-27T10:01:00Z' })], now, []).length, 0);
  const anchor = '2026-10-27T03:30:00Z';
  assert.equal(nextDue(86_400_000, anchor, null, '2026-10-26T00:00:00Z'), new Date(anchor).getTime());
  assert.equal(nextDue(86_400_000, anchor, '2026-10-27T03:31:00Z', ''), new Date('2026-10-28T03:30:00Z').getTime());
  assert.equal(nextDue(3_600_000, null, '2026-10-27T09:00:00Z', ''), new Date('2026-10-27T10:00:00Z').getTime());
  assert.equal(matchTriggers([trg({ every: '1d', anchor })], now, []).length, 1);
  assert.equal(matchTriggers([trg({ every: '1d', anchor }, { lastFiredAt: '2026-10-27T03:31:00Z' })], now, []).length, 0);
  const sw = trg({ signal: { source: null, type: 'ci.*', filter: null, minSalience: 2 } });
  assert.equal(matchTriggers([sw], now, [sig('ci.failed', 3, 'ci')]).length, 1);
  assert.equal(matchTriggers([sw], now, [sig('ci.failed', 1, 'ci')]).length, 0);
  assert.equal(matchTriggers([{ ...sw, expiresAt: '2026-10-27T09:00:00Z' }], now, [sig('ci.failed', 3, 'ci')]).length, 0);
  assert.equal(matchTriggers([{ ...sw, maxFires: 1, fires: 1 }], now, [sig('ci.failed', 3, 'ci')]).length, 0);
  assert.equal(matchTriggers([{ ...sw, cooldownMs: 3_600_000, lastFiredAt: '2026-10-27T09:30:00Z' }], now, [sig('ci.failed', 3, 'ci')]).length, 0);
  assert.equal(parseDuration('7d'), 7 * 86_400_000); assert.equal(parseDuration('x'), null);
});

test('validateTrigger：why、when 形状、过去的时间、cron 拒绝；周期不再要求到期或目标（2026-11-16 B 组：成本由每小时上限与 token 预算盖住）', () => {
  const { store } = fresh();
  const now = new Date('2026-10-27T10:00:00Z');
  const g = { ...DEFAULT_GUARD };
  const v = (input: Record<string, unknown>) => validateTrigger({ when: input.when, why: (input.why as string) ?? 'w', goalId: (input.goalId as string) ?? null, expiresAt: (input.expiresAt as string) ?? null, maxFires: (input.maxFires as number) ?? null, cooldownMs: null }, g, store, now);
  assert.equal(v({ when: { at: '2026-10-28T00:00:00Z' }, why: '' }).ok, false);
  assert.equal(v({ when: { cron: '0 9 * * 1', tz: 'Asia/Shanghai' } }).ok, false);
  assert.equal(v({ when: { every: '7d' } }).ok, true, '周期的不要到期或目标也能写');
  assert.equal(v({ when: { every: '5m' } }).ok, true, 'every 不再有下限');
  assert.equal(v({ when: { at: '2026-10-01T00:00:00Z' } }).ok, false, '过去的时间仍然拒');
  const ok = v({ when: { at: '2026-10-28T00:00:00Z' } });
  assert.ok(ok.ok && ok.trigger.maxFires === 1 && ok.trigger.cooldownMs === 0);
  const sigOk = v({ when: { signal: { type: 'ci.failed', min_salience: 2 } }, expiresAt: '2026-11-01T00:00:00Z' });
  assert.ok(sigOk.ok && 'signal' in sigOk.trigger.when && sigOk.trigger.when.signal.minSalience === 2);
  // 每目标触发器数上限已撤：连写三条挂在同一个目标上都能成功
  ensureStoreDefaults(store, new Guard(store), now);
  const goal = store.getGoal(DEFAULT_GOAL_ID)!;
  for (let i = 0; i < 3; i++) assert.ok(v({ when: { every: '1d' }, goalId: goal.id }).ok, `第 ${i + 1} 条`);
});

test('signal 触发器的类型核对：库里见过的、代码里写死的、前缀都不提醒；拼错的给近似名；没见过的外部类型只提醒不拒绝', () => {
  const { dir, store } = fresh();
  const now = new Date('2026-11-24T10:00:00Z');
  const g = { ...DEFAULT_GUARD };
  store.insertSignal({ id: 's1', ts: '2026-11-24T09:00:00Z', source: 'fs', type: 'fs.userEdited', summary: 'x', salience: 1 });
  store.insertSignal({ id: 's2', ts: '2026-11-24T09:01:00Z', source: 'script', type: 'custom.thing', summary: 'y', salience: 1 });
  assert.equal(signalTypeWarning(store, 'fs.userEdited'), null);
  assert.equal(signalTypeWarning(store, 'custom.thing'), null, '库里见过的');
  assert.equal(signalTypeWarning(store, 'user.returned'), null, '代码里写死的算见过');
  assert.equal(signalTypeWarning(store, 'lark.*'), null, '前缀有匹配');
  assert.match(signalTypeWarning(store, 'nothing.*') ?? '', /从没出现过/, '前缀没有任何匹配');
  assert.match(signalTypeWarning(store, 'fs.userEdit') ?? '', /像的有：fs\.userEdited/);
  const ext = signalTypeWarning(store, 'ci.failed') ?? '';
  assert.match(ext, /从没出现过/);
  assert.doesNotMatch(ext, /像的有/);
  const port = new TriggerPort(store, () => g, () => now, join(dir, 'home'));
  const typo = port.schedule({ when: { signal: { type: 'fs.userEdit' } }, why: 'w', goalId: null, expiresAt: null, maxFires: null, cooldownMs: null }) as { ok: boolean; warning?: string };
  assert.ok(typo.ok, '只提醒，不拒绝');
  assert.match(typo.warning ?? '', /fs\.userEdited/);
  const fine = port.schedule({ when: { signal: { type: 'fs.userEdited' } }, why: 'w', goalId: null, expiresAt: null, maxFires: null, cooldownMs: null }) as { ok: boolean; warning?: string };
  assert.ok(fine.ok && fine.warning === undefined);
});

test('state 与 script 触发器：形状校验、脚本落盘（2026-11-17）', () => {
  const { dir, store } = fresh();
  const now = new Date('2026-11-17T10:00:00Z');
  const g = { ...DEFAULT_GUARD };
  const v = (when: unknown) => validateTrigger({ when, why: 'w', goalId: null, expiresAt: null, maxFires: null, cooldownMs: 0 }, g, store, now);
  // 形状
  assert.equal(v({ state: { query: 'lark', expect: true } }).ok, false, 'query 要带冒号');
  assert.equal(v({ state: { query: 'lark:calendar.ok' } }).ok, false, 'expect 必填');
  assert.equal(v({ state: { query: 'lark:calendar.ok', expect: true } }).ok, true);
  assert.equal(v({ script: { code: 'x' } }).ok, true, 'every 有默认值，code 非空就能写');
  assert.equal(v({ script: { code: "const {execSync} = require('child_process'); execSync('ls')" } }).ok, false, '不许起进程');
  const scriptOk = v({ script: { code: 'console.log(JSON.stringify({fire:true}))', every: '6h' } });
  assert.ok(scriptOk.ok && scriptOk.scriptCode?.includes('fire'));
  // TriggerPort 把代码落到 triggers/<id>.ts
  const home = join(dir, 'home');
  const port = new TriggerPort(store, () => g, () => now, home);
  const r = port.schedule({ when: { script: { code: 'console.log(1)', every: '1h' } }, why: 'w', goalId: null, expiresAt: null, maxFires: null, cooldownMs: null });
  assert.ok(r.ok && 'script' in r.when && existsSync(r.when.script.path));
  assert.ok(r.ok && 'script' in r.when && readFileSync(r.when.script.path, 'utf8') === 'console.log(1)');
});

// 第四轮模拟（2026-11-17）坐实的三处：闩在求值时就被吃掉（紧急停止挡下的那次再也不响、冷却期内落下又起来被吞）、
// 闩只在进程内（重启把一直成立的条件再报一遍）、次数用完的触发器脚本还在空跑
test('state/script 的闩：叫醒了才闩上、落回才松开；被挡下的不丢、重启不重报、冷却期内的起落不丢', () => {
  const { dir, store } = fresh();
  const now = new Date('2026-11-17T10:00:00Z');
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  const write = (ok: unknown) => writeFileSync(join(stateDir, 'ci.json'), typeof ok === 'string' ? ok : JSON.stringify({ green: ok }));
  const ctx = { stateDir, scripts: new Map(), unlatch: (id: string) => store.updateTrigger(id, { latched: false }) };
  const evalAt = (at: Date) => matchTriggers(store.listTriggers(), at, [], ctx).map((m) => m.triggerId);
  const fired = (id: string, at: Date) => { const t = store.listTriggers().find((x) => x.id === id)!; store.updateTrigger(id, { fires: t.fires + 1, lastFiredAt: at.toISOString(), latched: true }); };
  const latched = (id: string) => store.listTriggers().find((x) => x.id === id)!.latched;

  store.insertTrigger(trg({ state: { query: 'ci:green', expect: true } }, { id: 'st' }));
  write(false);
  assert.deepEqual(evalAt(now), [], '不成立不响');
  write(true);
  assert.deepEqual(evalAt(now), ['st'], '变成立：命中');
  assert.deepEqual(evalAt(now), ['st'], '还没真的叫醒（比如紧急停止挡下了）：下一拍照样命中，不丢');
  fired('st', now);
  assert.equal(latched('st'), true, '闩落在库里');
  assert.deepEqual(evalAt(now), [], '一直成立不再响；每次都从库里重读触发器，等于重启也不重报');
  write('{"green":');
  assert.deepEqual(evalAt(now), []);
  assert.equal(latched('st'), true, '文件写到一半读不成 JSON：不判，不松闩');
  write(false);
  assert.deepEqual(evalAt(now), []);
  assert.equal(latched('st'), false, '落回不成立：松闩');
  write(true);
  assert.deepEqual(evalAt(now), ['st'], '落下去又起来，再响一次');

  // 冷却 15 分钟：冷却期内落下又起来，冷却一过就响
  store.insertTrigger(trg({ state: { query: 'ci:green', expect: true } }, { id: 'cool', cooldownMs: 15 * 60_000 }));
  store.updateTrigger('st', { state: 'disabled' });
  fired('cool', now);
  const min = (m: number) => new Date(now.getTime() + m * 60_000);
  write(false);
  assert.deepEqual(evalAt(min(1)), []);
  assert.equal(latched('cool'), false, '冷却里也看得到条件落下去');
  write(true);
  assert.deepEqual(evalAt(min(2)), [], '还在冷却：不响，闩也不闩上');
  assert.deepEqual(evalAt(min(16)), ['cool'], '冷却一过就响，没有被吞');

  // 脚本结果同样走闩
  store.updateTrigger('cool', { state: 'disabled' });
  store.insertTrigger(trg({ script: { path: '/tmp/x.ts', every: '6h' } }, { id: 'sc' }));
  ctx.scripts.set('sc', { fire: true, salience: 2, note: '依赖里有已知漏洞' });
  const m = matchTriggers(store.listTriggers(), now, [], ctx);
  assert.equal(m.length, 1); assert.ok(m[0]!.reason.includes('依赖里有已知漏洞')); assert.equal(m[0]!.salience, 2);
  fired('sc', now);
  assert.deepEqual(evalAt(now), []);
  ctx.scripts.set('sc', { fire: false, salience: 1, note: '' });
  assert.deepEqual(evalAt(now), []);
  assert.equal(latched('sc'), false);

  // 响不了的：禁用、过期、次数用完
  assert.equal(isLive(trg({ every: '1h', anchor: null }), now.getTime()), true);
  assert.equal(isLive(trg({ every: '1h', anchor: null }, { state: 'disabled' }), now.getTime()), false);
  assert.equal(isLive(trg({ every: '1h', anchor: null }, { maxFires: 1, fires: 1 }), now.getTime()), false);
  assert.equal(isLive(trg({ every: '1h', anchor: null }, { expiresAt: '2026-11-17T09:00:00Z' }), now.getTime()), false);
  store.close();
});

test('脚本触发器的求值：用完的不跑、没到点不重跑、连续失败三次自动禁用并留状态', async () => {
  const { store } = fresh();
  const ran: string[] = [];
  let outcome: ScriptOutcome = { ok: true, result: { fire: false, salience: 1, note: '' } };
  const logs: string[] = [];
  const scripts = new ScriptTriggers({ store, codexHome: '/nonexistent', repos: () => [], log: (l) => logs.push(l), run: async (path) => { ran.push(path); return outcome; } });
  const HOUR = 3_600_000;
  const kick = async (at: Date) => { await Promise.all(scripts.kick(store.listTriggers(), at)); };
  store.insertTrigger(trg({ script: { path: '/t/spent.ts', every: '1h' } }, { id: 'spent', maxFires: 1, fires: 1 }));
  store.insertTrigger(trg({ script: { path: '/t/live.ts', every: '1h' } }, { id: 'live', why: '盯 TODO' }));
  const t0 = new Date();
  await kick(t0);
  assert.deepEqual(ran, ['/t/live.ts'], '次数用完的触发器不再起沙箱');
  assert.equal(scripts.results().get('live')?.fire, false);
  await kick(t0);
  assert.equal(ran.length, 1, '没到 every 不重跑');
  // 连续三次失败
  outcome = { ok: false, why: "Error: ENOENT: no such file or directory, open '/x/TODO.md'\n    at readFileSync" };
  for (let i = 1; i <= 3; i++) await kick(new Date(t0.getTime() + i * 2 * HOUR));
  assert.equal(ran.length, 4);
  const t = store.listTriggers().find((x) => x.id === 'live')!;
  assert.equal(t.state, 'disabled');
  assert.equal(t.failures, 3);
  assert.equal(scripts.results().has('live'), false, '失败的那次不留结果');
  assert.match(logs[0]!, /failed \(1\): Error: ENOENT/);
  const item = store.listItems({ status: ['published'] }).find((i) => i.source === 'daemon')!;
  assert.match(item.title, /连续失败三次/);
  assert.match(item.detail ?? '', /盯 TODO/);
  assert.match(item.detail ?? '', /ENOENT/);
  await kick(new Date(t0.getTime() + 10 * HOUR));
  assert.equal(ran.length, 4, '禁用后不再跑');
  // 一次成功把失败计数清零
  store.insertTrigger(trg({ script: { path: '/t/flaky.ts', every: '1h' } }, { id: 'flaky' }));
  await kick(new Date(t0.getTime() + 12 * HOUR));
  assert.equal(store.listTriggers().find((x) => x.id === 'flaky')!.failures, 1);
  outcome = { ok: true, result: { fire: true, salience: 2, note: 'n' } };
  await kick(new Date(t0.getTime() + 14 * HOUR));
  assert.equal(store.listTriggers().find((x) => x.id === 'flaky')!.failures, 0);
  assert.equal(scripts.results().get('flaky')?.fire, true);
  // 真正的错误行提到最前
  assert.match(errorFirst("node:fs:620\n    return binding.readFileUtf8(path);\n\nError: ENOENT: no such file\n    at readFileSync"), /^Error: ENOENT: no such file\nnode:fs:620/);
  assert.equal(errorFirst('脚本没输出'), '脚本没输出');
  store.close();
});

test('脚本触发器：null/非对象 JSON 与 runner 抛异常都计失败、按周期冷却并连续三次禁用', async () => {
  for (const raw of ['null', '[]', '123', '"hi"', 'true', '{}', '{"fire":"yes"}']) {
    const out = parseScriptOutput(raw);
    assert.equal(out.ok, false, `非法输出 ${raw} 不应通过`);
    assert.match(out.why, /fire 必填/);
  }
  const weird = parseScriptOutput('log line\n{"fire":true,"salience":{"valueOf":null,"toString":null},"note":{"toString":null}}');
  assert.ok(weird.ok);
  assert.equal(weird.result.salience, 1);
  assert.equal(weird.result.note, '{"toString":null}');
  const emptySal = parseScriptOutput('{"fire":false,"salience":"","note":null}');
  assert.ok(emptySal.ok && emptySal.result.salience === 1 && emptySal.result.note === '');
  const negZero = parseScriptOutput('{"fire":true,"salience":-0}');
  assert.ok(negZero.ok && Object.is(negZero.result.salience, 0));

  // 真实跑 runTriggerScript：输出 null 不抛 TypeError，而是返回失败结果并正常退避/禁用
  const { dir, store } = fresh();
  const shim = join(dir, 'fake-codex');
  writeFileSync(shim, '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--" ]; then shift; exec "$@"; fi\n  shift\ndone\n');
  chmodSync(shim, 0o755);
  const nullScript = join(dir, 'null-out.ts');
  writeFileSync(nullScript, 'console.log("null");\n');
  const prevCodex = process.env.ANTEVORO_CODEX;
  process.env.ANTEVORO_CODEX = shim;
  try {
    const out = await runTriggerScript(nullScript, dir, []);
    assert.equal(out.ok, false);
    assert.match(out.why, /fire 必填/);

    let ranNull = 0;
    const logs: string[] = [];
    const scripts = new ScriptTriggers({
      store, codexHome: dir, repos: () => [], log: (l) => logs.push(l),
      run: async (p, c, r) => { ranNull++; return await runTriggerScript(p, c, r); },
    });
    store.insertTrigger(trg({ script: { path: nullScript, every: '1h' } }, { id: 'null-trg', why: '输出 null' }));
    const t0 = new Date('2026-11-24T10:00:00Z');
    const HOUR = 3_600_000;
    // 连续五拍（每 30 秒）：第一次失败记 1 次，之后在 1h 冷却期内不再拉起
    for (let i = 0; i < 5; i++) {
      await Promise.all(scripts.kick(store.listTriggers(), new Date(t0.getTime() + i * 30_000)));
    }
    assert.equal(ranNull, 1, '失败后受 every 冷却约束，不能每 30 秒重跑');
    assert.equal(store.listTriggers().find((x) => x.id === 'null-trg')!.failures, 1);

    // 再过两轮到达 3 次失败后自动禁用
    await Promise.all(scripts.kick(store.listTriggers(), new Date(t0.getTime() + 2 * HOUR)));
    await Promise.all(scripts.kick(store.listTriggers(), new Date(t0.getTime() + 4 * HOUR)));
    const disabled = store.listTriggers().find((x) => x.id === 'null-trg')!;
    assert.equal(disabled.failures, 3);
    assert.equal(disabled.state, 'disabled');
    await Promise.all(scripts.kick(store.listTriggers(), new Date(t0.getTime() + 6 * HOUR)));
    assert.equal(ranNull, 3, '禁用后不再跑');
  } finally {
    if (prevCodex === undefined) delete process.env.ANTEVORO_CODEX;
    else process.env.ANTEVORO_CODEX = prevCodex;
  }

  // runner 意外抛同步/异步异常（兜底分支）：同样必须记 runs 冷却、清旧结果、累计失败并在第 3 次自动禁用
  let crashCount = 0;
  let shouldCrash = false;
  const crashLogs: string[] = [];
  const crashScripts = new ScriptTriggers({
    store, codexHome: dir, repos: () => [], log: (l) => crashLogs.push(l),
    run: (path) => {
      crashCount++;
      if (!shouldCrash) return Promise.resolve({ ok: true, result: { fire: true, salience: 2, note: 'ok' } });
      if (crashCount === 2) throw new TypeError('sync boom');
      if (crashCount === 3) return Promise.reject(Object.create(null));
      return Promise.reject(new TypeError(`async boom ${path}`));
    },
  });
  store.insertTrigger(trg({ script: { path: '/t/crash.ts', every: '1h' } }, { id: 'crash-trg', why: '防崩溃重试' }));
  const c0 = new Date('2026-11-24T12:00:00Z');
  const HOUR = 3_600_000;
  await Promise.all(crashScripts.kick(store.listTriggers(), c0));
  assert.equal(crashScripts.results().get('crash-trg')?.fire, true);

  shouldCrash = true;
  // 同步 throw（第 1 次失败）后，每 30 秒拍不重跑且清掉旧结果
  await Promise.all(crashScripts.kick(store.listTriggers(), new Date(c0.getTime() + 2 * HOUR)));
  assert.equal(crashScripts.results().has('crash-trg'), false, '崩溃后清掉旧的成功结果');
  for (let i = 1; i <= 4; i++) {
    await Promise.all(crashScripts.kick(store.listTriggers(), new Date(c0.getTime() + 2 * HOUR + i * 30_000)));
  }
  assert.equal(crashCount, 2, '崩溃后同样受 every 冷却约束');
  assert.equal(store.listTriggers().find((x) => x.id === 'crash-trg')!.failures, 1);

  // 异步 reject（第 2、3 次失败）→ 自动禁用并写入收件箱状态
  await Promise.all(crashScripts.kick(store.listTriggers(), new Date(c0.getTime() + 4 * HOUR)));
  await Promise.all(crashScripts.kick(store.listTriggers(), new Date(c0.getTime() + 6 * HOUR)));
  const crashed = store.listTriggers().find((x) => x.id === 'crash-trg')!;
  assert.equal(crashed.failures, 3);
  assert.equal(crashed.state, 'disabled');
  assert.ok(crashLogs.some((l) => /crashed: sync boom/.test(l)));
  assert.ok(crashLogs.some((l) => /crashed: async boom/.test(l)));
  assert.ok(store.listItems({ status: ['published'] }).some((i) => i.source === 'daemon' && i.title.includes('crash-trg')));
  await Promise.all(crashScripts.kick(store.listTriggers(), new Date(c0.getTime() + 8 * HOUR)));
  assert.equal(crashCount, 4, '三次崩溃禁用后不再跑');

  // 运行中途触发器已被禁用：完成后不留旧结果，也不发多余的禁用通知
  let releaseCancel!: () => void;
  const cancelScripts = new ScriptTriggers({
    store, codexHome: dir, repos: () => [], log: () => {},
    run: () => new Promise<ScriptOutcome>((resolve) => { releaseCancel = () => resolve({ ok: false, why: 'late fail' }); }),
  });
  store.insertTrigger(trg({ script: { path: '/t/cancel.ts', every: '1h' } }, { id: 'cancel-trg', failures: 2 }));
  const pending = cancelScripts.kick(store.listTriggers(), c0);
  store.updateTrigger('cancel-trg', { state: 'disabled' });
  releaseCancel();
  await Promise.all(pending);
  assert.equal(cancelScripts.results().has('cancel-trg'), false);
  assert.equal(store.listItems({ status: ['published'] }).some((i) => i.title.includes('cancel-trg')), false);
  store.close();
});

test('守卫：真实计数、心跳、安静时段、config 覆盖与表优先', () => {
  const { store } = fresh();
  const guard = new Guard(store, { maxChiefWakesPerHour: 2 });
  assert.equal(guard.values().maxChiefWakesPerHour, 2);
  guard.set('maxChiefWakesPerHour', 1);
  assert.equal(guard.values().maxChiefWakesPerHour, 1, 'guard 表优先于 config');
  const now = new Date();
  store.insertWake({ id: 'w1', ts: new Date(now.getTime() - 60_000).toISOString(), reason: [], urgent: false, digestHash: '', flags: {} });
  const ctx = guard.context(now, 'away');
  assert.equal(ctx.wakesThisHour, 1);
  assert.equal(guard.check(ctx, false).kind, 'defer');
  assert.equal(guard.check(ctx, true).kind, 'pass', '紧急越过每小时上限');
  // 插队的次数每天有上限：用完了不是丢掉，是照普通的唤醒排（之前第 7 句 tell 直接被丢）
  const spent = { ...ctx, urgentWakesToday: DEFAULT_GUARD.maxUrgentWakesPerDay };
  assert.equal(guard.canJump(ctx), true); assert.equal(guard.canJump(spent), false);
  const v = guard.check(spent, true);
  assert.equal(v.kind, 'defer'); assert.match(v.kind === 'defer' ? v.why : '', /本小时唤醒已达 1（今天插队的 6 次已用完，这次照普通的排）/);
  assert.equal(guard.check({ ...spent, wakesThisHour: 0 }, true).kind, 'pass', '没到每小时上限就照常叫醒');
  store.insertLedgerEntry(now.toISOString(), 'tokens', null, DEFAULT_GUARD.dailyTokens + 1);
  assert.equal(guard.check(guard.context(now, 'away'), true).kind, 'drop', 'token 预算挡住一切');
  assert.equal(guard.heartbeatDue(now, null), true);
  assert.equal(guard.heartbeatDue(now, new Date(now.getTime() - 3_600_000).toISOString()), false);
  assert.equal(guard.heartbeatDue(now, new Date(now.getTime() - 7 * 3_600_000).toISOString()), true);
  const t = nextLocalTime('03:30', new Date(2026, 9, 27, 10, 0));
  assert.equal(t.getDate(), 28); assert.equal(t.getHours(), 3);
});

test('风险：只看实际改动；依赖目录与凭据文件拒绝', () => {
  assert.equal(assessRisk({ modified: [], created: [], deleted: [], commits: [] }).decision, 'nothing');
  assert.equal(assessRisk({ modified: ['README.md'], created: [], deleted: [], commits: [{ hash: 'a', message: 'm' }] }).level, 'safe');
  assert.equal(assessRisk({ modified: ['src/a.ts'], created: [], deleted: [], commits: [] }).level, 'reversible');
  assert.equal(assessRisk({ modified: [], created: ['node_modules/x/index.js'], deleted: [], commits: [] }).decision, 'reject');
  assert.equal(assessRisk({ modified: ['.env'], created: [], deleted: [], commits: [] }).decision, 'reject');
});

test('收件箱：decide 必须对应有改动的手；候选受每日上限；问题末尾固定追加暂时不用；想要的档与此刻投到的档分开', async () => {
  const { store, dir } = fresh();
  const guard = new Guard(store, { maxCandidatesPerDay: 1 });
  ensureStoreDefaults(store, guard, new Date());
  const inbox = new Inbox({ store, guard, attention: () => 'focused', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  const base = { detail: null, whyNow: 'now', nudge: 3, goalId: null, handId: null, source: null, memoryIds: [] };
  assert.match((await inbox.publish({ ...base, type: 'decide', title: 'x' }) as { rejected: string }).rejected, /hand_id/);
  store.insertHand({ id: 'h1', goalId: null, threadId: 't', state: 'finished', what: 'w', why: 'y', isolation: 'read_only', network: true, worktree: null, branch: null, baseBranch: null, budgetTokens: null, tokensUsed: 0, startedAt: null, finishedAt: null, report: null, risk: null, changes: null, turnId: null, wakeId: null, disposed: false, repo: null, verification: null });
  assert.match((await inbox.publish({ ...base, type: 'decide', title: 'x', handId: 'h1' }) as { rejected: string }).rejected, /只读/);
  store.insertHand({ id: 'h2', goalId: null, threadId: 't2', state: 'finished', what: 'w', why: 'y', isolation: 'worktree', network: true, worktree: '/tmp/wt', branch: 'work/x', baseBranch: 'main', budgetTokens: null, tokensUsed: 0, startedAt: null, finishedAt: null, report: '改了 README', risk: null, changes: { modified: ['README.md'], created: [], deleted: [], commits: [{ hash: 'abc', message: 'm' }] }, turnId: null, wakeId: null, disposed: false, repo: dir, verification: { command: 'pnpm test', ok: true, exitCode: 0, durationMs: 1000, tail: '', ranAt: '', limited: null } });
  const d = await inbox.publish({ ...base, type: 'decide', title: '合并 README 改动', handId: 'h2' });
  assert.ok(d.ok);
  const item = store.getItem(d.ok ? d.itemId : '')!;
  assert.equal(JSON.parse(item.landing!).kind, 'git.merge');
  assert.deepEqual(item.badges.slice(0, 1), ['R1']);
  assert.ok(item.badges.includes('机器✓'));
  assert.equal(item.nudge, 3, '心智想要的档原样记着');
  assert.equal(item.delivered, 1, 'focused 时此刻只投到第 1 档，差的等空档');
  assert.match(String((d as { pending?: string }).pending), /下一个空档/);
  assert.equal(store.getHand('h2')!.disposed, true);
  assert.match((await inbox.publish({ ...base, type: 'decide', title: '再来一条', handId: 'h2' }) as { rejected: string }).rejected, /已经有一条/);
  assert.ok((await inbox.publish({ ...base, type: 'candidate', title: 'c1' })).ok);
  assert.match((await inbox.publish({ ...base, type: 'candidate', title: 'c2' }) as { rejected: string }).rejected, /上限/);
  const f = await inbox.publish({ ...base, type: 'finding', title: 'f' });
  assert.ok(f.ok && f.badges.includes('未验证'));
  const q = inbox.ask({ question: '你在做哪个？', options: ['A', 'B'], why: 'w', nudge: 2, goalId: DEFAULT_GOAL_ID, blocking: false });
  assert.ok(q.ok && q.options.join() === 'A,B,暂时不用');
  assert.match((inbox.ask({ question: '再问', options: ['A'], why: 'w', nudge: 2, goalId: DEFAULT_GOAL_ID, blocking: false }) as { rejected: string }).rejected, /一次只问一道/);
  store.updateItem((q as { itemId: string }).itemId, { status: 'reacted', reaction: '=1', reactedAt: new Date().toISOString() });
  assert.equal(inbox.ask({ question: '答过了，新情况再问', options: ['A'], why: 'w', nudge: 2, goalId: DEFAULT_GOAL_ID, blocking: false }).ok, true, '上一道答了就能再问');
});

test('init：默认目标与两条系统触发器幂等；旧的 user-told 触发器删除；consolidationAt 改了锚点跟着动', () => {
  const { store } = fresh();
  const guard = new Guard(store);
  store.insertTrigger({ id: 'user-told', by: 'user', goalId: null, why: 'old', when: { signal: { source: 'user', type: 'user.told', filter: null, minSalience: null } }, deliver: 'chief', coalesceMs: 0, cooldownMs: 0, maxFires: null, expiresAt: null, tokensPerFire: null, state: 'active', fires: 0, failures: 0, createdAt: '', lastFiredAt: null });
  assert.equal(ensureStoreDefaults(store, guard, new Date()).firstRun, true);
  assert.equal(ensureStoreDefaults(store, guard, new Date()).firstRun, false);
  assert.ok(store.getGoal(DEFAULT_GOAL_ID));
  const ids = store.listTriggers().map((t) => t.id).sort();
  assert.deepEqual(ids, [CONSOLIDATION_TRIGGER_ID, BOOTSTRAP_TRIGGER_ID, DEEP_CONSOLIDATION_TRIGGER_ID].sort());
  const deep = store.listTriggers().find((t) => t.id === DEEP_CONSOLIDATION_TRIGGER_ID)!;
  assert.ok('every' in deep.when && deep.when.every === '7d');
  assert.equal(deep.why, 'Weekly deep consolidation: tighten memory structure and verify evidence');
  assert.equal(new Date('every' in deep.when ? deep.when.anchor! : '').getDay(), 0, '每周深整理的锚点是周日');
  store.updateTrigger(CONSOLIDATION_TRIGGER_ID, { why: '旧文案' });
  store.updateTrigger(DEEP_CONSOLIDATION_TRIGGER_ID, { why: '旧文案' });
  syncConsolidationTrigger(store, guard, new Date());
  assert.equal(store.listTriggers().find((t) => t.id === CONSOLIDATION_TRIGGER_ID)!.why, 'Daily consolidation: refine memory and write a handoff for tomorrow', '系统触发器的旧文案启动时升级');
  assert.equal(store.listTriggers().find((t) => t.id === DEEP_CONSOLIDATION_TRIGGER_ID)!.why, 'Weekly deep consolidation: tighten memory structure and verify evidence');
  syncConsolidationTrigger(store, guard, new Date(), 'zh');
  assert.equal(store.listTriggers().find((t) => t.id === CONSOLIDATION_TRIGGER_ID)!.why, '每日整理：让记忆更好用，给明天写交接');
  guard.set('consolidationAt', '04:45');
  ensureStoreDefaults(store, guard, new Date());
  const c = store.listTriggers().find((t) => t.id === CONSOLIDATION_TRIGGER_ID)!;
  assert.ok('every' in c.when && c.when.anchor);
  const anchor = new Date('every' in c.when ? c.when.anchor! : '');
  assert.equal(anchor.getHours(), 4); assert.equal(anchor.getMinutes(), 45);
  store.updateTrigger(c.id, { when: { at: '2026-11-01T00:00:00.000Z' }, state: 'disabled' });
  assert.deepEqual(store.listTriggers().find((t) => t.id === c.id)!.when, { at: '2026-11-01T00:00:00.000Z' });
});

test('toml：表头、字符串、数字下划线、布尔、数组、注释', () => {
  const t = parseToml('# c\n[models.chief]\nmodel = "x" # trailing\neffort = "high"\n[guard]\ndaily_tokens = 3_000_000\nflag = true\nroots = [\n  "~/a",\n  "~/b",\n]\n');
  assert.deepEqual(t, { models: { chief: { model: 'x', effort: 'high' } }, guard: { daily_tokens: 3000000, flag: true, roots: ['~/a', '~/b'] } });
});

test('删分支配方：校验、落地、撤销点；主分支与 work/ 分支拒绝；分支动过不删', async () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const g = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const { dir, store } = fresh();
  ensureStoreDefaults(store, new Guard(store), new Date());   // 权威校验要有默认总目标
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env });
  writeFileSync(join(repo, 'f'), 'a'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'init');
  g(repo, 'branch', 'feat/old'); g(repo, 'branch', 'work/x');
  const sha = g(repo, 'rev-parse', 'feat/old');
  assert.equal(validateBranchDelete(repo, 'main', 'main').ok, false);
  assert.equal(validateBranchDelete(repo, 'work/x', 'main').ok, false);
  assert.equal(validateBranchDelete(repo, 'nope', 'main').ok, false);
  const v = validateBranchDelete(repo, 'feat/old', 'main');
  assert.ok(v.ok && v.sha === sha);
  const inbox = new Inbox({ store, guard: new Guard(store), attention: () => 'away', workspace: new Workspace([repo]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  const r = await inbox.publish({ type: 'decide', title: '删旧分支', detail: null, whyNow: 'w', nudge: 0, goalId: null, handId: null, source: null, memoryIds: [], action: { kind: 'git.branch.delete', branch: 'feat/old' } });
  assert.ok(r.ok);
  const item = store.getItem(r.ok ? r.itemId : '')!;
  assert.equal(JSON.parse(item.landing!).kind, 'git.branch.delete');
  // 分支动过：拒绝
  g(repo, 'checkout', '-q', 'feat/old'); writeFileSync(join(repo, 'f'), 'b'); g(repo, 'commit', '-qam', 'moved'); g(repo, 'checkout', '-q', 'main');
  assert.match(((await executeRecipe(parseRecipe(item.landing!)!, EXEC)) as { why: string }).why, /动过/);
  g(repo, 'branch', '-f', 'feat/old', sha);
  const out = await applyReactions({ store, bus: new SignalBus(), guard: new Guard(store), executors: EXEC }, { kind: 'react', id: 'r', note: '', picks: [{ itemId: item.id, reaction: 'Y' }] });
  assert.equal(out[0]?.ok, true, out[0]?.detail ?? '');
  assert.equal(g(repo, 'branch', '--list', 'feat/old'), '');
  assert.equal(JSON.parse(store.getItem(item.id)!.undo!).sha, sha);
});

test('codex 配置：goals 与 memories 功能必须关掉，缺了补、开着的改掉、已关的不动', () => {
  const dir = tmp('codexcfg');
  const p = join(dir, 'config.toml');
  writeFileSync(p, 'model = "x"\n\n[features]\nhooks = false\n\n[model_providers.m]\nname = "m"\n');
  assert.deepEqual(ensureCodexFeatures(p), ['goals', 'memories']);
  const t1 = readFileSync(p, 'utf8');
  assert.match(t1, /\[features\]\nhooks = false\ngoals = false\nmemories = false\n/);
  assert.deepEqual(ensureCodexFeatures(p), [], '已关的不动');
  writeFileSync(p, 'model = "x"\n[features]\ngoals = true\n');
  assert.deepEqual(ensureCodexFeatures(p), ['goals', 'memories']);
  assert.match(readFileSync(p, 'utf8'), /goals = false/);
  writeFileSync(p, 'model = "x"\n');
  ensureCodexFeatures(p);
  assert.match(readFileSync(p, 'utf8'), /\n\[features\]\ngoals = false\nmemories = false\n/);
});

test('模型连不上：错误唤醒连续退避 10/20/40/80/120 分钟，紧急唤醒不受影响，成功一次复位，每次断线只提醒一条', () => {
  const o = new Outage();
  const t0 = Date.parse('2026-10-29T12:00:00Z');
  assert.equal(o.holds(t0, false), null);
  assert.equal(o.note('error', 'turn interrupted；waiting for network', t0), 10 * 60_000);
  assert.match(o.holds(t0 + 60_000, false)!.why, /连续 1 次.*退避到 12:10/);
  assert.equal(o.holds(t0 + 60_000, true), null, '紧急的照常尝试');
  assert.equal(o.holds(t0 + 11 * 60_000, false), null, '窗口过了再试');
  assert.equal(o.shouldAnnounce(), false, '第一次出错不提醒');
  assert.equal(o.note('error', 'x', t0 + 11 * 60_000), 20 * 60_000);
  assert.equal(o.shouldAnnounce(), true); assert.equal(o.shouldAnnounce(), false, '同一次断线只提醒一条');
  o.note('error', 'x', t0); o.note('error', 'x', t0); assert.equal(o.note('error', 'x', t0), 120 * 60_000); assert.equal(o.note('error', 'x', t0), 120 * 60_000, '封顶 2 小时');
  assert.equal(o.note('sleep', 'ok', t0), 0);
  assert.equal(o.errors, 0); assert.equal(o.holds(t0, false), null);
  o.note('error', 'x', t0); o.note('error', 'x', t0);
  assert.equal(o.shouldAnnounce(), true, '复位之后再断线会再提醒一条');
});

test('给用户看的时刻是本地时间，不是 UTC 的前 16 个字符', async () => {
  const { localTime, localClock } = await import('../src/shared/time.ts');
  const d = new Date(2026, 10, 6, 17, 49, 28);
  assert.equal(localTime(d), '2026-11-06 17:49');
  assert.equal(localTime(d.toISOString()), '2026-11-06 17:49', 'ISO 字符串也按本地渲染');
  assert.equal(localClock(d), '17:49');
  assert.equal(localTime('not a date'), 'not a date');
});

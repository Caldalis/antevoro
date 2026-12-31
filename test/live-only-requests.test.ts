import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { SocketServer } from '../src/daemon/socket.ts';
import { request } from '../src/cli/client.ts';
import {
  LIVE_ONLY_REQUEST_KINDS,
  SpoolSource,
  parseRequest,
  parseSignal,
  writeSpoolRequest,
  type SpoolRequest,
} from '../src/daemon/sources/spool.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function cli(
  home: string,
  args: string[],
  opts: { input?: string; env?: Record<string, string> } = {},
): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ['--experimental-strip-types', join(ROOT, 'src/cli/index.ts'), ...args],
      { cwd: ROOT, env: { ...process.env, ANTEVORO_HOME: home, ...opts.env }, timeout: 20_000 },
      (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout, err: stderr }),
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });
}

function listSpool(home: string): Array<Record<string, unknown>> {
  const dir = join(home, 'spool');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, unknown>);
}

function installStubHelper(home: string): void {
  const dir = join(home, 'bin');
  mkdirSync(dir, { recursive: true });
  const hash = createHash('sha256')
    .update(readFileSync(join(ROOT, 'perception/main.swift')))
    .update(readFileSync(join(ROOT, 'perception/desktop.swift')))
    .update(readFileSync(join(ROOT, 'perception/look.swift')))
    .digest('hex');
  const bin = join(dir, 'antevoro-perception');
  writeFileSync(bin, '#!/bin/sh\necho \'{"bundle":"com.test.Browser","result":"granted"}\'\n');
  chmodSync(bin, 0o755);
  writeFileSync(`${bin}.hash`, hash);
}

function seedHome(home: string): void {
  const store = new Store(join(home, 'store.sqlite'));
  const now = new Date().toISOString();
  store.insertItem({
    id: 'item-r3',
    type: 'decide',
    goalId: null,
    reportId: null,
    handId: null,
    status: 'published',
    title: 'Irreversible R3 action',
    detail: null,
    source: 'chief',
    badges: ['R3'],
    rLevel: 'R3',
    capability: 'terminal',
    options: null,
    whyNow: 'test',
    nudge: 1,
    landing: JSON.stringify({ kind: 'shell', cwd: '/tmp', cmd: 'echo danger', undoCmd: null }),
    undo: null,
    createdAt: now,
    publishedAt: now,
    reaction: null,
    reactedAt: null,
    undoneAt: null,
    adversary: { verdict: 'approve', model: 'm', durationMs: 100, reasons: ['ok'], checked: [], unverifiable: [] },
  });
  store.insertItem({
    id: 'item-landed',
    type: 'decide',
    goalId: null,
    reportId: null,
    handId: null,
    status: 'reacted',
    title: 'Already landed',
    detail: null,
    source: 'chief',
    badges: ['R1'],
    rLevel: 'R1',
    capability: 'files_code',
    options: null,
    whyNow: 'test',
    nudge: 1,
    landing: null,
    undo: JSON.stringify({ kind: 'shell', cwd: '/tmp', cmd: 'echo undo' }),
    createdAt: now,
    publishedAt: now,
    reaction: 'Y',
    reactedAt: now,
    undoneAt: null,
    adversary: null,
  });
  store.insertWake({
    id: 'wake-1',
    ts: now,
    reason: ['test'],
    urgent: false,
    digestHash: 'h',
    flags: {},
  });
  store.close();
}

test('CLI 离线时 confirm、resume、perception grant-*、undo、replay、goal patch 均不写入 spool，stop/guard 仍正常入队', async () => {
  const home = tmp('cli-live-only-off');
  seedHome(home);
  installStubHelper(home);

  const t0 = Date.now();
  const c = await cli(home, ['confirm', 'item-r3'], { input: 'Y\n' });
  assert.equal(c.code, 1, c.out);
  assert.match(c.out, /No reply from daemon/);
  assert.ok(Date.now() - t0 < 2_000, 'confirm 离线应直接失败，不应等待 spool 回执');
  assert.deepEqual(listSpool(home), [], 'confirm 离线不得写入 spool/');

  const r = await cli(home, ['resume']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /No reply from daemon/);
  assert.deepEqual(listSpool(home), [], 'resume 离线不得写入 spool/');

  const pa = await cli(home, ['perception', 'grant-accessibility']);
  assert.equal(pa.code, 1, pa.out);
  assert.match(pa.out, /No reply from daemon/);
  assert.deepEqual(listSpool(home), [], 'grant-accessibility 离线不得写入 spool/');

  const pb = await cli(home, ['perception', 'grant-browser']);
  assert.equal(pb.code, 0, pb.out);
  assert.match(pb.out, /com\.test\.Browser: granted/);
  assert.deepEqual(listSpool(home), [], 'grant-browser 离线走本地回退且不得写入 spool/');

  const u = await cli(home, ['undo', 'item-landed']);
  assert.equal(u.code, 1, u.out);
  assert.deepEqual(listSpool(home), [], 'undo 离线不得写入 spool/');

  const rp = await cli(home, ['replay', 'wake-1']);
  assert.equal(rp.code, 1, rp.out);
  assert.deepEqual(listSpool(home), [], 'replay 离线不得写入 spool/');

  const gp = await cli(home, ['goal', 'authority', 'goal-1', 'git', 'L3']);
  assert.equal(gp.code, 1, gp.out);
  assert.deepEqual(listSpool(home), [], 'goal patch 离线不得写入 spool/');

  // 明确设计为允许离线排队的命令仍正常落盘 spool/
  const st = await cli(home, ['stop', 'maintenance']);
  assert.equal(st.code, 0, st.out);
  const gd = await cli(home, ['guard', 'ceiling', 'L1']);
  assert.equal(gd.code, 0, gd.out);
  assert.deepEqual(listSpool(home).map((x) => x.kind).sort(), ['guard_set', 'halt']);
});

test('CLI 在线时 confirm、resume、perception grant-* 正常经 socket 同步执行', async () => {
  const home = tmp('cli-live-only-on');
  seedHome(home);
  const seen: SpoolRequest[] = [];
  const srv = new SocketServer({
    home,
    log: () => {},
    parseRequest,
    parseSignal,
    onSignal: () => ({ ok: true, id: 's' }),
    onRequest: async (req) => {
      seen.push(req);
      return { ok: true, detail: `ok:${req.kind}` };
    },
  });
  srv.start();
  try {
    await wait(150);
    const c = await cli(home, ['confirm', 'item-r3'], { input: 'Y\n' });
    assert.equal(c.code, 0, c.out);
    assert.match(c.out, /✓ ok:confirm/);

    const r = await cli(home, ['resume']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /✓ ok:resume/);

    const pa = await cli(home, ['perception', 'grant-accessibility']);
    assert.equal(pa.code, 0, pa.out);
    assert.match(pa.out, /ok:perception_grant/);

    const pb = await cli(home, ['perception', 'grant-browser']);
    assert.equal(pb.code, 0, pb.out);
    assert.match(pb.out, /ok:perception_grant/);

    assert.deepEqual(
      seen.map((x) => (x.kind === 'perception_grant' ? `${x.kind}:${x.what}` : x.kind)),
      ['confirm', 'resume', 'perception_grant:accessibility', 'perception_grant:browser'],
    );
    assert.deepEqual(listSpool(home), []);
  } finally {
    srv.stop();
  }
});

test('纵深防御：client.request、writeSpoolRequest 与 SpoolSource 均拒绝离线 spool 仅在线请求', async () => {
  const home = tmp('spool-defense');
  const spoolDir = join(home, 'spool');

  const liveOnlySamples = [
    { kind: 'confirm' as const, itemId: 'item-r3', now: false },
    { kind: 'resume' as const },
    { kind: 'perception_grant' as const, what: 'accessibility' as const },
    { kind: 'perception_grant' as const, what: 'browser' as const },
    { kind: 'undo' as const, itemId: 'item-1', note: '' },
    { kind: 'replay' as const, wakeId: 'wake-1', charterPath: null, model: null, seed: null },
    { kind: 'tell' as const, text: 'hi', wait: true },
  ];

  for (const req of liveOnlySamples) {
    assert.ok(LIVE_ONLY_REQUEST_KINDS.has(req.kind));
    const res = await request(home, req, 1_000, { spool: true });
    assert.equal(res.via, 'socket', `${req.kind} 不得退回 spool`);
    assert.equal(res.reply, null);
    assert.throws(() => writeSpoolRequest(spoolDir, req), /cannot be queued in spool/);
  }
  assert.deepEqual(listSpool(home), [], '任何仅在线请求都不得落盘');

  // 模拟升级前残留或外部写入的 spool 文件：daemon 重启 poll 时必须丢弃且不执行
  mkdirSync(spoolDir, { recursive: true });
  for (let i = 0; i < liveOnlySamples.length; i++) {
    writeFileSync(join(spoolDir, `01-stale-${i}.json`), JSON.stringify({ ...liveOnlySamples[i], id: `stale-${i}` }));
  }
  writeSpoolRequest(spoolDir, { kind: 'halt', why: 'keep halted' });
  writeSpoolRequest(spoolDir, { kind: 'guard_set', values: { maxChiefWakesPerHour: 2 }, note: '' });

  const bus = new SignalBus();
  const executed: SpoolRequest[] = [];
  const src = new SpoolSource(spoolDir, bus, (r) => executed.push(r));
  src.poll();

  assert.deepEqual(executed.map((r) => r.kind).sort(), ['guard_set', 'halt'], '只应执行允许离线排队的请求');
  assert.deepEqual(listSpool(home), [], '被拒绝的残留 spool 文件也应清理掉');
});

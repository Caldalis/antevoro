import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { applyReactions } from '../src/daemon/reactions.ts';
import { checkWorkspaceDir, addWorkspaceDir } from '../src/daemon/workspace-add.ts';
import { reloadWorkspaceRoots } from '../src/daemon/workspace-reload.ts';
import { proposeWorkspaceDir } from '../src/daemon/tools/workspace.ts';
import { readConfig } from '../src/desktop/bridge/configfile.ts';
import type { ToolContext } from '../src/daemon/tools/types.ts';

const EXEC = { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }) };

function setup() {
  const dir = tmp('wsadd');
  const a = join(dir, 'a'), b = join(dir, 'b'), home = join(dir, 'home');
  for (const d of [a, b, home]) mkdirSync(d);
  writeFileSync(join(home, 'config.toml'), `[workspaces]\nroots = [${JSON.stringify(a)}]\n`);
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const ws = new Workspace([a]);
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: ws, stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  const ctx = { store, workspace: ws, inbox } as unknown as ToolContext;
  return { dir, a, b, home, store, guard, ws, ctx };
}

test('加目录的校验：要绝对路径、目录要存在、不能是文件、不能是家目录或根、已在工作区里的不重复', () => {
  const { dir, a, b, ws } = setup();
  writeFileSync(join(dir, 'f.txt'), 'x');
  const why = (p: string) => { const r = checkWorkspaceDir(ws, p); return r.ok ? 'ok' : r.why; };
  assert.match(why('notes'), /绝对路径/);
  assert.match(why(join(dir, 'nope')), /不存在/);
  assert.match(why(join(dir, 'f.txt')), /不是目录/);
  assert.match(why(homedir()), /太宽/);
  assert.match(why('/'), /太宽/);
  assert.match(why(a), /已经在工作区里/);
  mkdirSync(join(a, 'sub'));
  assert.match(why(join(a, 'sub')), /已经在工作区里/);
  assert.equal(why(b), 'ok');
});

test('加目录：心智提议成一条决定，用户 Y 才写进 config.toml，热加载后工作区变大；同样的提议不重复端', async () => {
  const { a, b, home, store, guard, ws, ctx } = setup();
  const bad = await proposeWorkspaceDir.handle({ dir: homedir(), why: 'w' }, ctx);
  assert.equal(bad.ok, false);
  const p = (await proposeWorkspaceDir.handle({ dir: b, why: '他在 Excel 里开着 b 里的预算' }, ctx)) as Record<string, unknown>;
  assert.equal(p.ok, true);
  const itemId = String(p.item_id);
  const item = store.getItem(itemId)!;
  assert.equal(item.type, 'decide');
  assert.equal(item.rLevel, 'R1');
  assert.ok(item.badges.includes('加目录'));
  assert.equal(JSON.parse(item.landing!).dir, realpathSync(b));
  const dup = (await proposeWorkspaceDir.handle({ dir: b, why: '再来一次' }, ctx)) as Record<string, unknown>;
  assert.equal(dup.ok, false);
  assert.match(String(dup.rejected), /只端一条/);
  assert.deepEqual(readConfig(home).workspaces.roots, [a], 'Y 之前什么都没写');
  const deps = { store, bus: new SignalBus(), guard, executors: EXEC, addWorkspace: (d: string) => addWorkspaceDir(ws, home, d) };
  const r = await applyReactions(deps, { kind: 'react', id: 'r1', note: '', picks: [{ itemId, reaction: 'Y' }] });
  assert.ok(r[0]!.ok, r[0]!.detail);
  assert.equal(store.getItem(itemId)!.status, 'reacted');
  assert.deepEqual(readConfig(home).workspaces.roots, [a, realpathSync(b)]);
  assert.equal(reloadWorkspaceRoots(ws, home, [a]).changed, true);
  assert.equal(ws.contains(realpathSync(b)), true);
  assert.equal(checkWorkspaceDir(ws, b).ok, false, '加进去之后再提就是已经在了');
});

test('加目录落地失败（没接上或 config 写不了）：条目还开着，说明原因', async () => {
  const { b, store, guard, ctx } = setup();
  const p = (await proposeWorkspaceDir.handle({ dir: b, why: 'w' }, ctx)) as Record<string, unknown>;
  const itemId = String(p.item_id);
  let n = 0;
  const send = (addWorkspace?: (d: string) => { ok: boolean; detail: string }) => applyReactions({ store, bus: new SignalBus(), guard, executors: EXEC, ...(addWorkspace ? { addWorkspace } : {}) }, { kind: 'react', id: `r-${n++}`, note: '', picks: [{ itemId, reaction: 'Y' }] });
  const none = await send();
  assert.ok(!none[0]!.ok && /没接上/.test(none[0]!.detail));
  const fail = await send(() => ({ ok: false, detail: 'config.toml 读不了' }));
  assert.ok(!fail[0]!.ok && /读不了/.test(fail[0]!.detail));
  assert.equal(store.getItem(itemId)!.status, 'published');
});

test('配置里没写 roots 时加目录：把启动时退回的那组一起写下，不把原来的顶掉', () => {
  const { dir, a, b, ws } = setup();
  const home2 = join(dir, 'home2');
  mkdirSync(home2);
  writeFileSync(join(home2, 'config.toml'), '[chief]\nrotate = "daily"\n');
  const r = addWorkspaceDir(ws, home2, b);
  assert.ok(r.ok, r.detail);
  assert.deepEqual(readConfig(home2).workspaces.roots, [a, realpathSync(b)]);
});

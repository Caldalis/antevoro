import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { reloadWorkspaceRoots } from '../src/daemon/workspace-reload.ts';

test('配置里的工作区改了就热加载：换范围、没变化不动、roots 清空退回启动时的那组', () => {
  const home = tmp('wsreload-home'), a = tmp('wsreload-a'), b = tmp('wsreload-b');
  const ws = new Workspace([a]);
  const set = (roots: string[]) => writeFileSync(join(home, 'config.toml'), `[models.chief]\nmodel = "test-model"\nprovider = "test"\n[models.hand]\nmodel = "test-model"\nprovider = "test"\n[models.adversary]\nmodel = "test-model"\nprovider = "test"\n[workspaces]\nroots = [${roots.map((r) => JSON.stringify(r)).join(', ')}]\n`);
  set([a, b]);
  assert.equal(reloadWorkspaceRoots(ws, home, [a]).changed, true);
  assert.deepEqual(ws.roots, [a, b]);
  assert.equal(reloadWorkspaceRoots(ws, home, [a]).changed, false, '没变化不动');
  set([b]);
  assert.equal(reloadWorkspaceRoots(ws, home, [a]).changed, true);
  assert.deepEqual(ws.roots, [b]);
  set([]);
  reloadWorkspaceRoots(ws, home, [a]);
  assert.deepEqual(ws.roots, [a], 'roots 清空：退回启动时定下的那组');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Workspace } from '../src/daemon/workspace.ts';

const initRepo = (p: string) => { mkdirSync(p, { recursive: true }); execFileSync('git', ['init', '-q', '-b', 'main', p]); };

test('工作区热加载：加目录、换目录后仓库与普通目录立刻按新范围算，没变化返回 false，roots 是副本', () => {
  const a = tmp('wsr-a'), b = tmp('wsr-b');
  initRepo(join(a, 'alpha'));
  initRepo(join(b, 'beta'));
  mkdirSync(join(b, 'notes'));
  const ws = new Workspace([a]);
  assert.deepEqual(ws.repos().map((r) => r.name), ['alpha']);
  assert.equal(ws.contains(join(b, 'notes')), false);
  assert.equal(ws.addRoot(b), true);
  assert.equal(ws.addRoot(b), false, '已经在里面');
  assert.equal(ws.contains(join(b, 'notes')), true);
  assert.deepEqual(ws.repos().map((r) => r.name).sort(), ['alpha', 'beta'], '仓库缓存跟着清掉');
  assert.deepEqual(ws.plainDirs(), [join(b, 'notes')]);
  ws.roots.push('/nope');
  assert.deepEqual(ws.roots, [a, b], 'roots 是副本，外面改不动');
  assert.equal(ws.setRoots([b]), true);
  assert.deepEqual(ws.repos().map((r) => r.name), ['beta']);
  assert.equal(ws.contains(join(a, 'alpha')), false);
  assert.equal(ws.setRoots([b, b]), false, '去重后没变');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { WorktreeManager } from '../src/daemon/worktree.ts';
import { ScratchManager } from '../src/daemon/scratch.ts';

// 临时目录的手（scratch）：系统 tmp 下的空目录，不复制原目录；只读手也能写系统 tmp；产出的新文件经 fs.apply 交给 dir

test('临时目录：建一个空目录、不复制原目录；改动全算新增；清理删掉；目录被系统清了能补一个', () => {
  const root = tmp('scratch');
  const sm = new ScratchManager(join(root, 'sx'), () => []);
  const s = sm.create('hand-abc123');
  assert.ok(existsSync(s.path));
  assert.deepEqual(readdirSync(s.path), [], '从空目录开始');
  assert.equal(sm.handPermissions(false).base, ':workspace');
  writeFileSync(join(s.path, 'a.png'), 'x');
  mkdirSync(join(s.path, 'out'));
  writeFileSync(join(s.path, 'out', 'b.txt'), 'y');
  assert.deepEqual(sm.analyzeChanges(s), { modified: [], created: ['a.png', 'out/b.txt'], deleted: [], commits: [] });
  sm.cleanup(s);
  assert.ok(!existsSync(s.path));
  sm.ensure(s.path);
  assert.ok(existsSync(s.path), '重启接回时目录没了就补一个空的');
});

test('只读手的权限档：底座仍是只读，系统 tmp 可写，家目录不在可写根里', () => {
  const wm = new WorktreeManager(join(tmp('scratch-ro'), 'wts'), () => []);
  const p = wm.handPermissions(null, false);
  assert.equal(p.base, ':read-only');
  assert.ok(p.writeRoots.includes('/tmp') && p.writeRoots.includes(tmpdir()), 'tmp 放开');
  assert.ok(!p.writeRoots.includes(homedir()), '家目录不放开');
});

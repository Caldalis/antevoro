import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { manifestOf, sha256File } from '../src/daemon/copydir.ts';
import { landFsApply, undoFs, parseUndo, type FsApplyRecipe, type FsRestoreUndo } from '../src/daemon/landing/index.ts';

// fs.apply 的边角：文件名撞上旧版的记录、落地后用户又动过、半路失败、旧版条目的撤销。每一种都不能丢用户的文件

type Files = Record<string, string>;

// to 是用户的目录，from 是手改过的副本；next 里写 null 就是手删掉了这个文件
function setup(files: Files, next: Record<string, string | null>) {
  const root = tmp('landing-fs');
  const [to, from, snapshotDir] = [join(root, 'to'), join(root, 'from'), join(root, 'snap')];
  const write = (dir: string, f: string, text: string): void => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); };
  mkdirSync(to); mkdirSync(from);
  for (const [f, text] of Object.entries(files)) write(to, f, text);
  const kept = Object.entries(next).filter((e): e is [string, string] => e[1] !== null);
  for (const [f, text] of kept) write(from, f, text);
  const recipe: FsApplyRecipe = {
    kind: 'fs.apply', from, to, snapshotDir, base: manifestOf(to),
    modified: kept.map(([f]) => f).filter((f) => f in files), created: kept.map(([f]) => f).filter((f) => !(f in files)), deleted: Object.keys(next).filter((f) => next[f] === null),
  };
  const now = (): Files => Object.fromEntries(Object.keys(manifestOf(to)).map((f) => [f, readFileSync(join(to, f), 'utf8')]));
  const land = (): FsRestoreUndo => {
    const r = landFsApply(recipe);
    assert.ok(r.ok, r.ok ? '' : r.why);
    return parseUndo(JSON.stringify(r.undo)) as FsRestoreUndo;
  };
  return { to, snapshotDir, recipe, now, land, write: (f: string, text: string) => write(to, f, text) };
}

const undone = (u: FsRestoreUndo): void => { const r = undoFs(u); assert.ok(r.ok, r.ok ? '' : r.why); };
const refused = (u: FsRestoreUndo, why: RegExp): void => { const r = undoFs(u); assert.ok(!r.ok && why.test(r.why), JSON.stringify(r)); };

test('用户有叫 applied.json 的文件或目录：照常落地，撤销还原的是用户的原件', () => {
  const file = setup({ 'applied.json': '用户的原件' }, { 'applied.json': '手改过' });
  const u = file.land();
  assert.deepEqual(file.now(), { 'applied.json': '手改过' });
  undone(u);
  assert.deepEqual(file.now(), { 'applied.json': '用户的原件' });

  const before = { 'applied.json/x.txt': '原 x', 'b.txt': '原 b' };
  const dir = setup(before, { 'applied.json/x.txt': '改 x', 'b.txt': '改 b' });
  const u2 = dir.land();
  assert.deepEqual(dir.now(), { 'applied.json/x.txt': '改 x', 'b.txt': '改 b' });
  undone(u2);
  assert.deepEqual(dir.now(), before);
});

test('落地后用户又动过就拒绝撤销，一个文件都不动：删掉的又新建了、新增的改过；用户自己删掉的不算动过', () => {
  const s = setup({ 'old.md': '旧', 'a.md': '原 a' }, { 'old.md': null, 'a.md': '改 a', 'new.md': '新' });
  const u = s.land();
  assert.deepEqual(s.now(), { 'a.md': '改 a', 'new.md': '新' });
  s.write('old.md', '用户后来新写的');
  refused(u, /落地时删掉的 old\.md 后来又有了/);
  assert.deepEqual(s.now(), { 'old.md': '用户后来新写的', 'a.md': '改 a', 'new.md': '新' });
  rmSync(join(s.to, 'old.md'));
  s.write('new.md', '新，用户加了一段');
  refused(u, /又改过 new\.md/);
  assert.deepEqual(s.now(), { 'a.md': '改 a', 'new.md': '新，用户加了一段' });
  rmSync(join(s.to, 'new.md'));
  undone(u);
  assert.deepEqual(s.now(), { 'old.md': '旧', 'a.md': '原 a' });
});

test('快照没了或读不了：拒绝撤销，不会还原到一半', () => {
  for (const spoil of [(p: string) => rmSync(p), (p: string) => { rmSync(p); mkdirSync(p); }]) {
    const s = setup({ 'a.md': '原 a', 'b.md': '原 b' }, { 'a.md': '改 a', 'b.md': '改 b' });
    const u = s.land();
    spoil(join(s.snapshotDir, 'b.md'));
    refused(u, /b\.md 的快照没了或读不了/);
    assert.deepEqual(s.now(), { 'a.md': '改 a', 'b.md': '改 b' });
  }
});

test('搬到一半失败：不抛异常，已经动过的全部还原，原目录和落地前一样', () => {
  const before = { 'a.md': '原 a', notes: '我是文件，不是目录', 'old.md': '旧' };
  const s = setup(before, { 'a.md': '改 a', 'new.md': '新', 'notes/x.md': 'x', 'old.md': null });
  const r = landFsApply(s.recipe);
  assert.ok(!r.ok && r.undone && /搬文件失败.*已还原/.test(r.why), JSON.stringify(r));
  assert.deepEqual(s.now(), before);
});

test('只读文件写不进去：还原，不抛；用户放开权限再点一次就能落地', { skip: process.getuid?.() === 0 && 'root 不受文件权限约束' }, () => {
  const before = { 'a.md': '原 a', 'ro.md': '原 ro' };
  const s = setup(before, { 'a.md': '改 a', 'ro.md': '改 ro' });
  chmodSync(join(s.to, 'ro.md'), 0o444);
  const r = landFsApply(s.recipe);
  assert.ok(!r.ok && r.undone && /已还原/.test(r.why), JSON.stringify(r));
  assert.deepEqual(s.now(), before);
  chmodSync(join(s.to, 'ro.md'), 0o644);
  const u = s.land();
  assert.deepEqual(s.now(), { 'a.md': '改 a', 'ro.md': '改 ro' });
  undone(u);
  assert.deepEqual(s.now(), before);
});

test('搬完和预期对不上：按后置条件失败还原', () => {
  const s = setup({ 'a.md': '原 a' }, { 'a.md': '改 a' });
  const r = landFsApply({ ...s.recipe, deleted: ['a.md'] });   // 自相矛盾的配方：同一个文件又改又删
  assert.ok(!r.ok && r.undone && /后置条件不过：a\.md .*已还原/.test(r.why), JSON.stringify(r));
  assert.deepEqual(s.now(), { 'a.md': '原 a' });
});

test('准备好的文件不见了：快照阶段就停下，原目录没动', () => {
  const s = setup({ 'a.md': '原 a' }, { 'a.md': '改 a', 'b.md': '新 b' });
  rmSync(join(s.recipe.from, 'b.md'));
  const r = landFsApply(s.recipe);
  assert.ok(!r.ok && !r.undone && /原目录没动/.test(r.why), JSON.stringify(r));
  assert.deepEqual(s.now(), { 'a.md': '原 a' });
});

// 旧版落地的条目：哈希不在撤销说明里，在快照目录的 applied.json 里
function oldLanding(files: Files, next: Record<string, string | null>) {
  const s = setup(files, next);
  const u = s.land();
  const applied = Object.fromEntries(Object.entries(next).filter(([, text]) => text !== null).map(([f]) => [f, sha256File(join(s.to, f))]));
  const record = join(s.snapshotDir, 'applied.json');
  mkdirSync(s.snapshotDir, { recursive: true });
  writeFileSync(record, JSON.stringify({ from: s.recipe.from, to: s.to, applied, deleted: s.recipe.deleted }));
  return { ...s, record, u: { ...u, files: u.files.map(({ path, was }) => ({ path, was })) } };
}

test('旧版条目：没动过照样能撤；动过的、又新建的照样拒绝', () => {
  const before = { 'a.md': '原 a', 'old.md': '旧' };
  const s = oldLanding(before, { 'a.md': '改 a', 'old.md': null, 'new.md': '新' });
  s.write('a.md', '改 a，用户又加了一行');
  refused(s.u, /又改过 a\.md/);
  s.write('a.md', '改 a');
  s.write('old.md', '用户后来新写的');
  refused(s.u, /old\.md 后来又有了/);
  rmSync(join(s.to, 'old.md'));
  undone(s.u);
  assert.deepEqual(s.now(), before);
});

test('旧版条目的记录被后一批盖掉、不见了、内容坏了：说清楚核对不了，不动文件', () => {
  for (const text of ['{"applied":{"b.txt":"x"},"deleted":[]}', null, '', 'null', '{"applied":null,"deleted":5}']) {
    const s = oldLanding({}, { 'a.txt': 'A' });
    if (text === null) rmSync(s.record); else writeFileSync(s.record, text);
    refused(s.u, /没有 a\.txt 落地时的记录/);
    assert.deepEqual(s.now(), { 'a.txt': 'A' }, String(text));
  }
});

test('旧版条目里用户自己的 applied.json：快照当时就被记录盖掉了，拒绝撤销，不把记录写进用户的文件', () => {
  const s = oldLanding({ 'applied.json': '用户的原件' }, { 'applied.json': '手改过' });
  refused(s.u, /applied\.json 的快照没了或读不了/);
  assert.deepEqual(s.now(), { 'applied.json': '手改过' });
  assert.ok(existsSync(s.record));
});

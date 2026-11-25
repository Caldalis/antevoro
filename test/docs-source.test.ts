import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { tmp } from './support/tmp.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { DirSource, DocSources, docClass, docTargets, recentDocs, type DocTarget } from '../src/daemon/sources/docs.ts';

const put = (path: string, mtime?: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'x');
  if (mtime) { const t = new Date(mtime); utimesSync(path, t, t); }
};
const initRepo = (p: string) => { mkdirSync(p, { recursive: true }); execFileSync('git', ['init', '-q', '-b', 'main', p]); };
const show = (root: string, ts: DocTarget[]) => ts.map((t) => `${relative(root, t.dir) || '.'}${t.recursive ? '/**' : ''}`);

test('文件类型：按扩展名归类，不分大小写，不认得的是其他', () => {
  assert.equal(docClass('a/预算.XLSX'), '表格');
  assert.equal(docClass('方案.docx'), '文档');
  assert.equal(docClass('汇报.key'), '幻灯片');
  assert.equal(docClass('x.pdf'), 'PDF');
  assert.equal(docClass('笔记.md'), '文本');
  assert.equal(docClass('a.dwg'), '其他');
});

test('文档信号：按类型归并，不报临时与隐藏文件、目录、已删的；同一文件 10 分钟内只报一次', () => {
  const dir = tmp('docsig');
  for (const f of ['预算.xlsx', '方案.docx', 'sub/汇报.pptx']) put(join(dir, f));
  const bus = new SignalBus();
  const src = new DirSource(dir, true, bus, () => false, () => {});
  for (const f of ['预算.xlsx', '方案.docx', 'sub/汇报.pptx', '~$方案.docx', '.DS_Store', 'sub/.hidden', 'gone.xlsx', 'sub', 'x.tmp']) src.touch(f);
  src.flush(1_000_000);
  const sigs = bus.drain();
  assert.equal(sigs.length, 1);
  const s = sigs[0]!;
  assert.equal(s.type, 'fs.docChanged');
  assert.equal(s.salience, 1);
  assert.equal(s.key, dir);
  assert.match(s.summary, /3 个文件有改动（表格 1、文档 1、幻灯片 1）/);
  assert.ok(s.summary.includes('sub/汇报.pptx'));
  for (const bad of ['~$方案', '.DS_Store', '.hidden', 'gone.xlsx', 'x.tmp']) assert.ok(!s.summary.includes(bad), bad);
  src.touch('预算.xlsx'); src.flush(1_000_000 + 60_000);
  assert.equal(bus.drain().length, 0, '10 分钟内不重复');
  src.touch('预算.xlsx'); src.flush(1_000_000 + 11 * 60_000);
  assert.equal(bus.drain().length, 1, '过了冷却再改就是新的一次');
  src.stop();
});

test('落地刚改过用户的目录：接下来一小段时间的文件事件不算用户改的；仓库里的路径不报', () => {
  const dir = tmp('docquiet');
  put(join(dir, 'a.md')); put(join(dir, 'b.md'));
  const bus = new SignalBus();
  const src = new DirSource(dir, true, bus, (abs) => abs.endsWith('b.md'), () => {});
  src.quiet(); src.touch('a.md'); src.flush(2_000_000);
  assert.equal(bus.drain().length, 0);
  src.stop();
  const open = new DirSource(dir, true, bus, (abs) => abs.endsWith('b.md'), () => {});
  open.touch('a.md'); open.touch('b.md'); open.flush(2_000_000);
  const s = bus.drain();
  assert.equal(s.length, 1);
  assert.match(s[0]!.summary, /1 个文件有改动/);
  open.stop();
});

test('监听对象：普通目录整棵递归、根目录只看顶层散放的文件、仓库不监听、嵌套的根不重复', () => {
  const root = tmp('doctargets');
  initRepo(join(root, 'proj'));
  mkdirSync(join(root, 'notes', 'sub'), { recursive: true });
  mkdirSync(join(root, 'other'));
  assert.deepEqual(show(root, docTargets(new Workspace([root]))), ['.', 'notes/**', 'other/**']);
  assert.deepEqual(show(root, docTargets(new Workspace([root, join(root, 'notes')]))), ['.', 'notes/**', 'other/**'], '根里套根：被盖住的不重复');
  assert.deepEqual(docTargets(new Workspace([join(root, 'proj')])), [], '根本身是仓库：没有可看的');
  const ds = new DocSources(new Workspace([root]), new SignalBus(), () => {});
  ds.start();
  assert.deepEqual(show(root, ds.watching()), ['.', 'notes/**', 'other/**']);
  ds.noteLanded(join(root, 'notes', 'x.md'));
  ds.stop();
  assert.deepEqual(ds.watching(), []);
});

test('最近动过的文件：顶层散放的与普通目录里的算，仓库、隐藏、嵌套仓库不算；新的在前；带条数', () => {
  const root = tmp('docscan');
  initRepo(join(root, 'proj'));
  put(join(root, 'proj', 'code.md'), '2026-11-24T10:00:00Z');
  put(join(root, 'budget.xlsx'), '2026-11-20T10:00:00Z');
  put(join(root, 'notes', 'sub', 'idea.md'), '2026-11-24T08:00:00Z');
  put(join(root, 'notes', 'deck.pptx'), '2026-11-10T08:00:00Z');
  put(join(root, 'notes', '.hidden.md'), '2026-11-24T09:00:00Z');
  put(join(root, 'notes', 'inner', 'inside.md'), '2026-11-24T09:00:00Z');
  mkdirSync(join(root, 'notes', 'inner', '.git'));
  const ws = new Workspace([root]);
  const all = recentDocs(ws, 0);
  assert.deepEqual(all.files.map((f) => relative(root, f.path)), ['notes/sub/idea.md', 'budget.xlsx', 'notes/deck.pptx']);
  assert.deepEqual(all.files.map((f) => f.cls), ['文本', '表格', '幻灯片']);
  assert.equal(all.files[0]!.rel, 'sub/idea.md');
  assert.equal(all.files[1]!.rel, 'budget.xlsx');
  const since = recentDocs(ws, Date.parse('2026-11-15T00:00:00Z'));
  assert.equal(since.files.length, 2);
  assert.equal(since.recent, 2);
  assert.equal(since.scanned, 3);
  const one = recentDocs(ws, 0, 1);
  assert.equal(one.files.length, 1);
  assert.equal(one.recent, 3);
  assert.equal(one.truncated, false);
});

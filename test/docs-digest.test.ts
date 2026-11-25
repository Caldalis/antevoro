import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { renderDigest } from '../src/daemon/digest.ts';
import { recentDocs } from '../src/daemon/sources/docs.ts';

const put = (path: string, mtime: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'x');
  const t = new Date(mtime);
  utimesSync(path, t, t);
};

function digestOf(root: string, since: number): string {
  const store = new Store(join(tmp('docdigest'), 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const ws = new Workspace([root]);
  const now = new Date('2026-11-25T12:00:00Z');
  const text = renderDigest(store, { wakeId: 'wake-1', now, reasons: ['r'], flags: {}, attention: { state: 'gap', idleMinutes: 1 }, guardCtx: guard.context(now, 'gap'), guard: guard.values(), terminalAttached: false, workspace: ws, docs: recentDocs(ws, since) });
  store.close();
  return text;
}

test('摘要的文档动静：列自上次唤醒动过的文件（类型、路径、多久前），新的在前，并指向 read_doc', () => {
  const root = tmp('docdigest-ws');
  put(join(root, 'notes', '预算.xlsx'), '2026-11-25T10:00:00Z');
  put(join(root, 'notes', 'sub', '周报.docx'), '2026-11-24T12:00:00Z');
  put(join(root, 'notes', 'old.pptx'), '2026-11-01T08:00:00Z');
  const text = digestOf(root, Date.parse('2026-11-20T00:00:00Z'));
  assert.match(text, /文档动静（不在仓库里的文件共 3 个；自上次唤醒动过 2 个）/);
  assert.ok(text.includes('表格 ') && text.includes('notes/预算.xlsx'));
  assert.ok(text.includes('文档 ') && text.includes('notes/sub/周报.docx'));
  assert.ok(!text.includes('old.pptx'), '没动过的不列');
  assert.ok(text.indexOf('预算.xlsx') < text.indexOf('周报.docx'), '新的在前');
  assert.ok(text.includes('read_doc'));
});

test('摘要的文档动静：什么都没动就说没动；一个文件都没有时整节不出现', () => {
  const root = tmp('docdigest-quiet');
  put(join(root, 'notes', 'a.md'), '2026-11-01T08:00:00Z');
  const quiet = digestOf(root, Date.parse('2026-11-20T00:00:00Z'));
  assert.match(quiet, /不在仓库里的 1 个文件都没有动过/);
  const empty = digestOf(tmp('docdigest-empty'), 0);
  assert.ok(!empty.includes('文档动静'));
});

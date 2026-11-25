import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { renderDigest } from '../src/daemon/digest.ts';

function digestWithFront(root: string, doc: string | null): string {
  const store = new Store(join(tmp('pdigest'), 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const now = new Date('2026-11-25T12:00:00Z');
  const perception = { alive: true, reason: null, front: { app: 'Microsoft Excel', bundle: 'com.microsoft.Excel', excluded: false, fullscreen: false, title: '预算.xlsx', host: null, doc }, idleSeconds: 1, locked: false, asleep: false, lastSleepAt: null, lastWakeAt: null, lastUnlockAt: null, browsers: {}, accessibility: true, sampleAt: null };
  const text = renderDigest(store, { wakeId: 'wake-1', now, reasons: ['r'], flags: {}, attention: { state: 'gap', idleMinutes: 1 }, guardCtx: guard.context(now, 'gap'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([root]), perception });
  store.close();
  return text;
}

test('摘要：前台打开的文件在工作区里就给路径，不在就说明 read_doc 读不到，没有就不提', () => {
  const root = tmp('pdigest-ws'), outside = tmp('pdigest-out');
  const inside = digestWithFront(root, join(root, 'notes', '预算.xlsx'));
  assert.ok(inside.includes(`打开的文件 ${join(root, 'notes', '预算.xlsx')}`));
  assert.ok(!inside.includes('不在工作区里'));
  const out = digestWithFront(root, join(outside, '报价.xlsx'));
  assert.ok(out.includes(`打开的文件 ${join(outside, '报价.xlsx')}（不在工作区里，read_doc 读不到；值得读的话用 propose_workspace_dir`));
  const none = digestWithFront(root, null);
  assert.ok(!none.includes('打开的文件'));
});

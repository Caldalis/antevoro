import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { renderDigest } from '../src/daemon/digest.ts';
import { localTime } from '../src/shared/time.ts';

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

test('摘要：用时间线说清楚应用和页面，前台停留时长写进感知，不再堆 top5 窗口标题', () => {
  const store = new Store(join(tmp('pdigest-timeline'), 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const now = new Date('2026-11-25T12:00:00Z');
  const frontSince = new Date(now.getTime() - 5 * 60_000).toISOString();
  const perception = { alive: true, reason: null, front: { app: 'Google Chrome', bundle: 'com.google.Chrome', excluded: false, fullscreen: false, title: 'PR #1', host: 'github.com', doc: null }, frontSince, idleSeconds: 1, locked: false, asleep: false, lastSleepAt: null, lastWakeAt: null, lastUnlockAt: null, browsers: {}, accessibility: true, sampleAt: now.toISOString() };
  const activity = {
    sinceMinute: '2026-11-25T11:00', activeSeconds: 600,
    apps: [{ app: '终端', seconds: 360 }, { app: 'Google Chrome', seconds: 240 }],
    hosts: [{ host: 'github.com', seconds: 240 }],
    titles: [{ app: '终端', title: 'tmp1 — agy — 140×38', seconds: 360 }, { app: 'Google Chrome', title: 'PR #1', seconds: 240 }],
    segments: [
      { start: '2026-11-25T11:00', end: '2026-11-25T11:05', app: '终端', host: null, title: 'tmp1 — agy — 140×38', seconds: 360 },
      { start: '2026-11-25T11:05', end: '2026-11-25T11:09', app: 'Google Chrome', host: 'github.com', title: 'PR #1', seconds: 240 },
    ],
  };
  const hhmm = (m: string) => localTime(new Date(`${m}:00Z`)).slice(11, 16);
  const text = renderDigest(store, { wakeId: 'wake-1', now, reasons: ['r'], flags: {}, attention: { state: 'gap', idleMinutes: 1 }, guardCtx: guard.context(now, 'gap'), guard: guard.values(), terminalAttached: false, workspace: new Workspace(['/tmp']), perception, activity });
  const line = `时间线：${hhmm('2026-11-25T11:00')}–${hhmm('2026-11-25T11:06')} 终端 → ${hhmm('2026-11-25T11:05')}–${hhmm('2026-11-25T11:10')} Google Chrome「PR #1」（github.com）`;
  assert.ok(text.includes(line), `没有时间线：\n${text.split('\n').filter((l) => l.includes('时间线'))[0] ?? '(没有)'}`);
  assert.match(text, /这个页面已经停留 5 分钟/);
  assert.ok(!text.includes('看过的标签与窗口'), '旧的 top5 标题行应该被时间线取代');
  store.close();
});

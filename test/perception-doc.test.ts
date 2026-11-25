import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Perception, fileUrlPath } from '../src/daemon/perception.ts';
import type { PerceptionConfig } from '../src/shared/config.ts';

const CFG: PerceptionConfig = { enabled: true, browser: true, titles: true, excludedApps: [], excludedHosts: [], sampleSeconds: 5, retentionDays: 14, look: { browser: false, terminal: false, editor: false, chat: false, other: false, screen: false } };

test('fileUrlPath：file URL 转路径（中文、空格解码），不是本地文件的与坏的一律 null', () => {
  assert.equal(fileUrlPath('file:///Users/x/work/%E9%A2%84%E7%AE%97%20v2.xlsx'), '/Users/x/work/预算 v2.xlsx');
  assert.equal(fileUrlPath('file://localhost/Users/x/a.docx'), '/Users/x/a.docx');
  assert.equal(fileUrlPath('https://example.com/a.xlsx'), null);
  assert.equal(fileUrlPath('file://remote-host/share/a.docx'), null);
  assert.equal(fileUrlPath(42), null);
  assert.equal(fileUrlPath(undefined), null);
});

test('感知：前台窗口的 doc 进快照；不是本地文件的丢掉；换了应用不带着旧的', () => {
  const home = tmp('pdoc');
  const p = new Perception({ home, config: CFG, store: new Store(join(home, 's.sqlite')), bus: new SignalBus(), log: () => {} });
  const base = { kind: 'sample', app: 'Microsoft Excel', bundle: 'com.microsoft.Excel', idle_s: 1, locked: false, asleep: false, ax: true };
  p.ingestLine(JSON.stringify({ ...base, ts: '2026-11-25T01:00:00Z', title: '预算.xlsx', doc: 'file:///Users/x/work/%E9%A2%84%E7%AE%97.xlsx' }));
  assert.equal(p.snapshot().front?.doc, '/Users/x/work/预算.xlsx');
  assert.equal(p.snapshot().front?.title, '预算.xlsx');
  p.ingestLine(JSON.stringify({ ...base, ts: '2026-11-25T01:00:05Z', doc: 'https://x/y' }));
  assert.equal(p.snapshot().front?.doc, null);
  p.ingestLine(JSON.stringify({ ...base, ts: '2026-11-25T01:00:10Z', app: 'Safari', bundle: 'com.apple.Safari' }));
  assert.equal(p.snapshot().front?.doc, null);
});

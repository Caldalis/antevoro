import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';

const at = (i: number) => new Date(Date.UTC(2026, 9, 1) + i * 60_000).toISOString();   // i 越大越新

function open() {
  const path = join(tmp('store'), 's.sqlite');
  const store = new Store(path);
  const mem = (id: string, text: string, i = 0, tags: string[] = []) => store.insertMemory({ id, layer: 'fact', text, sourceType: 'observed', sourceRef: null, confidence: 0.8, by: 'chief', goalId: null, tags, status: 'active', supersedes: null, supersededBy: null, createdAt: at(i), archivedAt: null, archivedWhy: null, recallCount: 0, lastRecalledAt: null });
  const find = (q: string, limit = 5) => store.searchMemory(q, limit).map((r) => r.id);
  return { path, store, mem, find };
}

test('检索：不到 3 个字的词也查标签', () => {
  const { store, mem, find } = open();
  mem('m-core', '他每天早上先看飞书', 0, ['核心']);
  mem('m-ui', '按钮不要用图标', 1, ['UI', '偏好']);
  mem('m-other', '依赖是 pnpm', 2, ['项目']);
  assert.deepEqual(find('核心'), ['m-core']);
  assert.deepEqual(find('ui'), ['m-ui'], '不分大小写，和长词一样');
  assert.deepEqual(find('按钮不 偏好'), ['m-ui'], '长词在正文、短词在标签');
  assert.deepEqual(find('["'), [], '标签按内容查，不碰存储格式里的括号引号');
  store.close();
});

test('检索：% 和 _ 按字面查，不当通配符', () => {
  const { store, mem, find } = open();
  mem('m-pct', '命中率 90%', 0);
  mem('m-snake', '变量叫 a_b', 1);
  mem('m-slash', '路径里有 \\ 符号', 2);
  mem('m-plain', '普通的一条 axb', 3);
  assert.deepEqual(find('%'), ['m-pct']);
  assert.deepEqual(find('_'), ['m-snake']);
  assert.deepEqual(find('a_'), ['m-snake']);
  assert.deepEqual(find('\\'), ['m-slash']);
  store.appendEpisode({ id: 'ep-1', ts: at(0), kind: 'system', refId: null, text: '进度 50%', meta: {} });
  store.appendEpisode({ id: 'ep-2', ts: at(1), kind: 'system', refId: null, text: '别的', meta: {} });
  assert.deepEqual(store.searchEpisodes('%', 5).map((r) => r.id), ['ep-1']);
  store.close();
});

test('检索：长短词都要命中时，再旧的命中也找得到，不先各自截断再取交', () => {
  const { store, mem, find } = open();
  mem('m-old', 'antevoro 的 ui 用黑白两色', 0);
  for (let i = 1; i <= 60; i++) mem(`m-long-${i}`, `antevoro antevoro 第 ${i} 条`, i);
  for (let i = 61; i <= 120; i++) mem(`m-short-${i}`, `别的 ui 第 ${i} 条`, i);
  assert.deepEqual(find('antevoro ui'), ['m-old']);
  assert.equal(find('antevoro 没有').length, 5, '全部命中不了就退到任一命中');
  store.appendEpisode({ id: 'ep-old', ts: at(0), kind: 'system', refId: null, text: 'antevoro 改了 ui', meta: {} });
  for (let i = 1; i <= 60; i++) store.appendEpisode({ id: `ep-${i}`, ts: at(i), kind: 'system', refId: null, text: i % 2 ? `antevoro 第 ${i} 次` : `ui 第 ${i} 次`, meta: {} });
  assert.deepEqual(store.searchEpisodes('antevoro ui', 5).map((r) => r.id), ['ep-old']);
  store.close();
});

test('检索：整句中文退到二字片段时，按命中片段数挑，不先按新旧截断', () => {
  const { store, mem, find } = open();
  mem('m-old', '毕业论文的定稿在桌面文件夹', 0);
  for (let i = 1; i <= 60; i++) mem(`m-${i}`, `桌面第 ${i} 次整理`, i);
  assert.equal(find('论文定稿放在桌面哪里')[0], 'm-old');
  store.close();
});

test('空补丁什么都不改，也不报 SQL 错', () => {
  const { store } = open();
  ensureStoreDefaults(store, new Guard(store), new Date());
  store.insertItem({ id: 'item-1', type: 'finding', goalId: null, reportId: null, handId: null, status: 'published', title: 't', detail: null, source: null, badges: [], rLevel: null, capability: null, options: null, whyNow: null, nudge: 0, landing: null, undo: null, createdAt: at(0), publishedAt: null, reaction: null, reactedAt: null });
  const before = [store.getGoal(DEFAULT_GOAL_ID), store.listTriggers(), store.getItem('item-1')];
  store.updateGoal(DEFAULT_GOAL_ID, {});
  store.updateTrigger(store.listTriggers()[0]!.id, {});
  store.updateItem('item-1', {});
  store.updateMemory('nope', {});
  store.updateHand('nope', {});
  assert.deepEqual([store.getGoal(DEFAULT_GOAL_ID), store.listTriggers(), store.getItem('item-1')], before);
  store.close();
});

test('信号按 key 查走索引；没有这个索引的旧库打开时补上', () => {
  const { path, store } = open();
  const plan = (s: Store) => (s.raw().prepare('EXPLAIN QUERY PLAN SELECT 1 FROM signals WHERE key = ? LIMIT 1').all('k') as Array<{ detail: string }>).map((r) => r.detail).join('；');
  assert.match(plan(store), /USING (COVERING )?INDEX idx_signals_key/);
  store.raw().exec('DROP INDEX IF EXISTS idx_signals_key');
  store.close();
  const again = new Store(path);
  assert.match(plan(again), /idx_signals_key/);
  again.insertSignal({ id: 's1', ts: at(0), source: 'user', type: 'x', key: 'k', summary: 's', salience: 0 });
  assert.deepEqual([again.hasSignalKey('k'), again.hasSignalKey('nope')], [true, false]);
  again.close();
});

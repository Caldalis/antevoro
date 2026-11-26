import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { askUser } from '../src/daemon/tools/inbox.ts';
import { applyReactions } from '../src/daemon/reactions.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { splitOption, encodeOption, optionLetter, pickIndex } from '../src/shared/options.ts';
import { tmp } from './support/tmp.ts';

// 问题带方案：A 到 D 排方案，推荐可标，选任何一项都能带备注，答案原话留在条目里

type Asked = { ok: boolean; itemId?: string; options?: string[]; rejected?: string };

function setup() {
  const dir = tmp('ask-plans');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  const ask = async (a: Record<string, unknown>): Promise<Asked> => (await askUser.handle({ nudge: 1, why: 'w', ...a } as never, { inbox } as never)) as Asked;
  const react = (itemId: string, reaction: string, text?: string) => applyReactions({ store, bus: new SignalBus(), guard, executors: {} as never }, { kind: 'react', id: `r-${Math.random().toString(36).slice(2, 6)}`, note: '', picks: [{ itemId, reaction, ...(text !== undefined ? { text } : {}) }] });
  return { store, ask, react };
}

test('方案：名字、说明、推荐编进选项，末尾仍是都不对和我自己说', async () => {
  const { store, ask } = setup();
  const r = await ask({ question: '依赖怎么升？', plans: [{ label: '只升补丁版本', detail: '风险最低', recommended: true }, { label: '升到最新', detail: '要改两处调用' }] });
  assert.ok(r.ok, r.rejected ?? '');
  const item = store.getItem(r.itemId!)!;
  assert.equal(item.options!.length, 4);
  assert.deepEqual(splitOption(item.options![0]!), { label: '只升补丁版本（推荐）', detail: '风险最低' });
  assert.deepEqual(splitOption(item.options![1]!), { label: '升到最新', detail: '要改两处调用' });
  assert.deepEqual(item.options!.slice(-2), ['都不对', '我自己说']);
});

test('方案：最多四个，plans 和 options 都没有就拒绝；旧的 options 写法照常', async () => {
  const { ask } = setup();
  const five = Array.from({ length: 5 }, (_, k) => ({ label: `方案${k}` }));
  assert.match((await ask({ question: 'q', plans: five })).rejected!, /最多 4 个/);
  assert.match((await ask({ question: 'q' })).rejected!, /至少给一个/);
  const old = await ask({ question: 'q', options: ['甲', '乙'] });
  assert.ok(old.ok, old.rejected ?? '');
  assert.deepEqual(old.options, ['甲', '乙', '都不对', '我自己说']);
});

test('选方案：字母 B 就是第 2 项，备注并进答案，条目上留着原话', async () => {
  const { store, ask, react } = setup();
  const r = await ask({ question: 'q', plans: [{ label: '甲', recommended: true }, { label: '乙', detail: '慢但稳' }] });
  const [o] = await react(r.itemId!, 'B', '别动 CI 配置');
  assert.ok(o!.ok, o!.detail);
  assert.equal(o!.reaction, '=2');
  assert.equal(o!.detail, '答：乙（备注：别动 CI 配置）');
  const item = store.getItem(r.itemId!)!;
  assert.equal(item.status, 'reacted');
  assert.equal(item.reaction, '=2');
  assert.match(item.detail!, /答：乙（备注：别动 CI 配置）/);
});

test('选方案：推荐标记不进答案；不写备注就只有答案；都不对说成人话', async () => {
  const { store, ask, react } = setup();
  const a = await ask({ question: 'q1', plans: [{ label: '甲', recommended: true }, { label: '乙' }] });
  const [oa] = await react(a.itemId!, 'A');
  assert.equal(oa!.detail, '答：甲');
  const b = await ask({ question: 'q2', plans: [{ label: '甲' }, { label: '乙' }] });
  const [ob] = await react(b.itemId!, 'C');
  assert.equal(ob!.reaction, '=3');
  assert.equal(ob!.detail, '答：都不对，上面的方案都不合适');
  assert.equal(store.getItem(b.itemId!)!.reaction, '=3');
});

test('选方案：=0 仍是自己说，文字就是答案，不带备注格式', async () => {
  const { store, ask, react } = setup();
  const r = await ask({ question: 'q', plans: [{ label: '甲' }, { label: '乙' }] });
  const [o] = await react(r.itemId!, '=0', '用丙，先别动配置');
  assert.ok(o!.ok, o!.detail);
  assert.equal(o!.detail, '答：用丙，先别动配置');
  assert.match(store.getItem(r.itemId!)!.reaction ?? '', /^=0:/);
});

test('字母与序号：A 到 D 对应前四项，编码可还原', () => {
  assert.deepEqual([1, 2, 3, 4, 5].map((k) => optionLetter(k)), ['A', 'B', 'C', 'D', '5']);
  assert.equal(pickIndex('b'), 2);
  assert.equal(pickIndex('3'), 3);
  assert.equal(pickIndex('x'), null);
  assert.equal(encodeOption(' 甲 ', ' 说明 '), '甲\n说明');
  assert.equal(encodeOption('乙'), '乙');
  assert.deepEqual(splitOption('乙'), { label: '乙', detail: '' });
});

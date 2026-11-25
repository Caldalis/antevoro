import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard, type GuardContext } from '../src/daemon/guard.ts';
import { settledWake, SETTLED, isBuiltin } from '../src/daemon/wakes.ts';
import { wakeCause } from '../src/daemon/introspection.ts';
import type { Signal, WakeRecord } from '../src/shared/types.ts';

// 本地时间：安静时段按本地钟点算
const NOW = new Date('2026-11-25T10:00:00');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const ctx = (over: Partial<GuardContext> = {}): GuardContext => ({ now: NOW, attention: 'away', wakesThisHour: 0, urgentWakesToday: 0, candidatesToday: 0, nudgesToday: { 3: 0, 4: 0 }, dayTokensUsed: 0, monthTokensUsed: 0, ...over });
const sig = (type: string, minAgo: number, summary = 'x'): Signal => ({ id: `s-${type}-${minAgo}`, ts: ago(minAgo), source: 'fs', type, summary, salience: 1 }) as Signal;
const fresh = () => { const store = new Store(join(tmp('settled'), 's.sqlite')); return { store, guard: new Guard(store) }; };

test('停手：最后一条改动或提交过了 10 分钟就叫一次，原因写明停了多久、几条动静、最后一条', () => {
  const { store, guard } = fresh();
  const m = settledWake(guard, ctx(), [sig('fs.userEdited', 40, 'a'), sig('git.committed', 25, 'antevoro 有新提交'), sig('fs.docChanged', 12, '预算.xlsx 有改动')])!;
  assert.equal(m.triggerId, SETTLED.triggerId);
  assert.ok(isBuiltin(m.triggerId));
  assert.equal(m.salience, 1);
  assert.match(m.reason, /你停手 12 分钟了.*3 条动静.*预算\.xlsx 有改动/);
  store.close();
});

test('停手：还没停够、没有改动、只有别的信号、太久以前的，都不叫', () => {
  const { store, guard } = fresh();
  assert.equal(settledWake(guard, ctx(), [sig('fs.userEdited', 5)]), null, '才停 5 分钟');
  assert.equal(settledWake(guard, ctx(), []), null);
  assert.equal(settledWake(guard, ctx(), [sig('lark.mentioned', 30), sig('user.returned', 30)]), null, '别的信号不算动静');
  assert.equal(settledWake(guard, ctx(), [sig('fs.userEdited', 7 * 60)]), null, '太久以前的不算');
  assert.equal(settledWake(guard, ctx(), [sig('fs.userEdited', 30), sig('fs.userEdited', 3)]), null, '最后一条还新：他还在动');
  store.close();
});

test('停手：间隔设成 0 就关；安静时段、本小时已醒够时叫不成就不算到期', () => {
  const { store, guard } = fresh();
  const edits = [sig('git.committed', 30)];
  assert.ok(settledWake(guard, ctx(), edits));
  assert.equal(settledWake(guard, ctx({ wakesThisHour: guard.values().maxChiefWakesPerHour }), edits), null, '本小时已醒够');
  guard.set('quietHours', [{ from: '09:00', to: '11:00' }]);
  assert.equal(settledWake(guard, ctx(), edits), null, '安静时段');
  guard.set('quietHours', []);
  guard.set('settleWakeMin', 0);
  assert.equal(settledWake(guard, ctx(), edits), null, '0 即关');
  store.close();
});

test('唤醒分类：你停手后有自己的一类', () => {
  const w = (reason: string[]) => ({ id: 'w', ts: ago(0), reason, urgent: false, flags: {}, endedWith: 'sleep' }) as unknown as WakeRecord;
  assert.equal(wakeCause(w(['你停手 12 分钟了：之前有 3 条动静（改文件、提交），最后一条：x'])), '你停手后');
  assert.equal(wakeCause(w(['daemon 重启了'])), 'daemon 启动');
});

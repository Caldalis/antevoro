import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { tmp } from './support/tmp.ts';
import { loadConfig } from '../src/shared/config.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { Adversary, type Evidence } from '../src/daemon/adversary.ts';

// 对手复核怎么收场：交了裁决、没交就结束、出错、引擎重拉、超时，都当场有结果，不留登记和定时器；花掉的 token 一笔不漏地记账

const LIMIT_MS = 4 * 60_000;
const EVIDENCE: Evidence = { title: '推到 main', goal: null, intent: '改一行文案', recipe: 'git push', rLevel: 'R3', capability: null, diff: null, verification: null, cwd: null };
const usage = (total: number, last: number) => ({ tokenUsage: { total: { totalTokens: total }, last: { totalTokens: last } } });
const APPROVE = { verdict: 'approve', reasons: ['找不到反例'], checked: ['diff'], unverifiable: [] };
const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

function engine(threadId: string, turnStart: () => Promise<unknown> = async () => ({ turn: { id: `turn-of-${threadId}` } })) {
  const interrupted: string[][] = [];
  return { interrupted, threadStart: async () => ({ thread: { id: threadId } }), turnStart, turnInterrupt: async (...a: string[]) => { interrupted.push(a); return {}; } };
}

function setup(app = engine('th-1')) {
  const dir = tmp('adversary');
  const charterPath = join(dir, 'adversary.md');
  writeFileSync(charterPath, 'review');
  const adv = new Adversary({ appServer: app as never, config: loadConfig(dir), charterPath, log: () => {} });
  const spent: number[] = [];
  const start = async () => { const p = adv.review(EVIDENCE, (n) => spent.push(n)); await flush(); return { now: async () => Promise.race([p, flush().then(() => '还在等' as const)]) }; };
  const say = (method: string, params: object, threadId = 'th-1') => adv.onNotification(method, { threadId, ...params });
  const rule = (args: object = APPROVE) => adv.onToolCall({ threadId: 'th-1', tool: 'verdict', arguments: args });
  return { adv, app, start, say, rule, spent };
}

test('没交裁决的四种收场都当场返回，不等满 4 分钟；定时器清掉，迟到的裁决没人收', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cases: Array<[string, (s: ReturnType<typeof setup>) => void, RegExp]> = [
    ['turn 正常结束但没调 verdict', (s) => s.say('turn/completed', { turn: { status: 'completed' } }), /没调 verdict/],
    ['turn 失败', (s) => s.say('turn/completed', { turn: { status: 'failed', error: { message: '网关 400' } } }), /failed：网关 400/],
    ['线程 systemError', (s) => s.say('thread/status/changed', { status: { type: 'systemError' } }), /systemError/],
    ['引擎重拉', (s) => s.adv.swap(engine('th-2') as never), /引擎重启/],
  ];
  for (const [name, happen, why] of cases) {
    const s = setup();
    const review = await s.start();
    assert.equal(await review.now(), '还在等', name);
    s.say('thread/tokenUsage/updated', usage(7000, 7000));
    happen(s);
    const r = await review.now();
    assert.ok(r !== '还在等' && !r.ok && why.test(r.why), `${name}：${JSON.stringify(r)}`);
    assert.equal(s.rule(), null, `${name}：登记已经清掉`);
    assert.deepEqual(s.spent, [7000], `${name}：没有裁决，花掉的照记`);
    t.mock.timers.tick(LIMIT_MS + 1);
    await flush();
    assert.deepEqual(s.app.interrupted, [], `${name}：定时器已经清掉，到点不会再动`);
  }
});

test('交了裁决：随后的 turn/completed 不改结果；别的线程的通知不相干', async () => {
  const s = setup();
  const review = await s.start();
  s.say('turn/completed', { turn: { status: 'failed' } }, 'th-别人的');
  assert.match(s.rule({ verdict: '看情况' })!.contentItems[0]!.text, /只能是 approve 或 reject/);
  assert.equal(await review.now(), '还在等');
  assert.match(s.rule()!.contentItems[0]!.text, /裁决已收到/);
  s.say('turn/completed', { turn: { status: 'completed' } });
  const r = await review.now();
  assert.ok(r !== '还在等' && r.ok);
  assert.deepEqual([r.verdict.verdict, r.verdict.reasons], ['approve', ['找不到反例']]);
});

test('用量来一笔记一笔，记到 turn 结束：裁决之后才报来的也算，重复的、别的线程的不算', async () => {
  const s = setup();
  const review = await s.start();
  s.say('thread/tokenUsage/updated', usage(8000, 8000));    // 交裁决之前先看了一次文件
  s.rule();
  const r = await review.now();
  assert.ok(r !== '还在等' && r.ok);
  s.say('thread/tokenUsage/updated', usage(17_000, 9000));   // 交裁决的那次调用
  s.say('thread/tokenUsage/updated', usage(26_100, 9100));   // 收尾的那次
  s.say('thread/tokenUsage/updated', usage(26_100, 9100));
  s.say('thread/tokenUsage/updated', usage(500, 500), 'th-别人的');
  assert.deepEqual(s.spent, [8000, 9000, 9100]);
  s.say('turn/completed', { turn: { status: 'completed' } });
  s.say('thread/tokenUsage/updated', usage(30_000, 3900));
  assert.equal(s.spent.length, 3, 'turn 结束后登记已经清掉');
});

test('经收件箱走一遍：用量记在条目的目标上、算进当日预算；裁决之后才到的、没交裁决的都在账上', async () => {
  const dir = tmp('adversary-ledger');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const s = setup();
  const inbox = new Inbox({
    store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {}, adversary: s.adv,
    plugins: { actions: () => [{ name: 'gmail', label: '邮件', actions: [{ op: 'send', about: '发邮件', effect: 'send', reversible: false }] }] },
  });
  const publish = async (subject: string) => {
    const p = inbox.publish({ type: 'decide', title: subject, detail: null, whyNow: '现在', nudge: 1, goalId: DEFAULT_GOAL_ID, handId: null, source: null, memoryIds: [], action: { kind: 'plugin.action', plugin: 'gmail', op: 'send', params: { to: 'user@example.com', subject, body: '正文' } } });
    await flush();
    return p;
  };
  const booked = (): number[] => [store.tokensByRefKind('').adversary, guard.context(new Date(), 'gap').dayTokensUsed];
  const first = publish('第一封');
  await flush();
  s.rule();
  assert.ok((await first).ok);
  s.say('thread/tokenUsage/updated', usage(9000, 9000));
  s.say('thread/tokenUsage/updated', usage(18_100, 9100));
  s.say('turn/completed', { turn: { status: 'completed' } });
  assert.deepEqual(booked(), [18_100, 18_100]);
  const second = publish('第二封');
  await flush();
  s.say('thread/tokenUsage/updated', usage(7000, 7000));
  s.say('turn/completed', { turn: { status: 'completed' } });
  assert.ok(!(await second).ok, 'R3 没有裁决，不端出去');
  assert.deepEqual(booked(), [25_100, 25_100]);
  store.close();
  const db = new Database(join(dir, 's.sqlite'), { readonly: true });
  assert.deepEqual(db.prepare(`SELECT goal_id, ref, amount FROM ledger WHERE kind = 'tokens' ORDER BY id`).raw().all(), [
    [DEFAULT_GOAL_ID, 'adversary:第一封', 9000], [DEFAULT_GOAL_ID, 'adversary:第一封', 9100], [DEFAULT_GOAL_ID, 'adversary:第二封', 7000],
  ]);
  db.close();
});

test('4 分钟没交裁决：打断那个 turn，登记清掉；打断失败也不抛', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = setup();
  s.app.turnInterrupt = async (...a) => { s.app.interrupted.push(a); throw new Error('turn 已经结束'); };
  const review = await s.start();
  t.mock.timers.tick(LIMIT_MS - 1);
  assert.equal(await review.now(), '还在等');
  t.mock.timers.tick(1);
  const r = await review.now();
  assert.ok(r !== '还在等' && !r.ok && /4 分钟内没有交出裁决/.test(r.why));
  assert.deepEqual(s.app.interrupted, [['th-1', 'turn-of-th-1']]);
  assert.equal(s.rule(), null);
  s.say('thread/tokenUsage/updated', usage(5000, 5000));
  assert.deepEqual(s.spent, [5000], '打断生效之前花的也记');
});

test('turn 起不来：带回原因，登记清掉', async () => {
  const s = setup(engine('th-1', async () => { throw new Error('app-server exited'); }));
  const r = await (await s.start()).now();
  assert.ok(r !== '还在等' && !r.ok && /turn 起不来：app-server exited/.test(r.why));
  assert.equal(s.rule(), null);
  s.say('thread/tokenUsage/updated', usage(100, 100));
  assert.deepEqual(s.spent, [], '没起来的 turn 不留记账的登记');
});

test('引擎重拉之后：旧线程不再记账；新的复核走新引擎，照常交裁决', async () => {
  const s = setup();
  await s.start();
  s.adv.swap(engine('th-2') as never);
  s.say('thread/tokenUsage/updated', usage(100, 100));
  assert.deepEqual(s.spent, []);
  const review = await s.start();
  assert.ok(s.adv.onToolCall({ threadId: 'th-2', tool: 'verdict', arguments: APPROVE }));
  const r = await review.now();
  assert.ok(r !== '还在等' && r.ok);
});

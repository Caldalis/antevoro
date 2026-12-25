import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { loadConfig } from '../src/shared/config.ts';
import { Adversary, type Evidence } from '../src/daemon/adversary.ts';

// 对手复核怎么收场：交了裁决、没交就结束、出错、引擎重拉、超时，都当场有结果，不留登记和定时器

const LIMIT_MS = 4 * 60_000;
const EVIDENCE: Evidence = { title: '推到 main', goal: null, intent: '改一行文案', recipe: 'git push', rLevel: 'R3', capability: null, diff: null, verification: null, cwd: null };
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
  const start = async () => { const p = adv.review(EVIDENCE); await flush(); return { now: async () => Promise.race([p, flush().then(() => '还在等' as const)]) }; };
  const say = (method: string, params: object, threadId = 'th-1') => adv.onNotification(method, { threadId, ...params });
  const rule = (args: object = APPROVE) => adv.onToolCall({ threadId: 'th-1', tool: 'verdict', arguments: args });
  return { adv, app, start, say, rule };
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
    happen(s);
    const r = await review.now();
    assert.ok(r !== '还在等' && !r.ok && why.test(r.why), `${name}：${JSON.stringify(r)}`);
    assert.equal(s.rule(), null, `${name}：登记已经清掉`);
    t.mock.timers.tick(LIMIT_MS + 1);
    await flush();
    assert.deepEqual(s.app.interrupted, [], `${name}：定时器已经清掉，到点不会再动`);
  }
});

test('交了裁决：带上用掉的 token；随后的 turn/completed 不改结果；别的线程的通知不相干', async () => {
  const s = setup();
  const review = await s.start();
  s.say('turn/completed', { turn: { status: 'failed' } }, 'th-别人的');
  s.say('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 1234 } } });
  assert.match(s.rule({ verdict: '看情况' })!.contentItems[0]!.text, /只能是 approve 或 reject/);
  assert.equal(await review.now(), '还在等');
  assert.match(s.rule()!.contentItems[0]!.text, /裁决已收到/);
  s.say('turn/completed', { turn: { status: 'completed' } });
  const r = await review.now();
  assert.ok(r !== '还在等' && r.ok);
  assert.deepEqual([r.verdict.verdict, r.verdict.reasons, r.verdict.tokens], ['approve', ['找不到反例'], 1234]);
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
});

test('turn 起不来：带回原因，登记清掉', async () => {
  const s = setup(engine('th-1', async () => { throw new Error('app-server exited'); }));
  const r = await (await s.start()).now();
  assert.ok(r !== '还在等' && !r.ok && /turn 起不来：app-server exited/.test(r.why));
  assert.equal(s.rule(), null);
});

test('引擎重拉之后的复核走新引擎，照常交裁决', async () => {
  const s = setup();
  s.adv.swap(engine('th-2') as never);
  const review = await s.start();
  assert.ok(s.adv.onToolCall({ threadId: 'th-2', tool: 'verdict', arguments: APPROVE }));
  const r = await review.now();
  assert.ok(r !== '还在等' && r.ok);
});

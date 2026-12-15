import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { Waker } from '../src/daemon/waker.ts';
import { toldReason } from '../src/daemon/wakes.ts';
import { renderTellReply } from '../src/daemon/plugins/reply.ts';
import { Tells, replyIdempotencyKey, type Consume, type ConsumeHandlers } from '../plugins/lark/tell.ts';
import { Lanes } from '../plugins/lark/lanes.ts';
import type { LarkQuery, LarkResult } from '../plugins/lark/cli.ts';

// 飞书插件收你发给机器人的私聊：只认你本人的私聊文字，回话发回同一个私聊，断线退避重连

type Msg = Record<string, unknown>;
const OK: LarkResult = { ok: true, data: {}, error: null };
const me = (available = true): LarkResult => ({ ok: true, data: { identities: { user: { openId: 'ou_me', available, status: available ? 'ready' : 'expired' } } }, error: null });
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const msg = (o: Msg = {}): string => JSON.stringify({ message_id: 'om_a1', chat_id: 'oc_abcdef12', chat_type: 'p2p', sender_id: 'ou_me', sender_type: 'user', message_type: 'text', content: '看看依赖', create_time: String(Date.now()), ...o });

function setup(config: Record<string, unknown>, available = true) {
  const out: Msg[] = [];
  const sent: string[][] = [];
  const logs: string[] = [];
  const box: { h: ConsumeHandlers | null; started: number; stopped: number } = { h: null, started: 0, stopped: 0 };
  const query: LarkQuery = async (args) => {
    if (args[0] === 'auth') return me(available);
    if (args[1] === '+messages-send') { sent.push(args); return OK; }
    return { ok: false, data: null, error: { type: 'x', subtype: null, message: 'unknown', missingScopes: [] } };
  };
  const consume: Consume = (h) => { box.h = h; box.started++; return { stop: () => { box.stopped++; } }; };
  const tells = new Tells({ config, query, consume, out: (o) => out.push(o), log: (s) => logs.push(s), retryDelayMs: 0 });
  return { tells, out, sent, logs, box };
}

test('私聊指令：设置里没开 allow_tell 就不起长连，状态行也不提', async () => {
  const s = setup({});
  await s.tells.tick(Date.now());
  assert.equal(s.box.started, 0);
  assert.equal(s.tells.describe(), null);
});

test('私聊指令：lark-cli 用户身份不可用时不起长连，说明原因，十分钟内不再试', async () => {
  const s = setup({ allow_tell: true }, false);
  await s.tells.tick(Date.now());
  assert.equal(s.box.started, 0);
  assert.match(s.tells.describe() ?? '', /用户身份不可用/);
  await s.tells.tick(Date.now() + 60_000);
  assert.equal(s.box.started, 0);
});

test('私聊指令：只认你本人的私聊文字；别人、群里、机器人、旧消息、重复的一律丢掉；回话发回同一个私聊', async () => {
  const s = setup({ allow_tell: true });
  await s.tells.tick(Date.now());
  assert.equal(s.box.started, 1);
  s.box.h!.onReady();
  assert.equal(s.tells.describe(), '私聊指令 在听');
  const feed = (o: Msg = {}): void => s.box.h!.onLine(msg(o));
  feed({ message_id: 'om_other', sender_id: 'ou_other' });
  feed({ message_id: 'om_group', chat_type: 'group' });
  feed({ message_id: 'om_bot', sender_type: 'bot' });
  feed({ message_id: 'om_old', create_time: String(Date.now() - 11 * 60_000) });
  s.box.h!.onLine('不是 JSON');
  assert.equal(s.out.length, 0, '这些都不是你本人刚发的私聊文字');
  feed();
  feed();
  assert.deepEqual(s.out, [{ t: 'tell', id: 'om_a1', text: '看看依赖', from: 'ou_me' }], '同一条只交一次');
  await s.tells.reply('om_a1', '依赖都是新的');
  assert.equal(s.sent.length, 1);
  const args = s.sent[0]!;
  assert.ok(args.includes('--chat-id=oc_abcdef12') && args.includes('--text=依赖都是新的'), args.join(' '));
  assert.ok(args.includes('--as') && args.includes('bot'));
  assert.ok(args.some((a) => a === '--idempotency-key=antevoro-re-1-om_a1'), args.join(' '));
  await s.tells.reply('om_unknown', 'x');
  assert.equal(s.sent.length, 1, '不是从这里收到的话，不往任何会话发');
  assert.ok(s.logs.some((l) => l.includes('om_unknown')));
});

test('私聊指令：同一条消息多次回话（先失败排队、再补上）幂等键递增不撞车、长度不超 50 且按顺序发送', async () => {
  const order: string[] = [];
  const keys: string[] = [];
  let firstRelease: (() => void) | null = null;
  const box: { h: ConsumeHandlers | null } = { h: null };
  const query: LarkQuery = async (args) => {
    if (args[0] === 'auth') return me(true);
    if (args[1] === '+messages-send') {
      const text = args.find((a) => a.startsWith('--text='))!.slice('--text='.length);
      const key = args.find((a) => a.startsWith('--idempotency-key='))!.slice('--idempotency-key='.length);
      keys.push(key);
      if (order.length === 0) await new Promise<void>((r) => { firstRelease = r; });
      order.push(text);
      return OK;
    }
    return { ok: false, data: null, error: { type: 'x', subtype: null, message: 'unknown', missingScopes: [] } };
  };
  const tells = new Tells({ config: { allow_tell: true }, query, consume: (h) => { box.h = h; return { stop: () => {} }; }, out: () => {}, log: () => {}, retryDelayMs: 0 });
  await tells.tick(Date.now());
  const longId = `om_${'a1b2c3d4e5'.repeat(5)}xyz`;
  box.h!.onLine(msg({ message_id: longId }));
  const p1 = tells.reply(longId, '这次没醒成：线程 systemError。这句话已排队，稍后自动补上。');
  const p2 = tells.reply(longId, '补上了：答你两个问题');
  await pause(10);
  assert.equal(keys.length, 1, '第二条在同一会话队列里等待第一条发完，避免乱序');
  firstRelease!();
  await Promise.all([p1, p2]);
  assert.deepEqual(order, ['这次没醒成：线程 systemError。这句话已排队，稍后自动补上。', '补上了：答你两个问题']);
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1], '补发必须换新幂等键，否则会被飞书 1 小时去重吞掉');
  assert.ok(keys.every((k) => k.length <= 50), `超 50 字符会被飞书/lark-cli 拒发：${keys.join(', ')}`);
  assert.notEqual(replyIdempotencyKey(longId, 1), replyIdempotencyKey(longId, 2));
});

test('私聊指令：发送遇瞬态错误时复用同一幂等键重试一次；参数/权限错误不重试', async () => {
  const attempts: string[][] = [];
  const logs: string[] = [];
  let mode: 'flaky' | 'validation' = 'flaky';
  const box: { h: ConsumeHandlers | null } = { h: null };
  const query: LarkQuery = async (args) => {
    if (args[0] === 'auth') return me(true);
    attempts.push(args);
    if (mode === 'flaky' && attempts.length === 1) return { ok: false, data: null, error: { type: 'network', subtype: null, message: 'EOF', missingScopes: [] } };
    if (mode === 'validation') return { ok: false, data: null, error: { type: 'validation', subtype: 'invalid_argument', message: 'bad arg', missingScopes: [] } };
    return OK;
  };
  const tells = new Tells({ config: { allow_tell: true }, query, consume: (h) => { box.h = h; return { stop: () => {} }; }, out: () => {}, log: (s) => logs.push(s), retryDelayMs: 0 });
  await tells.tick(Date.now());
  box.h!.onLine(msg({ message_id: 'om_retry' }));
  await tells.reply('om_retry', '你好');
  assert.equal(attempts.length, 2, '网络瞬态失败重试一次');
  assert.equal(
    attempts[0]!.find((a) => a.startsWith('--idempotency-key=')),
    attempts[1]!.find((a) => a.startsWith('--idempotency-key=')),
    '同一条消息的重试必须复用同一个幂等键，防止网络超时导致重复发两遍',
  );
  assert.equal(logs.length, 0);

  mode = 'validation';
  attempts.length = 0;
  await tells.reply('om_retry', '再发一条');
  assert.equal(attempts.length, 1, '参数错误不重试');
  assert.ok(logs.some((l) => l.includes('bad arg')));
});

test('私聊指令：非文字消息不当指令，只回一句让它用文字说', async () => {
  const s = setup({ allow_tell: true });
  await s.tells.tick(Date.now());
  s.box.h!.onLine(msg({ message_id: 'om_img', message_type: 'image', content: '[图片]' }));
  await pause(30);
  assert.equal(s.out.length, 0);
  assert.equal(s.sent.length, 1);
  assert.ok(s.sent[0]!.some((a) => a.includes('只收文字消息')));
});

test('私聊指令：长连断了按退避重连，退避没到不重连；停的时候关掉长连', async () => {
  const s = setup({ allow_tell: true });
  await s.tells.tick(Date.now());
  s.box.h!.onReady();
  s.box.h!.onExit('退出（code 1）');
  assert.match(s.tells.describe() ?? '', /断了，5 秒后重连/);
  await s.tells.tick(Date.now() + 1000);
  assert.equal(s.box.started, 1, '退避没到不重连');
  await s.tells.tick(Date.now() + 6000);
  assert.equal(s.box.started, 2);
  s.tells.stop();
  assert.equal(s.box.stopped, 1);
  await s.tells.tick(Date.now() + 600_000);
  assert.equal(s.box.started, 2, '停了就不再起');
});

test('私聊指令：丢掉不是你本人的消息时记一行原因，不记正文；记得多了只记前几条和每一百条', async () => {
  const s = setup({ allow_tell: true });
  await s.tells.tick(Date.now());
  const feed = (o: Msg = {}): void => s.box.h!.onLine(msg(o));
  const drops = (): string[] => s.logs.filter((l) => l.includes('丢掉一条消息'));
  feed({ message_id: 'om_other', sender_id: 'ou_other_person_x', content: '机密正文' });
  feed({ message_id: 'om_group', chat_type: 'group' });
  feed({ message_id: 'om_bot', sender_type: 'bot' });
  s.box.h!.onLine('不是 JSON');
  assert.equal(drops().length, 4);
  assert.ok(drops()[0]!.includes('发送者 ou_othe…on_x 不是你本人（认的是 ou_me）'));
  assert.ok(drops()[1]!.includes('不是私聊（group）'));
  assert.ok(drops()[2]!.includes('发送者类型是 bot'));
  assert.ok(drops()[3]!.includes('事件不是 JSON'));
  assert.ok(!s.logs.join('\n').includes('机密正文'), '日志里不记消息正文');
  for (let i = 0; i < 300; i++) feed({ message_id: `om_x${i}`, sender_id: 'ou_other_person_x' });
  assert.equal(drops().length, 8, '前 5 条，加第 100、200、300 条');
  assert.equal(s.out.length, 0);
});

test('私聊指令的状态带进飞书的状态行', async () => {
  const out: Msg[] = [];
  const query: LarkQuery = async (args) => (args[0] === 'auth' ? me() : OK);
  const lanes = new Lanes({ config: { calendar_every_min: 1, meetings_every_sec: 30, mentions_every_min: 1 }, exclude: [], query, out: (o) => out.push(o), extra: () => '私聊指令 在听' });
  await lanes.poll(new Date('2026-11-27T09:00:00+08:00'));
  const state = out.filter((m) => m.t === 'state').at(-1)!;
  assert.match(String(state.line), /日程 在跑；会议 在跑；@ 在跑；私聊指令 在听/);
});

test('端到端回归：飞书连发两句撞上 systemError 排队补跑，模拟飞书 uuid 幂等去重后用户应收到 1 条失败提示 + 1 条补上回答', async () => {
  const dir = tmp('lark-e2e');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  let wakeSeq = 0;
  const chief = {
    awake: false, current: '',
    async wake(input: { reasons: string[]; flags: Record<string, boolean | undefined> }): Promise<string> {
      if (!this.awake) {
        this.current = `wake-${++wakeSeq}`;
        store.insertWake({ id: this.current, ts: new Date().toISOString(), reason: input.reasons, urgent: !!input.flags.urgent, digestHash: '', flags: input.flags });
        this.awake = true;
      }
      return this.current;
    },
  };
  const waker = new Waker({
    store, guard, log: () => {}, chief: () => chief as never, gateway: null, halted: () => null, attention: () => 'gap', sleptAt: () => 0,
    context: () => ({ attention: { state: 'gap' as const, idleMinutes: 1 } }), framing: async () => [], inboxChanged: () => {}, soon: () => {},
  });

  // 模拟真实飞书服务端：校验 uuid <= 50，且相同 uuid 只发第一次（后续静默返回 ok:true 不发新消息）
  const seenUuids = new Set<string>();
  const delivered: string[] = [];
  const box: { h: ConsumeHandlers | null } = { h: null };
  const query: LarkQuery = async (args) => {
    if (args[0] === 'auth') return me(true);
    if (args[1] === '+messages-send') {
      const key = args.find((a) => a.startsWith('--idempotency-key='))!.slice('--idempotency-key='.length);
      if (key.length > 50) return { ok: false, data: null, error: { type: 'validation', subtype: 'invalid_argument', message: 'key > 50', missingScopes: [] } };
      if (!seenUuids.has(key)) {
        seenUuids.add(key);
        delivered.push(args.find((a) => a.startsWith('--text='))!.slice('--text='.length));
      }
      return OK;
    }
    return { ok: false, data: null, error: { type: 'x', subtype: null, message: 'unknown', missingScopes: [] } };
  };

  const toldMsgs: Array<{ id: string; text: string }> = [];
  const tells = new Tells({
    config: { allow_tell: true }, query,
    consume: (h) => { box.h = h; return { stop: () => {} }; },
    out: (o) => { if (o.t === 'tell') toldMsgs.push({ id: String(o.id), text: String(o.text) }); },
    log: () => {}, retryDelayMs: 0,
  });

  try {
    await tells.tick(Date.now());
    const id1 = 'om_dc13264520392913993dd051dba21dc1';
    const id2 = 'om_dc13264520392913993dd051dba21dc2';
    box.h!.onLine(msg({ message_id: id1, content: '我说你现在能看到我的浏览器吗，为什么' }));
    box.h!.onLine(msg({ message_id: id2, content: '有哪些内容' }));
    assert.equal(toldMsgs.length, 2);

    const r1 = toldReason(`（经飞书）${toldMsgs[0]!.text}`);
    const r2 = toldReason(`（经飞书）${toldMsgs[1]!.text}`);
    const w1 = waker.tells.wait(r1);
    const w2 = waker.tells.wait(r2);
    const t0 = Date.now();
    await waker.process([{ deliver: 'chief', triggers: ['builtin:user.told'], reasons: [r1], urgent: true }], new Date(t0));
    await waker.process([{ deliver: 'chief', triggers: ['builtin:user.told'], reasons: [r2], urgent: true }], new Date(t0 + 1000));

    // wake-1 报 systemError
    store.finishWake(chief.current, { selfNote: null, tokens: 100, durationMs: 5000, outcome: '线程 systemError', toolCallCount: 0, endedWith: 'error', sleepUntil: null });
    chief.awake = false;
    waker.ended(chief.current, 'error', '线程 systemError', true);

    const first = await w1;
    await w2;
    assert.equal(first.state, 'failed');
    await tells.reply(id1, renderTellReply(first));

    // 登记 follow，6 秒后补跑 wake-2 成功
    const f1 = waker.tells.follow(r1, 60_000);
    const f2 = waker.tells.follow(r2, 60_000);
    await waker.process([], new Date(t0 + 10_000));
    store.finishWake(chief.current, { selfNote: '答你两个问题：能看到，通道如下', tokens: 200, durationMs: 3000, outcome: 'sleep：答你两个问题：能看到，通道如下', toolCallCount: 1, endedWith: 'sleep', sleepUntil: null });
    chief.awake = false;
    waker.ended(chief.current, 'sleep', 'sleep：答你两个问题：能看到，通道如下', true);

    const second = await f1;
    await f2;
    assert.equal(second?.state, 'done');
    await tells.reply(id1, `补上了：${renderTellReply(second!)}`);

    assert.equal(delivered.length, 2, '补上的消息不能被飞书 uuid 幂等去重吞掉');
    assert.match(delivered[0]!, /这次没醒成：线程 systemError/);
    assert.match(delivered[1]!, /补上了：答你两个问题：能看到，通道如下/);
  } finally {
    tells.stop();
    store.close();
  }
});

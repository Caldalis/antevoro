import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Tells, type Consume, type ConsumeHandlers } from '../plugins/lark/tell.ts';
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
  const tells = new Tells({ config, query, consume, out: (o) => out.push(o), log: (s) => logs.push(s) });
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
  assert.ok(args.some((a) => a.startsWith('--idempotency-key=antevoro-re-om_a1')));
  await s.tells.reply('om_unknown', 'x');
  assert.equal(s.sent.length, 1, '不是从这里收到的话，不往任何会话发');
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

test('私聊指令的状态带进飞书的状态行', async () => {
  const out: Msg[] = [];
  const query: LarkQuery = async (args) => (args[0] === 'auth' ? me() : OK);
  const lanes = new Lanes({ config: { calendar_every_min: 1, meetings_every_sec: 30, mentions_every_min: 1 }, exclude: [], query, out: (o) => out.push(o), extra: () => '私聊指令 在听' });
  await lanes.poll(new Date('2026-11-27T09:00:00+08:00'));
  const state = out.filter((m) => m.t === 'state').at(-1)!;
  assert.match(String(state.line), /日程 在跑；会议 在跑；@ 在跑；私聊指令 在听/);
});

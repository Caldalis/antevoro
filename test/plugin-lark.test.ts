import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Lanes } from '../plugins/lark/lanes.ts';
import { runQuery } from '../plugins/lark/queries.ts';
import type { LarkQuery } from '../plugins/lark/cli.ts';
import { parseManifest } from '../src/daemon/plugins/protocol.ts';

// 飞书插件：三路轮询、回头查上下文的只读查询、进程的线上格式

type Msg = Record<string, unknown>;
const at = (hhmm: string): Date => new Date(`2026-10-31T${hhmm}:00+08:00`);
const ts = (d: Date): string => String(Math.floor(d.getTime() / 1000));
const ME = { ok: true, data: { identities: { user: { openId: 'ou_me', available: true, status: 'ready' } } }, error: null };
const CFG = { calendar_every_min: 1, meetings_every_sec: 30, mentions_every_min: 1 };

test('三路：日程存量不发信号、新增与快开始各发一次；会议进出切专注；@ 你去重、@所有人低一档、自己的不算；缺授权只报一次，好了就恢复', async () => {
  const out: Msg[] = [];
  let agenda: Record<string, unknown> = { events: [
    { event_id: 'e1', summary: '周会', start_time: { timestamp: ts(at('10:00')) }, end_time: { timestamp: ts(at('11:00')) }, status: 'confirmed', self_rsvp_status: 'accept', vchat: { vc_type: 'vc', meeting_url: 'https://x' } },
    { event_id: 'e2', summary: '假期', start_time: { date: '2026-11-01' }, end_time: { date: '2026-11-02' }, status: 'confirmed' },
    { event_id: 'e3', summary: '取消的', start_time: { timestamp: ts(at('12:00')) }, status: 'cancelled' },
  ] };
  let meetings: Record<string, unknown> = { meetings: [] };
  let mentions: Record<string, unknown> = { messages: [] };
  let scopeMissing = false;
  const query: LarkQuery = async (args) => {
    if (args[0] === 'auth') return ME;
    if (args[1] === '+agenda') return scopeMissing ? { ok: false, data: null, error: { type: 'authorization', subtype: 'missing_scope', message: 'missing', missingScopes: ['calendar:calendar.event:read'] } } : { ok: true, data: agenda, error: null };
    if (args[1] === '+meeting-list-active') return { ok: true, data: meetings, error: null };
    if (args[1] === '+messages-search') return { ok: true, data: mentions, error: null };
    return { ok: false, data: null, error: { type: 'x', subtype: null, message: 'unknown', missingScopes: [] } };
  };
  const lanes = new Lanes({ config: CFG, exclude: [], query, out: (o) => out.push(o) });
  const kinds = (t: string): Msg[] => out.filter((m) => m.t === t);
  const sigs = (type: string): Msg[] => out.filter((m) => m.t === 'signal' && m.type === type);
  const last = (t: string): Msg => kinds(t).at(-1)!;

  await lanes.poll(at('09:00'));
  assert.equal(kinds('signal').length, 0, '第一次拉到的是存量，不发信号');
  assert.equal(last('health').status, 'ok');
  assert.match(String(last('state').line), /日程 在跑；会议 在跑；@ 在跑/);

  agenda = { events: [...(agenda.events as unknown[]), { event_id: 'e4', summary: '新约的', start_time: { timestamp: ts(at('15:00')) }, end_time: { timestamp: ts(at('16:00')) } }] };
  await lanes.poll(at('09:45'));
  assert.equal(sigs('calendar.upcoming').length, 1);
  assert.match(String(sigs('calendar.upcoming')[0]!.summary), /新约的/);
  assert.equal(sigs('calendar.starting').length, 1);
  assert.match(String(sigs('calendar.starting')[0]!.summary), /周会.*15 分钟后开始/);
  await lanes.poll(at('09:50'));
  assert.equal(sigs('calendar.starting').length, 1, '同一场只发一次');

  meetings = { meetings: [{ meeting_id: 'm1', topic: '周会', meeting_no: '123456789' }] };
  await lanes.poll(at('10:01'));
  assert.deepEqual([last('attention').focused, sigs('meeting.started').length], [true, 1]);
  assert.match(String(sigs('meeting.started')[0]!.summary), /进了会议「周会」/);
  assert.ok((last('state').digest as string[]).some((l) => l.includes('正在开会：「周会」')));
  meetings = { meetings: [] };
  await lanes.poll(at('10:58'));
  assert.equal(last('attention').focused, false);
  assert.match(String(sigs('meeting.ended')[0]!.summary), /开了 57 分钟/);

  mentions = { messages: [
    { message_id: 'om1', chat_name: '项目群', chat_type: 'group', content: '@周永康 看一下', sender: { id: 'ou_a', name: '甲' }, mentions: [{ id: 'ou_me' }] },
    { message_id: 'om2', chat_name: '大群', chat_type: 'group', content: '@_all 通知', sender: { id: 'ou_b', name: '乙' }, mentions: [{ id: 'all' }] },
    { message_id: 'om3', chat_name: '项目群', chat_type: 'group', content: '我自己 @我 的', sender: { id: 'ou_me', name: '我' }, mentions: [{ id: 'ou_me' }] },
  ] };
  await lanes.poll(at('11:00'));
  const mine = sigs('lark.mentioned');
  assert.equal(mine.length, 1);
  assert.equal(mine[0]!.salience, 2);
  assert.match(String(mine[0]!.summary), /甲 在「项目群」@你：@周永康 看一下（消息 om1/);
  assert.equal(sigs('lark.mentioned_all').length, 1);
  assert.equal(sigs('lark.mentioned_all')[0]!.salience, 1);
  await lanes.poll(at('11:06'));
  assert.equal(sigs('lark.mentioned').length, 1, '同一条消息不重发');

  scopeMissing = true;
  await lanes.poll(at('12:00'));
  await lanes.poll(at('12:01'));
  const needs = kinds('health').filter((h) => h.status === 'needs_auth');
  assert.equal(needs.length, 1, '缺授权只说一次');
  assert.ok(String(needs[0]!.detail).includes('calendar:calendar.event:read'));
  assert.ok(String(needs[0]!.hint).includes('lark-cli auth login --scope'));
  assert.match(String(last('state').line), /日程 缺授权；会议 在跑/);
  scopeMissing = false;
  await lanes.poll(at('13:00'));
  assert.equal(last('health').status, 'ok');
  assert.ok((last('state').digest as string[]).some((l) => l.includes('日程（接下来 36 小时 2 场）')));
});

test('用户身份不可用：三路都不跑，十分钟后再看，登好了就接上', async () => {
  const out: Msg[] = [];
  const calls: string[][] = [];
  let loggedIn = false;
  const query: LarkQuery = async (args) => {
    calls.push(args);
    if (args[0] === 'auth') return loggedIn ? ME : { ok: false, data: null, error: { type: 'auth', subtype: null, message: '没登录', missingScopes: [] } };
    return { ok: true, data: {}, error: null };
  };
  const lanes = new Lanes({ config: CFG, exclude: [], query, out: (o) => out.push(o) });
  await lanes.poll(at('09:00'));
  await lanes.poll(at('09:05'));
  assert.equal(calls.length, 1, '只问过一次身份，别的路没跑');
  const h = out.filter((m) => m.t === 'health');
  assert.equal(h.length, 1);
  assert.equal(h[0]!.status, 'needs_auth');
  assert.ok(String(h[0]!.hint).includes('lark-cli auth login'));
  loggedIn = true;
  await lanes.poll(at('09:11'));
  assert.equal(out.filter((m) => m.t === 'health').at(-1)!.status, 'ok');
  assert.ok(calls.some((c) => c[1] === '+agenda'));
});

test('排除名单里的会话和人：@ 信号不发', async () => {
  const out: Msg[] = [];
  const query: LarkQuery = async (args) => {
    if (args[0] === 'auth') return ME;
    if (args[1] === '+messages-search') return { ok: true, data: { messages: [
      { message_id: 'om1', chat_name: '私人群', content: 'a', sender: { id: 'ou_a', name: '甲' }, mentions: [{ id: 'ou_me' }] },
      { message_id: 'om2', chat_name: '项目群', content: 'b', sender: { id: 'ou_b', name: '乙' }, mentions: [{ id: 'ou_me' }] },
      { message_id: 'om3', chat_name: '项目群', content: 'c', sender: { id: 'ou_c', name: '丙（前同事）' }, mentions: [{ id: 'ou_me' }] },
    ] }, error: null };
    return { ok: true, data: {}, error: null };
  };
  const lanes = new Lanes({ config: CFG, exclude: ['私人群', '前同事'], query, out: (o) => out.push(o) });
  await lanes.poll(at('09:00'));
  const got = out.filter((m) => m.t === 'signal' && m.type === 'lark.mentioned');
  assert.equal(got.length, 1);
  assert.ok(String(got[0]!.summary).includes('乙'));
});

const rec = (data: Record<string, unknown> = {}) => {
  const calls: string[][] = [];
  const q: LarkQuery = async (a) => { calls.push(a); return { ok: true, data, error: null }; };
  return { calls, q };
};

test('查询：id 先校验再拼参数，条数封顶 50，不合规的不碰 lark-cli', async () => {
  const a = rec();
  const r = await runQuery(a.q, [], 'chat_messages', { chat_id: 'oc_abc123def', limit: 999 });
  assert.ok(r.ok);
  assert.deepEqual(a.calls[0]!.slice(0, 2), ['im', '+chat-messages-list']);
  for (const f of ['--chat-id=oc_abc123def', '--page-size=50', '--order=desc']) assert.ok(a.calls[0]!.includes(f), f);
  const none = await runQuery(a.q, [], 'chat_messages', {});
  assert.ok(!none.ok && none.error.includes('二选一'));
  const both = await runQuery(a.q, [], 'chat_messages', { chat_id: 'oc_abc123def', user_id: 'ou_abc123def' });
  assert.ok(!both.ok && both.error.includes('二选一'));
  const bad = await runQuery(a.q, [], 'chat_messages', { chat_id: '--help' });
  assert.ok(!bad.ok && bad.error.includes('格式不对'));
  assert.equal(a.calls.length, 1, '不合规的没碰 lark-cli');
});

test('查询：message 最多 20 个，thread、search、chats 的参数；自由文本不会被当成别的参数', async () => {
  const a = rec();
  const many = Array.from({ length: 25 }, (_, i) => `om_abcdef${i}x`);
  assert.ok((await runQuery(a.q, [], 'message', { message_ids: many })).ok);
  const ids = a.calls.at(-1)!.find((x) => x.startsWith('--message-ids='))!;
  assert.equal(ids.split(',').length, 20);
  assert.ok(!(await runQuery(a.q, [], 'message', { message_ids: ['om_abcdef1x', 'bad id'] })).ok);
  assert.ok((await runQuery(a.q, [], 'thread', { thread: 'omt_abc12345' })).ok);
  assert.ok(a.calls.at(-1)!.includes('--thread=omt_abc12345') && a.calls.at(-1)!.includes('--order=asc'));
  assert.ok(!(await runQuery(a.q, [], 'thread', { thread: 'x' })).ok);
  assert.ok((await runQuery(a.q, [], 'search', { query: '--as bot', chat_id: 'oc_abc123def', sender: ['ou_abc123', 'ou_def456'], start: '2026-10-31T09:00:00+08:00' })).ok);
  const s = a.calls.at(-1)!;
  assert.ok(s.includes('--query=--as bot'), '自由文本整个是一个参数');
  assert.equal(s.filter((x) => x === '--as').length, 1);
  assert.ok(s.includes('--sender=ou_abc123,ou_def456') && s.some((x) => x.startsWith('--start=')));
  assert.ok(!(await runQuery(a.q, [], 'search', {})).ok);
  assert.ok((await runQuery(a.q, [], 'chats', { query: '开发' })).ok);
  assert.ok(a.calls.at(-1)!.includes('+chat-search') && a.calls.at(-1)!.includes('--query=开发'));
  assert.ok(!(await runQuery(a.q, [], 'chats', {})).ok);
  const unknown = await runQuery(a.q, [], 'send', {});
  assert.ok(!unknown.ok && unknown.error.includes('没有叫 send'));
});

test('plugin.json 合规，声明的每个查询都有实现', async () => {
  const p = parseManifest(JSON.parse(readFileSync(new URL('../plugins/lark/plugin.json', import.meta.url), 'utf8')));
  assert.ok(p.ok);
  assert.ok(p.manifest.queries.length >= 8);
  const a = rec();
  for (const q of p.manifest.queries) {
    const r = await runQuery(a.q, [], q.op, {});
    assert.ok(r.ok || !r.error.includes('没有叫'), q.op);
  }
});

test('查询：会议和妙记的搜索与读取：参数先校验、条数封顶 30、妙记链接只取 token', async () => {
  const a = rec();
  const none = await runQuery(a.q, [], 'meeting_search', {});
  assert.ok(!none.ok && none.error.includes('至少给'));
  const bad = await runQuery(a.q, [], 'meeting_search', { query: '周会', organizer: ['--help'] });
  assert.ok(!bad.ok && bad.error.includes('ou_xxx'));
  assert.equal(a.calls.length, 0, '不合规的没碰 lark-cli');
  assert.ok((await runQuery(a.q, [], 'meeting_search', { query: '--as bot', start: '2026-11-20T09:00:00+08:00', participant: 'ou_abc123,ou_def456', limit: 999, page_token: 'abc123' })).ok);
  const m = a.calls.at(-1)!;
  assert.deepEqual(m.slice(0, 2), ['vc', '+search']);
  for (const f of ['--query=--as bot', '--participant-ids=ou_abc123,ou_def456', '--page-size=30', '--page-token=abc123']) assert.ok(m.includes(f), f);
  assert.equal(m.filter((x) => x === '--as').length, 1, '自由文本整个是一个参数');
  assert.ok(m.some((x) => x.startsWith('--start=')));
  assert.ok((await runQuery(a.q, [], 'meeting_search', { query: '周会', page_token: 'a b;x' })).ok);
  assert.ok(!a.calls.at(-1)!.some((x) => x.startsWith('--page-token=')), '翻页标记格式不对就不带');
  assert.ok(!(await runQuery(a.q, [], 'minutes_search', { query: '周会', owner: 'someone' })).ok);
  assert.ok((await runQuery(a.q, [], 'minutes_search', { query: '周会', owner: 'me', participant: ['ou_abc123'] })).ok);
  const s = a.calls.at(-1)!;
  assert.deepEqual(s.slice(0, 2), ['minutes', '+search']);
  assert.ok(s.includes('--owner-ids=me') && s.includes('--participant-ids=ou_abc123'));
  const link = 'https://example.feishu.cn/minutes/obcn7r6u6p5xb5r4ggwk984s?from=x';
  assert.ok((await runQuery(a.q, [], 'minute', { minute_tokens: [link, 'obcother12345'] })).ok);
  const d = a.calls.at(-1)!;
  assert.deepEqual(d.slice(0, 2), ['minutes', '+detail']);
  assert.ok(d.includes('--minute-tokens=obcn7r6u6p5xb5r4ggwk984s,obcother12345'));
  assert.ok(d.includes('--summary') && d.includes('--todo') && !d.includes('--transcript'), '默认只要总结和待办，不要逐字稿');
  assert.ok((await runQuery(a.q, [], 'minute', { minute_tokens: ['obcn7r6u6p5xb5r4ggwk984s'], parts: ['chapter', 'keyword'] })).ok);
  assert.ok(a.calls.at(-1)!.includes('--chapter') && !a.calls.at(-1)!.includes('--summary'));
  const six = Array.from({ length: 6 }, (_, i) => `obcabcdef${i}`);
  assert.ok((await runQuery(a.q, [], 'minute', { minute_tokens: six })).ok);
  assert.equal(a.calls.at(-1)!.find((x) => x.startsWith('--minute-tokens='))!.split(',').length, 5, '一次最多 5 个');
  const n = a.calls.length;
  for (const p of [{}, { minute_tokens: ['BAD TOKEN'] }, { minute_tokens: ['obcn7r6u6p5xb5r4ggwk984s'], parts: ['transcript'] }]) assert.ok(!(await runQuery(a.q, [], 'minute', p)).ok);
  assert.equal(a.calls.length, n, '不合规的没碰 lark-cli');
});

test('查询：妙记和会议的结果里命中排除名单的整条丢掉', async () => {
  const a = rec({
    items: [{ display_info: '秘密项目周会 所有者: 甲', token: 'obcsecret1234' }, { display_info: '团队周会 所有者: 乙', token: 'obcok1234567' }],
    minutes: [{ minute_token: 'obcsecret1234', title: '秘密项目周会', artifacts: {} }, { minute_token: 'obcok1234567', title: '团队周会', artifacts: { summary: 'x' } }],
  });
  const r = await runQuery(a.q, ['秘密'], 'minutes_search', { query: '周会' });
  assert.ok(r.ok);
  const d = r.data as { items: Array<{ token: string }>; minutes: Array<{ minute_token: string }> };
  assert.deepEqual(d.items.map((x) => x.token), ['obcok1234567']);
  assert.deepEqual(d.minutes.map((x) => x.minute_token), ['obcok1234567']);
});

test('查询：结果里命中排除名单的消息和群整条丢掉', async () => {
  const a = rec({
    messages: [
      { message_id: 'om_a1b2c3', chat_name: '秘密群', content: 'x' },
      { message_id: 'om_b1b2c3', chat_name: '项目群', sender: { name: '甲' }, content: 'y' },
      { message_id: 'om_c1b2c3', chat_name: '项目群', sender: { name: '前同事' }, content: 'z' },
    ],
    chats: [{ chat_id: 'oc_a1b2c3', name: '私人群' }, { chat_id: 'oc_b1b2c3', name: '项目群' }],
  });
  const r = await runQuery(a.q, ['秘密群', '前同事', '私人'], 'search', { query: 'q' });
  assert.ok(r.ok);
  const d = r.data as { messages: Array<{ message_id: string }>; chats: Array<{ chat_id: string }> };
  assert.deepEqual(d.messages.map((m) => m.message_id), ['om_b1b2c3']);
  assert.deepEqual(d.chats.map((c) => c.chat_id), ['oc_b1b2c3']);
});

test('查询：缺授权给出怎么授，别的失败原样带回', async () => {
  const miss: LarkQuery = async () => ({ ok: false, data: null, error: { type: 'authorization', subtype: 'missing_scope', message: 'm', missingScopes: ['im:message:read'] } });
  const r = await runQuery(miss, [], 'chats', { query: '组' });
  assert.ok(!r.ok && r.error.includes('lark-cli auth login --scope') && r.error.includes('im:message:read'));
  const bad: LarkQuery = async () => ({ ok: false, data: null, error: { type: 'x', subtype: null, message: '网络不通', missingScopes: [] } });
  const r2 = await runQuery(bad, [], 'chats', { query: '组' });
  assert.ok(!r2.ok && r2.error === '网络不通');
});

test('飞书插件进程：说 hello、init 之后能答查询；参数不合规的查询不碰 lark-cli，处理时抛异常也有答复，stop 就退出', async () => {
  const dir = fileURLToPath(new URL('../plugins/lark/', import.meta.url));
  const proc = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'main.ts'], { cwd: dir, stdio: ['pipe', 'pipe', 'inherit'] });
  const got: Msg[] = [];
  createInterface({ input: proc.stdout }).on('line', (l) => { got.push(JSON.parse(l) as Msg); });
  const exited = new Promise<number | null>((res) => proc.on('exit', (c) => res(c)));
  const send = (o: Msg): void => { proc.stdin.write(`${JSON.stringify(o)}\n`); };
  const until = async (f: () => boolean): Promise<void> => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > 8000) throw new Error('等超时了'); await new Promise((r) => setTimeout(r, 30)); } };
  try {
    await until(() => got.some((m) => m.t === 'hello'));
    send({ t: 'init', protocol: 1, config: {}, exclude: [] });
    send({ t: 'query', id: 'q1', op: 'chat_messages', params: { chat_id: '--help' } });
    await until(() => got.some((m) => m.t === 'result'));
    const r = got.find((m) => m.t === 'result')!;
    assert.deepEqual([r.id, r.ok], ['q1', false]);
    assert.ok(String(r.error).includes('格式不对'));
    send({ t: 'query', id: 'q2', op: 'chats', params: { query: '带\u0000的' } });   // execFile 不收 NUL，当场抛
    await until(() => got.some((m) => m.id === 'q2'));
    assert.equal(got.find((m) => m.id === 'q2')!.ok, false);
    send({ t: 'stop' });
    assert.equal(await exited, 0);
  } finally { proc.kill(); }
});

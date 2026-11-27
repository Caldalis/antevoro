import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { tmp } from './support/tmp.ts';
import { Gmail, options, bodyText, summary, type GmailMessage } from '../plugins/gmail/api.ts';
import { buildRaw, parseMailInput, MAX_RECIPIENTS } from '../plugins/gmail/mime.ts';

// 邮件插件（Gmail 只读）：凭据、正文提取、轮询出信号、回头查

type Msg = Record<string, unknown>;

const PLAIN = Buffer.from('第一行\n第二行', 'utf8').toString('base64url');
const HTML = Buffer.from('<p>网页 <b>正文</b>&nbsp;内容</p><script>x</script>', 'utf8').toString('base64url');
const M1: GmailMessage = {
  id: 'm1', threadId: 't1', snippet: '摘要摘要', labelIds: ['UNREAD'],
  payload: { headers: [{ name: 'From', value: '张三 <z@example.com>' }, { name: 'Subject', value: '主题A' }, { name: 'Date', value: 'Wed, 26 Nov 2026 10:00:00 +0800' }], parts: [{ mimeType: 'text/plain', body: { data: PLAIN } }] },
};

test('正文：纯文本优先，HTML 剥标签兜底，再没有就用摘要；摘要从邮件头取', () => {
  assert.equal(bodyText(M1), '第一行\n第二行');
  const htmlOnly: GmailMessage = { id: 'x', snippet: 's', payload: { parts: [{ mimeType: 'text/html', body: { data: HTML } }] } };
  const t = bodyText(htmlOnly);
  assert.ok(t.includes('网页') && t.includes('正文') && !t.includes('<') && !t.includes('script'), t);
  assert.equal(bodyText({ id: 'y', snippet: '只有摘要' }), '只有摘要');
  assert.deepEqual([summary(M1).from, summary(M1).subject, summary(M1).thread_id], ['张三 <z@example.com>', '主题A', 't1']);
});

test('选项：默认值、~ 展开前不改、数字夹在范围内', () => {
  const o = options({});
  assert.deepEqual([o.poll_every_min, o.query, o.max_emit], [5, 'is:unread', 5]);
  const c = options({ poll_every_min: 0, max_emit: 999, token_file: '~/x.json', api_base: 'http://h/' });
  assert.deepEqual([c.poll_every_min, c.max_emit, c.token_file, c.api_base], [1, 20, '~/x.json', 'http://h']);
});

test('凭据：文件不在说清楚；字段缺了说缺什么', async () => {
  const dir = tmp('gmail-creds');
  const missing = await new Gmail(options({ token_file: join(dir, 'nope.json') })).token();
  assert.ok(!missing.ok && missing.kind === 'missing' && /还没有 token 文件/.test(missing.why));
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, JSON.stringify({ client_id: 'x' }));
  const r = await new Gmail(options({ token_file: bad })).token();
  assert.ok(!r.ok && r.kind === 'bad' && /refresh_token/.test(r.why));
});

test('发信参数：收件人逐个核对、头部不许换行、正文与主题有上限', () => {
  const ok = parseMailInput({ to: 'a@b.co, c@d.org', subject: '你好\r\nBcc: x@y.z', body: '正文' });
  assert.ok(ok.ok);
  assert.deepEqual(ok.mail.to, ['a@b.co', 'c@d.org']);
  assert.equal(ok.mail.subject, '你好 Bcc: x@y.z', '换行并成空格，注不进新头部');
  assert.ok(!parseMailInput({ to: '', subject: 's', body: 'b' }).ok);
  assert.ok(!parseMailInput({ to: 'not-an-email', subject: 's', body: 'b' }).ok);
  assert.ok(!parseMailInput({ to: Array.from({ length: MAX_RECIPIENTS + 1 }, (_, i) => `a${i}@b.co`).join(','), subject: 's', body: 'b' }).ok);
  assert.ok(!parseMailInput({ to: 'a@b.co', subject: ' ', body: 'b' }).ok);
  assert.ok(!parseMailInput({ to: 'a@b.co', subject: 's', body: '  ' }).ok);
  assert.ok(!parseMailInput({ to: 'a@b.co', subject: 's', body: 'x'.repeat(100_001) }).ok);
});

test('MIME：整封信 base64url，头部齐全，非 ASCII 主题按编码词，正文能解回原文', () => {
  const raw = buildRaw({ to: ['a@b.co'], subject: '周报', body: '第一行\n第二行' });
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  assert.match(text, /^To: a@b\.co\r\n/);
  assert.match(text, /Subject: =\?UTF-8\?B\?/);
  assert.match(text, /Content-Type: text\/plain; charset="UTF-8"/);
  const b64 = text.split('\r\n\r\n')[1]!.replace(/\r\n/g, '').trim();
  assert.equal(Buffer.from(b64, 'base64').toString('utf8'), '第一行\n第二行');
  assert.match(Buffer.from(buildRaw({ to: ['a@b.co'], subject: 'Weekly', body: 'hi' }), 'base64url').toString('utf8'), /Subject: Weekly\r\n/, 'ASCII 主题原样');
});

// 假的 Google：/token 换令牌，/gmail/v1/users/me/... 读消息、存草稿、发信
function fakeGoogle() {
  const m1 = M1;
  const sent: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (code: number, body: unknown): void => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'POST' && url.pathname === '/token') return send(200, { access_token: 'tok-1', expires_in: 3600, token_type: 'Bearer' });
    if ((req.method === 'POST' && url.pathname === '/gmail/v1/users/me/drafts') || (req.method === 'POST' && url.pathname === '/gmail/v1/users/me/messages/send')) {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); });
      req.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { /* 留着原始 */ }
        sent.push({ path: url.pathname, body: parsed });
        const raw = (parsed.message as Record<string, unknown> | undefined)?.raw ?? parsed.raw;
        if (typeof raw !== 'string' || !raw) return send(400, { error: { message: 'raw 没了' } });
        send(200, url.pathname.endsWith('/drafts') ? { id: 'd1', message: { id: 'm-sent' } } : { id: 'm-sent', threadId: 't-sent' });
      });
      return;
    }
    if (url.pathname === '/gmail/v1/users/me/messages' && req.method === 'GET') return send(200, { messages: [{ id: 'm1', threadId: 't1' }], resultSizeEstimate: 3 });
    if (url.pathname === '/gmail/v1/users/me/messages/m1') return send(200, m1);
    if (url.pathname === '/gmail/v1/users/me/threads/t1') return send(200, { messages: [m1] });
    if (url.pathname === '/gmail/v1/users/me/messages/bad') return send(400, { error: { message: '坏了' } });
    return send(404, { error: 'nope' });
  });
  return new Promise<{ base: string; sent: typeof sent; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({ base: `http://127.0.0.1:${port}`, sent, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

test('邮件插件进程：轮询出 mail.received 信号，state 报未读；查询能取正文和会话；stop 就退出', async () => {
  const g = await fakeGoogle();
  const dir = tmp('gmail-proc');
  const token = join(dir, 'token.json');
  writeFileSync(token, JSON.stringify({ client_id: 'cid', client_secret: 'sec', refresh_token: 'rt' }));
  const cwd = fileURLToPath(new URL('../plugins/gmail/', import.meta.url));
  const proc = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'main.ts'], { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
  const got: Msg[] = [];
  createInterface({ input: proc.stdout }).on('line', (l) => { got.push(JSON.parse(l) as Msg); });
  const exited = new Promise<number | null>((res) => proc.on('exit', (c) => res(c)));
  const send = (o: Msg): void => { proc.stdin.write(`${JSON.stringify(o)}\n`); };
  const until = async (f: () => boolean): Promise<void> => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > 8000) throw new Error('等超时了'); await new Promise((r) => setTimeout(r, 30)); } };
  try {
    await until(() => got.some((m) => m.t === 'hello'));
    send({ t: 'init', protocol: 1, config: { token_file: token, api_base: g.base, token_url: `${g.base}/token`, poll_every_min: 1, query: 'is:unread' }, exclude: [] });
    send({ t: 'tick', now: new Date().toISOString() });
    await until(() => got.some((m) => m.t === 'signal' && m.type === 'mail.received'));
    const sig = got.find((m) => m.t === 'signal' && m.type === 'mail.received')!;
    assert.equal(sig.key, 'msg-m1');
    assert.equal(sig.salience, 2);
    assert.match(String(sig.summary), /张三.*主题A/);
    await until(() => got.some((m) => m.t === 'state'));
    assert.match(String(got.find((m) => m.t === 'state')!.line), /未读 3 封/);
    send({ t: 'query', id: 'q1', op: 'message', params: { message_id: 'm1' } });
    await until(() => got.some((m) => m.t === 'result' && m.id === 'q1'));
    const r = got.find((m) => m.t === 'result' && m.id === 'q1')!;
    assert.ok(r.ok && JSON.stringify(r.data).includes('第一行'), JSON.stringify(r));
    send({ t: 'query', id: 'q2', op: 'thread', params: { thread_id: 't1' } });
    await until(() => got.some((m) => m.t === 'result' && m.id === 'q2'));
    assert.ok(got.find((m) => m.t === 'result' && m.id === 'q2')!.ok);
    send({ t: 'query', id: 'q3', op: 'message', params: { message_id: '../etc' } });
    await until(() => got.some((m) => m.t === 'result' && m.id === 'q3'));
    assert.equal(got.find((m) => m.t === 'result' && m.id === 'q3')!.ok, false, '不合规的 id 不碰网络');
    // 动作：存草稿与发信（到这里的请求已经是用户点头过的）
    send({ t: 'query', id: 'd1', op: 'draft', params: { to: 'a@b.co', subject: '周报', body: '第一行' } });
    await until(() => got.some((m) => m.t === 'result' && m.id === 'd1'));
    const d = got.find((m) => m.t === 'result' && m.id === 'd1')!;
    assert.ok(d.ok && JSON.stringify(d.data).includes('d1'));
    send({ t: 'query', id: 's1', op: 'send', params: { to: 'a@b.co, c@d.org', subject: '周报', body: '第一行' } });
    await until(() => got.some((m) => m.t === 'result' && m.id === 's1'));
    const s = got.find((m) => m.t === 'result' && m.id === 's1')!;
    assert.ok(s.ok && JSON.stringify(s.data).includes('m-sent'));
    const sends = g.sent.filter((x) => x.path === '/gmail/v1/users/me/messages/send');
    assert.equal(sends.length, 1);
    const rawSent = String((sends[0]!.body as Record<string, unknown>).raw ?? '');
    assert.match(Buffer.from(rawSent, 'base64url').toString('utf8'), /To: a@b\.co, c@d\.org/, '收件人原样进头部');
    send({ t: 'query', id: 's2', op: 'send', params: { to: 'bad', subject: 's', body: 'b' } });
    await until(() => got.some((m) => m.t === 'result' && m.id === 's2'));
    assert.equal(got.find((m) => m.t === 'result' && m.id === 's2')!.ok, false, '地址不对不碰网络');
    assert.equal(g.sent.filter((x) => x.path === '/gmail/v1/users/me/messages/send').length, 1);
    send({ t: 'stop' });
    assert.equal(await exited, 0);
  } finally { proc.kill(); await g.close(); }
});

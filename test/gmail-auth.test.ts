import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { authUrl, pkce, readClient, runAuth, SCOPES } from '../plugins/gmail/auth.ts';

// 邮件插件的一次性授权：假的 Google（换 token、读资料）加一个替浏览器点同意的回调

const ALL = SCOPES.join(' ');

async function fakeGoogle(scope: string): Promise<{ base: string; bodies: URLSearchParams[]; close: () => void }> {
  const bodies: URLSearchParams[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d: Buffer) => { raw += d; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/token') { bodies.push(new URLSearchParams(raw)); res.end(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope })); }
      else if (req.url === '/gmail/v1/users/me/profile' && req.headers.authorization === 'Bearer at') res.end(JSON.stringify({ emailAddress: 'me@example.com' }));
      else { res.statusCode = 403; res.end('{}'); }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies, close: () => { server.close(); server.closeAllConnections(); } };
}

const writeClient = (dir: string): string => { const f = join(dir, 'client.json'); writeFileSync(f, JSON.stringify({ installed: { client_id: 'cid', client_secret: 'csecret' } })); return f; };

// 替浏览器点一次：query 给回调地址后面跟的参数
const visit = (query: (state: string) => string, seen?: { challenge: string }) => (url: string): void => {
  const u = new URL(url);
  if (seen) seen.challenge = u.searchParams.get('code_challenge') ?? '';
  void fetch(`${u.searchParams.get('redirect_uri')}/?${query(u.searchParams.get('state') ?? '')}`).then((r) => r.text()).catch(() => {});
};

test('授权地址与 PKCE：离线、强制确认才给 refresh token，challenge 是 verifier 的 S256', () => {
  const p = pkce();
  assert.equal(createHash('sha256').update(p.verifier).digest('base64url'), p.challenge);
  const u = new URL(authUrl({ base: 'https://a.example/auth', clientId: 'cid', redirect: 'http://127.0.0.1:9', challenge: p.challenge, state: 's1' }));
  assert.deepEqual([u.searchParams.get('access_type'), u.searchParams.get('prompt'), u.searchParams.get('code_challenge_method'), u.searchParams.get('state')], ['offline', 'consent', 'S256', 's1']);
  assert.equal(u.searchParams.get('scope'), ALL);
});

test('客户端文件：installed、web 两种外壳都认，缺字段说清楚', () => {
  const dir = tmp('gmail-client');
  const put = (name: string, v: unknown): string => { const f = join(dir, name); writeFileSync(f, JSON.stringify(v)); return f; };
  const a = readClient(put('a.json', { installed: { client_id: 'i', client_secret: 's' } }));
  assert.ok(a.ok);
  assert.equal(a.client.client_id, 'i');
  const b = readClient(put('b.json', { web: { client_id: 'w', client_secret: 'x' } }));
  assert.ok(b.ok);
  assert.equal(b.client.client_secret, 'x');
  const c = readClient(put('c.json', { installed: { client_id: 'only' } }));
  assert.ok(!c.ok && /client_secret/.test(c.why));
  assert.ok(!readClient(join(dir, 'nope.json')).ok);
});

test('授权全流程：verifier 对得上 challenge，token 文件只有本人能读，报出邮箱', async () => {
  const g = await fakeGoogle(ALL);
  const dir = tmp('gmail-auth');
  const seen = { challenge: '' };
  try {
    const r = await runAuth({ clientFile: writeClient(dir), tokenFile: join(dir, 'tok.json'), tokenUrl: `${g.base}/token`, apiBase: g.base, open: visit((s) => `code=abc&state=${s}`, seen) });
    assert.ok(r.ok);
    assert.equal(r.email, 'me@example.com');
    assert.deepEqual(r.missing, []);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'tok.json'), 'utf8')), { type: 'authorized_user', client_id: 'cid', client_secret: 'csecret', refresh_token: 'rt' });
    assert.equal(statSync(join(dir, 'tok.json')).mode & 0o777, 0o600);
    const b = g.bodies[0]!;
    assert.deepEqual([b.get('grant_type'), b.get('code'), b.get('client_id')], ['authorization_code', 'abc', 'cid']);
    assert.equal(createHash('sha256').update(b.get('code_verifier') ?? '').digest('base64url'), seen.challenge);
  } finally { g.close(); }
});

test('state 对不上的回调被拒绝，不影响后面真正的回调', async () => {
  const g = await fakeGoogle(ALL);
  const dir = tmp('gmail-auth-state');
  let badStatus = 0;
  try {
    const r = await runAuth({
      clientFile: writeClient(dir), tokenFile: join(dir, 'tok.json'), tokenUrl: `${g.base}/token`, apiBase: g.base,
      open: (url) => {
        const u = new URL(url);
        const base = u.searchParams.get('redirect_uri');
        void fetch(`${base}/?code=evil&state=nope`).then((x) => { badStatus = x.status; }).then(() => fetch(`${base}/?code=abc&state=${u.searchParams.get('state')}`)).then((x) => x.text()).catch(() => {});
      },
    });
    assert.ok(r.ok);
    assert.equal(badStatus, 400);
    assert.equal(g.bodies.length, 1);
    assert.equal(g.bodies[0]!.get('code'), 'abc', '用的是真回调的 code');
  } finally { g.close(); }
});

test('用户点了取消：报出原因，不写 token 文件', async () => {
  const g = await fakeGoogle(ALL);
  const dir = tmp('gmail-auth-deny');
  try {
    const r = await runAuth({ clientFile: writeClient(dir), tokenFile: join(dir, 'tok.json'), tokenUrl: `${g.base}/token`, apiBase: g.base, open: visit((s) => `error=access_denied&state=${s}`) });
    assert.ok(!r.ok && /access_denied/.test(r.why), JSON.stringify(r));
    assert.equal(existsSync(join(dir, 'tok.json')), false);
    assert.equal(g.bodies.length, 0, '没有去换 token');
  } finally { g.close(); }
});

test('已有 token 文件：不加 --force 不动也不开浏览器，加了才覆盖', async () => {
  const g = await fakeGoogle(ALL);
  const dir = tmp('gmail-auth-force');
  const tok = join(dir, 'tok.json');
  writeFileSync(tok, 'old');
  let opened = false;
  try {
    const base = { clientFile: writeClient(dir), tokenFile: tok, tokenUrl: `${g.base}/token`, apiBase: g.base };
    const r = await runAuth({ ...base, open: () => { opened = true; } });
    assert.ok(!r.ok && /--force/.test(r.why));
    assert.equal(opened, false);
    assert.equal(readFileSync(tok, 'utf8'), 'old');
    const again = await runAuth({ ...base, force: true, open: visit((s) => `code=abc&state=${s}`) });
    assert.ok(again.ok);
    assert.equal(JSON.parse(readFileSync(tok, 'utf8')).refresh_token, 'rt');
  } finally { g.close(); }
});

test('用户只勾了读信：授权成功，并说明缺哪两项', async () => {
  const g = await fakeGoogle(SCOPES[0]!);
  const dir = tmp('gmail-auth-scope');
  try {
    const r = await runAuth({ clientFile: writeClient(dir), tokenFile: join(dir, 'tok.json'), tokenUrl: `${g.base}/token`, apiBase: g.base, open: visit((s) => `code=abc&state=${s}`) });
    assert.ok(r.ok);
    assert.deepEqual(r.missing, [SCOPES[1], SCOPES[2]]);
  } finally { g.close(); }
});

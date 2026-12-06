import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { loadConfig } from '../src/shared/config.ts';
import { validateHttp, hostAllowed, landHttp } from '../src/daemon/landing/http.ts';
import { validateAgent, appListed } from '../src/daemon/landing/agent.ts';
import { safeSend } from '../src/daemon/web/send.ts';

// 执行范围（D78）：允许名单可以写 *，另有一份"不许"名单优先于它；本机和内网任何名单都放不开

const MODEL_CFG = '[models.chief]\nmodel = "test"\nprovider = "test"\n[models.hand]\nmodel = "test"\nprovider = "test"\n[models.adversary]\nmodel = "test"\nprovider = "test"\n';

test('主机名单：* 放行任何公网主机；精确名和 *.后缀 照旧', () => {
  assert.equal(hostAllowed(['*'], 'anything.example'), true);
  assert.equal(hostAllowed(['*'], 'a.b.c.d.e'), true);
  assert.equal(hostAllowed(['api.example.com'], 'api.example.com'), true);
  assert.equal(hostAllowed(['*.github.com'], 'api.github.com'), true);
  assert.equal(hostAllowed(['*.github.com'], 'evil-github.com'), false);
  assert.equal(hostAllowed([], 'api.example.com'), false);
});

test('http 校验：* 也不碰本机和内网；不许名单优先于允许名单', () => {
  assert.ok(validateHttp(['*'], 'POST', 'https://api.anywhere.com/x').ok);
  for (const url of ['http://127.0.0.1/', 'http://localhost:8080/', 'http://10.1.2.3/', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://192.168.0.1/']) {
    const v = validateHttp(['*'], 'GET', url);
    assert.equal(v.ok, false, url);
    assert.match((v as { why: string }).why, /本机和内网/, url);
  }
  const d = validateHttp(['*'], 'GET', 'https://api.example.com/x', ['example.com']);
  assert.equal(d.ok, false);
  assert.match((d as { why: string }).why, /不许请求.*优先于允许名单/);
  assert.ok(validateHttp(['*'], 'GET', 'https://notexample.com/x', ['example.com']).ok, '后缀挡要在点上');
  assert.equal(validateHttp([], 'GET', 'https://a.b/').ok, false);
  assert.equal(validateHttp(['*'], 'TRACE', 'https://a.b/').ok, false);
});

test('应用名单的认法：名字、bundle id、名字里含它、bundle 以 .它 结尾；* 不在这里认', () => {
  const calc = { bundle: 'com.apple.calculator', name: '计算器' };
  assert.equal(appListed(['计算器'], calc), '计算器');
  assert.equal(appListed(['com.apple.calculator'], calc), 'com.apple.calculator');
  assert.equal(appListed(['calculator'], calc), 'calculator');
  assert.equal(appListed(['1Password'], calc), null);
  assert.equal(appListed(['*'], calc), null);
});

test('agent 校验：允许写 *；不许名单（含感知的不记应用）优先于 *', () => {
  const calc = { bundle: 'com.apple.calculator', name: '计算器' };
  const resolve = (q: string) => (q === '计算器' || q === 'com.apple.calculator' ? calc : null);
  const base = { app: '计算器', task: '算 12×3', expect: '36' };
  assert.ok(validateAgent(['*'], true, base, resolve).ok);
  const denied = validateAgent(['*'], true, base, resolve, ['计算器']);
  assert.equal(denied.ok, false);
  assert.match((denied as { why: string }).why, /不许操作的名单/);
  const byBundle = validateAgent(['*'], true, base, resolve, ['1Password', 'com.apple.calculator']);
  assert.equal(byBundle.ok, false, 'bundle id 也认');
  const keep = validateAgent(['*'], true, base, resolve, ['1Password', 'com.apple.calculator2']);
  assert.ok(keep.ok);
});

test('安全发送：POST 到达；字面量本机被拒；不跟重定向', async () => {
  const srv = createServer((req, res) => {
    if (req.url === '/moved') { res.writeHead(302, { location: 'http://10.0.0.1/admin' }); res.end(); return; }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`${req.method} ${req.url} ${body}`); });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const lookup = (_h: string, o: { all?: boolean }, cb: (e: null, a: unknown, f?: number) => void) => (o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4));
  const o = { timeoutMs: 3000, maxBytes: 10_000, lookup: lookup as never };
  try {
    await assert.rejects(safeSend(`http://127.0.0.1:${port}/`, { ...o, method: 'GET' }), /私网或本机/);
    await assert.rejects(safeSend(`http://localhost:${port}/`, { ...o, method: 'GET' }), /本机/);
    const sent = await safeSend(`http://pub.test:${port}/echo`, { ...o, method: 'POST', body: '{"a":1}', contentType: 'application/json' });
    assert.equal(sent.status, 200);
    assert.equal(sent.body, 'POST /echo {"a":1}');
    const moved = await safeSend(`http://pub.test:${port}/moved`, { ...o, method: 'GET' });
    assert.equal(moved.status, 302);
    assert.equal(moved.location, 'http://10.0.0.1/admin', '3xx 原样回，不跟');
  } finally { srv.close(); }
});

test('连接那一刻核对：系统解析到本机或私网的域名被拒（guardedLookup 本身）', async () => {
  const { guardedLookup } = await import('../src/daemon/web/net.ts');
  await assert.rejects(new Promise((resolve, reject) => guardedLookup('localhost', { all: true }, (e, a) => (e ? reject(e) : resolve(a)))), /私网或本机|本机/);
});

test('http 落地：后置条件按原状态码判；重定向算失败并写明去向', async () => {
  const sent = await landHttp({ kind: 'http', method: 'POST', url: 'https://pub.test/x', body: '{}', expectStatus: 201 }, (async (_u: string, _i: RequestInit) => new Response('ok POST', { status: 201 })) as unknown as typeof fetch);
  assert.ok(sent.ok);
  const moved = await landHttp({ kind: 'http', method: 'GET', url: 'https://pub.test/x', body: null, expectStatus: 200 }, (async () => new Response('', { status: 302, headers: { location: 'https://elsewhere.test/' } })) as unknown as typeof fetch);
  assert.equal(moved.ok, false, '302 不是 200');
  assert.match((moved as { why: string }).why, /状态码 302/);
});

test('配置：denied_hosts、denied_apps 读得出来；没写就是空', () => {
  const dir = tmp('scope-cfg');
  writeFileSync(join(dir, 'config.toml'), MODEL_CFG + '[landing]\nallowed_hosts = ["*"]\ndenied_hosts = ["corp.internal"]\nallowed_apps = ["*"]\ndenied_apps = ["com.apple.finder"]\n');
  const cfg = loadConfig(dir);
  assert.deepEqual(cfg.landing.allowedHosts, ['*']);
  assert.deepEqual(cfg.landing.deniedHosts, ['corp.internal']);
  assert.deepEqual(cfg.landing.allowedApps, ['*']);
  assert.deepEqual(cfg.landing.deniedApps, ['com.apple.finder']);
  const emptyDir = tmp('scope-empty');
  writeFileSync(join(emptyDir, 'config.toml'), MODEL_CFG);
  const empty = loadConfig(emptyDir);
  assert.deepEqual(empty.landing.deniedHosts, []);
  assert.deepEqual(empty.landing.deniedApps, []);
});

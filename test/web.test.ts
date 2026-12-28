import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Memory } from '../src/daemon/memory.ts';
import { isPrivateAddress, isFakeIp, hostRefusal, checkUrl, blockedBy, safeGet, Refused } from '../src/daemon/web/net.ts';
import { htmlToText, decodeBody, decodeEntities } from '../src/daemon/web/html.ts';
import { Web, searchResult, fetchResult, pageFromRow } from '../src/daemon/web/index.ts';
import { hostedSearch, resolveProvider } from '../src/daemon/web/search.ts';
import { DryRun } from '../src/daemon/replay/dryrun.ts';
import { CHIEF_TOOL_SPECS } from '../src/daemon/tools/index.ts';
import type { WebConfig } from '../src/shared/config.ts';

const CFG: WebConfig = { enabled: true, blockedDomains: [], maxCallsPerDay: 400, searchModel: null, searchProvider: null, retentionDays: 30 };

test('地址判定：本机、私网、链路本地、组播、映射与内嵌的 IPv4 都算私网；公网不算；代理的假地址另认', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::127.0.0.1', '64:ff9b::a00:1', '2002:7f00:1::', '2001:db8::1', 'not-an-ip']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '104.20.23.154', '172.32.0.1', '2606:4700::6810:84e5', '::ffff:8.8.8.8', '64:ff9b::808:808']) assert.equal(isPrivateAddress(ip), false, ip);
  assert.equal(isFakeIp('198.18.2.5'), true); assert.equal(isFakeIp('198.19.255.1'), true); assert.equal(isFakeIp('198.20.0.1'), false); assert.equal(isFakeIp('8.8.8.8'), false);
});

test('网址核对：只 http(s)、不带凭据、不连本机与私网字面量、黑名单按域名后缀', () => {
  assert.equal(hostRefusal('localhost', []), '不连本机');
  assert.match(hostRefusal('api.localhost', []) ?? '', /本机/);
  assert.match(hostRefusal('[::1]', []) ?? '', /私网或本机/);
  assert.equal(hostRefusal('example.com', []), null);
  assert.equal(blockedBy('a.b.example.com', ['example.com']), 'example.com');
  assert.equal(blockedBy('example.com', ['*.example.com']), '*.example.com');
  assert.equal(blockedBy('notexample.com', ['example.com']), null, '后缀要在点上');
  assert.throws(() => checkUrl('ftp://example.com/x', []), Refused);
  assert.throws(() => checkUrl('https://u:p@example.com/', []), /凭据/);
  assert.throws(() => checkUrl('http://192.168.0.1/', []), /私网/);
  assert.throws(() => checkUrl('https://x.blocked.org/', ['blocked.org']), /黑名单/);
  assert.equal(checkUrl('https://example.com/a#frag', []).toString(), 'https://example.com/a', '锚点去掉');
});

test('正文提取：标题、描述、去脚本样式导航、标题层级与列表、pre 原样、实体、相对链接', () => {
  const html = `<!doctype html><html><head><title>Hello &amp; World</title><meta name="description" content="一句 &quot;描述&quot;"><style>.x{}</style><script>var a='<p>x</p>'</script></head>
  <body><nav><a href="/home">首页</a></nav><main><h1>标题</h1><p>第一段&nbsp;文字 <a href="/doc?a=1">文档</a></p><ul><li>一</li><li>二</li></ul>
  <pre>const x = 1 &lt; 2;\n  indent();</pre><table><tr><th>版本</th><th>日期</th></tr><tr><td>v26</td><td>2026-04</td></tr></table></main><footer>页脚</footer></body></html>`;
  const p = htmlToText(html, 'https://site.test/a/b');
  assert.equal(p.title, 'Hello & World');
  assert.equal(p.description, '一句 "描述"');
  assert.match(p.text, /^# 标题/m);
  assert.match(p.text, /第一段 文字 文档/);
  assert.match(p.text, /^- 一$/m); assert.match(p.text, /^- 二$/m);
  assert.match(p.text, /```\nconst x = 1 < 2;\n {2}indent\(\);\n```/);
  assert.match(p.text, /版本 \| 日期/); assert.match(p.text, /v26 \| 2026-04/);
  assert.doesNotMatch(p.text, /var a|首页|页脚|\.x\{\}/);
  assert.deepEqual(p.links, [{ text: '文档', url: 'https://site.test/doc?a=1' }]);
  assert.equal(decodeEntities('&#x4e2d;&#25991;&hellip;&unknown;'), '中文…&unknown;');
  assert.equal(decodeBody(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), 'text/html; charset=gbk'), '中文', 'gbk 按响应头解');
  assert.equal(decodeBody(Buffer.from('<meta charset="gbk">\xd6\xd0', 'latin1'), 'text/html').slice(-1), '中', 'gbk 按 meta 解');
});

test('本机直连：私网地址被拒；重定向逐跳核对；回包按解压后的字节限长', async () => {
  const srv = createServer((req, res) => {
    if (req.url === '/big') { res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }); res.end(gzipSync(Buffer.alloc(200_000, 'a'))); return; }
    if (req.url === '/to-private') { res.writeHead(302, { location: 'http://10.0.0.1/admin' }); res.end(); return; }
    if (req.url === '/to-blocked') { res.writeHead(301, { location: 'https://evil.test/x' }); res.end(); return; }
    if (req.url === '/hop') { res.writeHead(302, { location: '/final' }); res.end(); return; }
    if (req.url === '/loop') { res.writeHead(302, { location: '/loop' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`ok ${req.url}`);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  // 测试里把一个"公网"名字指到本机的测试服务器；产品路径用的是核对真实地址的那一个
  const lookup = (_h: string, o: { all?: boolean }, cb: (e: null, a: unknown, f?: number) => void) => (o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4));
  const base = { timeoutMs: 3000, blocked: ['evil.test'], lookup: lookup as never };
  try {
    await assert.rejects(safeGet(`http://127.0.0.1:${port}/`, { maxBytes: 1000, timeoutMs: 3000, blocked: [] }), /私网或本机/);
    await assert.rejects(safeGet(`http://localhost:${port}/`, { maxBytes: 1000, timeoutMs: 3000, blocked: [] }), /本机/);
    const ok = await safeGet(`http://pub.test:${port}/hop`, { ...base, maxBytes: 1000 });
    assert.equal(ok.body.toString(), 'ok /final'); assert.deepEqual(ok.redirects, [`http://pub.test:${port}/final`]);
    await assert.rejects(safeGet(`http://pub.test:${port}/to-private`, { ...base, maxBytes: 1000 }), /私网/, '重定向到私网被拒');
    await assert.rejects(safeGet(`http://pub.test:${port}/to-blocked`, { ...base, maxBytes: 1000 }), /黑名单/, '重定向到黑名单被拒');
    await assert.rejects(safeGet(`http://pub.test:${port}/loop`, { ...base, maxBytes: 1000 }), /重定向超过/);
    const big = await safeGet(`http://pub.test:${port}/big`, { ...base, maxBytes: 5000 });
    assert.equal(big.truncated, true); assert.equal(big.body.length, 5000, '解压后按字节截');
  } finally { srv.close(); }
});

test('Web：开关、每日上限、密钥拦截都记账；缓存命中不占上限；被拒的不占上限', async () => {
  const dir = tmp('web');
  const store = new Store(join(dir, 's.sqlite'));
  const by = { kind: 'chief' as const, ref: 'wake-x' };
  const off = new Web({ home: dir, config: { ...CFG, enabled: false }, store, searchModel: { model: 'm', provider: 'p' }, log: () => {} });
  let r = await off.search({ query: 'node lts' }, by);
  assert.equal(r.ok, false); assert.match((r as { rejected: string }).rejected, /关掉了联网/);
  r = await off.fetch({ url: 'https://example.com' }, by);
  assert.match((r as { rejected: string }).rejected, /关掉了联网/);
  const web = new Web({ home: dir, config: { ...CFG, maxCallsPerDay: 1 }, store, searchModel: { model: 'm', provider: 'p' }, log: () => {} });
  r = await web.search({ query: 'why ghp_abcdefghijklmnopqrstuvwxyz0123456789 fails' }, by);
  assert.match((r as { rejected: string }).rejected, /密钥/);
  assert.equal(store.listWebCalls({ limit: 10 }).find((c) => c.status === 'rejected' && c.kind === 'search')!.input.includes('ghp_'), false, '记账里也不留密钥');
  r = await web.search({ query: 'node lts' }, by);
  assert.match((r as { rejected: string }).rejected, /搜索用不了.*找不到/, '没有 codex 配置：说清楚，不崩');
  assert.equal(web.usedToday(), 1, '出错的算一次（真去试了）');
  r = await web.search({ query: 'again' }, by);
  assert.match((r as { rejected: string }).rejected, /上限/);
  assert.equal(web.usedToday(), 1, '被拒的不算');
  const all = store.listWebCalls({ limit: 20 });
  assert.equal(all.length, 5);
  assert.ok(all.every((c) => c.byKind === 'chief' && c.byRef === 'wake-x'));
  store.close();
});

test('提供方：从 codex 配置找 base_url 与 key 的来处，只认 Responses 接口', () => {
  const dir = tmp('web-prov');
  mkdirSync(join(dir, 'codex')); mkdirSync(join(dir, 'secrets'));
  writeFileSync(join(dir, 'codex', 'config.toml'), '[model_providers.gw]\nbase_url = "https://gw.test/v1/"\nenv_key = "GW_KEY"\nwire_api = "responses"\n[model_providers.chat]\nbase_url = "https://c.test/v1"\nenv_key = "C_KEY"\nwire_api = "chat"\n');
  assert.match((resolveProvider(dir, 'gw') as { error: string }).error, /GW_KEY/);
  writeFileSync(join(dir, 'secrets', 'GW_KEY'), 'k-123\n', { mode: 0o600 });
  assert.deepEqual(resolveProvider(dir, 'gw'), { name: 'gw', baseUrl: 'https://gw.test/v1', apiKey: 'k-123' });
  assert.match((resolveProvider(dir, 'chat') as { error: string }).error, /Responses/);
  assert.match((resolveProvider(dir, 'none') as { error: string }).error, /没有提供方/);
});

test('提供方：配置里有内联表照样能搜；固定头、来自环境的头、查询参数都带上，没写 wire_api 按 Responses 算', async () => {
  const seen: Array<{ url: string; headers: Record<string, unknown> }> = [];
  const srv = createServer((req, res) => {
    seen.push({ url: req.url!, headers: req.headers }); req.resume();
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ output: [{ type: 'message', content: [{ text: '结果' }] }] }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const dir = tmp('web-headers');
  mkdirSync(join(dir, 'codex')); mkdirSync(join(dir, 'secrets'));
  writeFileSync(join(dir, 'codex', 'config.toml'), `[model_providers.gw]\nbase_url = 'http://127.0.0.1:${(srv.address() as { port: number }).port}/v1'\nenv_key = "GW_KEY"\n`
    + 'http_headers = { "X-Fixed" = "one", authorization = "Bearer wrong" }\nenv_http_headers = { "X-Route" = "GW_ROUTE", "X-Missing" = "GW_NOT_SET" }\nquery_params = { api-version = "2026-01 a&b" }\n');
  writeFileSync(join(dir, 'secrets', 'GW_KEY'), 'k-123\n', { mode: 0o600 }); writeFileSync(join(dir, 'secrets', 'GW_ROUTE'), 'route-7\n', { mode: 0o600 });
  try {
    const p = resolveProvider(dir, 'gw');
    assert.ok(!('error' in p), JSON.stringify(p));
    assert.equal((await hostedSearch(p, 'm', 'q', null, { now: new Date(), blocked: [], timeoutMs: 3000 })).text, '结果');
    const got = seen[0]!;
    assert.equal(new URL(got.url, 'http://x').searchParams.get('api-version'), '2026-01 a&b'); assert.match(got.url, /^\/v1\/responses\?/);
    assert.deepEqual([got.headers['x-fixed'], got.headers['x-route'], 'x-missing' in got.headers, got.headers.authorization], ['one', 'route-7', false, 'Bearer k-123']);
  } finally { srv.close(); }
});

test('回放：联网从当时的记账取原样结果，翻页按这次的参数切；没查过的不联网', () => {
  const dir = tmp('web-replay');
  const store = new Store(join(dir, 's.sqlite'));
  const memory = new Memory(store, dir);
  const ts = '2026-11-23T01:00:00.000Z';
  store.insertWebCall({ id: 'web-1', ts, byKind: 'chief', byRef: 'wake-a', kind: 'search', input: 'pnpm 最新版', status: 'ok', cached: false, detail: { sources: [{ title: 'pnpm', url: 'https://pnpm.io' }], searched: ['pnpm latest'] }, content: '1. pnpm 12', tokens: 10, ms: 5 });
  store.insertWebCall({ id: 'web-2', ts, byKind: 'chief', byRef: 'wake-a', kind: 'fetch', input: 'https://pnpm.io/', status: 'ok', cached: false, detail: { finalUrl: 'https://pnpm.io/', status: 200, contentType: 'text/html', title: 'pnpm', links: [{ text: 'a', url: 'https://pnpm.io/a' }], via: 'direct' }, content: 'x'.repeat(3000), tokens: 0, ms: 5 });
  const dry = new DryRun([], store, memory, { id: 'wake-a', ts, durationMs: 1000 });
  const s = dry.answer('web_search', { query: 'pnpm 最新版' });
  assert.equal(s.from, 'record'); assert.equal((s.result as unknown as { results: string }).results, '1. pnpm 12');
  const f = dry.answer('web_fetch', { url: 'https://pnpm.io/#top', max_chars: 1000, offset: 1000, links: true });
  assert.equal(f.from, 'record');
  assert.equal((f.result as unknown as { text: string }).text.length, 1000); assert.equal((f.result as unknown as { next_offset: number }).next_offset, 2000);
  assert.equal((f.result as unknown as { links: unknown[] }).links.length, 1);
  const miss = dry.answer('web_search', { query: '别的' });
  assert.equal(miss.from, 'synth'); assert.match((miss.result as { rejected: string }).rejected, /回放不联网/);
  assert.deepEqual(searchResult(store.getWebCall('web-1')!), s.result);
  assert.deepEqual(fetchResult(pageFromRow(store.getWebCall('web-2')!)!, { url: 'https://pnpm.io/', max_chars: 1000, offset: 1000, links: true }), f.result);
  assert.equal(store.listWebCalls({ limit: 5 }).every((r) => r.content === null), true, '列表不带全文');
  store.close();
});

test('心智有 web_search、web_fetch 两个工具，参数要求与说明在', () => {
  const names = CHIEF_TOOL_SPECS.map((t) => (t as { name: string }).name);
  assert.ok(names.includes('web_search') && names.includes('web_fetch'));
  const search = CHIEF_TOOL_SPECS.find((t) => (t as { name: string }).name === 'web_search') as unknown as { inputSchema: { required: string[] }; description: string };
  assert.deepEqual(search.inputSchema.required, ['query']);
  assert.match(search.description, /离开这台机器/);
});

test('codex 托管的 web_search 在产品的 CODEX_HOME 里关掉：顶层键写在第一个表头之前，已有的改掉，重复跑不变', async () => {
  const { ensureCodexWebSearchOff } = await import('../src/daemon/init.ts');
  const { parseToml } = await import('../src/shared/toml.ts');
  const { readFileSync } = await import('node:fs');
  const dir = tmp('web-codex');
  const p = join(dir, 'config.toml');
  writeFileSync(p, 'model = "m"\n\n[features]\ngoals = false\n');
  assert.equal(ensureCodexWebSearchOff(p), true);
  const parsed = parseToml(readFileSync(p, 'utf8'));
  assert.equal(parsed.web_search, 'disabled');
  assert.equal((parsed.features as Record<string, unknown>).goals, false, '表里的东西没动');
  assert.equal(ensureCodexWebSearchOff(p), false, '已经关了不再写');
  writeFileSync(p, 'model = "m"\nweb_search = "cached"\n[features]\n');
  ensureCodexWebSearchOff(p);
  assert.equal(parseToml(readFileSync(p, 'utf8')).web_search, 'disabled');
  writeFileSync(p, 'model = "m"\n');
  ensureCodexWebSearchOff(p);
  assert.equal(parseToml(readFileSync(p, 'utf8')).web_search, 'disabled', '没有表头也行');
});

test('联网不占一次唤醒的工具调用上限：到了上限别的工具被拒，web_fetch 照常进门；计数不加', async () => {
  const { gateToolCall, countsTowardCap } = await import('../src/daemon/tools/index.ts');
  const ctx = { asleep: false, toolCallCount: 80, guard: { maxToolCallsPerWake: 80 } };
  assert.match(gateToolCall('recall', ctx) ?? '', /上限/);
  assert.equal(gateToolCall('web_fetch', ctx), null);
  assert.equal(gateToolCall('web_search', ctx), null);
  assert.equal(countsTowardCap('web_fetch'), false); assert.equal(countsTowardCap('publish'), true);
  assert.match(gateToolCall('web_fetch', { ...ctx, asleep: true }) ?? '', /sleep/, 'sleep 之后联网也不行');
});

test('抓到的全文另存文件：结果给 saved_to，回放也带着；库里那份截断不影响文件', async () => {
  const dir = tmp('web-save');
  const store = new Store(join(dir, 's.sqlite'));
  const web = new Web({ home: dir, config: CFG, store, searchModel: { model: 'm', provider: 'p' }, log: () => {} });
  const big = JSON.stringify({ versions: Object.fromEntries(Array.from({ length: 30000 }, (_, i) => [`22.${i}.0`, { x: 'y'.repeat(10) }])) });
  const page = { url: 'https://r.test/pkg', finalUrl: 'https://r.test/pkg', status: 200, contentType: 'application/json', title: null, description: null, text: big, links: [], via: 'direct' as const, truncated: false };
  const saved = (web as unknown as { save(p: unknown): string | null }).save(page);
  assert.ok(saved && saved.startsWith(join(dir, 'web')) && saved.endsWith('.json'));
  const { readFileSync } = await import('node:fs');
  assert.equal(readFileSync(saved!, 'utf8').length, big.length, '文件是全文');
  const r = fetchResult({ ...page, savedTo: saved }, { url: page.url, max_chars: 1000 }) as unknown as { saved_to: string; text: string; total_chars: number };
  assert.equal(r.saved_to, saved); assert.equal(r.text.length, 1000); assert.equal(r.total_chars, big.length);
  store.close();
});

test('手的联网：按线程认手，记账写手的 id；派的时候关了网的手不给；不是手的线程不接', async () => {
  const { HandManager } = await import('../src/daemon/hands.ts');
  const dir = tmp('web-hand');
  const store = new Store(join(dir, 's.sqlite'));
  const base = { goalId: null, state: 'working', what: 'w', why: 'y', isolation: 'read_only', worktree: null, branch: null, baseBranch: null, budgetTokens: null, tokensUsed: 0, startedAt: new Date().toISOString(), finishedAt: null, report: null, risk: null, changes: null, turnId: 't', wakeId: null, disposed: false, repo: null, verification: null } as const;
  store.insertHand({ ...base, id: 'hand-on', threadId: 'th-on', network: true } as never);
  store.insertHand({ ...base, id: 'hand-off', threadId: 'th-off', network: false } as never);
  const seen: Array<{ tool: string; by: unknown }> = [];
  const web = { config: CFG, usedToday: () => 0, search: async (_a: unknown, by: unknown) => { seen.push({ tool: 'search', by }); return { ok: true as const, results: 'r' }; }, fetch: async (_a: unknown, by: unknown) => { seen.push({ tool: 'fetch', by }); return { ok: true as const, text: 't' }; } };
  const hands = new HandManager({ store, web } as never);
  const call = (threadId: string, tool: string, args: unknown) => hands.onToolCall({ threadId, turnId: 't', callId: 'c', tool, arguments: args } as never);
  const r1 = await call('th-on', 'web_search', { query: 'x' });
  assert.equal(JSON.parse((r1!.contentItems[0] as { text: string }).text).ok, true);
  assert.deepEqual(seen[0], { tool: 'search', by: { kind: 'hand', ref: 'hand-on' } });
  await call('th-on', 'web_fetch', { url: 'https://example.com', max_chars: 100 });
  assert.deepEqual(seen[1], { tool: 'fetch', by: { kind: 'hand', ref: 'hand-on' } });
  const r2 = await call('th-off', 'web_search', { query: 'x' });
  assert.match(JSON.parse((r2!.contentItems[0] as { text: string }).text).rejected, /关了网/);
  assert.equal(await call('th-chief', 'web_search', { query: 'x' }), null, '不是手的线程交给下一个');
  store.close();
});

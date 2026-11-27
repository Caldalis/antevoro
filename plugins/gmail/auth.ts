import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { DEFAULTS, expand } from './api.ts';

// 一次性授权：本机开回调口，浏览器里点同意，换出 refresh token，存成插件读的 authorized_user JSON

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
export const SCOPES = ['gmail.readonly', 'gmail.compose', 'gmail.send'].map((s) => `https://www.googleapis.com/auth/${s}`);

export type Client = { client_id: string; client_secret: string };
type Fail = { ok: false; why: string };
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function readClient(path: string): { ok: true; client: Client } | Fail {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(expand(path), 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') throw new Error('不是对象');
  } catch (e) { return { ok: false, why: `读不了 ${path}：${msg(e)}` }; }
  const body = (raw.installed ?? raw.web ?? raw) as Record<string, unknown>;
  const client = { client_id: str(body.client_id), client_secret: str(body.client_secret) };
  return client.client_id && client.client_secret
    ? { ok: true, client }
    : { ok: false, why: '文件里没有 client_id 和 client_secret：要的是 Google Cloud 控制台下载的「桌面应用」OAuth 客户端 JSON' };
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function authUrl(o: { base: string; clientId: string; redirect: string; challenge: string; state: string }): string {
  const q = new URLSearchParams({
    client_id: o.clientId, redirect_uri: o.redirect, response_type: 'code', scope: SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', code_challenge: o.challenge, code_challenge_method: 'S256', state: o.state,
  });
  return `${o.base}?${q}`;
}

interface Callback { port: number; code: Promise<string>; close: () => void }

// state 对不上的请求直接 400，不影响真正的回调；用户点了取消（error）才算失败
function listen(state: string, timeoutMs: number): Promise<Callback> {
  return new Promise((ready, fail) => {
    let done: (c: string) => void = () => {};
    let bad: (e: Error) => void = () => {};
    const code = new Promise<string>((res, rej) => { done = res; bad = rej; });
    code.catch(() => {});
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const c = u.searchParams.get('code'), err = u.searchParams.get('error');
      if (u.searchParams.get('state') !== state || (!c && !err)) { res.writeHead(400).end(); return; }
      res.writeHead(err ? 400 : 200, { 'content-type': 'text/plain; charset=utf-8' }).end(err ? '没有授权，回终端看原因。' : '授权完成，可以关掉这个页面回终端了。');
      if (err) bad(new Error(`Google 返回：${err}`)); else done(c ?? '');
    });
    const timer = setTimeout(() => bad(new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒没有等到授权`)), timeoutMs);
    server.on('error', (e) => { clearTimeout(timer); fail(e); });
    server.listen(0, '127.0.0.1', () => ready({
      port: (server.address() as AddressInfo).port, code,
      close: () => { clearTimeout(timer); server.close(); server.closeIdleConnections(); },
    }));
  });
}

export async function exchange(o: { tokenUrl: string; client: Client; code: string; verifier: string; redirect: string }): Promise<{ ok: true; access: string; refresh: string; scope: string } | Fail> {
  try {
    const res = await fetch(o.tokenUrl, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: o.code, client_id: o.client.client_id, client_secret: o.client.client_secret, redirect_uri: o.redirect, code_verifier: o.verifier }).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    const b = await res.json().catch(() => ({})) as Record<string, unknown>;
    if (!res.ok || !str(b.access_token)) return { ok: false, why: `换 token 失败：${str(b.error) || res.status}${str(b.error_description) ? `（${str(b.error_description)}）` : ''}` };
    if (!str(b.refresh_token)) return { ok: false, why: 'Google 没给 refresh_token：到 https://myaccount.google.com/permissions 撤销这个应用的授权，再来一次' };
    return { ok: true, access: str(b.access_token), refresh: str(b.refresh_token), scope: str(b.scope) };
  } catch (e) { return { ok: false, why: `连不上 Google 的授权服务：${msg(e)}` }; }
}

export function saveToken(path: string, t: Client & { refresh_token: string }): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ type: 'authorized_user', ...t }, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

const openBrowser = (url: string): void => { spawn('open', [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); };

export interface AuthOptions {
  clientFile: string; tokenFile?: string; force?: boolean; authBase?: string; tokenUrl?: string; apiBase?: string;
  timeoutMs?: number; open?: (url: string) => void; log?: (s: string) => void;
}
export type AuthResult = { ok: true; tokenFile: string; email: string | null; profileWhy: string | null; missing: string[] } | Fail;

export async function runAuth(o: AuthOptions): Promise<AuthResult> {
  const c = readClient(o.clientFile);
  if (!c.ok) return c;
  const tokenFile = expand(o.tokenFile ?? DEFAULTS.token_file);
  if (existsSync(tokenFile) && !o.force) return { ok: false, why: `${tokenFile} 已经有了：要换账号或重新授权，加 --force` };
  const state = randomBytes(16).toString('base64url');
  const { verifier, challenge } = pkce();
  let cb: Callback;
  try { cb = await listen(state, o.timeoutMs ?? 300_000); } catch (e) { return { ok: false, why: `开不了本机回调口：${msg(e)}` }; }
  const redirect = `http://127.0.0.1:${cb.port}`;
  const url = authUrl({ base: o.authBase ?? GOOGLE_AUTH, clientId: c.client.client_id, redirect, challenge, state });
  o.log?.('浏览器会打开 Google 的授权页；没打开就手动访问下面这个地址：');
  o.log?.(url);
  o.log?.('要同意的三项：读信、存草稿、发信。可以只给一部分，缺的那项对应的功能就用不了');
  (o.open ?? openBrowser)(url);
  let code: string;
  try { code = await cb.code; } catch (e) { return { ok: false, why: msg(e) }; } finally { cb.close(); }
  const t = await exchange({ tokenUrl: o.tokenUrl ?? DEFAULTS.token_url, client: c.client, code, verifier, redirect });
  if (!t.ok) return t;
  saveToken(tokenFile, { ...c.client, refresh_token: t.refresh });
  const granted = t.scope.split(' ');
  const missing = SCOPES.filter((s) => !granted.includes(s));
  let email: string | null = null, profileWhy: string | null = null;
  try {
    const res = await fetch(`${o.apiBase ?? DEFAULTS.api_base}/gmail/v1/users/me/profile`, { headers: { authorization: `Bearer ${t.access}` }, signal: AbortSignal.timeout(20_000) });
    const b = await res.json().catch(() => ({})) as Record<string, unknown>;
    if (res.ok && str(b.emailAddress)) email = str(b.emailAddress);
    else profileWhy = `Gmail 返回 ${res.status}${res.status === 403 ? '：多半是 Google Cloud 项目里还没启用 Gmail API' : ''}`;
  } catch (e) { profileWhy = msg(e); }
  return { ok: true, tokenFile, email, profileWhy, missing };
}

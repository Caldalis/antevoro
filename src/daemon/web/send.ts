import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Refused, hostRefusal, guardedLookup, USER_AGENT, type Lookup } from './net.ts';

// 会碰世界的那一跳（http 落地配方，D78）：按配方里的方法和请求体发一次。连接那一刻核对解析出的地址，本机、内网、链路本地一律不连，DNS 指过去也躲不过；
// 不跟重定向（3xx 原样回给调用方），回包限长。读网页的 safeGet 只 GET、不带凭据，这里是另一件事

export interface Sent { status: number; body: string; location: string | null }
export interface SendOptions { method: string; body?: string | null; contentType?: string | null; timeoutMs: number; maxBytes: number; lookup?: Lookup }   // lookup 只给测试换

export function safeSend(raw: string, o: SendOptions): Promise<Sent> {
  let u: URL;
  try { u = new URL(raw); } catch { return Promise.reject(new Refused(`不是网址：${raw.slice(0, 200)}`)); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return Promise.reject(new Refused(`只发 http、https，不发 ${u.protocol}`));
  const why = hostRefusal(u.hostname, []);
  if (why) return Promise.reject(new Refused(why));
  const url = u;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (f: () => void) => { if (!settled) { settled = true; clearTimeout(timer); f(); } };
    const headers: Record<string, string> = { 'User-Agent': USER_AGENT, Accept: '*/*', 'Accept-Encoding': 'identity' };
    if (o.body != null) { headers['Content-Type'] = o.contentType ?? 'text/plain'; headers['Content-Length'] = String(Buffer.byteLength(o.body)); }
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method: o.method, headers, lookup: (o.lookup ?? guardedLookup) as never, timeout: o.timeoutMs });
    const timer = setTimeout(() => req.destroy(new Error(`超时（${Math.round(o.timeoutMs / 1000)} 秒）`)), o.timeoutMs);
    req.on('timeout', () => req.destroy(new Error('连接超时')));
    req.on('error', (e) => done(() => reject(e)));
    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      const location = typeof res.headers.location === 'string' ? res.headers.location : null;
      const chunks: Buffer[] = [];
      let size = 0;
      const finish = () => done(() => resolve({ status, location, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('data', (c: Buffer) => {
        if (settled) return;
        const room = o.maxBytes - size;
        if (c.length >= room) { chunks.push(c.subarray(0, room)); finish(); req.destroy(); return; }
        chunks.push(c);
        size += c.length;
      });
      res.on('end', finish);
      res.on('error', (e) => done(() => reject(e)));
    });
    req.end(o.body ?? undefined);
  });
}

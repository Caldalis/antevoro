import { lookup, promises as dnsPromises, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { Readable } from 'node:stream';

// 联网的那一跳（D76）：只 GET，不带 cookie 和任何凭据。连接那一刻核对解析出的 IP，本机、私网、链路本地、组播一律不连，
// DNS 指向私网也躲不过；重定向逐跳再核；回包按解压后的字节数限长。

export class Refused extends Error {}

const v4Int = (ip: string): number | null => {
  const p = ip.split('.');
  if (p.length !== 4 || p.some((x) => !/^\d{1,3}$/.test(x) || Number(x) > 255)) return null;
  return p.reduce((n, x) => (n << 8) + Number(x), 0) >>> 0;
};

const V4_BLOCKS: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const V4_RANGES = V4_BLOCKS.map(([a, p]) => [v4Int(a)!, (0xffffffff << (32 - p)) >>> 0] as const);
const v4Private = (n: number): boolean => V4_RANGES.some(([net, mask]) => ((n & mask) >>> 0) === net);

// IPv6 展开成 8 组；末尾嵌着的 IPv4 先换成两组
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/%.*$/, '');
  const m = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (m) {
    const n = v4Int(m[1]!);
    if (n === null) return null;
    s = `${s.slice(0, m.index)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (h: string) => (h ? h.split(':').map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN)) : []);
  const head = parse(halves[0]!), tail = halves.length === 2 ? parse(halves[1]!) : [];
  if ([...head, ...tail].some((x) => Number.isNaN(x))) return null;
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  return [...head, ...new Array<number>(halves.length === 2 ? fill : 0).fill(0), ...tail];
}

export function isPrivateAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return v4Private(v4Int(ip)!);
  if (fam !== 6) return true;
  const g = v6Groups(ip);
  if (!g) return true;
  const v4 = (hi: number, lo: number) => ((hi << 16) | lo) >>> 0;
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 8) || (zeros(0, 7) && g[7] === 1)) return true;                      // :: 与 ::1
  if (zeros(0, 5) && g[5] === 0xffff) return v4Private(v4(g[6]!, g[7]!));          // ::ffff:a.b.c.d
  if (zeros(0, 6)) return v4Private(v4(g[6]!, g[7]!));                             // ::a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return v4Private(v4(g[6]!, g[7]!));   // NAT64
  if (g[0] === 0x2002) return v4Private(v4(g[1]!, g[2]!));                         // 6to4
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0db8)) return true;             // Teredo、文档
  return (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xff00) === 0xff00;
}

// 黑名单按域名后缀：example.com 也挡 a.example.com；写 *.example.com 一样
export function blockedBy(host: string, blocked: readonly string[]): string | null {
  const h = host.toLowerCase().replace(/\.$/, '');
  for (const raw of blocked) {
    const d = raw.trim().toLowerCase().replace(/^\*\./, '').replace(/^\.+|\.+$/g, '');
    if (d && (h === d || h.endsWith(`.${d}`))) return raw;
  }
  return null;
}

export function hostRefusal(hostname: string, blocked: readonly string[]): string | null {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return '网址没有主机名';
  if (h === 'localhost' || h.endsWith('.localhost')) return '不连本机';
  if (isIP(h) && isPrivateAddress(h)) return `不连私网或本机地址 ${h}`;
  const b = blockedBy(h, blocked);
  return b ? `${h} 在联网黑名单里（${b}）` : null;
}

export function checkUrl(raw: string, blocked: readonly string[]): URL {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new Refused(`不是网址：${raw.slice(0, 200)}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Refused(`只抓 http、https，不抓 ${u.protocol}`);
  if (u.username || u.password) throw new Refused('网址里带了用户名或密码：联网不带任何凭据');
  const why = hostRefusal(u.hostname, blocked);
  if (why) throw new Refused(why);
  u.hash = '';
  return u;
}

// 代理软件的 fake-ip 模式（2026-11-23 本机实测：每个域名都解析成 198.18.x.x，localtest.me 也是，它真实指向 127.0.0.1）：
// 本机看不到真实地址，连上去由代理按真实地址转发，指向本机的域名照样打到本机。所以遇到假地址另问公共 DNS，真实地址是私网就不连，问不到也不连
const FAKE_V4 = v4Int('198.18.0.0')!;
export function isFakeIp(ip: string): boolean {
  if (isIP(ip) === 4) return ((v4Int(ip)! & 0xfffe0000) >>> 0) === FAKE_V4;
  const g = isIP(ip) === 6 ? v6Groups(ip) : null;
  return !!g && g[0] === 0xfdfe && g[1] === 0xdcba && g[2] === 0x9876;
}

export const PUBLIC_DNS = ['223.5.5.5', '119.29.29.29', '1.1.1.1'];
export async function realAddresses(hostname: string, servers: readonly string[] = PUBLIC_DNS): Promise<string[]> {
  const r = new dnsPromises.Resolver({ timeout: 2500, tries: 1 });
  r.setServers([...servers]);
  const [a, aaaa] = await Promise.allSettled([r.resolve4(hostname), r.resolve6(hostname)]);
  return [...(a.status === 'fulfilled' ? a.value : []), ...(aaaa.status === 'fulfilled' ? aaaa.value : [])];
}

type LookupCb = (err: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void;
export function guardedLookup(hostname: string, options: { all?: boolean; family?: number | string }, cb: LookupCb): void {
  const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : typeof options.family === 'number' ? options.family : 0;
  lookup(hostname, { all: true, family }, (err, list) => {
    if (err) return cb(err);
    if (!list.length) return cb(new Error(`${hostname} 没有解析到地址`));
    const deliver = () => (options.all ? cb(null, list) : cb(null, list[0]!.address, list[0]!.family));
    const bad = list.find((a) => !isFakeIp(a.address) && isPrivateAddress(a.address));
    if (bad) return cb(new Refused(`${hostname} 解析到私网或本机地址 ${bad.address}：不连`));
    if (!list.some((a) => isFakeIp(a.address))) return deliver();
    realAddresses(hostname).then((real) => {
      const badReal = real.find((ip) => isPrivateAddress(ip));
      if (badReal) cb(new Refused(`${hostname} 实际指向私网或本机地址 ${badReal}：不连`));
      else if (!real.length) cb(new Refused(`本机 DNS 给的是代理的假地址，${hostname} 的真实地址核对不了：不连`));
      else deliver();
    }, () => cb(new Refused(`本机 DNS 给的是代理的假地址，${hostname} 的真实地址核对不了：不连`)));
  });
}

export const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 antevoro';
const HEADERS = {
  'User-Agent': USER_AGENT,
  Accept: 'text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.5',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Accept-Encoding': 'gzip, deflate, br',
};

export interface Fetched { url: string; status: number; contentType: string; body: Buffer; truncated: boolean; redirects: string[] }
export type Lookup = (hostname: string, options: { all?: boolean; family?: number | string }, cb: LookupCb) => void;
export interface GetOptions { maxBytes: number; timeoutMs: number; blocked: readonly string[]; maxRedirects?: number; lookup?: Lookup }   // lookup 只给测试换

export async function safeGet(raw: string, o: GetOptions): Promise<Fetched> {
  const deadline = Date.now() + o.timeoutMs;
  const maxRedirects = o.maxRedirects ?? 5;
  let url = checkUrl(raw, o.blocked);
  const redirects: string[] = [];
  for (let hop = 0; ; hop++) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`超时（${Math.round(o.timeoutMs / 1000)} 秒）`);
    const r = await getOnce(url, left, o.maxBytes, o.lookup ?? guardedLookup);
    if (r.location && r.status >= 300 && r.status < 400) {
      if (hop >= maxRedirects) throw new Refused(`重定向超过 ${maxRedirects} 次`);
      url = checkUrl(new URL(r.location, url).toString(), o.blocked);
      redirects.push(url.toString());
      continue;
    }
    return { url: url.toString(), status: r.status, contentType: r.contentType, body: r.body, truncated: r.truncated, redirects };
  }
}

function getOnce(u: URL, timeoutMs: number, maxBytes: number, lookupFn: Lookup): Promise<{ status: number; contentType: string; location: string | null; body: Buffer; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (f: () => void) => { if (!settled) { settled = true; clearTimeout(timer); f(); } };
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, { method: 'GET', headers: HEADERS, lookup: lookupFn as never, timeout: timeoutMs });
    const timer = setTimeout(() => req.destroy(new Error(`超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs);
    req.on('timeout', () => req.destroy(new Error('连接超时')));
    req.on('error', (e) => done(() => reject(e)));
    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      const location = typeof res.headers.location === 'string' ? res.headers.location : null;
      const contentType = String(res.headers['content-type'] ?? '');
      if (status >= 300 && status < 400 && location) { res.resume(); done(() => resolve({ status, contentType, location, body: Buffer.alloc(0), truncated: false })); return; }
      const enc = String(res.headers['content-encoding'] ?? '').toLowerCase().trim();
      let stream: Readable = res;
      if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(createGunzip());
      else if (enc === 'deflate') stream = res.pipe(createInflate());
      else if (enc === 'br') stream = res.pipe(createBrotliDecompress());
      // .pipe() 不转发上游 error，必须显式监听原始 res 避免远端断连触发 uncaughtException
      res.on('error', (e) => done(() => reject(e)));
      const chunks: Buffer[] = [];
      let size = 0;
      stream.on('data', (c: Buffer) => {
        if (settled) return;
        const room = maxBytes - size;
        if (c.length >= room) {
          chunks.push(c.subarray(0, room));
          done(() => resolve({ status, contentType, location: null, body: Buffer.concat(chunks), truncated: true }));
          if (stream !== res) { res.unpipe(); stream.destroy(); }
          res.destroy();
          req.destroy();
          return;
        }
        chunks.push(c);
        size += c.length;
      });
      stream.on('end', () => done(() => resolve({ status, contentType, location: null, body: Buffer.concat(chunks), truncated: false })));
      if (stream !== res) stream.on('error', (e) => done(() => reject(e)));
    });
    req.end();
  });
}

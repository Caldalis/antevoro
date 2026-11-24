import type { HttpRecipe, LandResult } from './types.ts';
import { blockedBy, hostRefusal } from '../web/net.ts';
import { safeSend } from '../web/send.ts';

// http 配方（architecture-v3 §7.3）：R3，无撤销。主机要在 [landing] allowed_hosts 里（写 * 即公网上的任何主机）、不在 denied_hosts 里，否则在 publish 时就拒。
// 本机、内网、链路本地的地址哪份名单都放不开：publish 时按字面核，连接那一刻按解析出的地址核（D78）。
// 落地只做一次请求，不跟重定向，后置条件是状态码。

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const TIMEOUT_MS = 30_000;
const MAX_BYTES = 1_000_000;

export function validateHttp(allowedHosts: string[], method: string | null | undefined, url: string | null | undefined, deniedHosts: string[] = []): { ok: true; method: string; url: string } | { ok: false; why: string } {
  const m = String(method ?? '').toUpperCase();
  if (!METHODS.includes(m)) return { ok: false, why: `method 只能是 ${METHODS.join('/')}` };
  let u: URL;
  try { u = new URL(String(url ?? '')); } catch { return { ok: false, why: 'url 不合法' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, why: '只允许 http(s)' };
  const local = hostRefusal(u.hostname, []);
  if (local) return { ok: false, why: `${local}：http 落地不碰本机和内网，任何名单都放不开` };
  const denied = blockedBy(u.hostname, deniedHosts);
  if (denied) return { ok: false, why: `${u.hostname} 在不许请求的名单里（[landing] denied_hosts：${denied}），这份名单优先于允许名单` };
  if (!hostAllowed(allowedHosts, u.hostname)) return { ok: false, why: `${u.hostname} 不在允许的主机名单里（config.toml 的 [landing] allowed_hosts${allowedHosts.length ? `：${allowedHosts.join('、')}` : ' 为空'}）；要用户先加` };
  return { ok: true, method: m, url: u.toString() };
}

export function hostAllowed(allowed: string[], host: string): boolean {
  const h = host.toLowerCase();
  return allowed.some((a) => { const x = a.trim().toLowerCase().replace(/^\*\./, '.'); return x === '*' || (x.startsWith('.') ? h === x.slice(1) || h.endsWith(x) : h === x); });
}

export async function landHttp(r: HttpRecipe, doFetch?: typeof fetch): Promise<LandResult> {
  const t0 = Date.now();
  const contentType = r.body ? (looksJson(r.body) ? 'application/json' : 'text/plain') : null;
  let status: number;
  let text: string;
  let moved = '';
  try {
    if (doFetch) {
      const res = await doFetch(r.url, { method: r.method, body: r.body ?? undefined, headers: contentType ? { 'content-type': contentType } : undefined, signal: AbortSignal.timeout(TIMEOUT_MS) });
      status = res.status;
      text = (await res.text().catch(() => '')).slice(0, 2000);
    } else {
      const res = await safeSend(r.url, { method: r.method, body: r.body, contentType, timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES });
      status = res.status;
      text = res.body.slice(0, 2000);
      if (res.location) moved = `，重定向到 ${res.location}（不跟随）`;
    }
  } catch (e) {
    return { ok: false, why: `请求失败：${e instanceof Error ? e.message : String(e)}` };
  }
  const want = r.expectStatus;
  const pass = want ? status === want : status >= 200 && status < 300;
  if (!pass) return { ok: false, why: `后置条件不过：状态码 ${status}${want ? `，期望 ${want}` : ''}${moved}${text ? `\n${text}` : ''}` };
  return { ok: true, detail: `${r.method} ${r.url} → ${status}，${Date.now() - t0} ms${text ? `\n${text}` : ''}`, undo: null, postcondition: `状态码 ${status}` };
}

const looksJson = (s: string): boolean => { try { JSON.parse(s); return true; } catch { return false; } };

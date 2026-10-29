import type { HttpRecipe, LandResult } from './types.ts';

// http 配方（architecture-v3 §7.3）：R3，无撤销。host 必须在 config 的 [landing] allowed_hosts 里，否则在 publish 时就拒。
// 落地只做一次请求，后置条件是状态码。

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const TIMEOUT_MS = 30_000;

export function validateHttp(allowedHosts: string[], method: string | null | undefined, url: string | null | undefined): { ok: true; method: string; url: string } | { ok: false; why: string } {
  const m = String(method ?? '').toUpperCase();
  if (!METHODS.includes(m)) return { ok: false, why: `method 只能是 ${METHODS.join('/')}` };
  let u: URL;
  try { u = new URL(String(url ?? '')); } catch { return { ok: false, why: 'url 不合法' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, why: '只允许 http(s)' };
  if (!hostAllowed(allowedHosts, u.hostname)) return { ok: false, why: `${u.hostname} 不在允许的主机名单里（config.toml 的 [landing] allowed_hosts${allowedHosts.length ? `：${allowedHosts.join('、')}` : ' 为空'}）；要用户先加` };
  return { ok: true, method: m, url: u.toString() };
}

export function hostAllowed(allowed: string[], host: string): boolean {
  const h = host.toLowerCase();
  return allowed.some((a) => { const x = a.toLowerCase().replace(/^\*\./, '.'); return x.startsWith('.') ? h === x.slice(1) || h.endsWith(x) : h === x; });
}

export async function landHttp(r: HttpRecipe, doFetch: typeof fetch = fetch): Promise<LandResult> {
  const t0 = Date.now();
  let res: Response;
  try {
    res = await doFetch(r.url, { method: r.method, body: r.body ?? undefined, headers: r.body ? { 'content-type': looksJson(r.body) ? 'application/json' : 'text/plain' } : undefined, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    return { ok: false, why: `请求失败：${e instanceof Error ? e.message : String(e)}` };
  }
  const text = (await res.text().catch(() => '')).slice(0, 2000);
  const want = r.expectStatus;
  const pass = want ? res.status === want : res.status >= 200 && res.status < 300;
  if (!pass) return { ok: false, why: `后置条件不过：状态码 ${res.status}${want ? `，期望 ${want}` : ''}${text ? `\n${text}` : ''}` };
  return { ok: true, detail: `${r.method} ${r.url} → ${res.status}，${Date.now() - t0} ms${text ? `\n${text}` : ''}`, undo: null, postcondition: `状态码 ${res.status}` };
}

const looksJson = (s: string): boolean => { try { JSON.parse(s); return true; } catch { return false; } };

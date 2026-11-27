import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

// Gmail 插件的 HTTP 层：refresh token 换 access token，读消息与正文，存草稿、发信。
// scope：读信 gmail.readonly，存草稿 gmail.compose，发信 gmail.send。

export interface GmailOptions { token_file: string; api_base: string; token_url: string; poll_every_min: number; query: string; max_emit: number }
export const DEFAULTS: GmailOptions = {
  token_file: '~/.antevoro/gmail-token.json',
  api_base: 'https://gmail.googleapis.com',
  token_url: 'https://oauth2.googleapis.com/token',
  poll_every_min: 5,
  query: 'is:unread',
  max_emit: 5,
};

export const expand = (p: string): string => p.replace(/^~(?=$|\/)/, homedir());

export function options(raw: Record<string, unknown>): GmailOptions {
  const s = (k: keyof GmailOptions): string => (typeof raw[k] === 'string' && (raw[k] as string).trim() ? (raw[k] as string).trim() : DEFAULTS[k] as string);
  const n = (k: keyof GmailOptions, min: number, max: number): number => (typeof raw[k] === 'number' && Number.isFinite(raw[k] as number) ? Math.min(max, Math.max(min, Math.round(raw[k] as number))) : DEFAULTS[k] as number);
  return { token_file: s('token_file'), api_base: s('api_base').replace(/\/+$/, ''), token_url: s('token_url'), poll_every_min: n('poll_every_min', 1, 60), query: s('query'), max_emit: n('max_emit', 1, 20) };
}

export interface Tokens { client_id: string; client_secret: string; refresh_token: string }
export type TokenState = { ok: true; accessToken: string; expiresAt: number } | { ok: false; kind: 'missing' | 'bad' | 'network'; why: string };

export class Gmail {
  private cfg: GmailOptions;
  private cache: { accessToken: string; expiresAt: number } | null = null;
  constructor(cfg: GmailOptions) { this.cfg = cfg; }

  private readTokens(): { ok: true; tokens: Tokens } | { ok: false; kind: 'missing' | 'bad'; why: string } {
    const path = expand(this.cfg.token_file);
    let raw: Record<string, unknown>;
    try { raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>; }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === 'ENOENT'
        ? { ok: false, kind: 'missing', why: `还没有 token 文件：${path}` }
        : { ok: false, kind: 'bad', why: `token 文件读不了（${path}）：${e instanceof Error ? e.message : e}` };
    }
    const t = { client_id: String(raw.client_id ?? ''), client_secret: String(raw.client_secret ?? ''), refresh_token: String(raw.refresh_token ?? '') };
    if (!t.client_id || !t.client_secret || !t.refresh_token) return { ok: false, kind: 'bad', why: 'token 文件里要有 client_id、client_secret、refresh_token（Google OAuth 的 authorized_user JSON）' };
    return { ok: true, tokens: t };
  }

  // access token 缓存到过期前一分钟；force 用于被 401 打回之后
  async token(force = false): Promise<TokenState> {
    if (!force && this.cache && this.cache.expiresAt - 60_000 > Date.now()) return { ok: true, ...this.cache };
    const t = this.readTokens();
    if (!t.ok) return { ok: false, kind: t.kind, why: t.why };
    try {
      const res = await fetch(this.cfg.token_url, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: t.tokens.client_id, client_secret: t.tokens.client_secret, refresh_token: t.tokens.refresh_token }).toString(),
        signal: AbortSignal.timeout(20_000),
      });
      const body = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
      if (!res.ok || !body.access_token) return { ok: false, kind: 'bad', why: `换 access token 失败：${body.error ?? res.status}${body.error_description ? `（${body.error_description}）` : ''}` };
      this.cache = { accessToken: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
      return { ok: true, ...this.cache };
    } catch (e) {
      return { ok: false, kind: 'network', why: `连不上 Google 的授权服务：${e instanceof Error ? e.message : e}` };
    }
  }

  async get<T>(path: string, params: Record<string, string | number | string[] | undefined> = {}): Promise<{ ok: true; data: T } | { ok: false; status: number | null; why: string }> {
    return this.call<T>('GET', path, params);
  }

  async post<T>(path: string, body: unknown): Promise<{ ok: true; data: T } | { ok: false; status: number | null; why: string }> {
    return this.call<T>('POST', path, {}, body);
  }

  private async call<T>(method: 'GET' | 'POST', path: string, params: Record<string, string | number | string[] | undefined>, body?: unknown): Promise<{ ok: true; data: T } | { ok: false; status: number | null; why: string }> {
    const tok = await this.token();
    if (!tok.ok) return { ok: false, status: null, why: tok.why };
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === '') continue;
      if (Array.isArray(v)) for (const x of v) q.append(k, x);
      else q.set(k, String(v));
    }
    const url = `${this.cfg.api_base}/gmail/v1/users/me${path}${q.size ? `?${q}` : ''}`;
    const call = async (token: string): Promise<Response> => fetch(url, {
      method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000),
    });
    try {
      let res = await call(tok.accessToken);
      if (res.status === 401) {
        const again = await this.token(true);
        if (!again.ok) return { ok: false, status: 401, why: again.why };
        res = await call(again.accessToken);
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return { ok: false, status: res.status, why: `Gmail 返回 ${res.status}${text ? `：${text.slice(0, 200)}` : ''}` };
      }
      return { ok: true, data: await res.json() as T };
    } catch (e) {
      return { ok: false, status: null, why: `请求 Gmail 失败：${e instanceof Error ? e.message : e}` };
    }
  }
}

export interface GmailPart { mimeType?: string; body?: { data?: string }; parts?: GmailPart[] }
export interface GmailMessage { id: string; threadId?: string; labelIds?: string[]; snippet?: string; payload?: { headers?: Array<{ name: string; value: string }>; parts?: GmailPart[]; mimeType?: string; body?: { data?: string } } }

export const header = (m: GmailMessage, name: string): string => m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';

export interface MailSummary { id: string; thread_id: string; from: string; subject: string; date: string | null; snippet: string }

export function summary(m: GmailMessage): MailSummary {
  return { id: m.id, thread_id: m.threadId ?? m.id, from: header(m, 'From') || '（未知发件人）', subject: header(m, 'Subject') || '（无主题）', date: header(m, 'Date') || null, snippet: (m.snippet ?? '').replace(/\s+/g, ' ').slice(0, 160) };
}

const decode = (d?: string): string => { if (!d) return ''; try { return Buffer.from(d, 'base64url').toString('utf8'); } catch { return ''; } };

// 正文：优先纯文本，没有就从 HTML 剥标签；再没有就用摘要。上限 12000 字
export function bodyText(m: GmailMessage): string {
  const plain: string[] = []; const html: string[] = [];
  const walk = (p: GmailPart | undefined): void => {
    if (!p) return;
    if (p.mimeType === 'text/plain') plain.push(decode(p.body?.data));
    else if (p.mimeType === 'text/html') html.push(decode(p.body?.data));
    for (const x of p.parts ?? []) walk(x);
  };
  walk(m.payload);
  let text = plain.join('\n').trim();
  if (!text && html.length) {
    text = html.join('\n')
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  }
  if (!text) text = (m.snippet ?? '').trim();
  return text.slice(0, 12_000);
}

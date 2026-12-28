import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isTable, parseToml, type TomlTable, type TomlValue } from '../../shared/toml.ts';
import { loadSecrets } from '../secrets.ts';
import { localTime } from '../../shared/time.ts';

// 搜索走模型提供方托管的 web_search（D76）：Responses 接口带 {type:"web_search"}，
// 网关替模型搜、抓页面，回包里有 web_search_call、web_fetch_call 与带 url_citation 的文字）。网关没有不经模型的搜索接口，
// 所以让一个便宜的模型当"取数层"：只列看到的结果与原文摘录，不下结论；结论留给心智自己下，要原文它再 web_fetch。

export interface Provider { name: string; baseUrl: string; apiKey: string; headers?: Record<string, string>; query?: string }

const strings = (v: TomlValue | undefined): Array<[string, string]> => (isTable(v) ? Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string') : []);

export function resolveProvider(home: string, name: string): Provider | { error: string } {
  const path = join(home, 'codex', 'config.toml');
  if (!existsSync(path)) return { error: `找不到 ${path}` };
  let cfg: TomlTable;
  try { cfg = parseToml(readFileSync(path, 'utf8')); } catch (e) { return { error: `读不了 ${path}：${e instanceof Error ? e.message : e}` }; }
  const p = isTable(cfg.model_providers) ? cfg.model_providers[name] : undefined;
  if (!isTable(p)) return { error: `codex 配置里没有提供方 ${name}` };
  const baseUrl = typeof p.base_url === 'string' ? p.base_url.replace(/\/+$/, '') : '';
  const envKey = typeof p.env_key === 'string' ? p.env_key : '';
  if (!baseUrl || !envKey) return { error: `提供方 ${name} 缺 base_url 或 env_key` };
  if (p.wire_api !== undefined && p.wire_api !== 'responses') return { error: `提供方 ${name} 不走 Responses 接口，用不了托管搜索` };
  const secrets = loadSecrets(home).env;
  const env = (k: string): string => secrets[k] ?? process.env[k] ?? '';
  const apiKey = env(envKey);
  if (!apiKey) return { error: `没有 ${envKey}（antevoro secrets set ${envKey}）` };
  // 网关要的固定头、来自环境变量的头（没设就不带）、查询参数，和 codex 自己发的一样
  const headers = Object.fromEntries([...strings(p.http_headers), ...strings(p.env_http_headers).map(([h, k]): [string, string] => [h, env(k)])].filter(([, v]) => v));
  const query = new URLSearchParams(strings(p.query_params)).toString();
  return { name, baseUrl, apiKey, ...(Object.keys(headers).length ? { headers } : {}), ...(query ? { query } : {}) };
}

export interface Hosted { text: string; sources: Array<{ title: string; url: string }>; searched: string[]; fetched: Array<{ url: string; ok: boolean }>; tokens: number }

async function respond(p: Provider, body: Record<string, unknown>, timeoutMs: number): Promise<Hosted> {
  const headers = new Headers(p.headers);
  headers.set('Authorization', `Bearer ${p.apiKey}`); headers.set('Content-Type', 'application/json');
  const r = await fetch(`${p.baseUrl}/responses${p.query ? `?${p.query}` : ''}`, {
    method: 'POST', headers,
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await r.text();
  let j: { output?: Array<Record<string, any>>; usage?: { total_tokens?: number }; error?: { message?: string } };
  try { j = JSON.parse(raw); } catch { throw new Error(`提供方回的不是 JSON（HTTP ${r.status}）：${raw.slice(0, 200)}`); }
  if (!r.ok || j.error) throw new Error(`提供方报错（HTTP ${r.status}）：${String(j.error?.message ?? raw).replace(/\s+/g, ' ').slice(0, 300)}`);
  const out: Hosted = { text: '', sources: [], searched: [], fetched: [], tokens: j.usage?.total_tokens ?? 0 };
  const seen = new Set<string>();
  for (const o of j.output ?? []) {
    if (o.type === 'web_search_call') {
      const a = o.action ?? {};
      for (const q of [a.query, ...(Array.isArray(a.queries) ? a.queries : [])]) if (typeof q === 'string' && q && !out.searched.includes(q)) out.searched.push(q);
    } else if (o.type === 'web_fetch_call' && typeof o.action?.url === 'string') {
      out.fetched.push({ url: o.action.url, ok: o.status === 'completed' });
    } else if (o.type === 'message') {
      const parts = (o.content ?? []) as Array<{ text?: string; annotations?: Array<{ type?: string; url?: string; title?: string }> }>;
      const text = parts.map((c) => c.text ?? '').join('').trim();
      if (text) out.text = text;   // 最后一条才是结果，前面的多是"我来搜一下"
      for (const a of parts.flatMap((c) => c.annotations ?? [])) {
        if (a.type === 'url_citation' && a.url && !seen.has(a.url)) { seen.add(a.url); out.sources.push({ title: (a.title ?? '').trim().slice(0, 120), url: a.url }); }
      }
    }
  }
  return out;
}

export async function hostedSearch(p: Provider, model: string, query: string, want: string | null, o: { now: Date; blocked: readonly string[]; timeoutMs: number }): Promise<Hosted> {
  const instructions = [
    '你是搜索取数层，不是助手。用 web_search 搜（需要就换说法多搜几次，必要时抓取官方页面核对），然后只输出你看到的，不下结论、不给建议：',
    '1. 逐条列出最相关的结果（最多 8 条）：标题、链接、页面上写的日期（有就写）、与问题相关的原文摘录（照抄，不改写，每条不超过 300 字）。官方来源（项目官网、文档、发布页、仓库）排在前面。',
    '2. 最后一行写：搜到的内容是否直接回答了问题（是、部分、否），以及来源之间相互矛盾的地方。',
    `今天是 ${localTime(o.now).slice(0, 10)}。`,
    o.blocked.length ? `不要使用这些站点的内容：${o.blocked.join('、')}。` : '',
  ].filter(Boolean).join('\n');
  return respond(p, { model, input: want ? `${query}\n\n想知道：${want}` : query, instructions, tools: [{ type: 'web_search' }] }, o.timeoutMs);
}

// 本机抓不到正文时（页面靠脚本渲染、对方挡了直连）请提供方去抓：经过一个模型转述，可能不全
export async function hostedFetch(p: Provider, model: string, url: string, maxChars: number, timeoutMs: number): Promise<Hosted> {
  const instructions = `你是抓取器。用 web_fetch 抓取用户给的网址，原样输出页面正文：不总结、不改写、不加评论，保留标题层级与列表。超过 ${maxChars} 字就输出前 ${maxChars} 字，最后一行写"（已截断）"。抓不到就只写一行：抓取失败：原因。`;
  return respond(p, { model, input: url, instructions, tools: [{ type: 'web_fetch' }] }, timeoutMs);
}

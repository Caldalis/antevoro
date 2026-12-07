import { localTime } from '../shared/time.ts';
import { readLanguage, type Lang } from '../shared/locale.ts';
import { ANTEVORO_HOME } from '../shared/config.ts';
import type { Store, WebCallRow } from '../store/repo.ts';
import { openStore } from './shared.ts';

export interface ActorNames { chief: string; hand: string }
const CLI_NAMES_ZH: ActorNames = { chief: '心智', hand: '手' };
const CLI_NAMES_EN: ActorNames = { chief: 'chief', hand: 'hand' };
const actor = (r: WebCallRow, n: ActorNames) => `${r.byKind === 'chief' ? n.chief : n.hand} ${r.byRef ?? ''}`;
const STATUS_ZH: Record<WebCallRow['status'], string> = { ok: '', error: '失败', rejected: '被拒' };
const STATUS_EN: Record<WebCallRow['status'], string> = { ok: '', error: 'error', rejected: 'blocked' };

export function renderWebLine(r: WebCallRow, names?: ActorNames, lang: Lang = 'en'): string {
  const n = names ?? (lang === 'zh' ? CLI_NAMES_ZH : CLI_NAMES_EN);
  const d = r.detail as { sources?: unknown[]; why?: string; title?: string | null; via?: string };
  if (lang === 'zh') {
    const what = r.kind === 'search' ? `搜「${r.input.slice(0, 80)}」` : `读 ${r.input.slice(0, 100)}`;
    const tail = r.status !== 'ok' ? `${STATUS_ZH[r.status]}：${String(d.why ?? '').slice(0, 80)}`
      : r.kind === 'search' ? `${d.sources?.length ?? 0} 个来源`
      : `${d.title ? `「${String(d.title).slice(0, 40)}」` : ''}${r.cached ? '（缓存）' : ''}${d.via === 'provider' ? '（经提供方）' : ''}`;
    return `${r.id}  ${localTime(r.ts).slice(5, 16)}  ${actor(r, n).padEnd(18)} ${what}  ${tail}${r.ms ? `  ${Math.round(r.ms / 100) / 10}s` : ''}`;
  }
  const what = r.kind === 'search' ? `search "${r.input.slice(0, 80)}"` : `fetch ${r.input.slice(0, 100)}`;
  const tail = r.status !== 'ok' ? `${STATUS_EN[r.status]}: ${String(d.why ?? '').slice(0, 80)}`
    : r.kind === 'search' ? `${d.sources?.length ?? 0} sources`
    : `${d.title ? `"${String(d.title).slice(0, 40)}"` : ''}${r.cached ? ' (cached)' : ''}${d.via === 'provider' ? ' (via provider)' : ''}`;
  return `${r.id}  ${localTime(r.ts).slice(5, 16)}  ${actor(r, n).padEnd(18)} ${what}  ${tail}${r.ms ? `  ${Math.round(r.ms / 100) / 10}s` : ''}`;
}

export function renderWebCall(r: WebCallRow, names?: ActorNames, lang: Lang = 'en'): string {
  const d = r.detail as Record<string, unknown>;
  const L = [renderWebLine(r, names, lang), ''];
  if (r.kind === 'search') {
    if (Array.isArray(d.searched) && d.searched.length) L.push(lang === 'zh' ? `提供方实际搜的词：${(d.searched as string[]).join('；')}` : `Provider queries: ${(d.searched as string[]).join('; ')}`);
    if (Array.isArray(d.sources) && d.sources.length) L.push(lang === 'zh' ? '来源：' : 'Sources:', ...(d.sources as Array<{ title: string; url: string }>).map((s) => `- ${s.title} <${s.url}>`));
  } else if (d.finalUrl && d.finalUrl !== r.input) L.push(lang === 'zh' ? `最终地址：${String(d.finalUrl)}` : `Final URL: ${String(d.finalUrl)}`);
  if (r.content) L.push('', r.content);
  return L.join('\n');
}

export function webCmd(sub: string | undefined, rest: string[]): void {
  const lang = readLanguage(ANTEVORO_HOME);
  const store: Store = openStore();
  try {
    if (sub === 'show') {
      let r: WebCallRow | null = null;
      try { r = rest[0] ? store.getWebCall(rest[0]) : null; } catch { /* old db */ }
      if (!r) { console.log(lang === 'zh' ? '用法：antevoro web show <id>（id 见 antevoro web）' : 'Usage: antevoro web show <id> (list IDs with `antevoro web`)'); process.exitCode = 1; return; }
      console.log(renderWebCall(r, undefined, lang));
      return;
    }
    const n = sub && /^\d+$/.test(sub) ? Number(sub) : 30;
    let rows: WebCallRow[];
    try { rows = store.listWebCalls({ limit: n }); } catch { console.log(lang === 'zh' ? '库里还没有联网的账：daemon 是旧版本，重启后才有（antevoro service restart）' : 'No web call log table yet; restart Antevoro (`antevoro service restart`).'); return; }
    if (!rows.length) { console.log(lang === 'zh' ? '还没有联网记录' : 'No web lookups recorded yet.'); return; }
    for (const r of rows.reverse()) console.log(renderWebLine(r, undefined, lang));
  } finally { store.close(); }
}

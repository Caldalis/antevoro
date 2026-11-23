import { localTime } from '../shared/time.ts';
import type { Store, WebCallRow } from '../store/repo.ts';
import { openStore } from './shared.ts';

// antevoro web：心智与手查过什么、抓过哪些网址（D76）。查询词由心智生成，全部可查

export interface ActorNames { chief: string; hand: string }
const CLI_NAMES: ActorNames = { chief: '心智', hand: '手' };
const actor = (r: WebCallRow, n: ActorNames) => `${r.byKind === 'chief' ? n.chief : n.hand} ${r.byRef ?? ''}`;
const STATUS: Record<WebCallRow['status'], string> = { ok: '', error: '失败', rejected: '被拒' };

export function renderWebLine(r: WebCallRow, names: ActorNames = CLI_NAMES): string {
  const d = r.detail as { sources?: unknown[]; why?: string; title?: string | null; via?: string };
  const what = r.kind === 'search' ? `搜「${r.input.slice(0, 80)}」` : `读 ${r.input.slice(0, 100)}`;
  const tail = r.status !== 'ok' ? `${STATUS[r.status]}：${String(d.why ?? '').slice(0, 80)}`
    : r.kind === 'search' ? `${d.sources?.length ?? 0} 个来源`
    : `${d.title ? `「${String(d.title).slice(0, 40)}」` : ''}${r.cached ? '（缓存）' : ''}${d.via === 'provider' ? '（经提供方）' : ''}`;
  return `${r.id}  ${localTime(r.ts).slice(5, 16)}  ${actor(r, names).padEnd(18)} ${what}  ${tail}${r.ms ? `  ${Math.round(r.ms / 100) / 10}s` : ''}`;
}

export function renderWebCall(r: WebCallRow, names: ActorNames = CLI_NAMES): string {
  const d = r.detail as Record<string, unknown>;
  const L = [renderWebLine(r, names), ''];
  if (r.kind === 'search') {
    if (Array.isArray(d.searched) && d.searched.length) L.push(`提供方实际搜的词：${(d.searched as string[]).join('；')}`);
    if (Array.isArray(d.sources) && d.sources.length) L.push('来源：', ...(d.sources as Array<{ title: string; url: string }>).map((s) => `- ${s.title} <${s.url}>`));
  } else if (d.finalUrl && d.finalUrl !== r.input) L.push(`最终地址：${String(d.finalUrl)}`);
  if (r.content) L.push('', r.content);
  return L.join('\n');
}

export function webCmd(sub: string | undefined, rest: string[]): void {
  const store: Store = openStore();
  try {
    if (sub === 'show') {
      let r: WebCallRow | null = null;
      try { r = rest[0] ? store.getWebCall(rest[0]) : null; } catch { /* 旧库没有这张表 */ }
      if (!r) { console.log('用法：antevoro web show <id>（id 见 antevoro web）'); process.exitCode = 1; return; }
      console.log(renderWebCall(r));
      return;
    }
    const n = sub && /^\d+$/.test(sub) ? Number(sub) : 30;
    let rows: WebCallRow[];
    try { rows = store.listWebCalls({ limit: n }); } catch { console.log('库里还没有联网的账：daemon 是旧版本，重启后才有（antevoro service restart）'); return; }
    if (!rows.length) { console.log('还没有联网记录'); return; }
    for (const r of rows.reverse()) console.log(renderWebLine(r));
  } finally { store.close(); }
}

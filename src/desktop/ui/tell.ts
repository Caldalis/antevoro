import type { TellResult } from '../api.ts';
import type { Lang } from '../../shared/lang.ts';
import { getLang } from './appearance.ts';
import { clock } from './format.ts';

export type LiveHintKind = 'hands' | 'inbox' | 'wake';

export interface TellEntry {
  id: number;
  text: string;
  at: string;
  waiting: boolean;
  startedAt: number;
  liveHint?: LiveHintKind;
  result: TellResult | null;
}

export interface TellState {
  text: string;
  waiting: boolean;
  result: TellResult | null;
  history: TellEntry[];
}

const STORAGE_KEY = 'antevoro:tell-history:v1';
const MAX_ENTRIES = 16;

export function loadTellHistory(): TellEntry[] {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x) => x && typeof x.text === 'string').slice(-MAX_ENTRIES).map((x) => ({ ...x, waiting: false, liveHint: undefined }));
  } catch {
    return [];
  }
}

export function saveTellHistory(entries: TellEntry[]): void {
  try {
    const settled = entries.filter((e) => !e.waiting).slice(-MAX_ENTRIES);
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(settled));
  } catch { /* ignore */ }
}

export function openTell(prefill?: string): void {
  window.dispatchEvent(new CustomEvent('antevoro:tell', { detail: prefill }));
}

export function tellSummary(r: TellResult, lang: Lang = getLang()): string {
  if (lang === 'zh') {
    switch (r.state) {
      case 'done': return [r.did.length ? `它做了：${r.did.join('；')}` : '这次没有动手', r.said ? `它说：${r.said}` : '', r.items.length ? `有 ${r.items.length} 条放进了收件箱` : ''].filter(Boolean).map((s) => s.replace(/[。.！!？?\s]+$/, '')).join('。') + '。';
      case 'failed': return `这次没醒成：${r.error}。${r.retryAt ? `你这句话没有丢，${r.offline ? '模型一连上就补' : `${clock(r.retryAt, 'zh')} 左右再试`}` : '不会自动重试'}`;
      case 'deferred': return `推迟到 ${clock(r.until, 'zh')}：${r.why}。到时会带上你这句话`;
      case 'dropped': return `这次唤醒被节奏限制挡下了：${r.why}。话记下了，但没有叫醒它`;
      case 'halted': return `紧急停止中（${r.why}）：话记下了，解除停止之后它醒来会看到`;
      case 'queued': return 'antevoro 没在运行：话留在队列里，它一启动就会看到';
      case 'sent': return '已交给它，这一拍就会醒来（这个版本不会回话，结果看收件箱）';
      default: return `没等到结果：${r.why}`;
    }
  }
  switch (r.state) {
    case 'done': {
      const parts = [
        r.did.length ? `Actions: ${r.did.join('; ')}` : 'No actions taken',
        r.said ? `Note: ${r.said}` : '',
        r.items.length ? `${r.items.length} ${r.items.length === 1 ? 'item' : 'items'} added to Inbox` : '',
      ].filter(Boolean).map((s) => s.replace(/[。.!?;\s]+$/, ''));
      return `${parts.join('. ')}.`;
    }
    case 'failed': return `Wake failed: ${r.error}. ${r.retryAt ? `Your message is saved and will retry ${r.offline ? 'once the model reconnects' : `around ${clock(r.retryAt, 'en')}`}.` : 'Will not retry automatically.'}`;
    case 'deferred': return `Deferred until ${clock(r.until, 'en')}: ${r.why}. Your message will be included then.`;
    case 'dropped': return `Wake blocked by rate limit: ${r.why}. Your message was recorded without waking it.`;
    case 'halted': return `Emergency stop active (${r.why}): your message is saved and will be seen once resumed.`;
    case 'queued': return 'Antevoro is not running: your message is queued and will be seen on startup.';
    case 'sent': return 'Delivered—waking up shortly (this daemon version does not return a direct reply; check Inbox).';
    default: return `No result received: ${r.why}`;
  }
}

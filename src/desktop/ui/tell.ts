import type { TellResult } from '../api.ts';
import { clock } from './format.ts';

// 对它说一句之后的回音：等的时候、有结果的时候，侧栏、总览、对话框说的是同一句话

export interface TellState { text: string; waiting: boolean; result: TellResult | null }

export function tellSummary(r: TellResult): string {
  switch (r.state) {
    case 'done': return [r.did.length ? `它做了：${r.did.join('；')}` : '这次没有动手', r.said ? `它说：${r.said}` : '', r.items.length ? `有 ${r.items.length} 条放进了收件箱` : ''].filter(Boolean).map((s) => s.replace(/[。.！!？?\s]+$/, '')).join('。') + '。';
    case 'failed': return `这次没醒成：${r.error}。${r.retryAt ? `你这句话没有丢，${r.offline ? '模型一连上就补' : `${clock(r.retryAt)} 左右再试`}` : '不会自动重试'}`;
    case 'deferred': return `推迟到 ${clock(r.until)}：${r.why}。到时会带上你这句话`;
    case 'dropped': return `这次唤醒被节奏限制挡下了：${r.why}。话记下了，但没有叫醒它`;
    case 'halted': return `紧急停止中（${r.why}）：话记下了，解除停止之后它醒来会看到`;
    case 'queued': return 'antevoro 没在运行：话留在队列里，它一启动就会看到';
    case 'sent': return '已交给它，这一拍就会醒来（这个版本不会回话，结果看收件箱）';
    default: return `没等到结果：${r.why}`;
  }
}

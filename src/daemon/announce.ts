import type { Store } from '../store/repo.ts';
import type { InboxItem } from '../shared/types.ts';
import { localTime } from '../shared/time.ts';
import { MAX_WORKED, type WakeReason } from './pending.ts';

// 身体替说不了话的心智说的话：断线、预算用完、阶段门到期、有事补不上。都是一条状态条目，不调模型。

function status(store: Store, now: Date, title: string, detail: string, whyNow: string, nudge: InboxItem['nudge'] = 1): void {
  store.insertItem({
    id: `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId: null, reportId: null, handId: null, status: 'published',
    title, detail, source: 'daemon', badges: [], rLevel: null, capability: null, options: null, whyNow, nudge, landing: null, undo: null,
    createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null, undoneAt: null, adversary: null,
  });
}

export const OUTAGE_TITLE = '心智连不上模型';

// 模型连不上：每次断线一条，恢复后撤掉
export function announceOutage(store: Store, now: Date, errors: number, lastError: string | null, waiting: number): void {
  status(store, now, `${OUTAGE_TITLE}：${(lastError ?? '').slice(0, 60)}`,
    `连续 ${errors} 次唤醒出错。心跳、闹钟、整理这类唤醒按 10、20、40、80 分钟退避（封顶 2 小时）；你说话或反应仍会立刻尝试。${waiting ? `有 ${waiting} 件事在排队，连上之后补。` : ''}恢复后这条自动撤掉。`,
    '身体替说不了话的心智说一声');
}

export function clearOutage(store: Store): void {
  for (const i of store.listItems({ status: ['published'] })) if (i.type === 'status' && i.title.startsWith(OUTAGE_TITLE)) store.updateItem(i.id, { status: 'dropped' });
}

// 预算用完心智就不会再醒：每天一条，让用户知道为什么安静了。返回是否新发了一条
export function announceBudgetStop(store: Store, now: Date, why: string): boolean {
  const title = `今日心智休眠：${why}`;
  const today = now.toISOString().slice(0, 10);
  if (store.listItems().some((i) => i.type === 'status' && i.title === title && i.createdAt.startsWith(today))) return false;
  status(store, now, title, '守卫按 guard 表里的 dailyTokens / monthlyTokens 挡下了唤醒。要放宽：改 ~/.antevoro/config.toml 的 [guard]，或等心智经 request_guard_change 申请后你 Y。', '预算是硬约束，心智自己说不了话');
  return true;
}

export function announceCeilingLifted(store: Store, now: Date, level: string): void {
  status(store, now, `权威上限 ${level} 已到期解除`, `从现在起每个目标按自己的等级办事（antevoro goal 看）。要再压一段：antevoro guard ceiling ${level} 7d`, '阶段门是你设的，到期要让你知道');
}

// 有事补不上了（D74）：心智动过手之后还连着出错几次，身体不再自动重试，但不能悄悄丢
export function announceGiveUp(store: Store, now: Date, entries: WakeReason[], lastError: string): void {
  store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: null, text: `放弃补跑 ${entries.length} 条唤醒原因（心智动过手之后连着出错 ${MAX_WORKED} 次）：${entries.map((e) => e.reason.slice(0, 80)).join('；')}。最后的错误：${lastError.slice(0, 200)}`, meta: { gaveUp: true } });
  status(store, now, `有 ${entries.length} 件事心智试了几次都没处理成，不再自动重试`,
    `${entries.map((e) => `- ${e.reason.slice(0, 200)}（原定 ${localTime(e.since)}，试了 ${e.tries} 次）`).join('\n')}\n\n最后的错误：${lastError.slice(0, 300)}\n\n还要它做：把这件事再说一遍，antevoro tell "…"。当时发生了什么：antevoro wakes`,
    '身体替没醒成的心智说一声：这几件事不会再自己重试了', 2);
}

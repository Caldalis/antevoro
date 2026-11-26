import type { Store } from '../../store/repo.ts';

// 插件缺授权或出错：收件箱留一条说明（每个插件一条），好了就撤掉。心智不用替它提醒第二次

const badge = (name: string): string => `插件:${name}`;
const find = (store: Store, name: string) => store.listItems({ status: ['published'] }).find((i) => i.type === 'status' && i.badges.includes(badge(name)));

export interface NoticeInput { name: string; label: string; detail: string; hint: string | null }

// 返回 true 表示新留了一条（调用方据此刷新收件箱）
export function raiseNotice(store: Store, p: NoticeInput, now: Date): boolean {
  const title = `${p.label}没在正常跑：${p.detail.slice(0, 60)}`;
  const detail = `${p.detail}${p.hint ? `\n怎么办：${p.hint}` : ''}`;
  const existing = find(store, p.name);
  if (existing) {
    if (existing.title !== title || existing.detail !== detail) store.updateItem(existing.id, { title, detail });
    return false;
  }
  store.insertItem({
    id: `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId: null, reportId: null, handId: null, status: 'published',
    title, detail, source: `plugin:${p.name}`, badges: [badge(p.name)], rLevel: null, capability: null, options: null, whyNow: '这一路感知出了状况，身体替心智说一声', nudge: 1, landing: null, undo: null,
    createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null, undoneAt: null, adversary: null,
  });
  return true;
}

export function clearNotice(store: Store, name: string, now: Date): boolean {
  const existing = find(store, name);
  if (!existing) return false;
  store.updateItem(existing.id, { status: 'reacted', reaction: 'seen', reactedAt: now.toISOString() });
  return true;
}

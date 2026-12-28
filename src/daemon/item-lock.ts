import { AsyncLocalStorage } from 'node:async_hooks';
import type { Store } from '../store/repo.ts';

// 条目锁：一条同时只有一处在动它。用户的点头、自动落地、撤销拿着锁做；心智要撤、压、换档、取代时先看一眼，有人拿着就不动。
// 同一次处理里可以重入（confirm → 闲时接管 → 落地）；认的是还没放开的那次持有，从里面起的计时器在锁放开之后不算。

export const ITEM_BUSY = '这条正在处理中，请勿重复操作';

const held = new WeakMap<Store, Map<string, symbol>>();
const mine = new AsyncLocalStorage<ReadonlySet<symbol>>();

export function itemBusy(store: Store, itemId: string): boolean {
  const holder = held.get(store)?.get(itemId);
  return !!holder && !mine.getStore()?.has(holder);
}

export async function withItemLock<T>(store: Store, itemId: string, fn: () => Promise<T>): Promise<{ busy: true } | { busy: false; value: T }> {
  if (itemBusy(store, itemId)) return { busy: true };
  const locks = held.get(store) ?? new Map<string, symbol>();
  held.set(store, locks);
  if (locks.has(itemId)) return { busy: false, value: await fn() };
  const token = Symbol(itemId);
  locks.set(itemId, token);
  try {
    return { busy: false, value: await mine.run(new Set([...(mine.getStore() ?? []), token]), fn) };
  } finally {
    locks.delete(itemId);
  }
}

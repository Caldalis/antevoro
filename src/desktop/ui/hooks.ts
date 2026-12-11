import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { onLanguageSynced } from './appearance.ts';
import { call, onEvent } from './bridge.ts';
import type { BridgeEvent, MethodName, Methods } from '../api.ts';

// 取数、路由、离开前的提醒、快捷键：每个页面都要的几件事

type Kind = BridgeEvent['kind'];
const listeners = new Set<(e: BridgeEvent) => void>();
let wired = false;
function listen(fn: (e: BridgeEvent) => void): () => void {
  if (!wired) { wired = true; onEvent((e) => { for (const l of listeners) l(e); }); }
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export type ReloadResult<T> = { ok: true; data: T } | { ok: false; error: string };
export interface Query<T> { data: T | null; error: string | null; loading: boolean; reload: () => Promise<ReloadResult<T>> }

// 读一个方法的结果。on 里列的那几类推送来了、daemon 连上或断开了、窗口回到前台了，都重新读一次
export function useQuery<M extends MethodName>(method: M, params: Methods[M]['params'], on: Kind[] = []): Query<Methods[M]['result']> {
  const [state, setState] = useState<{ data: Methods[M]['result'] | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
  const key = JSON.stringify(params);
  const seq = useRef(0);
  const reload = useCallback((): Promise<ReloadResult<Methods[M]['result']>> => {
    const mine = ++seq.current;
    return call(method, JSON.parse(key) as Methods[M]['params']).then(
      (data) => {
        if (mine === seq.current) setState({ data, error: null, loading: false });
        return { ok: true as const, data };
      },
      (e: Error) => {
        if (mine === seq.current) setState((s) => ({ ...s, error: e.message, loading: false }));
        return { ok: false as const, error: e.message };
      },
    );
  }, [method, key]);
  const kinds = on.join(',');
  useEffect(() => {
    setState((s) => ({ ...s, loading: true }));
    reload();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = () => { if (timer) clearTimeout(timer); timer = setTimeout(reload, 200); };
    const off = listen((e) => { if (e.kind === 'daemon' || kinds.split(',').includes(e.kind)) soon(); });
    const offLang = onLanguageSynced(reload);
    window.addEventListener('focus', soon);
    return () => { off(); offLang(); window.removeEventListener('focus', soon); if (timer) clearTimeout(timer); seq.current++; };
  }, [reload, kinds]);
  return { ...state, reload };
}

// 路由放在地址的 # 后面：#inbox、#settings/guard、#activity/wakes/wake-1
const hashStore = {
  subscribe: (fn: () => void) => { window.addEventListener('hashchange', fn); return () => window.removeEventListener('hashchange', fn); },
  get: () => window.location.hash.replace(/^#\/?/, ''),
};

// 有没保存的改动时，换页之前先问一句。有草稿的地方登记一下；问的那个对话框在外框里（useLeaveAsk）
const unsaved = new Set<symbol>();
let ask: ((to: string) => void) | null = null;

export function useUnsaved(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    const id = Symbol('unsaved');
    unsaved.add(id);
    return () => { unsaved.delete(id); };
  }, [dirty]);
}

export function useRoute(): [string[], (to: string) => void] {
  const hash = useSyncExternalStore(hashStore.subscribe, hashStore.get);
  const go = useCallback((to: string) => {
    if (to === hashStore.get()) return;
    if (unsaved.size && ask) ask(to); else window.location.hash = to;
  }, []);
  return [hash ? hash.split('/').map(decodeURIComponent) : [], go];
}

export function useLeaveAsk(): { pending: string | null; leave: () => void; stay: () => void } {
  const [pending, setPending] = useState<string | null>(null);
  useEffect(() => { ask = setPending; return () => { ask = null; }; }, []);
  return {
    pending,
    leave: () => { if (pending !== null) window.location.hash = pending; setPending(null); },
    stay: () => setPending(null),
  };
}

// 全局快捷键。处理函数自己决定要不要管这次按键
export function useKeys(handler: (e: KeyboardEvent) => void): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const on = (e: KeyboardEvent) => ref.current(e);
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);
}

// 正在输入框里打字：不带 ⌘ 的快捷键这时候不该生效
export const typing = (e: KeyboardEvent): boolean => {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
};
export const dialogOpen = (): boolean => document.querySelector('[role="dialog"]') !== null;

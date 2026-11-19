import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { call, onEvent } from './bridge.ts';
import type { BridgeEvent, MethodName, Methods } from '../api.ts';

// 取数、路由、主题：三件每个页面都要的事

type Kind = BridgeEvent['kind'];
const listeners = new Set<(e: BridgeEvent) => void>();
let wired = false;
function listen(fn: (e: BridgeEvent) => void): () => void {
  if (!wired) { wired = true; onEvent((e) => { for (const l of listeners) l(e); }); }
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export interface Query<T> { data: T | null; error: string | null; loading: boolean; reload: () => void }

// 读一个方法的结果。on 里列的那几类推送来了、daemon 连上或断开了、窗口回到前台了，都重新读一次
export function useQuery<M extends MethodName>(method: M, params: Methods[M]['params'], on: Kind[] = []): Query<Methods[M]['result']> {
  const [state, setState] = useState<{ data: Methods[M]['result'] | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
  const key = JSON.stringify(params);
  const seq = useRef(0);
  const reload = useCallback(() => {
    const mine = ++seq.current;
    call(method, JSON.parse(key) as Methods[M]['params']).then(
      (data) => { if (mine === seq.current) setState({ data, error: null, loading: false }); },
      (e: Error) => { if (mine === seq.current) setState((s) => ({ ...s, error: e.message, loading: false })); },
    );
  }, [method, key]);
  const kinds = on.join(',');
  useEffect(() => {
    setState((s) => ({ ...s, loading: true }));
    reload();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = () => { if (timer) clearTimeout(timer); timer = setTimeout(reload, 200); };
    const off = listen((e) => { if (e.kind === 'daemon' || kinds.split(',').includes(e.kind)) soon(); });
    window.addEventListener('focus', soon);
    return () => { off(); window.removeEventListener('focus', soon); if (timer) clearTimeout(timer); seq.current++; };
  }, [reload, kinds]);
  return { ...state, reload };
}

export function useEvents(fn: (e: BridgeEvent) => void): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => listen((e) => ref.current(e)), []);
}

// 路由放在地址的 # 后面：#inbox、#settings/guard、#activity/wakes/wake-1
const hashStore = {
  subscribe: (fn: () => void) => { window.addEventListener('hashchange', fn); return () => window.removeEventListener('hashchange', fn); },
  get: () => window.location.hash.replace(/^#\/?/, ''),
};
export function useRoute(): [string[], (to: string) => void] {
  const hash = useSyncExternalStore(hashStore.subscribe, hashStore.get);
  const go = useCallback((to: string) => { window.location.hash = to; }, []);
  return [hash ? hash.split('/').map(decodeURIComponent) : [], go];
}

export type ThemeMode = 'system' | 'light' | 'dark';
const THEME_KEY = 'antevoro.theme';
const forced = new URLSearchParams(window.location.search).get('theme');   // 截图时用：?theme=dark

export function useTheme(): [ThemeMode, (m: ThemeMode) => void] {
  const [mode, setMode] = useState<ThemeMode>(() => (forced === 'light' || forced === 'dark' ? forced : (localStorage.getItem(THEME_KEY) as ThemeMode | null) ?? 'system'));
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => { document.documentElement.dataset.theme = mode === 'system' ? (media.matches ? 'dark' : 'light') : mode; };
    apply();
    void window.antevoro.setTheme(mode);
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [mode]);
  const set = useCallback((m: ThemeMode) => { if (!forced) localStorage.setItem(THEME_KEY, m); setMode(m); }, []);
  return [mode, set];
}

import type { BridgeEvent, MethodName, Methods } from '../api.ts';
import type { Appearance, Prefs } from './appearance.ts';

// 界面眼里的全部外部世界：壳在 preload 里挂上来的这几样

type Envelope = { ok: true; result: unknown } | { ok: false; error: string };

declare global {
  interface Window {
    antevoro: {
      call(method: string, params: unknown): Promise<Envelope>;
      onEvent(fn: (e: BridgeEvent) => void): () => void;
      onNavigate(fn: (route: string) => void): () => void;
      appearance: Appearance;
      setPrefs(patch: Partial<Prefs>): Promise<Appearance>;
      open(what: 'config' | 'log' | 'home'): Promise<string>;
      pickDir?(): Promise<string | null>;
    };
  }
}

export async function call<M extends MethodName>(method: M, params: Methods[M]['params']): Promise<Methods[M]['result']> {
  const r = await window.antevoro.call(method, params);
  if (!r.ok) throw new Error(r.error);
  return r.result as Methods[M]['result'];
}

export const onEvent = (fn: (e: BridgeEvent) => void): (() => void) => window.antevoro.onEvent(fn);
export const onNavigate = (fn: (route: string) => void): (() => void) => window.antevoro.onNavigate(fn);
export const pickDir = (): Promise<string | null> => window.antevoro.pickDir ? window.antevoro.pickDir() : Promise.resolve(null);

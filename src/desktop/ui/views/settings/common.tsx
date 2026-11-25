import { useCallback, useState, useSyncExternalStore } from 'react';
import { call } from '../../bridge.ts';
import { dialogOpen, useKeys, useQuery, useUnsaved } from '../../hooks.ts';
import { Button, Kbd, Notice } from '../../components.tsx';
import { useToast } from '../../overlays.tsx';
import type { ConfigChange, ConfigData, ConfigValue, GuardValues } from '../../../api.ts';

// 设置页共用的三样：配置文件的草稿、守卫值的草稿、"重启后生效"的提示

// 配置文件和密钥只在 antevoro 启动时读一次：改完要重启才生效。这个标记跨页面留着，直到重启
let restartNeeded = false;
const restartListeners = new Set<() => void>();
const setRestartNeeded = (v: boolean): void => { restartNeeded = v; for (const l of restartListeners) l(); };
const restartStore = { subscribe: (fn: () => void) => { restartListeners.add(fn); return () => { restartListeners.delete(fn); }; }, get: () => restartNeeded };
export const markRestartNeeded = (): void => setRestartNeeded(true);

export function RestartHint() {
  const needed = useSyncExternalStore(restartStore.subscribe, restartStore.get);
  const service = useQuery('service.get', null);
  const overview = useQuery('overview', null);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const running = !!service.data?.running || !!overview.data?.daemon.up;
  // 首次安装尚未启动时，无需反复提示“重启后生效”
  if (!needed || !running) return null;
  const restart = async () => {
    setBusy(true);
    try {
      const r = await call('service.do', { action: 'restart' });
      toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? '正在重启' : '没有重启', detail: r.detail });
      if (r.ok) setRestartNeeded(false);
    } catch (e) { toast({ tone: 'bad', title: '没有重启', detail: (e as Error).message }); }
    setBusy(false);
  };
  const installed = !!service.data?.installed;
  return (
    <Notice tone="info" title="改动已保存，重启 antevoro 后生效" action={installed ? <Button small busy={busy} onClick={() => void restart()}>现在重启</Button> : <Button small variant="ghost" onClick={() => setRestartNeeded(false)}>知道了</Button>}>
      {installed ? '重启只要几秒；它正在想的那一次会被打断，之后自动补上。' : '它不是作为常驻服务运行的：在启动它的那个终端里停掉再启动一次。'}
    </Notice>
  );
}

const pick = (data: ConfigData, section: string, key: string): ConfigValue | null => {
  let t: unknown = data;
  for (const part of [...section.split('.'), key]) t = t && typeof t === 'object' ? (t as Record<string, unknown>)[part] : undefined;
  return (t ?? null) as ConfigValue | null;
};
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export interface ConfigDraft {
  data: ConfigData | null;
  loading: boolean;
  get<T extends ConfigValue | null>(section: string, key: string): T;
  set(section: string, key: string, value: ConfigValue | null): void;
  dirty: number;
  saving: boolean;
  save(): Promise<void>;
  discard(): void;
}

export function useConfigDraft(): ConfigDraft {
  const q = useQuery('config.get', null);
  const toast = useToast();
  const [changes, setChanges] = useState<Record<string, ConfigChange>>({});
  const [saving, setSaving] = useState(false);
  const data = q.data;
  useUnsaved(Object.keys(changes).length > 0);
  const get = useCallback(<T extends ConfigValue | null>(section: string, key: string): T => {
    const c = changes[`${section}\n${key}`];
    return (c ? c.value : data ? pick(data, section, key) : null) as T;
  }, [changes, data]);
  const set = useCallback((section: string, key: string, value: ConfigValue | null) => {
    setChanges((cur) => {
      const next = { ...cur };
      const id = `${section}\n${key}`;
      const original = data ? pick(data, section, key) : null;
      // 空字符串和"没写"是一回事：都不算改动
      if (same(original, value) || ((original === null || original === '') && (value === null || value === ''))) delete next[id]; else next[id] = { section, key, value: value === '' ? null : value };
      return next;
    });
  }, [data]);
  const save = async () => {
    setSaving(true);
    try {
      await call('config.set', { changes: Object.values(changes) });
      setChanges({});
      q.reload();
      markRestartNeeded();
      toast({ tone: 'ok', title: '已保存' });
    } catch (e) { toast({ tone: 'bad', title: '没有保存', detail: (e as Error).message }); }
    setSaving(false);
  };
  return { data, loading: q.loading && !data, get, set, dirty: Object.keys(changes).length, saving, save, discard: () => setChanges({}) };
}

export interface GuardDraft {
  values: GuardValues | null;
  defaults: GuardValues | null;
  loading: boolean;
  get<K extends keyof GuardValues>(key: K): GuardValues[K];
  set<K extends keyof GuardValues>(key: K, value: GuardValues[K]): void;
  dirty: number;
  saving: boolean;
  save(): Promise<void>;
  discard(): void;
  reload(): void;
}

// 守卫值不写配置文件：交给 antevoro，它核对后立刻生效，并记下是谁什么时候改的
export function useGuardDraft(): GuardDraft {
  const q = useQuery('guard.get', null, ['halt']);
  const toast = useToast();
  const [draft, setDraft] = useState<Partial<GuardValues>>({});
  const [saving, setSaving] = useState(false);
  const values = q.data?.values ?? null;
  useUnsaved(Object.keys(draft).length > 0);
  const get = <K extends keyof GuardValues>(key: K): GuardValues[K] => (key in draft ? draft[key] : values?.[key]) as GuardValues[K];
  const set = <K extends keyof GuardValues>(key: K, value: GuardValues[K]) => {
    setDraft((cur) => { const next = { ...cur }; if (values && same(values[key], value)) delete next[key]; else next[key] = value; return next; });
  };
  const save = async () => {
    setSaving(true);
    try {
      const r = await call('guard.set', { values: draft, note: '在桌面端调整' });
      toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? '已生效' : r.queued ? '已排队' : '没有保存', detail: r.ok ? undefined : r.detail });
      if (r.ok || r.queued) setDraft({});
      q.reload();
    } catch (e) { toast({ tone: 'bad', title: '没有保存', detail: (e as Error).message }); }
    setSaving(false);
  };
  return { values, defaults: q.data?.defaults ?? null, loading: q.loading && !values, get, set, dirty: Object.keys(draft).length, saving, save, discard: () => setDraft({}), reload: q.reload };
}

// 有改动时浮在页面底部的一条：改了几项，保存还是放弃；支持 ⌘S 直接保存
export function SaveBar({ dirty, saving, onSave, onDiscard, hint }: { dirty: number; saving: boolean; onSave: () => void; onDiscard: () => void; hint?: string }) {
  useKeys((e) => {
    if (!dirty || saving || dialogOpen()) return;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      onSave();
    }
  });
  if (!dirty) return null;
  return (
    <div className="sticky bottom-5 z-10 flex animate-rise items-center gap-2 rounded-2xl border border-line bg-raise/95 py-2.5 pl-4 pr-2.5 shadow-float backdrop-blur-md">
      <span className="mr-auto text-sm text-ink-soft">改了 {dirty} 项，还没保存{hint ? ` · ${hint}` : ''}</span>
      <span className="flex items-center gap-1 pr-1 text-2xs text-faint"><Kbd>⌘S</Kbd></span>
      <Button onClick={onDiscard}>放弃</Button>
      <Button variant="primary" busy={saving} onClick={onSave}>保存</Button>
    </div>
  );
}

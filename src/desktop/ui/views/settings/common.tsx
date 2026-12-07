import { useCallback, useState, useSyncExternalStore } from 'react';
import { call } from '../../bridge.ts';
import { dialogOpen, useKeys, useQuery, useUnsaved } from '../../hooks.ts';
import { Button, Kbd, Notice } from '../../components.tsx';
import { useT } from '../../i18n/index.ts';
import { useToast } from '../../overlays.tsx';
import type { ConfigChange, ConfigData, ConfigValue, GuardValues } from '../../../api.ts';

let restartNeeded = false;
const restartListeners = new Set<() => void>();
const setRestartNeeded = (v: boolean): void => { restartNeeded = v; for (const l of restartListeners) l(); };
const restartStore = { subscribe: (fn: () => void) => { restartListeners.add(fn); return () => { restartListeners.delete(fn); }; }, get: () => restartNeeded };
export const markRestartNeeded = (): void => setRestartNeeded(true);

export function RestartHint() {
  const tr = useT().settings.restart;
  const needed = useSyncExternalStore(restartStore.subscribe, restartStore.get);
  const service = useQuery('service.get', null);
  const overview = useQuery('overview', null);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const running = !!service.data?.running || !!overview.data?.daemon.up;
  if (!needed || !running) return null;
  const restart = async () => {
    setBusy(true);
    try {
      const r = await call('service.do', { action: 'restart' });
      toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? tr.restarting : tr.failed, detail: r.detail });
      if (r.ok) setRestartNeeded(false);
    } catch (e) { toast({ tone: 'bad', title: tr.failed, detail: (e as Error).message }); }
    setBusy(false);
  };
  const installed = !!service.data?.installed;
  return (
    <Notice tone="info" title={tr.title} action={installed ? <Button small busy={busy} onClick={() => void restart()}>{tr.restartNow}</Button> : <Button small variant="ghost" onClick={() => setRestartNeeded(false)}>{tr.gotIt}</Button>}>
      {installed ? tr.bodyInstalled : tr.bodyManual}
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
  const t = useT();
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
      toast({ tone: 'ok', title: t.common.saved });
    } catch (e) { toast({ tone: 'bad', title: t.common.notSaved, detail: (e as Error).message }); }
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

export function useGuardDraft(): GuardDraft {
  const t = useT();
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
      const r = await call('guard.set', { values: draft, note: t.settings.saveBar.guardNote });
      toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? t.common.applied : r.queued ? t.common.queued : t.common.notSaved, detail: r.ok ? undefined : r.detail });
      if (r.ok || r.queued) setDraft({});
      q.reload();
    } catch (e) { toast({ tone: 'bad', title: t.common.notSaved, detail: (e as Error).message }); }
    setSaving(false);
  };
  return { values, defaults: q.data?.defaults ?? null, loading: q.loading && !values, get, set, dirty: Object.keys(draft).length, saving, save, discard: () => setDraft({}), reload: q.reload };
}

export function SaveBar({ dirty, saving, onSave, onDiscard, hint }: { dirty: number; saving: boolean; onSave: () => void; onDiscard: () => void; hint?: string }) {
  const t = useT();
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
      <span className="mr-auto text-sm text-ink-soft">{t.settings.saveBar.dirty(dirty, hint)}</span>
      <span className="flex items-center gap-1 pr-1 text-2xs text-faint"><Kbd>⌘S</Kbd></span>
      <Button onClick={onDiscard}>{t.common.discard}</Button>
      <Button variant="primary" busy={saving} onClick={onSave}>{t.common.save}</Button>
    </div>
  );
}

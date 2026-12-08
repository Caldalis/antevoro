import { useSyncExternalStore } from 'react';
import type { UpdateErrorCode, UpdateRelease, UpdateState, UpdateStatus } from '../api.ts';

export type { UpdateErrorCode, UpdateRelease, UpdateState, UpdateStatus };

let state: UpdateState | null = null;
let initialized = false;
const listeners = new Set<() => void>();

function setState(next: UpdateState | null): void {
  if (!next) return;
  state = next;
  for (const l of listeners) l();
}

function init(): void {
  if (initialized) return;
  initialized = true;
  const api = window.antevoro?.update;
  if (!api) return;
  api.onChange((next) => setState(next));
  void api.get().then((s) => setState(s)).catch(() => {});
}

export function useUpdate(): UpdateState | null {
  init();
  return useSyncExternalStore(
    (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    () => state,
  );
}

export async function checkForUpdates(): Promise<UpdateState | null> {
  const next = await window.antevoro?.update?.check();
  setState(next ?? null);
  return next ?? null;
}

export async function downloadUpdate(): Promise<UpdateState | null> {
  const next = await window.antevoro?.update?.download();
  setState(next ?? null);
  return next ?? null;
}

export async function cancelUpdateDownload(): Promise<UpdateState | null> {
  const next = await window.antevoro?.update?.cancel();
  setState(next ?? null);
  return next ?? null;
}

export async function openUpdateInstaller(): Promise<{ ok: boolean; error: string }> {
  return (await window.antevoro?.update?.open()) ?? { ok: false, error: 'Updater unavailable' };
}

export async function revealUpdateInstaller(): Promise<boolean> {
  return (await window.antevoro?.update?.reveal()) ?? false;
}

export async function openUpdateRelease(): Promise<boolean> {
  return (await window.antevoro?.update?.openRelease()) ?? false;
}

export async function setAutoCheckUpdates(enabled: boolean): Promise<UpdateState | null> {
  const next = await window.antevoro?.update?.setAutoCheck(enabled);
  setState(next ?? null);
  return next ?? null;
}

export async function skipUpdateVersion(version?: string | null): Promise<UpdateState | null> {
  const next = await window.antevoro?.update?.skip(version);
  setState(next ?? null);
  return next ?? null;
}

export async function dismissUpdateBanner(): Promise<UpdateState | null> {
  const next = await window.antevoro?.update?.dismiss();
  setState(next ?? null);
  return next ?? null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

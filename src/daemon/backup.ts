import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../store/repo.ts';

// 每日整理后给库留一份备份（architecture-v3 §10），只留最近 KEEP 份
const KEEP = 14;

export function backupStore(store: Store, dir: string, log: (l: string) => void): void {
  mkdirSync(dir, { recursive: true });
  const name = `store-${new Date().toISOString().slice(0, 10)}.sqlite`;
  const path = join(dir, name);
  try {
    if (existsSync(path)) rmSync(path);
    store.backupTo(path);
    const files = readdirSync(dir).filter((f) => f.startsWith('store-')).sort();
    for (const f of files.slice(0, Math.max(0, files.length - KEEP))) rmSync(join(dir, f), { force: true });
    log(`[daemon] backup written: ${name}`);
  } catch (e) {
    log(`[daemon] backup failed: ${e instanceof Error ? e.message : e}`);
  }
}

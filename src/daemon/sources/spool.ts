import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SignalBus } from '../bus.ts';
import type { Salience, Signal } from '../../shared/types.ts';

// 外部进程（CLI、shell 钩子）投递信号的落点：它们只写文件，daemon 每拍收走送进总线，仍是唯一写库者。
// unix socket 接口做出来之前先用这个。

const SOURCES: ReadonlyArray<Signal['source']> = [
  'clock', 'fs', 'git', 'ci', 'user', 'hand', 'codex', 'perception', 'script', 'system',
];

export type SpoolSignal = Pick<Signal, 'source' | 'type' | 'summary' | 'salience'> & { key?: string };

export function writeSpool(dir: string, s: SpoolSignal): string {
  mkdirSync(dir, { recursive: true });
  const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmp = join(dir, `${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(s));
  // 先写临时文件再改名，daemon 不会读到半截
  renameSync(tmp, join(dir, `${name}.json`));
  return name;
}

export class SpoolSource {
  private dir: string;
  private bus: SignalBus;

  constructor(dir: string, bus: SignalBus) {
    this.dir = dir;
    this.bus = bus;
    mkdirSync(dir, { recursive: true });
  }

  poll(): number {
    let n = 0;
    for (const f of readdirSync(this.dir).filter(f => f.endsWith('.json')).sort()) {
      const path = join(this.dir, f);
      try {
        const sig = toSignal(JSON.parse(readFileSync(path, 'utf8')), f);
        if (sig) {
          this.bus.emit(sig);
          n++;
        } else {
          console.warn(`[spool] 丢弃格式不对的信号 ${f}`);
        }
      } catch (e) {
        console.warn(`[spool] 读取 ${f} 失败：`, e);
      } finally {
        rmSync(path, { force: true });
      }
    }
    return n;
  }
}

function toSignal(raw: unknown, file: string): Signal | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.source !== 'string' || !SOURCES.includes(r.source as Signal['source'])) return null;
  if (typeof r.type !== 'string' || typeof r.summary !== 'string' || !r.summary.trim()) return null;
  const sal = Number(r.salience);
  if (![0, 1, 2, 3].includes(sal)) return null;
  return {
    id: `spool-${file.replace(/\.json$/, '')}`,
    ts: new Date().toISOString(),
    source: r.source as Signal['source'],
    type: r.type,
    ...(typeof r.key === 'string' ? { key: r.key } : {}),
    summary: r.summary.slice(0, 2000),
    salience: sal as Salience,
  };
}

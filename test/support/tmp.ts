import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 测试的临时目录：进程退出时一起删掉（2026-11-05 清旧账时 TMPDIR 里堆着 5186 个 antevoro-* 目录）
const made: string[] = [];
process.on('exit', () => { for (const d of made) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 留给系统 */ } } });

export function tmp(name: string): string {
  const d = mkdtempSync(join(tmpdir(), `antevoro-${name}-`));
  made.push(d);
  return d;
}

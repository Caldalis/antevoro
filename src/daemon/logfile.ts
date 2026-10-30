import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

// daemon 常驻时自己写日志：按大小轮转，留几份。launchd 的 StandardOutPath 只兜住启动前的输出。

const MAX_BYTES = 20 * 1024 * 1024;
const KEEP = 3;

export function fileLogger(path: string, maxBytes = MAX_BYTES, keep = KEEP): (line: string) => void {
  mkdirSync(dirname(path), { recursive: true });
  let size = existsSync(path) ? statSync(path).size : 0;
  return (line: string) => {
    const text = `${new Date().toISOString()} ${line}\n`;
    if (size + text.length > maxBytes) { rotate(path, keep); size = 0; }
    appendFileSync(path, text);
    size += text.length;
  };
}

export function rotate(path: string, keep: number): void {
  rmSync(`${path}.${keep}`, { force: true });
  for (let i = keep - 1; i >= 1; i--) if (existsSync(`${path}.${i}`)) renameSync(`${path}.${i}`, `${path}.${i + 1}`);
  if (existsSync(path)) renameSync(path, `${path}.1`);
}

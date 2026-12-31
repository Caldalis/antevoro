import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { request as askDaemon } from './client.ts';
import { Store } from '../store/repo.ts';
import { ANTEVORO_HOME } from '../shared/config.ts';
import { readLanguage } from '../shared/locale.ts';

// CLI 是 daemon 的无逻辑客户端（architecture-v3 §1.2）：读库只读，写只经 socket 或 spool。

export const DB_PATH = join(ANTEVORO_HOME, 'store.sqlite');

export function openStore(): Store {
  if (!existsSync(DB_PATH)) {
    const zh = readLanguage(ANTEVORO_HOME) === 'zh';
    console.log(zh ? '还没有数据：先运行 antevoro daemon start' : 'No data yet: run antevoro daemon start first');
    process.exit(1);
  }
  return new Store(DB_PATH, { readonly: true });
}

// 经 socket 问 daemon；默认 live=true（daemon 不在就直接失败，不静默写 spool），允许离线排队的请求才传 live=false
export async function ask<T>(req: Parameters<typeof askDaemon>[1], timeoutMs = 60_000, live = true): Promise<T | null> {
  const r = await askDaemon<T>(ANTEVORO_HOME, req, timeoutMs, { spool: !live });
  return r.reply;
}

// 菜单栏后台动作的结果回执：系统通知
export function notify(title: string, body: string): void {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\s+/g, ' ').slice(0, 220);
  spawnSync('osascript', ['-e', `display notification "${esc(body)}" with title "antevoro" subtitle "${esc(title)}"`], { stdio: 'ignore', timeout: 10_000 });
}

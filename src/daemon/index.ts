import { Daemon } from './tick.ts';
import { withUserBin } from './launchd.ts';
import type { AntevoroConfig } from '../shared/config.ts';

export async function startDaemon(config: AntevoroConfig, workspaceRoots: string[], log?: (line: string) => void): Promise<Daemon> {
  process.env.PATH = withUserBin(process.env.PATH ?? '/usr/bin:/bin', process.env.HOME || undefined);
  const daemon = new Daemon({ config, workspaceRoots, log });
  const say = log ?? ((l: string) => console.log(l));
  // 没接住的错误：记一行再退出。常驻时 launchd 重拉，走 §10 的恢复；前台时和之前一样崩给你看
  const die = (what: string, e: unknown) => { say(`[daemon] ${what}: ${e instanceof Error ? e.stack ?? e.message : String(e)}`); try { daemon.stop(); } catch { /* 已经坏了 */ } process.exit(1); };
  process.on('uncaughtException', (e) => die('uncaught exception', e));
  process.on('unhandledRejection', (e) => die('unhandled rejection', e));
  await daemon.start();
  const shutdown = (sig: string) => { say(`[daemon] received ${sig}`); daemon.stop(); process.exit(0); };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return daemon;
}

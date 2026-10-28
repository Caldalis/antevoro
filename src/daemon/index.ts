import { Daemon } from './tick.ts';
import type { AntevoroConfig } from '../shared/config.ts';

export async function startDaemon(config: AntevoroConfig, workspaceRoots: string[]): Promise<Daemon> {
  const daemon = new Daemon({ config, workspaceRoots });
  await daemon.start();
  const shutdown = (sig: string) => { console.log(`[daemon] received ${sig}`); daemon.stop(); process.exit(0); };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return daemon;
}

import { Daemon } from './tick.ts';

export async function startDaemon(dbPath: string): Promise<Daemon> {
  const daemon = new Daemon(dbPath);
  await daemon.start();

  process.on('SIGINT', () => {
    console.log('[daemon] received SIGINT');
    daemon.stop();
    process.exit(0);
  });

  process.on('SIGTERM', () => {
    console.log('[daemon] received SIGTERM');
    daemon.stop();
    process.exit(0);
  });

  return daemon;
}

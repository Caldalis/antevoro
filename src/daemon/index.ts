import { Daemon } from './tick.ts';

export function startDaemon(dbPath: string): Daemon {
  const daemon = new Daemon(dbPath);
  daemon.start();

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

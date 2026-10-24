#!/usr/bin/env node
import { startDaemon } from '../daemon/index.ts';
import { ensureInitialized } from '../daemon/init.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ANTEVORO_HOME = join(homedir(), '.antevoro');
const DB_PATH = join(ANTEVORO_HOME, 'store.sqlite');

const command = process.argv[2];

switch (command) {
  case 'daemon':
    const subcommand = process.argv[3];
    if (subcommand === 'start') {
      ensureInitialized();
      console.log('antevoro daemon starting...');
      await startDaemon(DB_PATH);
    } else {
      console.log('用法：antevoro daemon start');
      process.exit(1);
    }
    break;

  case 'status':
    console.log('status command not yet implemented');
    break;

  default:
    console.log('antevoro CLI');
    console.log('');
    console.log('Commands:');
    console.log('  daemon start    Start the daemon');
    console.log('  status          Show daemon status');
    process.exit(1);
}

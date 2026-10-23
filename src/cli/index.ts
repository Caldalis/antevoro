#!/usr/bin/env node
import { startDaemon } from '../daemon/index.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ANTEVORO_HOME = join(homedir(), '.antevoro');
const DB_PATH = join(ANTEVORO_HOME, 'store.sqlite');

const command = process.argv[2];

switch (command) {
  case 'start':
    console.log('antevoro daemon starting...');
    startDaemon(DB_PATH);
    break;

  case 'status':
    console.log('status command not yet implemented');
    break;

  default:
    console.log('antevoro CLI');
    console.log('');
    console.log('Commands:');
    console.log('  start    Start the daemon');
    console.log('  status   Show daemon status');
    process.exit(1);
}

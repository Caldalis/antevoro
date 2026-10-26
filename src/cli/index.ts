#!/usr/bin/env node
import { startDaemon } from '../daemon/index.ts';
import { ensureInitialized } from '../daemon/init.ts';
import { writeSpool } from '../daemon/sources/spool.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

const ANTEVORO_HOME = join(homedir(), '.antevoro');
const DB_PATH = join(ANTEVORO_HOME, 'store.sqlite');

function detectWorkspaceRoot(): string {
  try {
    // Try to find git root
    const gitRoot = execSync('git rev-parse --show-toplevel', { encoding: 'utf8' }).trim();
    return gitRoot;
  } catch {
    // Fallback to current directory
    return process.cwd();
  }
}

const command = process.argv[2];

switch (command) {
  case 'daemon':
    const subcommand = process.argv[3];
    if (subcommand === 'start') {
      ensureInitialized();
      const workspaceRoot = detectWorkspaceRoot();
      console.log(`antevoro daemon starting in ${workspaceRoot}...`);
      await startDaemon(DB_PATH, workspaceRoot);
    } else {
      console.log('用法：antevoro daemon start');
      process.exit(1);
    }
    break;

  case 'tell': {
    // 显著度 3：用户亲口说的话能越过每小时唤醒上限（architecture-v3 §4.1、§4.4）
    const text = process.argv.slice(3).join(' ').trim();
    if (!text) {
      console.log('用法：antevoro tell <一句话>');
      process.exit(1);
    }
    writeSpool(join(ANTEVORO_HOME, 'spool'), { source: 'user', type: 'user.told', summary: text, salience: 3 });
    console.log('已交给 daemon，下一拍处理');
    break;
  }

  case 'status':
    console.log('status command not yet implemented');
    break;

  default:
    console.log('antevoro CLI');
    console.log('');
    console.log('Commands:');
    console.log('  daemon start    Start the daemon');
    console.log('  tell <text>     Tell the daemon something');
    console.log('  status          Show daemon status');
    process.exit(1);
}

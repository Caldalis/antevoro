import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { zshHook } from '../src/cli/hook.ts';
import { tmp } from './support/tmp.ts';

// 钩子依赖 $EPOCHSECONDS，zsh 不加载 zsh/datetime 时它是空的：10 分钟判定失效，spool 文件名全成 "-shell.json" 互相覆盖（2026-11-16 查出）
test('zsh 钩子：新 shell 打一行徽章并投 shell.opened，10 分钟内不重复，文件名是时间戳', () => {
  const home = tmp('hook');
  mkdirSync(join(home, 'state'));
  mkdirSync(join(home, 'spool'));
  writeFileSync(join(home, 'state', 'badge.txt'), 'antevoro 收件箱：1 要你决定\n');
  const script = join(home, 'hook.zsh');
  writeFileSync(script, zshHook(home));
  const out = execFileSync('zsh', ['-fc', `source "${script}"; _antevoro_precmd; print -r -- '=='; _antevoro_precmd`], { encoding: 'utf8' });
  const [first, second] = out.split('==\n');
  assert.match(first!, /1 要你决定/);
  assert.equal(second!.trim(), '');
  const files = readdirSync(join(home, 'spool'));
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^\d+-shell\.json$/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renderPlist, servicePath } from '../src/daemon/launchd.ts';

// 打包后的应用（Antevoro.app）：同一份可执行文件既是桌面壳，也是跑 TypeScript 的 node。
// 这里锁住三件打包依赖的事实：桥接进程的根目录、常驻服务的 PATH、plist 里的 Node 模式标记。

const bridge = fileURLToPath(new URL('../src/desktop/shell/bridge.cjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

test('桥接进程：有 ANTEVORO_ROOT 就用它（打包后在 Resources/app），没有就按源码位置找仓库根', () => {
  const rootOf = (extra: Record<string, string>) => spawnSync(
    process.execPath,
    ['-e', `console.log(require(${JSON.stringify(bridge)}).ROOT)`],
    { encoding: 'utf8', env: { ...process.env, ANTEVORO_ROOT: '', ...extra } },
  ).stdout.trim();
  assert.equal(rootOf({}), repoRoot);
  assert.equal(rootOf({ ANTEVORO_ROOT: '/tmp/some-app-root' }), '/tmp/some-app-root');
});

test('常驻服务的 PATH：补上 homebrew 两个目录，已有的不重复', () => {
  assert.equal(servicePath('/usr/bin:/bin'), '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin');
  assert.equal(servicePath('/opt/homebrew/bin:/usr/bin'), '/opt/homebrew/bin:/usr/local/bin:/usr/bin');
  assert.equal(servicePath(''), '/opt/homebrew/bin:/usr/local/bin');
});

test('plist：带上 Node 模式标记，打包后同一份可执行文件也能被 launchd 当 node 拉起', () => {
  const p = renderPlist({ home: '/h', node: '/Applications/Antevoro.app/Contents/MacOS/Antevoro', path: '/opt/homebrew/bin:/usr/bin', cwd: '/w' });
  assert.match(p, /<key>ELECTRON_RUN_AS_NODE<\/key><string>1<\/string>/);
  assert.match(p, /<key>Label<\/key><string>co\.antevoro\.daemon<\/string>/);
  assert.ok(p.includes('/Applications/Antevoro.app/Contents/MacOS/Antevoro'));
  assert.ok(p.includes('--experimental-strip-types'));
});

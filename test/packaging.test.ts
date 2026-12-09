import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmp } from './support/tmp.ts';
import { renderPlist, servicePath, withUserBin } from '../src/daemon/launchd.ts';
import { codexBin } from '../src/shared/codex-bin.ts';
import { useBundledHelper } from '../src/daemon/perception.ts';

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

test('常驻服务的 PATH：补上 ~/.local/bin 和 homebrew 目录，已有的不重复；运行时兜底不覆盖靠前目录', () => {
  assert.equal(servicePath('/usr/bin:/bin', '/Users/test'), '/Users/test/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin');
  assert.equal(servicePath('/opt/homebrew/bin:/usr/bin:/usr/bin', '/Users/test'), '/Users/test/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin');
  assert.equal(servicePath('', '/Users/test'), '/Users/test/.local/bin:/opt/homebrew/bin:/usr/local/bin');
  assert.equal(withUserBin('/tmp/fake:/usr/bin', '/Users/test'), '/tmp/fake:/usr/bin:/Users/test/.local/bin:/opt/homebrew/bin:/usr/local/bin');
  assert.equal(withUserBin('/Users/test/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin', '/Users/test'), '/Users/test/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin');
  const cliBin = readFileSync(join(repoRoot, 'bin', 'antevoro'), 'utf8');
  assert.match(cliBin, /\$HOME\/\.local\/bin/);
});

test('codex 二进制的查找：ANTEVORO_CODEX 优先，其次包内自带的，都没有才用 PATH 里的', () => {
  const dir = tmp('codex-bin');
  const bundled = join(dir, 'codex');
  writeFileSync(bundled, 'bin');
  assert.equal(codexBin({ ANTEVORO_CODEX: '/opt/other/codex' }, bundled), '/opt/other/codex');
  assert.equal(codexBin({}, bundled), bundled);
  assert.equal(codexBin({}, join(dir, 'nope')), 'codex');
});

test('打包时预编译的感知助手：哈希对得上就拷到 ~/.antevoro/bin，不再调 swiftc', () => {
  const dir = tmp('helper-bundle');
  const bundled = join(dir, 'bundled-helper');
  writeFileSync(bundled, 'binary');
  writeFileSync(`${bundled}.hash`, 'abc123\n');
  const dest = join(dir, 'home', 'bin', 'antevoro-perception');
  mkdirSync(dirname(dest), { recursive: true });
  assert.equal(useBundledHelper({ bundled, bundledStamp: `${bundled}.hash`, dest, destStamp: `${dest}.hash`, hash: 'abc123' }), true);
  assert.equal(readFileSync(dest, 'utf8'), 'binary', '拷过来的就是那份二进制');
  assert.equal(readFileSync(`${dest}.hash`, 'utf8').trim(), 'abc123', '哈希一并写上，之后不再重拷');
  assert.equal(useBundledHelper({ bundled, bundledStamp: `${bundled}.hash`, dest, destStamp: `${dest}.hash`, hash: 'other' }), false, '源码变过（哈希对不上）不用旧的');
  assert.equal(useBundledHelper({ bundled: join(dir, 'missing'), bundledStamp: join(dir, 'missing.hash'), dest, destStamp: `${dest}.hash`, hash: 'abc123' }), false, '没预编译就照旧走编译');
  assert.ok(existsSync(dest));
});

test('plist：带上 Node 模式标记，打包后同一份可执行文件也能被 launchd 当 node 拉起', () => {
  const p = renderPlist({ home: '/h', node: '/Applications/Antevoro.app/Contents/MacOS/Antevoro', path: '/opt/homebrew/bin:/usr/bin', cwd: '/w' });
  assert.match(p, /<key>ELECTRON_RUN_AS_NODE<\/key><string>1<\/string>/);
  assert.match(p, /<key>Label<\/key><string>co\.antevoro\.daemon<\/string>/);
  assert.ok(p.includes('/Applications/Antevoro.app/Contents/MacOS/Antevoro'));
  assert.ok(p.includes('--experimental-strip-types'));
});

test('打包脚本：装入更新器、原生菜单栏与应用菜单壳文件，并顺手生成 DMG 的 sha256 校验文件', () => {
  const script = readFileSync(join(repoRoot, 'scripts', 'package-app.mjs'), 'utf8');
  assert.match(script, /'updater\.cjs'/);
  assert.match(script, /'tray\.cjs'/);
  assert.match(script, /'menu\.cjs'/);
  assert.match(script, /'notify\.cjs'/);
  assert.match(script, /buildDmg/);
  assert.match(script, /\.sha256/);
});

test('DMG 布局脚本：生成正确的 Finder 窗口尺寸、背景图路径、图标坐标与矢量背景文件', async () => {
  const dmgMod = await import(new URL('../scripts/dmg.mjs', import.meta.url).href) as {
    DMG_LAYOUT: { width: number; height: number; appPos: [number, number]; appsPos: [number, number] };
    buildFinderAppleScript(opts: { mountPoint: string }): string;
  };
  const { DMG_LAYOUT, buildFinderAppleScript } = dmgMod;
  const svgPath = join(repoRoot, 'assets', 'dmg-background.svg');
  assert.ok(existsSync(svgPath));
  const svg = readFileSync(svgPath, 'utf8');
  assert.match(svg, new RegExp(`viewBox="0 0 ${DMG_LAYOUT.width} ${DMG_LAYOUT.height}"`));
  const script = buildFinderAppleScript({ mountPoint: '/Volumes/Antevoro 0.0.3' });
  assert.match(script, /set current view of win to icon view/);
  assert.match(script, /set toolbar visible of win to false/);
  assert.match(script, /set pathbar visible of win to false/);
  assert.match(script, /set sidebar width of win to 0/);
  assert.match(script, /set background picture of viewOptions to file "\.background:background\.tiff"/);
  assert.match(script, new RegExp(`set position of item "Antevoro\\.app" of win to \\{${DMG_LAYOUT.appPos[0]}, ${DMG_LAYOUT.appPos[1]}\\}`));
  assert.match(script, new RegExp(`set position of item "Applications" of win to \\{${DMG_LAYOUT.appsPos[0]}, ${DMG_LAYOUT.appsPos[1]}\\}`));
});

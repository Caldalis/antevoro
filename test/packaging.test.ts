import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmp } from './support/tmp.ts';
import { appBundleFromExec, isBuildDirApp, parsePlistProgram, renderPlist, servicePath, withUserBin } from '../src/daemon/launchd.ts';
import { collectServiceDiagnostics } from '../src/cli/doctor.ts';
import { codexBin } from '../src/shared/codex-bin.ts';
import { buildHelper, DESKTOP_SOURCE, HELPER_SOURCE, LOOK_SOURCE, Perception, syncBundledHelper, tccBundleId, tccSubjectName, useBundledHelper } from '../src/daemon/perception.ts';
import { Store } from '../src/store/repo.ts';
import { SignalBus } from '../src/daemon/bus.ts';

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

test('打包时预编译的感知助手：哈希对得上就拷到 ~/.antevoro/bin，源码未变但包内二进制/签名变更时原子更新', () => {
  const dir = tmp('helper-bundle');
  const bundled = join(dir, 'bundled-helper');
  writeFileSync(bundled, 'binary-v1-adhoc');
  writeFileSync(`${bundled}.hash`, 'abc123\n');
  const dest = join(dir, 'home', 'bin', 'antevoro-perception');
  mkdirSync(dirname(dest), { recursive: true });

  assert.equal(useBundledHelper({ bundled, bundledStamp: `${bundled}.hash`, dest, destStamp: `${dest}.hash`, hash: 'abc123' }), true);
  assert.equal(readFileSync(dest, 'utf8'), 'binary-v1-adhoc', '拷过来的就是那份二进制');
  assert.equal(readFileSync(`${dest}.hash`, 'utf8').trim(), 'abc123', '哈希一并写上');
  const ino1 = statSync(dest).ino;

  // 同版本重启：源码哈希与二进制内容都相同，跳过拷贝（inode 不变）
  assert.equal(syncBundledHelper({ bundled, bundledStamp: `${bundled}.hash`, dest, destStamp: `${dest}.hash`, hash: 'abc123' }), 'unchanged');
  assert.equal(statSync(dest).ino, ino1);

  // 源码哈希不变，但包内二进制换了新签名：必须原子替换（新内容 + 新 inode）
  writeFileSync(bundled, 'binary-v2-stable-signed');
  assert.equal(syncBundledHelper({ bundled, bundledStamp: `${bundled}.hash`, dest, destStamp: `${dest}.hash`, hash: 'abc123' }), 'copied');
  assert.equal(readFileSync(dest, 'utf8'), 'binary-v2-stable-signed');
  assert.notEqual(statSync(dest).ino, ino1, '通过 rename 原子替换生成新 inode，避免 macOS 代码签名页缓存冲突');

  // 权限位意外丢失时也应自动补回
  chmodSync(dest, 0o644);
  assert.equal(syncBundledHelper({ bundled, bundledStamp: `${bundled}.hash`, dest, destStamp: `${dest}.hash`, hash: 'abc123' }), 'copied');
  assert.notEqual(statSync(dest).mode & 0o111, 0);

  assert.equal(useBundledHelper({ bundled, bundledStamp: `${bundled}.hash`, dest, destStamp: `${dest}.hash`, hash: 'other' }), false, '源码变过（哈希对不上）不用旧的');
  assert.equal(useBundledHelper({ bundled: join(dir, 'missing'), bundledStamp: join(dir, 'missing.hash'), dest, destStamp: `${dest}.hash`, hash: 'abc123' }), false, '没预编译就照旧走编译');
  assert.ok(existsSync(dest));
});

test('buildHelper：即使源码哈希已命中旧缓存，打包版内助手换签名后也会自动同步，源码模式照常复用缓存', () => {
  if (process.platform !== 'darwin') return;
  const dir = tmp('build-helper-sync');
  const home = join(dir, 'home');
  const binDir = join(home, 'bin');
  mkdirSync(binDir, { recursive: true });

  const realSourceHash = createHash('sha256')
    .update(readFileSync(HELPER_SOURCE))
    .update(readFileSync(DESKTOP_SOURCE))
    .update(readFileSync(LOOK_SOURCE))
    .digest('hex');

  // 模拟老机器 ~/.antevoro/bin 里已有同源码哈希的旧 ad-hoc 助手
  const dest = join(binDir, 'antevoro-perception');
  writeFileSync(dest, 'old-adhoc-helper');
  chmodSync(dest, 0o755);
  writeFileSync(`${dest}.hash`, realSourceHash);

  // 模拟新打包 App 里的同源码哈希、但换了稳定签名的预编译助手
  const bundled = join(dir, 'bundled-antevoro-perception');
  writeFileSync(bundled, 'new-signed-helper');
  writeFileSync(`${bundled}.hash`, realSourceHash);

  const logs: string[] = [];
  const r1 = buildHelper(home, (l) => logs.push(l), bundled);
  assert.equal(r1.ok, true);
  assert.equal(readFileSync(dest, 'utf8'), 'new-signed-helper', '老机器缓存不应跳过新签名的包内助手');
  assert.equal(logs.length, 1);

  // 再次启动：内容已一致，静默复用不再拷贝也不刷日志
  const inoAfterSync = statSync(dest).ino;
  const r2 = buildHelper(home, (l) => logs.push(l), bundled);
  assert.equal(r2.ok, true);
  assert.equal(statSync(dest).ino, inoAfterSync);
  assert.equal(logs.length, 1);

  // 源码模式（无预编译包内助手）：命中源码哈希缓存直接复用，不触发 swiftc
  const r3 = buildHelper(home, (l) => logs.push(l), join(dir, 'no-bundled'));
  assert.equal(r3.ok, true);
  assert.equal(readFileSync(dest, 'utf8'), 'new-signed-helper');
  assert.equal(logs.length, 1);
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
  assert.match(script, /signAppBundle/);
  assert.match(script, /activeLaunchAgentProgram/);
  assert.match(script, /--out-dir/);
  assert.match(script, /buildDmg/);
  assert.match(script, /\.sha256/);
});

test('TCC 主体识别与常驻诊断：准确识别打包 App / node，并标出 build 目录路径与 ad-hoc 签名风险', () => {
  assert.equal(tccSubjectName('/Applications/Antevoro.app/Contents/MacOS/Antevoro'), 'Antevoro');
  assert.equal(tccSubjectName('/Users/a1/work/mad/antevoro/build/Antevoro.app/Contents/MacOS/Antevoro'), 'Antevoro');
  assert.equal(tccSubjectName('/opt/homebrew/Cellar/node/26.9.0/bin/node'), 'node');

  assert.equal(tccBundleId('/Applications/Antevoro.app/Contents/MacOS/Antevoro'), 'co.antevoro.app');
  assert.equal(tccBundleId('/opt/homebrew/Cellar/node/26.9.0/bin/node'), null);
  assert.equal(tccBundleId('/Applications/SomeOtherMissing.app/Contents/MacOS/Other'), null);

  const customAppDir = join(tmp('bundle-id'), 'Custom.app', 'Contents');
  mkdirSync(join(customAppDir, 'MacOS'), { recursive: true });
  writeFileSync(join(customAppDir, 'Info.plist'), '<plist><dict><key>CFBundleIdentifier</key><string>com.example.custom</string></dict></plist>');
  assert.equal(tccBundleId(join(customAppDir, 'MacOS', 'Custom')), 'com.example.custom');

  const plist = renderPlist({ home: '/h', node: '/Applications/Antevoro.app/Contents/MacOS/Antevoro', path: '/usr/bin', cwd: '/w' });
  assert.equal(parsePlistProgram(plist), '/Applications/Antevoro.app/Contents/MacOS/Antevoro');
  assert.equal(appBundleFromExec('/Applications/Antevoro.app/Contents/MacOS/Antevoro'), '/Applications/Antevoro.app');
  assert.equal(appBundleFromExec('/opt/homebrew/bin/node'), null);
  assert.equal(isBuildDirApp('/Users/a1/work/mad/antevoro/build/Antevoro.app/Contents/MacOS/Antevoro'), true);
  assert.equal(isBuildDirApp('/Applications/Antevoro.app/Contents/MacOS/Antevoro'), false);

  const badBoth = collectServiceDiagnostics(
    '/Users/a1/work/mad/antevoro/build/Antevoro.app/Contents/MacOS/Antevoro',
    () => ({ adhoc: true, dr: '# designated => cdhash H"deadbeef"' }),
    'zh',
  );
  assert.deepEqual(badBoth.map((c) => c.name), ['常驻路径', '应用签名']);
  assert.ok(badBoth.every((c) => c.ok === false));

  const badSigEn = collectServiceDiagnostics(
    '/Applications/Antevoro.app/Contents/MacOS/Antevoro',
    () => ({ adhoc: true, dr: '# designated => cdhash H"deadbeef"' }),
    'en',
  );
  assert.deepEqual(badSigEn.map((c) => c.name), ['App signature']);

  const stable = collectServiceDiagnostics(
    '/Applications/Antevoro.app/Contents/MacOS/Antevoro',
    () => ({ adhoc: false, dr: 'designated => identifier "co.antevoro.app" and certificate root = H"0123456789abcdef0123456789abcdef01234567"' }),
    'en',
  );
  assert.deepEqual(stable, []);
});

test('辅助功能重新授权：打包版未授权时先清理旧 TCC 僵尸条目再请求，已授权或源码模式不触发重置', () => {
  const dir = tmp('ax-reset');
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const cfg = { enabled: true, browser: true, titles: true, excludedApps: [], excludedHosts: [], sampleSeconds: 5, retentionDays: 14, look: { browser: false, terminal: false, editor: false, chat: false, other: false, screen: false } };
  const makePerception = (execPath: string, resets: string[], writes: string[]) => {
    const p = new Perception({
      home: dir, config: cfg, store, bus, log: () => {}, execPath,
      resetAccessibility: (id) => { resets.push(id); return true; },
    });
    const fakeProc = { stdin: { write: (s: string) => { writes.push(s); return true; } } };
    (p as unknown as { proc: unknown; state: { alive: boolean; accessibility: boolean | null } }).proc = fakeProc;
    (p as unknown as { state: { alive: boolean; accessibility: boolean | null } }).state.alive = true;
    return p;
  };
  try {
    // 1. 打包版未授权：先 reset co.antevoro.app，再发 grant-accessibility
    const r1: string[] = []; const w1: string[] = [];
    const p1 = makePerception('/Applications/Antevoro.app/Contents/MacOS/Antevoro', r1, w1);
    p1.ingestLine(JSON.stringify({ kind: 'hello', ax: false }));
    const res1 = p1.requestAccessibilityGrant('zh');
    assert.equal(res1.ok, true);
    assert.deepEqual(r1, ['co.antevoro.app']);
    assert.deepEqual(w1, ['grant-accessibility\n']);
    assert.match(res1.detail, /已清理旧记录/);
    assert.match(res1.detail, /Antevoro/);

    // 2. 打包版已授权：绝不重置也不重复弹窗
    const r2: string[] = []; const w2: string[] = [];
    const p2 = makePerception('/Applications/Antevoro.app/Contents/MacOS/Antevoro', r2, w2);
    p2.ingestLine(JSON.stringify({ kind: 'hello', ax: true }));
    const res2 = p2.requestAccessibilityGrant('en');
    assert.equal(res2.ok, true);
    assert.deepEqual(r2, []);
    assert.deepEqual(w2, []);

    // 3. 源码 node 模式未授权：不调用 tccutil reset，提示勾选 node
    const r3: string[] = []; const w3: string[] = [];
    const p3 = makePerception('/opt/homebrew/Cellar/node/26.9.0/bin/node', r3, w3);
    p3.ingestLine(JSON.stringify({ kind: 'hello', ax: false }));
    const res3 = p3.requestAccessibilityGrant('zh');
    assert.equal(res3.ok, true);
    assert.deepEqual(r3, []);
    assert.deepEqual(w3, ['grant-accessibility\n']);
    assert.doesNotMatch(res3.detail, /已清理旧记录/);
    assert.match(res3.detail, /node/);
  } finally {
    store.close();
  }
});

test('设置页体检：重新检查带 busy 反馈与完成/失败提示，且辅助功能项有快捷跳转', () => {
  const sys = readFileSync(join(repoRoot, 'src', 'desktop', 'ui', 'views', 'settings', 'SystemSettings.tsx'), 'utf8');
  assert.match(sys, /const \[rechecking, setRechecking\] = useState\(false\)/);
  assert.match(sys, /busy=\{rechecking\}/);
  assert.match(sys, /ts\.doctorDone/);
  assert.match(sys, /ts\.doctorFail/);
  assert.match(sys, /settings\/perception/);
});

test('稳定代码签名：持久化本地证书复用同一指纹，跨内容不同的两次重打包 DR 一致且互相通过严格校验', async () => {
  if (process.platform !== 'darwin') return;
  const mod = await import(new URL('../scripts/codesign.mjs', import.meta.url).href) as {
    buildDesignatedRequirement(id: string, sha1: string): string;
    isAdHocRequirement(dr: string): boolean;
    isMachOFile(p: string): boolean;
    ensureLocalSigningIdentity(dir: string): { sha1: string; created: boolean; p12Path: string; passPath: string };
    resolveSigningConfig(opts: { env: Record<string, string>; adHoc?: boolean; signDir?: string }): { mode: string; identity?: string };
    signAppBundle(app: string, opts: { bundleId?: string; adHoc?: boolean; env?: Record<string, string>; signDir?: string }): { mode: string; dr: string; adhoc: boolean; certSha1: string | null; created: boolean };
    inspectSignature(p: string): { dr: string; adhoc: boolean };
  };

  assert.equal(mod.isAdHocRequirement('# designated => cdhash H"abc"'), true);
  assert.equal(mod.isAdHocRequirement('designated => identifier "co.antevoro.app" and certificate root = H"0123456789abcdef0123456789abcdef01234567"'), false);
  assert.equal(mod.isMachOFile('/usr/bin/true'), true);
  assert.equal(mod.isMachOFile(join(repoRoot, 'package.json')), false);

  const dir = tmp('codesign-stable');
  const signDir = join(dir, 'signing');

  assert.equal(mod.resolveSigningConfig({ env: {}, adHoc: true, signDir }).mode, 'ad-hoc');
  assert.equal(mod.resolveSigningConfig({ env: { ANTEVORO_SIGN_IDENTITY: '-' }, signDir }).mode, 'ad-hoc');
  assert.equal(mod.resolveSigningConfig({ env: { ANTEVORO_SIGN_IDENTITY: 'Developer ID Application: Test' }, signDir }).mode, 'identity');

  const first = mod.ensureLocalSigningIdentity(signDir);
  assert.equal(first.created, true);
  assert.match(first.sha1, /^[0-9a-f]{40}$/);
  assert.equal(statSync(signDir).mode & 0o777, 0o700);
  assert.equal(statSync(first.p12Path).mode & 0o777, 0o600);
  assert.equal(statSync(first.passPath).mode & 0o777, 0o600);

  const second = mod.ensureLocalSigningIdentity(signDir);
  assert.equal(second.created, false);
  assert.equal(second.sha1, first.sha1, '后续打包必须复用同一证书指纹');

  const makeFakeApp = (name: string, ver: string, payload: string) => {
    const app = join(dir, name);
    mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(app, 'Contents', 'Resources', 'app', 'bin'), { recursive: true });
    copyFileSync('/usr/bin/true', join(app, 'Contents', 'MacOS', 'Antevoro'));
    copyFileSync('/usr/bin/true', join(app, 'Contents', 'Resources', 'app', 'bin', 'antevoro-perception'));
    writeFileSync(join(app, 'Contents', 'Resources', 'app', 'payload.txt'), payload);
    writeFileSync(join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Antevoro</string>
<key>CFBundleIdentifier</key><string>co.antevoro.app</string>
<key>CFBundleVersion</key><string>${ver}</string>
</dict></plist>`);
    return app;
  };

  const v1 = makeFakeApp('V1.app', '0.0.5', 'build-v1');
  const v2 = makeFakeApp('V2.app', '0.0.6', 'build-v2-changed-content');
  const res1 = mod.signAppBundle(v1, { env: {}, signDir });
  const res2 = mod.signAppBundle(v2, { env: {}, signDir });

  assert.equal(res1.mode, 'local-cert');
  assert.equal(res1.adhoc, false);
  assert.equal(res2.adhoc, false);
  assert.equal(res1.dr, res2.dr, '不同内容与版本的两次构建必须产生完全一致的 DR');
  assert.ok(!/\bcdhash\b/i.test(res1.dr), '稳定签名的 DR 不能包含易变的 cdhash');

  const reqOnly = res1.dr.split('=>')[1]!.trim();
  execFileSync('codesign', ['--verify', '--strict', `-R=${reqOnly}`, v2], { stdio: 'pipe' });

  const helperSig = mod.inspectSignature(join(v2, 'Contents', 'Resources', 'app', 'bin', 'antevoro-perception'));
  assert.equal(helperSig.adhoc, false, '包内感知助手同样具备稳定 DR');

  // 对照：显式 --ad-hoc 时 DR 绑 cdhash 且跨构建变化
  const ad1 = makeFakeApp('Ad1.app', '0.0.5', 'a');
  const ad2 = makeFakeApp('Ad2.app', '0.0.6', 'b');
  const adRes1 = mod.signAppBundle(ad1, { adHoc: true, env: {}, signDir });
  const adRes2 = mod.signAppBundle(ad2, { adHoc: true, env: {}, signDir });
  assert.equal(adRes1.adhoc, true);
  assert.notEqual(adRes1.dr, adRes2.dr);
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

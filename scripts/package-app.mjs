#!/usr/bin/env node
// 打安装包：把仓库运行时装进 Electron 应用壳，生成 build/Antevoro.app 和 Antevoro-<版本>-arm64.dmg（ad-hoc 签名，本机可跑）。
// 打包后的 node 就是应用自己的可执行文件（ELECTRON_RUN_AS_NODE 模式）；codex 和感知助手也随包带上，装机的人不需要装别的。
// 用法：node scripts/package-app.mjs [--zip]

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const electronApp = join(root, 'node_modules', 'electron', 'dist', 'Electron.app');
const build = join(root, 'build');
const app = join(build, 'Antevoro.app');
const contents = join(app, 'Contents');
const resources = join(contents, 'Resources');
const appDir = join(resources, 'app');
const zip = process.argv.includes('--zip');

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });

// 跑模型用的 codex：从 PATH 上的 codex 找到它实际跑的平台二进制（npm 包里的 Rust 可执行文件）
const TRIPLE = 'aarch64-apple-darwin';
function codexSource() {
  if (process.env.ANTEVORO_CODEX_SRC) return process.env.ANTEVORO_CODEX_SRC;
  let p;
  try { p = execFileSync('which', ['codex'], { encoding: 'utf8' }).trim(); } catch { return null; }
  if (!p) return null;
  const real = realpathSync(p);
  if (!real.endsWith('.js')) return real;
  const pkgRoot = dirname(dirname(real));   // …/node_modules/@openai/codex
  return [
    join(pkgRoot, 'node_modules', '@openai', 'codex-darwin-arm64', 'vendor', TRIPLE, 'bin', 'codex'),
    join(pkgRoot, 'vendor', TRIPLE, 'bin', 'codex'),
  ].find((c) => existsSync(c)) ?? null;
}

if (!existsSync(electronApp)) {
  console.error('找不到 node_modules 里的 Electron：先在仓库里 pnpm install');
  process.exit(1);
}

// 1. 界面构建
run(join(root, 'node_modules', '.bin', 'vite'), ['build', '-c', join(root, 'src', 'desktop', 'ui', 'vite.config.ts'), '--logLevel', 'error'], { cwd: root });
if (!existsSync(join(root, 'dist', 'desktop', 'index.html'))) {
  console.error('界面没构建出来：dist/desktop/index.html 不存在');
  process.exit(1);
}

// 2. 壳 + 改名 + Info.plist
rmSync(build, { recursive: true, force: true });
mkdirSync(build, { recursive: true });
console.log('复制 Electron 壳…');
// ditto 保留框架里的符号链接与元数据；cpSync 会把链接展开成指向源目录的绝对路径，签名会因此失败
run('ditto', [electronApp, app]);
renameSync(join(contents, 'MacOS', 'Electron'), join(contents, 'MacOS', 'Antevoro'));
const plist = join(contents, 'Info.plist');
const plistSet = (key, value) => {
  try { execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist], { stdio: 'pipe' }); }
  catch { execFileSync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${value}`, plist], { stdio: 'pipe' }); }
};
plistSet('CFBundleExecutable', 'Antevoro');
plistSet('CFBundleName', 'Antevoro');
plistSet('CFBundleDisplayName', 'Antevoro');
plistSet('CFBundleIdentifier', 'co.antevoro.app');
plistSet('CFBundleShortVersionString', version);
plistSet('CFBundleVersion', version);
plistSet('CFBundleIconFile', 'AppIcon');
rmSync(join(resources, 'default_app.asar'), { force: true });

// 3. 图标
console.log('生成图标…');
const iconset = join(build, 'AppIcon.iconset');
mkdirSync(iconset);
const icon = join(root, 'assets', 'icon.png');
for (const size of [16, 32, 128, 256, 512]) {
  execFileSync('sips', ['-z', String(size), String(size), icon, '--out', join(iconset, `icon_${size}x${size}.png`)], { stdio: 'pipe' });
  execFileSync('sips', ['-z', String(size * 2), String(size * 2), icon, '--out', join(iconset, `icon_${size}x${size}@2x.png`)], { stdio: 'pipe' });
}
run('iconutil', ['-c', 'icns', iconset, '-o', join(resources, 'AppIcon.icns')]);
rmSync(iconset, { recursive: true, force: true });

// 4. 应用运行时：壳脚本 + 源码 + 章程 + 插件 + 感知助手源码 + 内置资源 + 运行时依赖
console.log('装入运行时…');
mkdirSync(appDir, { recursive: true });
const copy = (from, to = join(appDir, from)) => cpSync(join(root, from), to, { recursive: true });
copy('src');
copy('charter');
copy('plugins');
copy('perception');
copy('assets');
copy('dist', join(appDir, 'dist'));
mkdirSync(join(appDir, 'shell'));
for (const f of ['main.cjs', 'bridge.cjs', 'control.cjs', 'prefs.cjs', 'preload.cjs', 'updater.cjs']) cpSync(join(root, 'src', 'desktop', 'shell', f), join(appDir, 'shell', f));
mkdirSync(join(appDir, 'bin'));
cpSync(join(root, 'bin', 'antevoro'), join(appDir, 'bin', 'antevoro'));
execFileSync('chmod', ['755', join(appDir, 'bin', 'antevoro')]);

// 运行时只用这两个外部依赖（其余是界面构建期依赖，已被 vite 打进 dist）。
// pnpm 不提升传递依赖：从包自身的解析位置找它的依赖目录
const pkgDir = (name, from = root) => {
  const req = createRequire(join(from, 'package.json'));
  let d = dirname(req.resolve(name));
  while (!existsSync(join(d, 'package.json'))) d = dirname(d);
  return d;
};
const copyPkg = (name, from) => cpSync(pkgDir(name, from), join(appDir, 'node_modules', name), { recursive: true, dereference: true });
mkdirSync(join(appDir, 'node_modules'));
copyPkg('better-sqlite3');
const ajvDir = pkgDir('ajv');
copyPkg('ajv');
for (const dep of ['fast-deep-equal', 'fast-uri', 'json-schema-traverse', 'require-from-string']) copyPkg(dep, ajvDir);

writeFileSync(join(appDir, 'package.json'), `${JSON.stringify({ name: 'antevoro', productName: 'Antevoro', version, private: true, type: 'module', main: 'shell/main.cjs' }, null, 2)}\n`);

// 4b. 内置 codex：装机的人不必自己装 Codex CLI
const codex = codexSource();
if (codex) {
  cpSync(codex, join(appDir, 'bin', 'codex'));
  execFileSync('chmod', ['755', join(appDir, 'bin', 'codex')]);
  console.log(`内置 codex：${codex}（${Math.round(statSync(codex).size / 1e6)} MB）`);
} else {
  console.warn('没找到 codex 二进制（which codex）：安装包会退回用 PATH 里的 codex');
}

// 4c. 预编译感知助手：装机的人不用装 Xcode 命令行工具
try {
  const swiftFiles = ['perception/main.swift', 'perception/desktop.swift', 'perception/look.swift'].map((f) => join(root, f));
  const sdk = execFileSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8' }).trim();
  const helper = join(appDir, 'bin', 'antevoro-perception');
  execFileSync('xcrun', ['--sdk', 'macosx', 'swiftc', '-O', '-sdk', sdk, '-o', helper, ...swiftFiles], { stdio: 'inherit' });
  const h = createHash('sha256');
  for (const f of swiftFiles) h.update(readFileSync(f));
  writeFileSync(`${helper}.hash`, h.digest('hex'));
  console.log('预编译感知助手');
} catch {
  console.warn('感知助手没预编译成（需要 Xcode 命令行工具）：装机后第一次启动要自己编译');
}

// 4d. 第三方许可证（再分发要带）
const licDir = join(appDir, 'THIRD_PARTY_LICENSES');
mkdirSync(licDir, { recursive: true });
const lic = (from, to) => { if (existsSync(from)) cpSync(from, join(licDir, to)); };
lic(join(root, 'node_modules', 'electron', 'LICENSE'), 'electron-LICENSE');
lic(join(root, 'node_modules', 'better-sqlite3', 'LICENSE'), 'better-sqlite3-LICENSE');
lic(join(root, 'node_modules', 'ajv', 'LICENSE'), 'ajv-LICENSE');
lic(join(root, 'scripts', 'licenses', 'Apache-2.0.txt'), 'Apache-2.0.txt');
writeFileSync(join(licDir, 'THIRD_PARTY_NOTICES.md'), [
  'This application bundles the following third-party components:', '',
  '- Electron (MIT) — electron-LICENSE',
  '- Codex CLI (Apache-2.0, Copyright OpenAI, https://github.com/openai/codex) — Apache-2.0.txt',
  '- better-sqlite3 (MIT) — better-sqlite3-LICENSE',
  '- ajv (MIT) — ajv-LICENSE', '',
].join('\n'));

// 5. 签名（本机 ad-hoc）：拷壳改名后原签名失效，重签一次
console.log('签名…');
run('codesign', ['--force', '--deep', '--sign', '-', app]);

// 6. 安装包：DMG 里把应用和「应用程序」快捷方式放在一起，拖进去就装好
const stage = join(build, 'dmg-stage');
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage);
renameSync(app, join(stage, 'Antevoro.app'));
symlinkSync('/Applications', join(stage, 'Applications'));
const dmgName = `Antevoro-${version}-arm64.dmg`;
const dmg = join(build, dmgName);
run('hdiutil', ['create', '-volname', `Antevoro ${version}`, '-srcfolder', stage, '-ov', '-format', 'UDZO', dmg]);
renameSync(join(stage, 'Antevoro.app'), app);
rmSync(stage, { recursive: true, force: true });
const dmgSha = execFileSync('shasum', ['-a', '256', dmgName], { cwd: build, encoding: 'utf8' });
writeFileSync(`${dmg}.sha256`, dmgSha);
console.log(dmg);
console.log(`${dmg}.sha256`);

if (zip) {
  const out = join(build, `Antevoro-${version}-arm64.zip`);
  console.log('压缩…');
  run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, out]);
  console.log(out);
}

const mb = Math.round(Number(execFileSync('du', ['-sm', app], { encoding: 'utf8' }).split('\t')[0]));
console.log(`\n完成：${app}（${mb} MB，版本 ${version}）`);

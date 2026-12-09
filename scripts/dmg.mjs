// macOS DMG 安装包构建：从 SVG 生成 HiDPI 背景图，用 Finder 配置拖拽窗口布局与卷图标，再压缩为只读 UDZO 镜像。

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export const DMG_LAYOUT = {
  width: 560,
  height: 340,
  titleBarHeight: 28,
  windowLeft: 240,
  windowTop: 180,
  iconSize: 112,
  textSize: 13,
  appPos: [152, 154],
  appsPos: [408, 154],
};

const BG_DIR = '.background';
const BG_FILE = 'background.tiff';

function escAppleScript(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function buildFinderAppleScript({ mountPoint, appName = 'Antevoro.app', appsName = 'Applications', layout = DMG_LAYOUT }) {
  const { width, height, titleBarHeight, windowLeft, windowTop, iconSize, textSize, appPos, appsPos } = layout;
  const right = windowLeft + width;
  const bottom = windowTop + height + titleBarHeight;
  const diskRef = `(POSIX file "${escAppleScript(mountPoint)}" as alias)`;
  return [
    'tell application "Finder"',
    `  set dmgDisk to disk ${diskRef}`,
    '  open dmgDisk',
    '  set win to container window of dmgDisk',
    '  set current view of win to icon view',
    '  set toolbar visible of win to false',
    '  set statusbar visible of win to false',
    '  set pathbar visible of win to false',
    '  set sidebar width of win to 0',
    `  set the bounds of win to {${windowLeft}, ${windowTop}, ${right}, ${bottom}}`,
    '  set viewOptions to the icon view options of win',
    '  set arrangement of viewOptions to not arranged',
    `  set icon size of viewOptions to ${iconSize}`,
    `  set text size of viewOptions to ${textSize}`,
    `  set background picture of viewOptions to file "${BG_DIR}:${BG_FILE}" of dmgDisk`,
    `  set position of item "${escAppleScript(appName)}" of win to {${appPos[0]}, ${appPos[1]}}`,
    `  set position of item "${escAppleScript(appsName)}" of win to {${appsPos[0]}, ${appsPos[1]}}`,
    '  update dmgDisk without registering applications',
    '  delay 1',
    '  close win',
    '  open dmgDisk',
    '  set win to container window of dmgDisk',
    `  set the bounds of win to {${windowLeft}, ${windowTop}, ${right}, ${bottom}}`,
    '  delay 1',
    '  close win',
    'end tell',
  ].join('\n');
}

/** 用内置 Electron 按 2x 目标像素直接矢量渲染 SVG，再下采样生成 1x 并合成标准 macOS HiDPI TIFF */
export function renderDmgBackground({ svgPath, outTiffPath, workDir, electronBin }) {
  const absSvg = resolve(svgPath);
  const absOut = resolve(outTiffPath);
  const absWork = resolve(workDir);
  mkdirSync(absWork, { recursive: true });
  const png2x = join(absWork, 'bg@2x.png');
  const png1x = join(absWork, 'bg.png');
  const renderScript = join(absWork, 'render-bg.cjs');
  const svg = readFileSync(absSvg, 'utf8');
  const w1 = DMG_LAYOUT.width;
  const h1 = DMG_LAYOUT.height;
  const w2 = w1 * 2;
  const h2 = h1 * 2;
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>*{margin:0;padding:0;box-sizing:border-box}html,body{width:${w2}px;height:${h2}px;overflow:hidden;background:#ffffff}svg{display:block;width:${w2}px;height:${h2}px;text-rendering:geometricPrecision}</style></head><body>${svg}</body></html>`;
  const htmlPath = join(absWork, 'bg-2x.html');
  writeFileSync(htmlPath, html);
  writeFileSync(renderScript, [
    "const { app, BrowserWindow } = require('electron');",
    "const { writeFileSync } = require('node:fs');",
    'app.whenReady().then(async () => {',
    '  try {',
    `    const win = new BrowserWindow({ width: ${w2}, height: ${h2}, useContentSize: true, show: false, frame: false, webPreferences: { offscreen: true } });`,
    `    await win.loadFile(${JSON.stringify(htmlPath)});`,
    '    await new Promise((r) => setTimeout(r, 150));',
    '    const img = await win.webContents.capturePage();',
    '    const buf = img.toPNG();',
    '    const pxW = buf.readUInt32BE(16);',
    '    const pxH = buf.readUInt32BE(20);',
    '    win.destroy();',
    `    if (pxW !== ${w2} || pxH !== ${h2}) throw new Error(\`Expected ${w2}x${h2}, got \${pxW}x\${pxH}\`);`,
    `    writeFileSync(${JSON.stringify(png2x)}, buf);`,
    '    app.exit(0);',
    '  } catch (e) { console.error(e); app.exit(1); }',
    '});',
  ].join('\n'));

  execFileSync(electronBin, [renderScript], { stdio: 'pipe', timeout: 30_000 });
  if (!existsSync(png2x)) throw new Error('渲染 DMG 背景图失败：未生成 2x PNG');

  // 2x 原图仅标 144 DPI（绝不重采样），1x 由 2x 超采样下缩并标 72 DPI，再用 tiffutil 合成 HiDPI TIFF
  execFileSync('sips', ['-s', 'dpiWidth', '144', '-s', 'dpiHeight', '144', png2x], { stdio: 'pipe' });
  execFileSync('sips', ['-z', String(h1), String(w1), png2x, '--out', png1x], { stdio: 'pipe' });
  execFileSync('sips', ['-s', 'dpiWidth', '72', '-s', 'dpiHeight', '72', png1x], { stdio: 'pipe' });
  mkdirSync(dirname(absOut), { recursive: true });
  execFileSync('tiffutil', ['-cathidpicheck', png1x, png2x, '-out', absOut], { stdio: 'pipe' });
  return absOut;
}

function parseAttachOutput(text) {
  let device = '';
  let mountPoint = '';
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('/dev/disk')) continue;
    const cols = trimmed.split('\t').map((c) => c.trim()).filter(Boolean);
    if (!device) device = cols[0];
    const vol = cols.find((c) => c.startsWith('/Volumes/'));
    if (vol) mountPoint = vol;
  }
  return { device, mountPoint };
}

function detachVolume(device, mountPoint) {
  const target = device || mountPoint;
  if (!target) return;
  for (let i = 0; i < 3; i++) {
    try {
      execFileSync('hdiutil', ['detach', target], { stdio: 'pipe' });
      return;
    } catch {
      execFileSync('sleep', ['1']);
    }
  }
  try { execFileSync('hdiutil', ['detach', '-force', target], { stdio: 'pipe' }); } catch { /* ignore */ }
}

function applyVolumeIcon(mountPoint, cachedIcnsPath) {
  if (!cachedIcnsPath || !existsSync(cachedIcnsPath)) return;
  const target = join(mountPoint, '.VolumeIcon.icns');
  cpSync(cachedIcnsPath, target);
  try {
    execFileSync('xcrun', ['SetFile', '-c', 'icnC', target], { stdio: 'pipe' });
    execFileSync('xcrun', ['SetFile', '-a', 'V', target], { stdio: 'pipe' });
    execFileSync('xcrun', ['SetFile', '-a', 'C', mountPoint], { stdio: 'pipe' });
  } catch { /* SetFile 不可用时跳过自定义卷标 */ }
}

function hidePath(target) {
  try { execFileSync('xcrun', ['SetFile', '-a', 'V', target], { stdio: 'pipe' }); } catch { /* ignore */ }
}

/**
 * 构建带精美 Finder 拖拽布局的 macOS DMG
 * @param {{
 *   appPath: string,
 *   dmgPath: string,
 *   volumeName: string,
 *   workDir: string,
 *   backgroundSvg: string,
 *   volumeIconIcns?: string,
 *   electronBin: string,
 * }} opts
 */
export function buildDmg(opts) {
  const appPath = resolve(opts.appPath);
  const dmgPath = resolve(opts.dmgPath);
  const workDir = resolve(opts.workDir);
  const backgroundSvg = resolve(opts.backgroundSvg);
  const volumeIconIcns = opts.volumeIconIcns ? resolve(opts.volumeIconIcns) : undefined;
  const { volumeName, electronBin } = opts;
  const appName = basename(appPath);
  const stage = join(workDir, 'dmg-stage');
  const bgWork = join(workDir, 'dmg-bg');
  const rwDmg = join(workDir, 'rw-temp.dmg');

  rmSync(stage, { recursive: true, force: true });
  rmSync(bgWork, { recursive: true, force: true });
  rmSync(rwDmg, { force: true });
  rmSync(dmgPath, { force: true });
  mkdirSync(stage, { recursive: true });

  const bgTiff = join(stage, BG_DIR, BG_FILE);
  let hasBackground = false;
  if (existsSync(backgroundSvg)) {
    try {
      renderDmgBackground({ svgPath: backgroundSvg, outTiffPath: bgTiff, workDir: bgWork, electronBin });
      hasBackground = existsSync(bgTiff);
    } catch (e) {
      console.warn(`渲染 DMG 背景图失败，将使用默认样式：${e instanceof Error ? e.message : e}`);
    }
  }

  // 卷图标通常位于 appPath 内部：先暂存到 bgWork，待 Finder 写完 .DS_Store 后再写入挂载卷（避免被 Finder update 清掉）
  let cachedVolIcon = null;
  if (volumeIconIcns && existsSync(volumeIconIcns)) {
    mkdirSync(bgWork, { recursive: true });
    cachedVolIcon = join(bgWork, 'VolumeIcon.icns');
    cpSync(volumeIconIcns, cachedVolIcon);
  }

  renameSync(appPath, join(stage, appName));
  symlinkSync('/Applications', join(stage, 'Applications'));

  let device = '';
  let mountPoint = '';
  try {
    const appMb = Number(execFileSync('du', ['-sm', stage], { encoding: 'utf8' }).split('\t')[0]) || 300;
    const sizeMb = Math.max(appMb + 80, Math.ceil(appMb * 1.2));

    // 先建可写 HFS+ 镜像，方便 Finder 写入 .DS_Store 布局与卷图标
    execFileSync('hdiutil', [
      'create', '-srcfolder', stage, '-volname', volumeName,
      '-fs', 'HFS+', '-fsargs', '-c c=64,a=16,e=16',
      '-format', 'UDRW', '-size', `${sizeMb}m`, rwDmg,
    ], { stdio: 'inherit' });

    const attached = execFileSync('hdiutil', ['attach', '-readwrite', '-noverify', '-noautoopen', rwDmg], { encoding: 'utf8' });
    ({ device, mountPoint } = parseAttachOutput(attached));
    if (!mountPoint) throw new Error(`挂载临时 DMG 失败：\n${attached}`);

    if (hasBackground) {
      try {
        const script = buildFinderAppleScript({ mountPoint, appName, appsName: 'Applications' });
        execFileSync('osascript', ['-'], { input: script, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000 });
        for (let i = 0; i < 10 && !existsSync(join(mountPoint, '.DS_Store')); i++) {
          execFileSync('sleep', ['0.5']);
        }
        execFileSync('sync');
      } catch (e) {
        console.warn(`Finder 布局配置未生效（可能在无桌面环境运行），保留基础 DMG：${e instanceof Error ? e.message : e}`);
      }
      hidePath(join(mountPoint, BG_DIR));
    }

    // Finder 关闭窗口后再写卷图标与自定义图标标志，确保 .VolumeIcon.icns 和 FinderInfo 完整保留
    applyVolumeIcon(mountPoint, cachedVolIcon);

    try { execFileSync('chmod', ['-Rf', 'go-w', mountPoint], { stdio: 'ignore' }); } catch { /* ignore */ }
    execFileSync('sync');
    detachVolume(device, mountPoint);
    device = '';
    mountPoint = '';

    execFileSync('hdiutil', ['convert', rwDmg, '-format', 'UDZO', '-imagekey', 'zlib-level=9', '-o', dmgPath], { stdio: 'inherit' });
  } finally {
    if (device || mountPoint) detachVolume(device, mountPoint);
    if (existsSync(join(stage, appName))) renameSync(join(stage, appName), appPath);
    rmSync(stage, { recursive: true, force: true });
    rmSync(bgWork, { recursive: true, force: true });
    rmSync(rwDmg, { force: true });
  }

  return { dmgPath, bytes: statSync(dmgPath).size, styled: hasBackground };
}

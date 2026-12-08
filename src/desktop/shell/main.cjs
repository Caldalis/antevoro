// @ts-check
const { app, BrowserWindow, dialog, ipcMain, nativeTheme, screen, shell } = require('electron');
const { existsSync, readFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// 打包后的应用：根目录在 Resources/app（壳的上一级），跑 TypeScript 的 node 就是应用自己的可执行文件
if (app.isPackaged) {
  process.env.ANTEVORO_ROOT ||= path.join(__dirname, '..');
  process.env.ANTEVORO_NODE ||= process.execPath;
}
const { startBridge, ROOT } = require('./bridge.cjs');
const { desktopSocketPath, parseRouteArg, startControlServer } = require('./control.cjs');
const prefsFile = require('./prefs.cjs');
const { createUpdater } = require('./updater.cjs');

// Antevoro 的桌面壳：单实例窗口加桥接进程。界面是 dist/desktop 里构建好的静态页面；
// 所有数据经桥接进程（bridge/main.ts）来，壳只转发，另开一个控制 socket 供菜单栏和 CLI 唤起跳转。

const UI = path.join(ROOT, 'dist', 'desktop', 'index.html');
const ICON = path.join(ROOT, 'assets', 'icon.png');

app.setName('Antevoro');
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

/** @type {BrowserWindow | null} */
let win = null;
/** @type {import('./prefs.cjs').Prefs} */
let prefs;
let ready = false;
let quitting = false;
let pendingRoute = parseRouteArg(process.argv);
/** @type {{ stop(): void } | null} */
let control = null;

/** @type {{ call(m: string, p: unknown): Promise<unknown>, stop(): void } | null} */
let bridge = null;
/** @type {ReturnType<typeof createUpdater> | null} */
let updater = null;
const isZh = () => prefs?.language === 'zh';

function readAppVersion() {
  try {
    const v = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
    if (typeof v === 'string' && v.trim()) return v.trim();
  } catch { /* fallback to Electron app version */ }
  return app.getVersion();
}

const paper = () => prefsFile.paperColor(prefs?.palette, nativeTheme.shouldUseDarkColors);

/** 确保上次记住的位置仍在某块可见屏幕内，避免外接屏拔掉后窗口跑出视野 */
function initialBounds() {
  const saved = prefsFile.loadBounds();
  if (!saved) return { width: 1200, height: 800 };
  if (typeof saved.x !== 'number' || typeof saved.y !== 'number') return { width: saved.width, height: saved.height };
  const visible = screen.getAllDisplays().some(({ workArea: a }) =>
    saved.x + saved.width > a.x + 80 && saved.x < a.x + a.width - 80 &&
    saved.y + saved.height > a.y + 80 && saved.y < a.y + a.height - 80,
  );
  return visible ? saved : { width: saved.width, height: saved.height };
}

/** @param {string} route */
function createWindow(route) {
  ready = false;
  pendingRoute = '';
  const initial = route || '';
  const bounds = initialBounds();
  win = new BrowserWindow({
    ...bounds, minWidth: 940, minHeight: 620,
    title: 'Antevoro',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 17 },
    backgroundColor: paper(),
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  let saveTimer = null;
  const rememberBounds = () => {
    if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    prefsFile.saveBounds(win.getBounds());
  };
  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(rememberBounds, 300);
  };
  win.on('resize', scheduleSave);
  win.on('move', scheduleSave);
  // macOS 上点关闭按钮先隐藏窗口常驻后台，再次从 Dock 或菜单栏唤起可秒开，⌘Q 才真正退出
  win.on('close', (e) => {
    if (saveTimer) clearTimeout(saveTimer);
    rememberBounds();
    if (process.platform === 'darwin' && !quitting && win && !win.isDestroyed()) {
      e.preventDefault();
      win.hide();
    }
  });
  // 这个窗口只显示本地界面：不跳转、不开新窗口；外部链接交给系统浏览器
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//.test(url)) void shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('did-finish-load', () => {
    ready = true;
    if (pendingRoute && win && !win.isDestroyed()) {
      const next = pendingRoute;
      pendingRoute = '';
      win.webContents.send('antevoro:navigate', next);
    }
  });
  win.once('ready-to-show', () => {
    if (!win || win.isDestroyed()) return;
    win.show();
    app.focus({ steal: true });
    win.focus();
  });
  win.on('closed', () => { if (saveTimer) clearTimeout(saveTimer); win = null; ready = false; });
  void win.loadFile(UI, initial ? { hash: initial } : undefined);
}

/** @param {string} route */
function focusAndNavigate(route) {
  if (!app.isReady()) { if (route) pendingRoute = route; return; }
  if (!win || win.isDestroyed()) { createWindow(route); return; }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  if (typeof app.show === 'function') app.show();
  app.focus({ steal: true });
  win.focus();
  if (route) {
    if (ready) win.webContents.send('antevoro:navigate', route);
    else pendingRoute = route;
  }
}

ipcMain.handle('antevoro:call', async (_e, method, params) => {
  try {
    if (!bridge) throw new Error(isZh() ? '后台进程还没起来' : 'Background process is not ready yet');
    return { ok: true, result: await bridge.call(String(method), params ?? null) };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
});

// 界面一加载就要偏好（画第一帧之前），所以这一个是同步的
ipcMain.on('antevoro:prefs:get', (e) => { e.returnValue = { prefs, dark: nativeTheme.shouldUseDarkColors }; });

ipcMain.handle('antevoro:prefs:set', async (_e, patch) => {
  const prevLang = prefs?.language;
  prefs = prefsFile.save({ ...prefs, ...(patch && typeof patch === 'object' ? patch : {}) });
  nativeTheme.themeSource = prefs.theme;
  if (win && !win.isDestroyed()) win.setBackgroundColor(paper());
  if (bridge && prefs.language !== prevLang) {
    try { await bridge.call('language.set', { language: prefs.language }); } catch { /* ignore if bridge restarting */ }
  }
  return { prefs, dark: nativeTheme.shouldUseDarkColors };
});

// 只开三个固定的位置，路径由桥接进程给，界面传不了任意路径
ipcMain.handle('antevoro:open', async (_e, what) => {
  if (!bridge) return isZh() ? '后台进程还没起来' : 'Background process is not ready yet';
  /** @type {any} */
  const from = what === 'config' ? await bridge.call('config.get', null) : what === 'log' ? await bridge.call('service.get', null) : await bridge.call('overview', null);
  const target = what === 'config' ? from.path : what === 'log' ? from.log : from.home;
  if (typeof target !== 'string' || !existsSync(target)) return isZh() ? `${target} 不存在` : `${target} does not exist`;
  return shell.openPath(target);
});

// 原生目录选择器：用来选工作区目录，不必手敲路径
ipcMain.handle('antevoro:pickDir', async () => {
  const opts = /** @type {import('electron').OpenDialogOptions} */ ({ title: isZh() ? '选择工作区目录' : 'Choose Workspace Folder', properties: ['openDirectory', 'createDirectory'] });
  const res = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  const picked = !res.canceled ? res.filePaths[0] : null;
  if (!picked) return null;
  const home = os.homedir();
  return picked === home ? '~' : picked.startsWith(`${home}${path.sep}`) ? `~/${picked.slice(home.length + 1)}` : picked;
});

ipcMain.handle('antevoro:update:get', () => updater?.getState() ?? null);
ipcMain.handle('antevoro:update:check', () => updater ? updater.check({ manual: true }) : null);
ipcMain.handle('antevoro:update:download', () => updater ? updater.download() : null);
ipcMain.handle('antevoro:update:cancel', () => updater?.cancelDownload() ?? null);
ipcMain.handle('antevoro:update:open', () => updater ? updater.openInstaller() : { ok: false, error: 'Updater not ready' });
ipcMain.handle('antevoro:update:reveal', () => updater ? updater.revealInstaller() : false);
ipcMain.handle('antevoro:update:openRelease', () => updater ? updater.openReleasePage() : false);
ipcMain.handle('antevoro:update:setAutoCheck', (_e, enabled) => updater ? updater.setAutoCheck(!!enabled) : null);
ipcMain.handle('antevoro:update:skip', (_e, version) => updater ? updater.skipVersion(version) : null);
ipcMain.handle('antevoro:update:dismiss', () => updater?.dismiss() ?? null);

app.on('second-instance', (_e, argv) => focusAndNavigate(parseRouteArg(argv)));
app.whenReady().then(() => {
  if (!existsSync(UI)) { console.error(`UI build missing: run pnpm desktop:build first (${UI} not found)`); app.exit(1); return; }
  prefs = prefsFile.load();
  nativeTheme.themeSource = prefs.theme;
  bridge = startBridge({
    getLang: () => prefs?.language || 'en',
    onEvent: (e) => { if (win && !win.isDestroyed()) win.webContents.send('antevoro:event', e); },
  });
  void bridge.call('language.set', { language: prefs.language }).catch(() => {});
  nativeTheme.on('updated', () => { if (win && !win.isDestroyed()) win.setBackgroundColor(paper()); });
  // 没打包成 .app，Dock 里默认是 Electron 的图标，换成自己的
  if (app.dock && existsSync(ICON)) app.dock.setIcon(ICON);
  control = startControlServer(desktopSocketPath(), (route) => focusAndNavigate(route));
  let downloadsDir;
  try { downloadsDir = app.getPath('downloads'); } catch { downloadsDir = app.getPath('temp'); }
  updater = createUpdater({
    currentVersion: readAppVersion(),
    packaged: app.isPackaged,
    userDataDir: app.getPath('userData'),
    downloadsDir,
    apiUrl: process.env.ANTEVORO_UPDATE_URL || undefined,
    openPath: (p) => shell.openPath(p),
    revealPath: (p) => shell.showItemInFolder(p),
    openExternal: (url) => shell.openExternal(url),
    onChange: (next) => { if (win && !win.isDestroyed()) win.webContents.send('antevoro:update', next); },
  });
  updater.start();
  createWindow(pendingRoute);
  app.on('activate', () => focusAndNavigate(''));
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => { quitting = true; updater?.stop(); control?.stop(); bridge?.stop(); });

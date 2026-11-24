// @ts-check
const { app, BrowserWindow, ipcMain, nativeTheme, shell } = require('electron');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { startBridge, ROOT } = require('./bridge.cjs');
const { desktopSocketPath, parseRouteArg, startControlServer } = require('./control.cjs');
const prefsFile = require('./prefs.cjs');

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
let pendingRoute = parseRouteArg(process.argv);
/** @type {{ stop(): void } | null} */
let control = null;

const bridge = startBridge({ onEvent: (e) => { if (win && !win.isDestroyed()) win.webContents.send('antevoro:event', e); } });

const paper = () => prefsFile.PAPER[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];

/** @param {string} route */
function createWindow(route) {
  ready = false;
  pendingRoute = '';
  const initial = route || '';
  win = new BrowserWindow({
    width: 1200, height: 800, minWidth: 940, minHeight: 620,
    title: 'Antevoro',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    backgroundColor: paper(),
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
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
  win.on('closed', () => { win = null; ready = false; });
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
  try { return { ok: true, result: await bridge.call(String(method), params ?? null) }; }
  catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
});

// 界面一加载就要偏好（画第一帧之前），所以这一个是同步的
ipcMain.on('antevoro:prefs:get', (e) => { e.returnValue = { prefs, dark: nativeTheme.shouldUseDarkColors }; });

ipcMain.handle('antevoro:prefs:set', (_e, patch) => {
  prefs = prefsFile.save({ ...prefs, ...(patch && typeof patch === 'object' ? patch : {}) });
  nativeTheme.themeSource = prefs.theme;
  return { prefs, dark: nativeTheme.shouldUseDarkColors };
});

// 只开三个固定的位置，路径由桥接进程给，界面传不了任意路径
ipcMain.handle('antevoro:open', async (_e, what) => {
  /** @type {any} */
  const from = what === 'config' ? await bridge.call('config.get', null) : what === 'log' ? await bridge.call('service.get', null) : await bridge.call('overview', null);
  const target = what === 'config' ? from.path : what === 'log' ? from.log : from.home;
  if (typeof target !== 'string' || !existsSync(target)) return `${target} 不存在`;
  return shell.openPath(target);
});

app.on('second-instance', (_e, argv) => focusAndNavigate(parseRouteArg(argv)));
app.whenReady().then(() => {
  if (!existsSync(UI)) { console.error(`界面还没构建：先运行 pnpm desktop:build（找不到 ${UI}）`); app.exit(1); return; }
  prefs = prefsFile.load();
  nativeTheme.themeSource = prefs.theme;
  nativeTheme.on('updated', () => { if (win && !win.isDestroyed()) win.setBackgroundColor(paper()); });
  // 没打包成 .app，Dock 里默认是 Electron 的图标，换成自己的
  if (app.dock && existsSync(ICON)) app.dock.setIcon(ICON);
  control = startControlServer(desktopSocketPath(), (route) => focusAndNavigate(route));
  createWindow(pendingRoute);
  app.on('activate', () => { if (!win) createWindow(''); });
});
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => { control?.stop(); bridge.stop(); });

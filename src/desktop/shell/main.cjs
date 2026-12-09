// @ts-check
const { app, BrowserWindow, dialog, ipcMain, nativeTheme, screen, shell } = require('electron');
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, rmSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// 打包后的应用：根目录在 Resources/app（壳的上一级），跑 TypeScript 的 node 就是应用自己的可执行文件
if (app.isPackaged) {
  process.env.ANTEVORO_ROOT ||= path.join(__dirname, '..');
  process.env.ANTEVORO_NODE ||= process.execPath;
}
const { startBridge, ROOT } = require('./bridge.cjs');
const { desktopSocketPath, parseRouteArg, startControlServer } = require('./control.cjs');
const { installAppMenu } = require('./menu.cjs');
const { createNotifier, dockBadgeText, notifySocketPath, startNotifyServer } = require('./notify.cjs');
const prefsFile = require('./prefs.cjs');
const { createTray } = require('./tray.cjs');
const { createUpdater } = require('./updater.cjs');

// Antevoro 的桌面壳：单实例窗口、原生菜单栏托盘与桥接进程。界面是 dist/desktop 里构建好的静态页面；
// 所有数据经桥接进程（bridge/main.ts）来，壳只转发，另开一个控制 socket 供 CLI 唤起跳转。

const UI = path.join(ROOT, 'dist', 'desktop', 'index.html');
const ICON = path.join(ROOT, 'assets', 'icon.png');
const TRAY_ICON = path.join(ROOT, 'assets', 'menubar.png');
const LAUNCH_AGENT_LABEL = 'co.antevoro.daemon';
const LAUNCH_AGENT_PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);

app.setName('Antevoro');
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
}

/** @type {BrowserWindow | null} */
let win = null;
/** @type {import('./prefs.cjs').Prefs} */
let prefs;
let ready = false;
let quitting = false;
let quitReady = false;
let quitInFlight = false;
let pendingRoute = parseRouteArg(process.argv);
/** @type {{ stop(): void } | null} */
let control = null;
/** @type {{ stop(): void } | null} */
let notifyServer = null;
/** @type {ReturnType<typeof createNotifier> | null} */
let notifier = null;
let lastDockBadge = '';

/** @type {{ call(m: string, p: unknown): Promise<unknown>, stop(): void } | null} */
let bridge = null;
/** @type {ReturnType<typeof createUpdater> | null} */
let updater = null;
/** @type {ReturnType<typeof createTray> | null} */
let tray = null;

const isZh = () => prefs?.language === 'zh';

function readAppVersion() {
  try {
    const v = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
    if (typeof v === 'string' && v.trim()) return v.trim();
  } catch { /* fallback to Electron app version */ }
  return app.getVersion();
}

const paper = () => prefsFile.paperColor(prefs?.palette, nativeTheme.shouldUseDarkColors);

/** @param {Promise<unknown>} p @param {number} ms */
function withTimeout(p, ms) {
  return Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

function fallbackStopLaunchd() {
  try {
    execFileSync('launchctl', ['bootout', `gui/${os.userInfo().uid}/${LAUNCH_AGENT_LABEL}`], { stdio: 'ignore' });
  } catch { /* not loaded */ }
  try {
    if (existsSync(LAUNCH_AGENT_PLIST)) rmSync(LAUNCH_AGENT_PLIST, { force: true });
  } catch { /* ignore */ }
}

/** @returns {Promise<boolean>} */
async function hasActiveBackground() {
  if (bridge) {
    try {
      const state = /** @type {{ daemonUp?: boolean, serviceInstalled?: boolean } | null} */ (
        await withTimeout(bridge.call('tray.state', null), 1500)
      );
      if (state) return !!(state.daemonUp || state.serviceInstalled);
    } catch { /* fallback to plist check */ }
  }
  return existsSync(LAUNCH_AGENT_PLIST);
}

/** @param {'ui' | 'all'} mode */
async function performQuit(mode) {
  if (quitReady) return;
  if (mode === 'all') {
    if (quitInFlight) return;
    quitInFlight = true;
    try {
      if (bridge) {
        await withTimeout(bridge.call('service.stopAll', null), 5000);
      } else {
        fallbackStopLaunchd();
      }
    } catch {
      fallbackStopLaunchd();
    } finally {
      quitInFlight = false;
    }
  }
  quitReady = true;
  quitting = true;
  app.quit();
}

async function handleQuitRequest() {
  if (quitReady || quitInFlight) return;
  const behavior = prefs?.quitBehavior || 'ask';
  if (behavior === 'ui') { void performQuit('ui'); return; }
  if (behavior === 'all') { void performQuit('all'); return; }

  quitInFlight = true;
  try {
    const active = await hasActiveBackground();
    if (!active) {
      quitInFlight = false;
      void performQuit('ui');
      return;
    }
    const zh = isZh();
    const opts = /** @type {import('electron').MessageBoxOptions} */ ({
      type: 'question',
      title: zh ? '退出 Antevoro' : 'Quit Antevoro',
      message: zh ? '后台常驻服务仍在运行，要如何退出？' : 'The background service is still running. How would you like to quit?',
      detail: zh
        ? '「仅退出界面」会关闭窗口和顶部菜单栏图标，后台服务继续工作；「彻底退出」会同时停止后台服务并取消开机自启（数据和记忆会保留）。'
        : '"Quit Interface Only" closes the window and menu bar icon while the background service keeps running. "Quit Completely" also stops the background service and disables login autostart (your data and memory remain intact).',
      buttons: zh
        ? ['仅退出界面', '彻底退出（停止后台服务）', '取消']
        : ['Quit Interface Only', 'Quit Completely', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
      checkboxLabel: zh ? '记住我的选择（可随时在 设置 → 运行 中修改）' : 'Remember my choice (change anytime in Settings → Service)',
      checkboxChecked: false,
    });
    const res = win && !win.isDestroyed() && win.isVisible()
      ? await dialog.showMessageBox(win, opts)
      : await dialog.showMessageBox(opts);

    if (res.response === 2) {
      quitInFlight = false;
      return;
    }
    const chosen = res.response === 1 ? 'all' : 'ui';
    if (res.checkboxChecked) {
      prefs = prefsFile.save({ ...prefs, quitBehavior: chosen });
      if (win && !win.isDestroyed()) {
        win.webContents.send('antevoro:prefs:changed', { prefs, dark: nativeTheme.shouldUseDarkColors });
      }
    }
    quitInFlight = false;
    void performQuit(chosen);
  } catch {
    quitInFlight = false;
  }
}

function syncAppMenu() {
  installAppMenu({
    lang: prefs?.language || 'en',
    onCheckUpdate: () => {
      focusAndNavigate('settings/service');
      if (updater) void updater.check({ manual: true });
    },
    onOpenSettings: () => focusAndNavigate('settings'),
    onQuitRequest: () => { void handleQuitRequest(); },
    onQuitAll: () => { void performQuit('all'); },
  });
}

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
  // macOS 上点关闭按钮先隐藏窗口常驻菜单栏，再次从 Dock 或菜单栏唤起可秒开，⌘Q 才触发退出流程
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

const TRAY_MUTATING_METHODS = new Set(['inbox.react', 'inbox.confirm', 'inbox.undo', 'inbox.seen', 'halt', 'resume', 'guard.set', 'service.do']);

/** @param {import('./tray.cjs').TrayState | null} state */
function syncDockBadge(state) {
  if (!app.dock || typeof app.dock.setBadge !== 'function') return;
  const next = dockBadgeText(state);
  if (next === lastDockBadge) return;
  lastDockBadge = next;
  app.dock.setBadge(next);
}

ipcMain.handle('antevoro:call', async (_e, method, params) => {
  try {
    if (!bridge) throw new Error(isZh() ? '后台进程还没起来' : 'Background process is not ready yet');
    const m = String(method);
    const result = await bridge.call(m, params ?? null);
    if (TRAY_MUTATING_METHODS.has(m)) tray?.scheduleRefresh(m === 'service.do' ? 1200 : m === 'inbox.seen' ? 350 : 200);
    return { ok: true, result };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
});

// 界面一加载就要偏好（画第一帧之前），所以这一个是同步的
ipcMain.on('antevoro:prefs:get', (e) => { e.returnValue = { prefs, dark: nativeTheme.shouldUseDarkColors }; });

ipcMain.handle('antevoro:prefs:set', async (_e, patch) => {
  const prevLang = prefs?.language;
  prefs = prefsFile.save({ ...prefs, ...(patch && typeof patch === 'object' ? patch : {}) });
  nativeTheme.themeSource = prefs.theme;
  if (win && !win.isDestroyed()) win.setBackgroundColor(paper());
  if (prefs.language !== prevLang) {
    if (bridge) {
      try { await bridge.call('language.set', { language: prefs.language }); } catch { /* ignore if bridge restarting */ }
    }
    syncAppMenu();
    tray?.refresh();
  }
  return { prefs, dark: nativeTheme.shouldUseDarkColors };
});

ipcMain.handle('antevoro:quit', async (_e, mode) => {
  const target = mode === 'all' ? 'all' : 'ui';
  void performQuit(target);
  return true;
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

if (hasSingleInstanceLock) {
  app.on('second-instance', (_e, argv) => focusAndNavigate(parseRouteArg(argv)));
  app.whenReady().then(() => {
  if (!existsSync(UI)) { console.error(`UI build missing: run pnpm desktop:build first (${UI} not found)`); app.exit(1); return; }
  prefs = prefsFile.load();
  nativeTheme.themeSource = prefs.theme;
  syncAppMenu();
  bridge = startBridge({
    getLang: () => prefs?.language || 'en',
    onEvent: (e) => {
      if (win && !win.isDestroyed()) win.webContents.send('antevoro:event', e);
      const ev = /** @type {{ kind?: string, data?: Record<string, unknown> } | null} */ (e && typeof e === 'object' ? e : null);
      if (!ev) return;
      if (ev.kind === 'inbox' || ev.kind === 'halt' || ev.kind === 'daemon' || (ev.kind === 'wake' && (ev.data?.phase === 'finished' || ev.data?.phase === 'ended')) || (ev.kind === 'signal' && ev.data?.type === 'user.configured')) {
        tray?.scheduleRefresh(200);
      }
    },
  });
  void bridge.call('language.set', { language: prefs.language }).catch(() => {});
  nativeTheme.on('updated', () => { if (win && !win.isDestroyed()) win.setBackgroundColor(paper()); });
  // 没打包成 .app，Dock 里默认是 Electron 的图标，换成自己的
  if (app.dock && existsSync(ICON)) app.dock.setIcon(ICON);
  control = startControlServer(desktopSocketPath(), (route) => focusAndNavigate(route));
  notifier = createNotifier({
    onClick: (route) => focusAndNavigate(route || 'inbox'),
  });
  notifyServer = startNotifyServer(notifySocketPath(), (payload) => {
    tray?.scheduleRefresh(100);
    return notifier ? notifier.show(payload) : false;
  });
  tray = createTray({
    iconPath: TRAY_ICON,
    getLang: () => prefs?.language || 'en',
    fetchState: async () => bridge ? /** @type {import('./tray.cjs').TrayState} */ (await bridge.call('tray.state', null)) : null,
    onOpen: () => { if (bridge) void bridge.call('tray.opened', null).catch(() => {}); },
    onNavigate: (route) => focusAndNavigate(route),
    onReact: async (itemId, reaction) => /** @type {any} */ (bridge ? await bridge.call('inbox.react', { itemId, reaction }) : { ok: false, detail: isZh() ? '后台进程还没起来' : 'Background process is not ready yet' }),
    onHalt: async () => /** @type {any} */ (bridge ? await bridge.call('halt', { why: isZh() ? '在菜单栏点击紧急停止' : 'Emergency stop from menu bar' }) : { ok: false, detail: isZh() ? '后台进程还没起来' : 'Background process is not ready yet' }),
    onResume: async () => /** @type {any} */ (bridge ? await bridge.call('resume', null) : { ok: false, detail: isZh() ? '后台进程还没起来' : 'Background process is not ready yet' }),
    onRestartService: async () => /** @type {any} */ (bridge ? await bridge.call('service.do', { action: 'restart' }) : { ok: false, detail: isZh() ? '后台进程还没起来' : 'Background process is not ready yet' }),
    onQuitUi: () => { void performQuit('ui'); },
    onQuitAll: () => { void performQuit('all'); },
    onStateChange: syncDockBadge,
    onNotify: (payload) => (notifier ? notifier.show(payload) : false),
  });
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
  app.on('before-quit', (e) => {
    if (!quitReady) {
      e.preventDefault();
      void handleQuitRequest();
      return;
    }
    quitting = true;
    if (app.dock && typeof app.dock.setBadge === 'function') app.dock.setBadge('');
    tray?.destroy();
    updater?.stop();
    notifyServer?.stop();
    notifier?.clear();
    control?.stop();
    bridge?.stop();
  });
}

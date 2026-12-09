// @ts-check
const { contextBridge, ipcRenderer } = require('electron');

// 界面能碰到的全部能力：调桥接进程的方法、听它转来的事件、读写外观偏好、让系统打开三个固定位置。没有文件系统，没有 node。

/** @type {{ prefs: { language?: 'en' | 'zh', motion: boolean }, dark: boolean }} */
const appearance = ipcRenderer.sendSync('antevoro:prefs:get');

// 启动画面在页面脚本加载之前就画出来了：关了动效或切了语言，赶在第一帧前告诉页面
const applyEarly = () => {
  if (!document.documentElement) return false;
  if (appearance.prefs.motion === false) document.documentElement.dataset.motion = 'off';
  document.documentElement.lang = appearance.prefs.language === 'zh' ? 'zh-CN' : 'en';
  return true;
};
if (!applyEarly()) { const watch = new MutationObserver(() => { if (applyEarly()) watch.disconnect(); }); watch.observe(document, { childList: true }); }

contextBridge.exposeInMainWorld('antevoro', {
  call: (/** @type {string} */ method, /** @type {unknown} */ params) => ipcRenderer.invoke('antevoro:call', method, params ?? null),
  onEvent: (/** @type {(e: unknown) => void} */ fn) => {
    const handler = (/** @type {unknown} */ _e, /** @type {unknown} */ event) => fn(event);
    ipcRenderer.on('antevoro:event', handler);
    return () => { ipcRenderer.removeListener('antevoro:event', handler); };
  },
  onNavigate: (/** @type {(route: string) => void} */ fn) => {
    const handler = (/** @type {unknown} */ _e, /** @type {unknown} */ route) => { if (typeof route === 'string') fn(route); };
    ipcRenderer.on('antevoro:navigate', handler);
    return () => { ipcRenderer.removeListener('antevoro:navigate', handler); };
  },
  appearance,
  setPrefs: (/** @type {unknown} */ patch) => ipcRenderer.invoke('antevoro:prefs:set', patch),
  onPrefsChange: (/** @type {(a: unknown) => void} */ fn) => {
    const handler = (/** @type {unknown} */ _e, /** @type {unknown} */ next) => fn(next);
    ipcRenderer.on('antevoro:prefs:changed', handler);
    return () => { ipcRenderer.removeListener('antevoro:prefs:changed', handler); };
  },
  quit: (/** @type {'ui' | 'all'} */ mode) => ipcRenderer.invoke('antevoro:quit', mode),
  open: (/** @type {string} */ what) => ipcRenderer.invoke('antevoro:open', what),
  pickDir: () => ipcRenderer.invoke('antevoro:pickDir'),
  update: {
    get: () => ipcRenderer.invoke('antevoro:update:get'),
    check: () => ipcRenderer.invoke('antevoro:update:check'),
    download: () => ipcRenderer.invoke('antevoro:update:download'),
    cancel: () => ipcRenderer.invoke('antevoro:update:cancel'),
    open: () => ipcRenderer.invoke('antevoro:update:open'),
    reveal: () => ipcRenderer.invoke('antevoro:update:reveal'),
    openRelease: () => ipcRenderer.invoke('antevoro:update:openRelease'),
    setAutoCheck: (/** @type {boolean} */ enabled) => ipcRenderer.invoke('antevoro:update:setAutoCheck', enabled),
    skip: (/** @type {string | null | undefined} */ version) => ipcRenderer.invoke('antevoro:update:skip', version),
    dismiss: () => ipcRenderer.invoke('antevoro:update:dismiss'),
    onChange: (/** @type {(s: unknown) => void} */ fn) => {
      const handler = (/** @type {unknown} */ _e, /** @type {unknown} */ state) => fn(state);
      ipcRenderer.on('antevoro:update', handler);
      return () => { ipcRenderer.removeListener('antevoro:update', handler); };
    },
  },
});

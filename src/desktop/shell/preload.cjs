// @ts-check
const { contextBridge, ipcRenderer } = require('electron');

// 界面能碰到的全部能力：调桥接进程的方法、听它转来的事件、换主题、让系统打开三个固定位置。没有文件系统，没有 node。
contextBridge.exposeInMainWorld('antevoro', {
  call: (/** @type {string} */ method, /** @type {unknown} */ params) => ipcRenderer.invoke('antevoro:call', method, params ?? null),
  onEvent: (/** @type {(e: unknown) => void} */ fn) => {
    const handler = (/** @type {unknown} */ _e, /** @type {unknown} */ event) => fn(event);
    ipcRenderer.on('antevoro:event', handler);
    return () => { ipcRenderer.removeListener('antevoro:event', handler); };
  },
  setTheme: (/** @type {string} */ mode) => ipcRenderer.invoke('antevoro:theme', mode),
  open: (/** @type {string} */ what) => ipcRenderer.invoke('antevoro:open', what),
});

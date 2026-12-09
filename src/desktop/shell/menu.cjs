// @ts-check

// macOS 原生应用菜单：补全设置、检查更新、标准编辑快捷键，并提供「退出界面」与「彻底退出」双入口。

/**
 * @param {{
 *   lang?: 'en' | 'zh',
 *   onCheckUpdate: () => void,
 *   onOpenSettings: () => void,
 *   onQuitRequest: () => void,
 *   onQuitAll: () => void,
 * }} opts
 * @returns {import('electron').MenuItemConstructorOptions[]}
 */
function buildAppMenuTemplate(opts) {
  const zh = opts.lang === 'zh';
  /** @type {import('electron').MenuItemConstructorOptions[]} */
  const template = [
    {
      label: 'Antevoro',
      submenu: [
        { role: 'about', label: zh ? '关于 Antevoro' : 'About Antevoro' },
        { label: zh ? '检查更新…' : 'Check for Updates…', click: opts.onCheckUpdate },
        { type: 'separator' },
        { label: zh ? '设置…' : 'Settings…', accelerator: 'Command+,', click: opts.onOpenSettings },
        { type: 'separator' },
        { role: 'services', label: zh ? '服务' : 'Services' },
        { type: 'separator' },
        { role: 'hide', label: zh ? '隐藏 Antevoro' : 'Hide Antevoro' },
        { role: 'hideOthers', label: zh ? '隐藏其他' : 'Hide Others' },
        { role: 'unhide', label: zh ? '全部显示' : 'Show All' },
        { type: 'separator' },
        { label: zh ? '退出 Antevoro' : 'Quit Antevoro', accelerator: 'Command+Q', click: opts.onQuitRequest },
        { label: zh ? '彻底退出 Antevoro（停止后台服务）' : 'Quit Antevoro Completely', accelerator: 'Alt+Command+Q', click: opts.onQuitAll },
      ],
    },
    {
      label: zh ? '编辑' : 'Edit',
      submenu: [
        { role: 'undo', label: zh ? '撤销' : 'Undo' },
        { role: 'redo', label: zh ? '重做' : 'Redo' },
        { type: 'separator' },
        { role: 'cut', label: zh ? '剪切' : 'Cut' },
        { role: 'copy', label: zh ? '拷贝' : 'Copy' },
        { role: 'paste', label: zh ? '粘贴' : 'Paste' },
        { role: 'pasteAndMatchStyle', label: zh ? '粘贴并匹配样式' : 'Paste and Match Style' },
        { role: 'selectAll', label: zh ? '全选' : 'Select All' },
      ],
    },
    {
      label: zh ? '窗口' : 'Window',
      submenu: [
        { role: 'minimize', label: zh ? '最小化' : 'Minimize' },
        { role: 'zoom', label: zh ? '缩放' : 'Zoom' },
        { role: 'togglefullscreen', label: zh ? '进入全屏幕' : 'Toggle Full Screen' },
        { type: 'separator' },
        { role: 'close', label: zh ? '关闭窗口' : 'Close Window' },
        { type: 'separator' },
        { role: 'front', label: zh ? '前置全部窗口' : 'Bring All to Front' },
      ],
    },
  ];
  return template;
}

/** @param {Parameters<typeof buildAppMenuTemplate>[0]} opts */
function installAppMenu(opts) {
  const { Menu } = require('electron');
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildAppMenuTemplate(opts)));
}

module.exports = { buildAppMenuTemplate, installAppMenu };

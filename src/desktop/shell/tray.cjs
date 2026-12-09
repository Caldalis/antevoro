// @ts-check
const { existsSync, readFileSync } = require('node:fs');

// 原生 macOS 菜单栏（Tray）：替代 SwiftBar 插件，统一收件箱状态、快捷反应、紧急停止与退出入口。
// buildTraySpec 是纯函数，不依赖 Electron，可在单元测试中直接验证菜单结构与文案。

const TYPE_LABEL_EN = { decide: 'Decision', question: 'Question', finding: 'Finding', candidate: 'Candidate', status: 'Status' };
const TYPE_LABEL_ZH = { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' };

const SKIP_OPTION_ZH = '暂时不用';
const SKIP_OPTION_EN = 'Skip for now';
const LEGACY_FIXED = ['都不对', '我自己说'];
const RECOMMEND_ZH = '（推荐）';
const RECOMMEND_EN = ' (Recommended)';

/**
 * @typedef {{
 *   id: string,
 *   type: string,
 *   title: string,
 *   whyNow: string | null,
 *   badges: string[],
 *   delivered: number,
 *   rLevel: string | null,
 *   recipeDescribe: string | null,
 *   canDiff: boolean,
 *   gatedBy: string | null,
 *   options: string[] | null,
 *   heldUntil: string | null,
 * }} TrayItem
 *
 * @typedef {{
 *   daemonUp: boolean,
 *   serviceInstalled: boolean,
 *   halted: boolean,
 *   trust: 'auto' | 'open' | 'bypass',
 *   ceiling: { level: string, until: string | null } | null,
 *   ambient: number,
 *   unread?: number,
 *   items: TrayItem[],
 *   more: number,
 *   held: TrayItem[],
 * }} TrayState
 *
 * @typedef {
 *   | { type: 'navigate', route: string }
 *   | { type: 'react', itemId: string, reaction: string }
 *   | { type: 'halt' }
 *   | { type: 'resume' }
 *   | { type: 'service', action: 'restart' }
 *   | { type: 'quit-ui' }
 *   | { type: 'quit-all' }
 * } TrayAction
 *
 * @typedef {{
 *   type?: 'normal' | 'separator' | 'submenu',
 *   label?: string,
 *   enabled?: boolean,
 *   action?: TrayAction,
 *   submenu?: TrayMenuEntry[],
 * }} TrayMenuEntry
 */

/** @param {string} s @param {number} max */
function clean(s, max = 64) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  const chars = [...t];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : t;
}

/** @param {string | null | undefined} iso */
function formatShortTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** @param {string} raw @param {number} index @param {boolean} zh */
function formatOptionLabel(raw, index, zh) {
  const nl = raw.indexOf('\n');
  const label = (nl < 0 ? raw : raw.slice(0, nl)).trim();
  const isSkip = label === SKIP_OPTION_ZH || label === SKIP_OPTION_EN;
  if (isSkip) return zh ? SKIP_OPTION_ZH : SKIP_OPTION_EN;
  if (LEGACY_FIXED.includes(label)) return label;
  const rec = label.includes(RECOMMEND_ZH) || label.includes(RECOMMEND_EN);
  const base = label.replace(RECOMMEND_ZH, '').replace(RECOMMEND_EN, '').trim();
  const letter = index >= 1 && index <= 4 ? String.fromCharCode(64 + index) : String(index);
  return `${letter}. ${base}${rec ? (zh ? RECOMMEND_ZH : RECOMMEND_EN) : ''}`;
}

/** @param {TrayItem} item @param {boolean} daemonUp @param {boolean} zh @returns {TrayMenuEntry[]} */
function buildItemSubmenu(item, daemonUp, zh) {
  /** @type {TrayMenuEntry[]} */
  const sub = [];
  if (item.whyNow) sub.push({ label: `${zh ? '为什么现在：' : 'Why now: '}${clean(item.whyNow, 80)}`, enabled: false });
  if (item.badges.length) sub.push({ label: clean(item.badges.join(' · '), 64), enabled: false });
  if (item.recipeDescribe) sub.push({ label: `${zh ? '点头后：' : 'On approval: '}${clean(item.recipeDescribe, 80)}`, enabled: false });
  if (sub.length) sub.push({ type: 'separator' });

  const act = (/** @type {string} */ label, /** @type {string} */ reaction) => /** @type {TrayMenuEntry} */ ({
    label,
    action: { type: 'react', itemId: item.id, reaction },
  });
  const nav = (/** @type {string} */ label, /** @type {string} */ route) => /** @type {TrayMenuEntry} */ ({
    label,
    action: { type: 'navigate', route },
  });

  if (daemonUp) {
    const startLen = sub.length;
    if (item.gatedBy) {
      sub.push(nav(
        zh ? `权威上限 ${item.gatedBy} 压着（去设置解除）` : `Capped by authority ceiling ${item.gatedBy} (open Settings)`,
        'settings/ceiling',
      ));
      sub.push(act(zh ? '不要' : 'Decline', 'N'));
      sub.push(act(zh ? '我来接手' : "I'll take over", 'E'));
      sub.push(act(zh ? '以后再说' : 'Later', 'L'));
    } else if (item.type === 'decide' && item.rLevel === 'R3') {
      sub.push(nav(zh ? '确认执行（打开窗口看全貌）' : 'Confirm execution (open window to review)', `inbox/${item.id}/confirm`));
      sub.push(act(zh ? '不要' : 'Decline', 'N'));
      sub.push(act(zh ? '我来接手' : "I'll take over", 'E'));
      sub.push(act(zh ? '以后再说' : 'Later', 'L'));
    } else if (item.type === 'decide') {
      sub.push(act(zh ? '同意' : 'Approve', 'Y'));
      sub.push(act(zh ? '不要' : 'Decline', 'N'));
      sub.push(act(zh ? '我来接手' : "I'll take over", 'E'));
      sub.push(act(zh ? '以后再说' : 'Later', 'L'));
    } else if (item.type === 'finding') {
      sub.push(act(zh ? '有用' : 'Useful', 'C'));
      sub.push(act(zh ? '有用，多来点' : 'Useful, more like this', 'D'));
      sub.push(act(zh ? '已经知道' : 'Already knew', 'A'));
      sub.push(act(zh ? '没用' : 'Not useful', 'B'));
    } else if (item.type === 'candidate') {
      sub.push(act(zh ? '要这个方向' : 'Adopt goal', 'Y'));
      sub.push(act(zh ? '不要' : 'Decline', 'N'));
    } else if (item.type === 'question') {
      const options = item.options || [];
      const picks = options[options.length - 1] === '我自己说' ? options.slice(0, -1) : options;
      picks.forEach((opt, idx) => {
        sub.push(act(clean(formatOptionLabel(opt, idx + 1, zh), 56), `=${idx + 1}`));
      });
      sub.push(nav(zh ? '我自己说…' : 'Write my own…', `inbox/${item.id}/answer`));
    }
    if (sub.length > startLen) sub.push({ type: 'separator' });
  }

  if (item.canDiff) sub.push(nav(zh ? '看改动' : 'View diff', `inbox/${item.id}/diff`));
  sub.push(nav(zh ? '看细节' : 'View details', `inbox/${item.id}`));
  return sub;
}

/**
 * 纯函数：根据后台状态与语言生成菜单栏标题、提示和菜单结构
 * @param {TrayState | null} state
 * @param {{ lang?: 'en' | 'zh' }} [opts]
 */
function buildTraySpec(state, opts = {}) {
  const zh = opts.lang === 'zh';
  const typeLabel = /** @type {Record<string, string>} */ (zh ? TYPE_LABEL_ZH : TYPE_LABEL_EN);
  /** @type {TrayMenuEntry[]} */
  const items = [];

  const nav = (/** @type {string} */ label, /** @type {string} */ route) => /** @type {TrayMenuEntry} */ ({
    label,
    action: { type: 'navigate', route },
  });

  if (!state) {
    items.push({ label: zh ? '正在连接后台…' : 'Connecting…', enabled: false });
    items.push({ type: 'separator' });
    items.push(nav(zh ? '打开收件箱' : 'Open Inbox', 'inbox'));
    items.push(nav(zh ? '总览' : 'Overview', 'overview'));
    items.push(nav(zh ? '设置…' : 'Settings…', 'settings'));
    items.push({ type: 'separator' });
    items.push({ label: zh ? '仅退出界面（后台继续运行）' : 'Quit Interface (Keep Background)', action: { type: 'quit-ui' } });
    items.push({ label: zh ? '彻底退出 Antevoro（停止后台服务）' : 'Quit Antevoro Completely', action: { type: 'quit-all' } });
    return { title: '', tooltip: 'Antevoro', items };
  }

  let title = '';
  let tooltip = 'Antevoro';
  if (!state.daemonUp) {
    title = '!';
    tooltip = zh ? 'Antevoro · 后台服务未运行' : 'Antevoro · Background service not running';
  } else if (state.halted) {
    title = zh ? '停' : 'Paused';
    tooltip = zh ? 'Antevoro · 紧急停止中' : 'Antevoro · Emergency stop active';
  } else if (state.ambient > 0) {
    title = String(state.ambient);
    tooltip = zh ? `Antevoro · ${state.ambient} 条待看` : `Antevoro · ${state.ambient} waiting`;
  }

  if (!state.daemonUp) {
    items.push({
      label: zh ? '后台服务未运行（只读预览，操作需先启动）' : 'Background service not running (read-only)',
      enabled: false,
    });
    if (state.serviceInstalled) {
      items.push({ label: zh ? '重新启动后台服务' : 'Restart Background Service', action: { type: 'service', action: 'restart' } });
    } else {
      items.push(nav(zh ? '前往设置启动后台服务…' : 'Start Service in Settings…', 'settings/service'));
    }
    items.push({ type: 'separator' });
  } else if (state.halted) {
    items.push({ label: zh ? '紧急停止中：不唤醒、不派手、不落地' : 'Emergency stop active: no wakes, hands, or actions', enabled: false });
  }

  if (state.trust === 'bypass') {
    items.push({ label: zh ? '落地不问中：动作不等你点头就落地' : 'Auto-execute active: actions run without asking', enabled: false });
    items.push(nav(zh ? '改回自动' : 'Switch back to Automatic', 'settings/trust'));
  } else if (state.trust === 'open') {
    items.push({ label: zh ? '权限模式：全部放开（落地仍每次问你）' : 'Permission mode: Unrestricted (still asks before executing)', enabled: false });
  }

  if (!state.items.length) {
    items.push({ label: zh ? '收件箱空，没什么等你' : 'Inbox empty — nothing waiting', enabled: false });
  } else {
    for (const item of state.items) {
      const prefix = item.delivered < 1 ? '· ' : '';
      const label = `${prefix}[${typeLabel[item.type] || item.type}] ${clean(item.title, 54)}`;
      items.push({
        type: 'submenu',
        label,
        submenu: buildItemSubmenu(item, state.daemonUp, zh),
      });
    }
  }

  if (state.more > 0) {
    items.push(nav(
      zh ? `还有 ${state.more} 条未列出：打开收件箱` : `${state.more} more items: open Inbox`,
      'inbox',
    ));
  }

  if (state.held.length) {
    items.push({ type: 'separator' });
    items.push({
      type: 'submenu',
      label: zh ? `压后的 ${state.held.length} 条` : `${state.held.length} held`,
      submenu: state.held.map((h) => {
        const until = formatShortTime(h.heldUntil);
        const suffix = until ? (zh ? `（到 ${until}）` : ` (until ${until})`) : '';
        return nav(`[${typeLabel[h.type] || h.type}] ${clean(h.title, 48)}${suffix}`, `inbox/${h.id}`);
      }),
    });
  }

  items.push({ type: 'separator' });
  items.push(nav(zh ? '打开收件箱' : 'Open Inbox', 'inbox'));
  items.push(nav(zh ? '总览' : 'Overview', 'overview'));
  items.push(nav(zh ? '设置…' : 'Settings…', 'settings'));

  if (state.daemonUp) {
    items.push({ type: 'separator' });
    items.push(state.halted
      ? { label: zh ? '解除停止' : 'Resume', action: { type: 'resume' } }
      : { label: zh ? '紧急停止' : 'Emergency Stop', action: { type: 'halt' } });
  }

  items.push({ type: 'separator' });
  items.push({ label: zh ? '仅退出界面（后台继续运行）' : 'Quit Interface (Keep Background)', action: { type: 'quit-ui' } });
  items.push({ label: zh ? '彻底退出 Antevoro（停止后台服务）' : 'Quit Antevoro Completely', action: { type: 'quit-all' } });

  return { title, tooltip, items };
}

/**
 * 将纯菜单规格映射为 Electron MenuItemConstructorOptions
 * @param {TrayMenuEntry[]} entries
 * @param {(action: TrayAction) => void} dispatch
 * @returns {import('electron').MenuItemConstructorOptions[]}
 */
function toElectronTemplate(entries, dispatch) {
  return entries.map((entry) => {
    if (entry.type === 'separator') return { type: 'separator' };
    if (entry.submenu) {
      return {
        label: entry.label || '',
        submenu: toElectronTemplate(entry.submenu, dispatch),
      };
    }
    /** @type {import('electron').MenuItemConstructorOptions} */
    const item = {
      label: entry.label || '',
      enabled: entry.enabled !== false,
    };
    if (entry.action) {
      const action = entry.action;
      item.click = () => dispatch(action);
    }
    return item;
  });
}

/**
 * 创建并管理 Electron 原生状态栏 Tray
 * @param {{
 *   iconPath: string,
 *   getLang: () => 'en' | 'zh',
 *   fetchState: () => Promise<TrayState | null>,
 *   onOpen: () => void,
 *   onNavigate: (route: string) => void,
 *   onReact: (itemId: string, reaction: string) => Promise<{ ok: boolean, title?: string, detail?: string }>,
 *   onHalt: () => Promise<{ ok: boolean, detail?: string }>,
 *   onResume: () => Promise<{ ok: boolean, detail?: string }>,
 *   onRestartService: () => Promise<{ ok: boolean, detail?: string }>,
 *   onQuitUi: () => void,
 *   onQuitAll: () => void,
 *   onStateChange?: (state: TrayState | null) => void,
 *   onNotify?: (payload: { title: string, body: string, route?: string, silent?: boolean }) => boolean,
 * }} opts
 */
function createTray(opts) {
  const { Menu, Notification, Tray, nativeImage } = require('electron');

  const icon = existsSync(opts.iconPath)
    ? nativeImage.createFromBuffer(readFileSync(opts.iconPath), { scaleFactor: 2 })
    : nativeImage.createEmpty();
  if (!icon.isEmpty()) icon.setTemplateImage(true);

  const tray = new Tray(icon);
  /** @type {TrayState | null} */
  let state = null;
  let destroyed = false;
  let refreshing = false;
  let queuedRefresh = false;
  let lastOpenedAt = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let debounceTimer = null;

  /** @param {string} title @param {string} body */
  const notify = (title, body) => {
    if (opts.onNotify) {
      opts.onNotify({ title, body, route: 'inbox', silent: true });
      return;
    }
    try {
      if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
    } catch { /* ignore notification errors */ }
  };

  /** @param {TrayAction} action */
  const dispatch = (action) => {
    const zh = opts.getLang() === 'zh';
    if (action.type === 'navigate') { opts.onNavigate(action.route); return; }
    if (action.type === 'quit-ui') { opts.onQuitUi(); return; }
    if (action.type === 'quit-all') { opts.onQuitAll(); return; }
    if (action.type === 'react') {
      void opts.onReact(action.itemId, action.reaction).then((res) => {
        notify(
          res.ok ? (res.title || 'Antevoro') : (zh ? 'Antevoro · 操作未执行' : 'Antevoro · Action failed'),
          res.detail || (res.ok ? (zh ? '已处理' : 'Done') : (zh ? '请打开窗口查看' : 'Open Antevoro for details')),
        );
        scheduleRefresh(150);
      }, (e) => {
        notify(zh ? 'Antevoro · 操作失败' : 'Antevoro · Action failed', e instanceof Error ? e.message : String(e));
      });
      return;
    }
    if (action.type === 'halt') {
      void opts.onHalt().then((res) => {
        notify(zh ? 'Antevoro · 紧急停止' : 'Antevoro · Emergency Stop', res.detail || (res.ok ? (zh ? '已停止一切活动' : 'All activity stopped') : ''));
        scheduleRefresh(150);
      }, (e) => {
        notify(zh ? 'Antevoro · 停止失败' : 'Antevoro · Stop failed', e instanceof Error ? e.message : String(e));
      });
      return;
    }
    if (action.type === 'resume') {
      void opts.onResume().then((res) => {
        notify(zh ? 'Antevoro · 已恢复' : 'Antevoro · Resumed', res.detail || (res.ok ? (zh ? '已解除紧急停止' : 'Emergency stop cleared') : ''));
        scheduleRefresh(150);
      }, (e) => {
        notify(zh ? 'Antevoro · 恢复失败' : 'Antevoro · Resume failed', e instanceof Error ? e.message : String(e));
      });
      return;
    }
    if (action.type === 'service' && action.action === 'restart') {
      void opts.onRestartService().then((res) => {
        notify(zh ? 'Antevoro · 后台服务' : 'Antevoro · Background Service', res.detail || '');
        scheduleRefresh(1500);
      }, (e) => {
        notify(zh ? 'Antevoro · 重启失败' : 'Antevoro · Restart failed', e instanceof Error ? e.message : String(e));
      });
    }
  };

  const render = () => {
    if (destroyed || tray.isDestroyed()) return;
    const spec = buildTraySpec(state, { lang: opts.getLang() });
    tray.setTitle(spec.title, { fontType: 'monospacedDigit' });
    tray.setToolTip(spec.tooltip);
    const menu = Menu.buildFromTemplate(toElectronTemplate(spec.items, dispatch));
    menu.on('menu-will-show', () => {
      const now = Date.now();
      if (state?.daemonUp && now - lastOpenedAt > 1000) {
        lastOpenedAt = now;
        opts.onOpen();
      }
      scheduleRefresh(350);
    });
    tray.setContextMenu(menu);
    opts.onStateChange?.(state);
  };

  const refresh = async () => {
    if (destroyed) return;
    if (refreshing) { queuedRefresh = true; return; }
    refreshing = true;
    try {
      const next = await opts.fetchState();
      if (!destroyed) {
        state = next;
        render();
      }
    } catch { /* ignore transient bridge errors */ }
    finally {
      refreshing = false;
      if (queuedRefresh && !destroyed) {
        queuedRefresh = false;
        void refresh();
      }
    }
  };

  const scheduleRefresh = (delayMs = 200) => {
    if (destroyed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => { debounceTimer = null; void refresh(); }, delayMs);
  };

  render();
  void refresh();
  const poll = setInterval(() => { void refresh(); }, 60_000);
  if (typeof poll.unref === 'function') poll.unref();

  return {
    refresh: () => void refresh(),
    scheduleRefresh,
    rerender: () => render(),
    getState: () => state,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      clearInterval(poll);
      if (!tray.isDestroyed()) tray.destroy();
    },
  };
}

module.exports = { buildTraySpec, toElectronTemplate, formatOptionLabel, formatShortTime, createTray };

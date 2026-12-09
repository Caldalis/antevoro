// @ts-check
const { chmodSync, existsSync, mkdirSync, unlinkSync } = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { cleanRoute } = require('./control.cjs');

// 桌面端轻量提醒与 Dock 红点：收 daemon 经 notify.sock 发来的通知请求，
// 弹原生 macOS 通知卡片（归属 Antevoro、不弹主窗口、不抢焦点），点击时才打开对应条目。

const MAX_ACTIVE_NOTIFICATIONS = 30;
const MAX_LINE_BYTES = 8192;

/**
 * @typedef {{
 *   title: string,
 *   subtitle: string,
 *   body: string,
 *   route: string,
 *   silent: boolean,
 * }} NotifyPayload
 */

/** @param {string} [home] */
function notifySocketPath(home) {
  const dir = home || process.env.ANTEVORO_HOME || path.join(os.homedir(), '.antevoro');
  return path.join(dir, 'notify.sock');
}

/** @param {unknown} s @param {number} max */
function trimText(s, max) {
  if (typeof s !== 'string') return '';
  const t = s.replace(/\s+/g, ' ').trim();
  const chars = [...t];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : t;
}

/**
 * 计算 macOS Dock 红色数字角标：仅在线且非紧急停止时显示未读数，看完或处理后自动清零
 * @param {{ daemonUp?: boolean, halted?: boolean, unread?: number } | null | undefined} state
 * @returns {string}
 */
function dockBadgeText(state) {
  if (!state || !state.daemonUp || state.halted) return '';
  const n = typeof state.unread === 'number' && Number.isFinite(state.unread) ? Math.floor(state.unread) : 0;
  if (n <= 0) return '';
  return n > 99 ? '99+' : String(n);
}

/**
 * 校验并清洗通知载荷，确保不为空且路由安全
 * @param {unknown} raw
 * @returns {NotifyPayload | null}
 */
function cleanNotificationPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const r = /** @type {Record<string, unknown>} */ (raw);
  const title = trimText(r.title, 120) || 'Antevoro';
  const subtitle = trimText(r.subtitle, 160);
  const body = trimText(r.body, 280);
  if (!subtitle && !body && title === 'Antevoro') return null;
  const route = cleanRoute(r.route) || 'inbox';
  const silent = r.silent !== false;
  return { title, subtitle, body, route, silent };
}

/**
 * 监听 notify.sock，把后台提醒转给桌面壳原生通知（绝不主动唤起主窗口）
 * @param {string} sockPath
 * @param {(payload: NotifyPayload) => boolean | Promise<boolean>} onNotify
 */
function startNotifyServer(sockPath, onNotify) {
  mkdirSync(path.dirname(sockPath), { recursive: true });
  try { if (existsSync(sockPath)) unlinkSync(sockPath); } catch { /* ignore */ }
  const server = net.createServer((conn) => {
    let buf = '';
    let handled = false;
    conn.setEncoding('utf8');
    conn.on('error', () => { /* 客户端断开不影响桌面壳 */ });
    conn.on('data', (chunk) => {
      if (handled) return;
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) { if (buf.length > MAX_LINE_BYTES) conn.destroy(); return; }
      handled = true;
      let parsed = null;
      try { parsed = cleanNotificationPayload(JSON.parse(buf.slice(0, nl))); } catch { parsed = null; }
      if (!parsed) {
        if (!conn.destroyed && conn.writable) conn.end('{"ok":false}\n');
        return;
      }
      void Promise.resolve().then(() => onNotify(parsed)).then((ok) => {
        if (!conn.destroyed && conn.writable) conn.end(ok ? '{"ok":true}\n' : '{"ok":false}\n');
      }, () => {
        if (!conn.destroyed && conn.writable) conn.end('{"ok":false}\n');
      });
    });
  });
  server.on('error', () => { /* 监听失败时后台会自动回退到 osascript */ });
  server.listen(sockPath, () => {
    try { chmodSync(sockPath, 0o600); } catch { /* ignore */ }
  });
  return {
    stop() {
      server.close();
      try { if (existsSync(sockPath)) unlinkSync(sockPath); } catch { /* ignore */ }
    },
  };
}

/**
 * 原生 macOS 通知封装：持有活跃实例引用避免 click 回调被 GC，点击后才导航到对应条目
 * @param {{
 *   onClick: (route: string) => void,
 *   NotificationCtor?: any,
 *   isSupported?: () => boolean,
 * }} opts
 */
function createNotifier(opts) {
  /** @type {Set<any>} */
  const active = new Set();

  const resolveApi = () => {
    if (opts.NotificationCtor) {
      return {
        Ctor: opts.NotificationCtor,
        supported: opts.isSupported ? opts.isSupported() : typeof opts.NotificationCtor.isSupported === 'function' ? opts.NotificationCtor.isSupported() : true,
      };
    }
    const { Notification } = require('electron');
    return { Ctor: Notification, supported: typeof opts.isSupported === 'function' ? opts.isSupported() : Notification.isSupported() };
  };

  /** @param {Partial<NotifyPayload> & { title?: string, subtitle?: string, body?: string, route?: string, silent?: boolean }} raw */
  const show = (raw) => {
    const payload = cleanNotificationPayload(raw);
    if (!payload) return false;
    try {
      const { Ctor, supported } = resolveApi();
      if (!supported) return false;
      /** @type {Record<string, unknown>} */
      const nOpts = {
        title: payload.title,
        body: payload.body || payload.subtitle,
        silent: payload.silent,
      };
      if (payload.subtitle && payload.body) nOpts.subtitle = payload.subtitle;
      const n = new Ctor(nOpts);
      const release = () => { active.delete(n); };
      active.add(n);
      if (active.size > MAX_ACTIVE_NOTIFICATIONS) {
        const oldest = active.values().next().value;
        if (oldest) active.delete(oldest);
      }
      if (typeof n.on === 'function') {
        n.on('click', () => {
          release();
          opts.onClick(payload.route);
        });
        n.on('close', release);
        n.on('failed', release);
      }
      n.show();
      return true;
    } catch {
      return false;
    }
  };

  return {
    show,
    activeCount: () => active.size,
    clear: () => { active.clear(); },
  };
}

module.exports = { notifySocketPath, dockBadgeText, cleanNotificationPayload, startNotifyServer, createNotifier };

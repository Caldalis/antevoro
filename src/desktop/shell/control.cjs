// @ts-check
const { chmodSync, existsSync, mkdirSync, unlinkSync } = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

// 桌面端的单实例控制通道：CLI / 菜单栏点开时先连这个 socket，已开着的窗口立刻切到前台并跳转页面。

const ROUTE_RE = /^[a-zA-Z0-9/_-]+$/;

/** @param {string | undefined} home */
function desktopSocketPath(home) {
  const dir = home || process.env.ANTEVORO_HOME || path.join(os.homedir(), '.antevoro');
  return path.join(dir, 'desktop.sock');
}

/** @param {unknown} raw @returns {string} */
function cleanRoute(raw) {
  if (typeof raw !== 'string') return '';
  const r = raw.trim().replace(/^[#/]+/, '').replace(/\/+$/, '');
  return r && r.length <= 200 && ROUTE_RE.test(r) ? r : '';
}

/** @param {string[]} argv @returns {string} */
function parseRouteArg(argv) {
  for (const a of argv) {
    if (a.startsWith('--route=')) return cleanRoute(a.slice('--route='.length));
  }
  return '';
}

/**
 * @param {string} sockPath
 * @param {(route: string) => void} onOpen
 */
function startControlServer(sockPath, onOpen) {
  mkdirSync(path.dirname(sockPath), { recursive: true });
  try { if (existsSync(sockPath)) unlinkSync(sockPath); } catch { /* ignore */ }
  const server = net.createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('error', () => { /* 客户端超时断开不带走桌面壳 */ });
    conn.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) { if (buf.length > 4096) conn.destroy(); return; }
      let route = '';
      try { route = cleanRoute(JSON.parse(buf.slice(0, nl)).route); } catch { /* ignore */ }
      onOpen(route);
      if (!conn.destroyed && conn.writable) conn.end('{"ok":true}\n');
    });
  });
  server.on('error', () => { /* 监听失败不影响窗口正常使用，仍可走单实例锁 */ });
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

module.exports = { desktopSocketPath, cleanRoute, parseRouteArg, startControlServer };

// @ts-check
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');

// 壳和桥接进程之间的那条管道：拉起 node 跑 bridge/main.ts，一行一个 JSON。
// 壳自己不读库、不连 daemon：它带的 Node 跑不了这份 TypeScript，也装不了原生的 sqlite 模块。

// 打包后的应用里根目录是 Resources/app（壳的上一级），源码里是仓库根（shell 往上三级）
const ROOT = process.env.ANTEVORO_ROOT ? path.resolve(process.env.ANTEVORO_ROOT) : path.resolve(__dirname, '../../..');
const ENTRY = path.join(ROOT, 'src', 'desktop', 'bridge', 'main.ts');

/** @param {{ onEvent: (e: unknown) => void, getLang?: () => 'en' | 'zh' }} opts */
function startBridge({ onEvent, getLang }) {
  /** @type {Map<number, { resolve: (v: unknown) => void, reject: (e: Error) => void }>} */
  const pending = new Map();
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null;
  /** @type {NodeJS.Timeout | null} */
  let restartTimer = null;
  let nextId = 1;
  let stopped = false;
  let lastError = '';
  const isZh = () => (getLang ? getLang() === 'zh' : false);

  const failAll = (/** @type {string} */ why) => {
    lastError = why;
    for (const p of pending.values()) p.reject(new Error(why));
    pending.clear();
  };

  const start = () => {
    if (stopped) return;
    const node = process.env.ANTEVORO_NODE || 'node';
    const lang = getLang ? getLang() : 'en';
    // 打包后 node 就是应用自己的可执行文件：Node 模式靠这个环境变量（对真正的 node 无影响）
    const proc = spawn(node, ['--experimental-strip-types', ENTRY], { cwd: ROOT, env: { ...process.env, ANTEVORO_LANG: lang, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'inherit'] });
    child = proc;
    proc.stdin?.on('error', () => { /* 子进程退出瞬间写管道 EPIPE 不能崩掉主进程 */ });
    if (proc.stdout) {
      createInterface({ input: proc.stdout }).on('line', (line) => {
        let m;
        try { m = JSON.parse(line); } catch { return; }
        if (m.event) { onEvent(m.event); return; }
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        if (m.ok) p.resolve(m.result); else p.reject(new Error(String(m.error)));
      });
    }
    proc.on('error', (e) => {
      if (child === proc) child = null;
      failAll(isZh() ? `启动不了后台进程（${e.message}）。需要 PATH 里有 Node 24 或更新的版本` : `Failed to start background process (${e.message}). Node.js 24 or later is required in PATH.`);
    });
    proc.on('exit', (code) => {
      if (child === proc) child = null;
      failAll(isZh() ? `后台进程退出了（退出码 ${code}）` : `Background process exited (code ${code})`);
      if (!stopped && !restartTimer) {
        restartTimer = setTimeout(() => { restartTimer = null; start(); }, 1500);
      }
    });
  };
  start();

  return {
    /** @param {string} method @param {unknown} params */
    call(method, params) {
      return new Promise((resolve, reject) => {
        const proc = child;
        if (!proc || !proc.stdin || !proc.stdin.writable) { reject(new Error(lastError || (isZh() ? '后台进程还没起来' : 'Background process is not ready yet'))); return; }
        const id = nextId++;
        let payload;
        try { payload = `${JSON.stringify({ id, method, params })}\n`; }
        catch (e) { reject(e instanceof Error ? e : new Error(String(e))); return; }
        pending.set(id, { resolve, reject });
        try {
          proc.stdin.write(payload);
        } catch (e) {
          pending.delete(id);
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    },
    stop() {
      stopped = true;
      if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
      if (child) { child.kill(); child = null; }
      failAll(isZh() ? '后台进程已停止' : 'Background process stopped');
    },
  };
}

module.exports = { startBridge, ROOT };

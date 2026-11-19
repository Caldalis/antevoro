// @ts-check
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');

// 壳和桥接进程之间的那条管道：拉起 node 跑 bridge/main.ts，一行一个 JSON。
// 壳自己不读库、不连 daemon：它带的 Node 跑不了这份 TypeScript，也装不了原生的 sqlite 模块。

const ROOT = path.resolve(__dirname, '../../..');
const ENTRY = path.join(ROOT, 'src', 'desktop', 'bridge', 'main.ts');

/** @param {{ onEvent: (e: unknown) => void }} opts */
function startBridge({ onEvent }) {
  /** @type {Map<number, { resolve: (v: unknown) => void, reject: (e: Error) => void }>} */
  const pending = new Map();
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null;
  let nextId = 1;
  let stopped = false;
  let lastError = '';

  const failAll = (/** @type {string} */ why) => {
    lastError = why;
    for (const p of pending.values()) p.reject(new Error(why));
    pending.clear();
  };

  const start = () => {
    const node = process.env.ANTEVORO_NODE || 'node';
    const proc = spawn(node, ['--experimental-strip-types', ENTRY], { cwd: ROOT, env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
    child = proc;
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
    proc.on('error', (e) => { if (child === proc) child = null; failAll(`启动不了后台进程（${e.message}）。需要 PATH 里有 Node 24 或更新的版本`); });
    proc.on('exit', (code) => {
      if (child === proc) child = null;
      failAll(`后台进程退出了（退出码 ${code}）`);
      if (!stopped) setTimeout(start, 1500);
    });
  };
  start();

  return {
    /** @param {string} method @param {unknown} params */
    call(method, params) {
      return new Promise((resolve, reject) => {
        const proc = child;
        if (!proc || !proc.stdin || !proc.stdin.writable) { reject(new Error(lastError || '后台进程还没起来')); return; }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    },
    stop() { stopped = true; if (child) child.kill(); },
  };
}

module.exports = { startBridge, ROOT };

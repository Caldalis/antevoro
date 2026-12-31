import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { socketPath } from '../daemon/socket.ts';
import { readLanguage } from '../shared/locale.ts';
import { writeSpool, writeSpoolRequest, repliesDir, LIVE_ONLY_REQUEST_KINDS, type SpoolRequest, type SpoolSignal } from '../daemon/sources/spool.ts';

// CLI 到 daemon 的两条路：unix socket（daemon 在跑：同步拿回执）；文件队列 spool（daemon 不在跑：留着，它一起来就处理）。
// 客户端里没有逻辑（architecture-v3 §1.2）。

export type RequestInput = Parameters<typeof writeSpoolRequest>[1];

async function call(home: string, method: string, params: unknown, timeoutMs: number): Promise<{ ok: true; result: unknown } | { ok: false; why: string; connected: boolean }> {
  const zh = readLanguage(home) === 'zh';
  const path = socketPath(home);
  if (!existsSync(path)) return { ok: false, why: zh ? 'daemon 没在跑（没有 socket）' : 'Daemon is not running (no socket)', connected: false };
  return new Promise((resolve) => {
    const sock = connect(path);
    let done = false;
    let connected = false;
    const finish = (r: { ok: true; result: unknown } | { ok: false; why: string; connected: boolean }) => { if (done) return; done = true; clearTimeout(timer); sock.destroy(); resolve(r); };
    const timer = setTimeout(() => finish({ ok: false, why: zh ? `daemon ${Math.round(timeoutMs / 1000)} 秒没有回执` : `No reply from daemon within ${Math.round(timeoutMs / 1000)}s`, connected: true }), timeoutMs);
    sock.on('error', (e) => finish({ ok: false, why: zh ? `连不上 daemon：${e.message}` : `Cannot connect to daemon: ${e.message}`, connected }));
    sock.on('close', () => finish({ ok: false, why: zh ? 'daemon 关了连接' : 'Daemon closed the connection', connected }));
    sock.on('connect', () => {
      connected = true;
      sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n');
      const rl = createInterface({ input: sock });
      rl.on('error', (e) => finish({ ok: false, why: zh ? `连不上 daemon：${e.message}` : `Cannot connect to daemon: ${e.message}`, connected }));
      rl.on('line', (line) => {
        try {
          const m = JSON.parse(line) as { id?: unknown; result?: unknown; error?: { message?: string } };
          if (m.id !== 1) return;
          if (m.error) finish({ ok: false, why: m.error.message ?? (zh ? 'daemon 拒绝' : 'Rejected by daemon'), connected: true });
          else finish({ ok: true, result: m.result });
        } catch { /* 不是我们的行 */ }
      });
    });
  });
}

// 请求：socket 优先；连不上就写 spool 并等回执文件（daemon 不在跑时等不到，调用方自己说明）。
// spool: false 给"此刻不成就算了"的请求用（菜单栏点的 Y）：daemon 不在就直接失败，不留一个几天后才落地的点头
export async function request<T>(home: string, req: RequestInput, timeoutMs = 60_000, opts: { spool?: boolean } = {}): Promise<{ reply: T | null; via: 'socket' | 'spool'; why?: string }> {
  const r = await call(home, 'request', req, timeoutMs);
  if (r.ok) return { reply: r.result as T, via: 'socket' };
  if (r.connected || opts.spool === false || LIVE_ONLY_REQUEST_KINDS.has(req.kind)) return { reply: null, via: 'socket', why: r.why };
  const spool = join(home, 'spool');
  const id = writeSpoolRequest(spool, req);
  const reply = join(repliesDir(spool), `${id}.json`);
  // daemon 未运行时仅短等一个重启窗口（最多 2 秒），不复用 15~25 分钟的 socket 执行超时
  const waitMs = Math.min(timeoutMs, 2_000);
  for (let waited = 0; waited < waitMs; waited += 500) {
    if (existsSync(reply)) {
      try {
        const body = JSON.parse(readFileSync(reply, 'utf8')) as T;
        rmSync(reply, { force: true });
        return { reply: body, via: 'spool' };
      } catch {
        rmSync(reply, { force: true });
        return { reply: null, via: 'spool', why: 'spool 回执文件损坏' };
      }
    }
    await new Promise((res) => setTimeout(res, 500));
  }
  return { reply: null, via: 'spool', why: r.why };
}

// 信号：socket 优先；连不上就写 spool，不等
export async function signal(home: string, s: SpoolSignal): Promise<'socket' | 'spool'> {
  const r = await call(home, 'signal', s, 3_000);
  if (r.ok) return 'socket';
  writeSpool(join(home, 'spool'), s);
  return 'spool';
}

export async function ping(home: string): Promise<{ pid: number; version?: string } | null> {
  const r = await call(home, 'ping', {}, 2_000);
  return r.ok ? (r.result as { pid: number; version?: string }) : null;
}

export async function status(home: string): Promise<Record<string, unknown> | null> {
  const r = await call(home, 'status', {}, 5_000);
  return r.ok ? (r.result as Record<string, unknown>) : null;
}

export interface PushedEvent { kind: string; ts: string; data: Record<string, unknown> }

// 订阅推送：连接保持打开，daemon 每有事就写一行 {method: "event", params}；返回快照与关闭函数。连不上就 null（没有 spool 可退：推送只在 daemon 在跑时有意义）
export function subscribe(home: string, kinds: string[], onEvent: (e: PushedEvent) => void, onClose?: (why: string) => void, handshakeMs = 5_000): Promise<{ snapshot: Record<string, unknown> | null; kinds: string[]; close: () => void } | null> {
  const path = socketPath(home);
  if (!existsSync(path)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const sock = connect(path);
    let opened = false;
    let settled = false;
    let closedNotified = false;
    const fail = () => { if (settled) return; settled = true; clearTimeout(timer); sock.destroy(); resolve(null); };
    const notifyClose = (why: string) => { if (closedNotified) return; closedNotified = true; onClose?.(why); };
    const timer = setTimeout(fail, handshakeMs);
    sock.on('error', (e) => { if (!opened) fail(); else notifyClose(e.message); });
    sock.on('close', () => { if (!opened) fail(); else notifyClose(readLanguage(home) === 'zh' ? 'daemon 关了连接' : 'Daemon closed the connection'); });
    sock.on('connect', () => {
      sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'subscribe', params: { kinds } }) + '\n');
      const rl = createInterface({ input: sock });
      rl.on('error', (e) => { if (!opened) fail(); else notifyClose(e.message); });
      rl.on('line', (line) => {
        let m: { id?: unknown; result?: { snapshot?: Record<string, unknown> | null; kinds?: string[] }; error?: { message?: string }; method?: string; params?: PushedEvent };
        try { m = JSON.parse(line) as typeof m; } catch { return; }
        if (m.id === 1 && !opened) {
          if (m.error) { fail(); return; }
          opened = true;
          settled = true;
          clearTimeout(timer);
          resolve({ snapshot: m.result?.snapshot ?? null, kinds: m.result?.kinds ?? kinds, close: () => sock.destroy() });
          return;
        }
        if (m.method === 'event' && m.params) onEvent(m.params);
      });
    });
  });
}

export type { SpoolRequest };

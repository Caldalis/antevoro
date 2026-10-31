import { createServer, type Server, type Socket } from 'node:net';
import { existsSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { SpoolRequest, SpoolSignal } from './sources/spool.ts';

// unix socket 接口（architecture-v3 §1.2、阶段 IV 的前置）：daemon 唯一的进程间接口。CLI 与将来的桌面壳都是它的无逻辑客户端。
// 一行一条 JSON-RPC 2.0（{id, method, params} → {id, result} | {id, error}）。方法：request（和 spool 同一套请求，同步拿回执）、signal（投一条信号）、ping。
// 文件队列 spool 保留：daemon 不在跑时 CLI 退回去写文件，它一起来就先处理。

export const socketPath = (home: string): string => join(home, 'antevoro.sock');

export interface SocketDeps {
  home: string;
  log: (l: string) => void;
  onRequest: (req: SpoolRequest) => Promise<unknown>;
  onSignal: (s: SpoolSignal) => { ok: boolean; id: string };
  parseRequest: (raw: Record<string, unknown>) => SpoolRequest | null;
  parseSignal: (raw: unknown) => SpoolSignal | null;
}

export class SocketServer {
  private d: SocketDeps;
  private server: Server | null = null;
  private clients = new Set<Socket>();
  constructor(deps: SocketDeps) { this.d = deps; }

  start(): void {
    const path = socketPath(this.d.home);
    if (existsSync(path)) rmSync(path, { force: true });   // 上次没清掉的残留；在跑的另一个 daemon 会在 listen 时失败
    this.server = createServer((sock) => this.serve(sock));
    this.server.on('error', (e) => this.d.log(`[socket] ${e.message}`));
    this.server.listen(path, () => { try { chmodSync(path, 0o600); } catch { /* 忽略 */ } this.d.log(`[socket] listening ${path}`); });
  }

  stop(): void {
    for (const c of this.clients) c.destroy();
    this.server?.close();
    try { rmSync(socketPath(this.d.home), { force: true }); } catch { /* 忽略 */ }
  }

  private serve(sock: Socket): void {
    this.clients.add(sock);
    sock.on('close', () => this.clients.delete(sock));
    sock.on('error', () => this.clients.delete(sock));
    const rl = createInterface({ input: sock });
    rl.on('line', (line) => { void this.handle(sock, line); });
  }

  private async handle(sock: Socket, line: string): Promise<void> {
    if (!line.trim()) return;
    let msg: { id?: unknown; method?: unknown; params?: unknown };
    try { msg = JSON.parse(line) as typeof msg; } catch { this.reply(sock, null, undefined, { code: -32700, message: '不是 JSON' }); return; }
    const id = msg.id ?? null;
    try {
      if (msg.method === 'ping') return this.reply(sock, id, { ok: true, pid: process.pid });
      if (msg.method === 'signal') {
        const s = this.d.parseSignal(msg.params);
        if (!s) return this.reply(sock, id, undefined, { code: -32602, message: '信号格式不对：source、type、summary、salience' });
        return this.reply(sock, id, this.d.onSignal(s));
      }
      if (msg.method === 'request') {
        const p = msg.params && typeof msg.params === 'object' ? { ...(msg.params as Record<string, unknown>) } : null;
        if (!p || typeof p.kind !== 'string') return this.reply(sock, id, undefined, { code: -32602, message: '请求要带 kind' });
        if (typeof p.id !== 'string') p.id = `sock-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const req = this.d.parseRequest(p);
        if (!req) return this.reply(sock, id, undefined, { code: -32602, message: `无法处理的请求 ${String(p.kind)}` });
        return this.reply(sock, id, await this.d.onRequest(req));
      }
      this.reply(sock, id, undefined, { code: -32601, message: `没有叫 ${String(msg.method)} 的方法：ping、signal、request` });
    } catch (e) {
      this.reply(sock, id, undefined, { code: -32000, message: e instanceof Error ? e.message : String(e) });
    }
  }

  private reply(sock: Socket, id: unknown, result?: unknown, error?: { code: number; message: string }): void {
    if (sock.destroyed) return;
    sock.write(JSON.stringify(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result }) + '\n');
  }
}

import { createServer, type Server, type Socket } from 'node:net';
import { existsSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { SpoolRequest, SpoolSignal } from './sources/spool.ts';
import { isEventKind, EVENT_KINDS, type Events, type EventKind } from './events.ts';
import { APP_VERSION } from '../shared/version.ts';

// unix socket 接口（architecture-v3 §1.2、阶段 IV 的前置）：daemon 唯一的进程间接口。CLI 与将来的桌面壳都是它的无逻辑客户端。
// 一行一条 JSON-RPC 2.0（{id, method, params} → {id, result} | {id, error}）。方法：request（和 spool 同一套请求，同步拿回执）、signal（投一条信号）、ping、
// status（结构化的状态快照）、subscribe（此后这条连接收 {method: "event", params: {kind, ts, data}} 推送，kinds 不给就全收）、unsubscribe。
// 文件队列 spool 保留：daemon 不在跑时 CLI 退回去写文件，它一起来就先处理。

export const socketPath = (home: string): string => join(home, 'antevoro.sock');

export interface SocketDeps {
  home: string;
  log: (l: string) => void;
  onRequest: (req: SpoolRequest) => Promise<unknown>;
  onSignal: (s: SpoolSignal) => { ok: boolean; id: string };
  parseRequest: (raw: Record<string, unknown>) => SpoolRequest | null;
  parseSignal: (raw: unknown) => SpoolSignal | null;
  events?: Events;
  status?: () => unknown;
}

export class SocketServer {
  private d: SocketDeps;
  private server: Server | null = null;
  private clients = new Set<Socket>();
  private subscribers = new Map<Socket, Set<EventKind> | null>();   // null = 全收
  private unhook: (() => void) | null = null;
  constructor(deps: SocketDeps) { this.d = deps; }

  start(): void {
    const path = socketPath(this.d.home);
    if (existsSync(path)) rmSync(path, { force: true });   // 上次没清掉的残留；在跑的另一个 daemon 会在 listen 时失败
    this.server = createServer((sock) => this.serve(sock));
    this.server.on('error', (e) => this.d.log(`[socket] ${e.message}`));
    this.server.listen(path, () => { try { chmodSync(path, 0o600); } catch { /* 忽略 */ } this.d.log(`[socket] listening ${path}`); });
    this.unhook = this.d.events?.on((e) => {
      for (const [sock, kinds] of [...this.subscribers]) {
        if (kinds && !kinds.has(e.kind)) continue;
        this.write(sock, { jsonrpc: '2.0', method: 'event', params: e });
      }
    }) ?? null;
  }

  stop(): void {
    this.unhook?.();
    for (const c of this.clients) c.destroy();
    this.subscribers.clear();
    this.server?.close();
    try { rmSync(socketPath(this.d.home), { force: true }); } catch { /* 忽略 */ }
  }

  get subscriberCount(): number { return this.subscribers.size; }

  private serve(sock: Socket): void {
    this.clients.add(sock);
    const rl = createInterface({ input: sock });
    let closed = false;
    const gone = () => {
      if (closed) return;
      closed = true;
      this.clients.delete(sock);
      this.subscribers.delete(sock);
      rl.close();
    };
    sock.on('close', gone);
    sock.on('error', gone);
    // readline 会把 sock 上的 error（如对端超时断开后的 EPIPE）再转发到 rl，不监听会变成未捕获异常
    rl.on('error', gone);
    rl.on('line', (line) => { void this.handle(sock, line); });
  }

  private async handle(sock: Socket, line: string): Promise<void> {
    if (!line.trim()) return;
    let msg: { id?: unknown; method?: unknown; params?: unknown };
    try { msg = JSON.parse(line) as typeof msg; } catch { this.reply(sock, null, undefined, { code: -32700, message: '不是 JSON' }); return; }
    const id = msg.id ?? null;
    try {
      if (msg.method === 'ping') return this.reply(sock, id, { ok: true, pid: process.pid, version: APP_VERSION });
      if (msg.method === 'status') return this.reply(sock, id, this.d.status ? this.d.status() : { ok: false, detail: '这个 daemon 没有状态快照' });
      if (msg.method === 'subscribe') {
        const raw = msg.params && typeof msg.params === 'object' ? (msg.params as { kinds?: unknown }).kinds : undefined;
        let kinds: Set<EventKind> | null = null;
        if (Array.isArray(raw) && raw.length) {
          const bad = raw.filter((k) => !isEventKind(k));
          if (bad.length) return this.reply(sock, id, undefined, { code: -32602, message: `不认识的事件类 ${bad.map(String).join('、')}；有：${EVENT_KINDS.join('、')}` });
          kinds = new Set(raw as EventKind[]);
        }
        this.subscribers.set(sock, kinds);
        return this.reply(sock, id, { ok: true, kinds: kinds ? [...kinds] : [...EVENT_KINDS], snapshot: this.d.status ? this.d.status() : null });
      }
      if (msg.method === 'unsubscribe') { this.subscribers.delete(sock); return this.reply(sock, id, { ok: true }); }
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
      this.reply(sock, id, undefined, { code: -32601, message: `没有叫 ${String(msg.method)} 的方法：ping、status、subscribe、unsubscribe、signal、request` });
    } catch (e) {
      this.reply(sock, id, undefined, { code: -32000, message: e instanceof Error ? e.message : String(e) });
    }
  }

  private write(sock: Socket, payload: unknown): boolean {
    if (sock.destroyed || !sock.writable) { this.clients.delete(sock); this.subscribers.delete(sock); return false; }
    try { sock.write(JSON.stringify(payload) + '\n'); return true; }
    catch { this.clients.delete(sock); this.subscribers.delete(sock); return false; }
  }

  private reply(sock: Socket, id: unknown, result?: unknown, error?: { code: number; message: string }): void {
    this.write(sock, error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result });
  }
}

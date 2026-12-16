import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import type {
  ThreadStartParams, ThreadStartResponse, ThreadResumeParams, ThreadForkParams, TurnStartParams, TurnStartResponse,
} from './types.ts';
import { codexBin } from '../shared/codex-bin.ts';

// codex app-server 的 stdio 客户端：一行一条 JSON-RPC。daemon 是它唯一的客户端（architecture-v3 §1、§9）。
// 三类消息：我们发的请求及其响应；服务端通知（无 id）；服务端请求（有 method 有 id，必须应答，如 item/tool/call）。

export type NotificationHandler = (method: string, params: any) => void;
export type ServerRequestHandler = (params: any) => Promise<unknown> | unknown;

export interface AppServerOptions {
  codexHome: string;
  env?: NodeJS.ProcessEnv;
  configOverrides?: Record<string, string>;   // 传给 `codex app-server -c k=v`
  requestTimeoutMs?: number;
  log?: (line: string) => void;
}

interface Pending { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; method: string }

export class AppServer extends EventEmitter {
  private proc: ChildProcess | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private notificationHandlers: NotificationHandler[] = [];
  private requestHandlers = new Map<string, ServerRequestHandler>();
  private opts: AppServerOptions;
  alive = false;
  userAgent: string | null = null;

  constructor(opts: AppServerOptions) {
    super();
    this.opts = opts;
  }

  async start(): Promise<void> {
    const args = ['app-server'];
    for (const [k, v] of Object.entries(this.opts.configOverrides ?? {})) args.push('-c', `${k}=${v}`);
    const proc = spawn(codexBin(), args, {
      env: { ...(this.opts.env ?? process.env), CODEX_HOME: this.opts.codexHome },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    this.alive = true;
    proc.stdin?.on('error', () => { /* 对端退出后再写不能变未捕获异常 */ });
    const rl = createInterface({ input: proc.stdout! });
    rl.on('error', () => { /* 随 exit 收尾 */ });
    rl.on('line', (line) => this.onLine(line));
    proc.stderr!.on('data', (chunk: Buffer) => {
      for (const l of chunk.toString().split('\n')) {
        if (l.trim() && !/Model metadata for/.test(l)) this.opts.log?.(`[app-server] ${l.slice(0, 500)}`);
      }
    });
    proc.on('exit', (code, signal) => {
      this.alive = false;
      this.failPending(new Error(`app-server exited (code ${code}, signal ${signal})`));
      this.emit('exit', { code, signal });
    });
    proc.on('error', (e) => {
      this.alive = false;
      this.failPending(new Error(`app-server error: ${e.message}`));
      this.emit('exit', { code: null, signal: null, error: e });
    });

    try {
      const init = await this.request<{ userAgent: string }>('initialize', {
        clientInfo: { name: 'antevoro', title: null, version: '0.1.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },   // dynamicTools 要这个（RESULTS A2）
      }, 30_000);
      this.userAgent = init.userAgent;
      this.notify('initialized', undefined);
    } catch (e) {
      this.stop();
      throw e;
    }
  }

  private failPending(err: Error): void {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
  }

  stop(): void {
    const p = this.proc;
    this.proc = null;
    this.alive = false;
    this.failPending(new Error('app-server stopped'));
    if (!p) return;
    try { p.kill('SIGTERM'); } catch { /* 已退出 */ }
    setTimeout(() => { if (p.exitCode === null) { try { p.kill('SIGKILL'); } catch { /* 已退出 */ } } }, 3000).unref();
  }

  onNotification(handler: NotificationHandler): () => void {
    this.notificationHandlers.push(handler);
    return () => { this.notificationHandlers = this.notificationHandlers.filter((h) => h !== handler); };
  }

  onServerRequest(method: string, handler: ServerRequestHandler): void {
    this.requestHandlers.set(method, handler);
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = this.opts.requestTimeoutMs ?? 60_000): Promise<T> {
    if (!this.alive || !this.proc) return Promise.reject(new Error(`app-server not running (${method})`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`app-server request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      if (!this.send({ jsonrpc: '2.0', id, method, params })) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error(`app-server stdin not writable (${method})`));
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.send(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params });
  }

  // ---- 常用请求 ----
  threadStart(p: ThreadStartParams): Promise<ThreadStartResponse> { return this.request('thread/start', p); }
  threadResume(p: ThreadResumeParams): Promise<ThreadStartResponse> { return this.request('thread/resume', p); }
  threadFork(p: ThreadForkParams): Promise<ThreadStartResponse> { return this.request('thread/fork', p); }
  turnStart(p: TurnStartParams): Promise<TurnStartResponse> { return this.request('turn/start', p); }
  turnInterrupt(threadId: string, turnId: string): Promise<unknown> { return this.request('turn/interrupt', { threadId, turnId }); }

  private send(msg: unknown): boolean {
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      const s = JSON.stringify(msg);
      this.opts.log?.(`>> ${s.slice(0, 400)}`);
      stdin.write(s + '\n');
      return true;
    } catch {
      return false;
    }
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let m: any;
    try { m = JSON.parse(line); } catch { this.opts.log?.(`[app-server] non-json: ${line.slice(0, 200)}`); return; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    const isServerRequest = m.method !== undefined && m.id !== undefined;
    const isResponse = m.method === undefined && m.id !== undefined;
    if (isResponse) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(`${p.method}: ${JSON.stringify(m.error)}`));
      else p.resolve(m.result);
      return;
    }
    if (isServerRequest) { void this.handleServerRequest(m); return; }
    if (m.method) {
      this.opts.log?.(`<< ${m.method} ${JSON.stringify(m.params ?? {}).slice(0, 300)}`);
      for (const h of this.notificationHandlers) {
        try { h(m.method, m.params); } catch (e) { this.emit('handlerError', e); }
      }
    }
  }

  private async handleServerRequest(m: { id: number | string; method: string; params: unknown }): Promise<void> {
    const handler = this.requestHandlers.get(m.method);
    this.opts.log?.(`<? ${m.method} ${JSON.stringify(m.params ?? {}).slice(0, 300)}`);
    if (!handler) {
      this.send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `antevoro: no handler for ${m.method}` } });
      return;
    }
    try {
      const result = await handler(m.params);
      this.send({ jsonrpc: '2.0', id: m.id, result: result ?? {} });
    } catch (e) {
      this.send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: e instanceof Error ? e.message : String(e) } });
    }
  }
}

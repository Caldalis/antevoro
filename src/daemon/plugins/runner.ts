import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { encode, parseLine, PROTOCOL_VERSION, type HostMsg, type Manifest, type PluginMsg } from './protocol.ts';
import { withUserBin } from '../launchd.ts';

// 守着一个插件进程：拉起、按行读它说的话、崩了退避重拉、替心智转发只读查询。和感知助手同一套路。

const RESTART_BACKOFF_MS = [5_000, 30_000, 120_000, 300_000];
const STABLE_MS = 60_000;          // 活过这么久才算稳，崩溃计数清零
const QUERY_TIMEOUT_MS = 30_000;
const MAX_LINE = 256 * 1024;       // 插件主动说的话：过长的一行丢掉
const MAX_RESULT = 16 * 1024 * 1024;   // 我们问出来的结果可以长，宿主那层再截短；上限和 lark-cli 一次的输出一样

export type QueryResult = { ok: true; data: unknown } | { ok: false; error: string };
export type Said = Exclude<PluginMsg, { t: 'result' }>;

export interface RunnerDeps {
  dir: string;
  manifest: Manifest;
  node: string;
  config: Record<string, unknown>;
  exclude: string[];
  onMsg: (m: Said) => void;
  onBad: (why: string) => void;
  onState: (alive: boolean, note: string | null) => void;
  log: (l: string) => void;
}

export class Runner {
  private d: RunnerDeps;
  private proc: ChildProcess | null = null;
  private crashes = 0;
  private startedAt = 0;
  private stopped = false;
  private seq = 0;
  private timer: NodeJS.Timeout | null = null;
  private waiting = new Map<string, { done: (r: QueryResult) => void; timer: NodeJS.Timeout }>();

  constructor(deps: RunnerDeps) { this.d = deps; }

  get alive(): boolean { return this.proc !== null; }

  start(): void {
    const [first, ...rest] = this.d.manifest.command;
    const isNode = first === 'node';
    const cmd = isNode ? this.d.node : first!.startsWith('./') ? join(this.d.dir, first!) : first!;
    const args = isNode ? ['--experimental-strip-types', '--no-warnings', ...rest] : rest;
    const name = this.d.manifest.name;
    const home = process.env.HOME ?? '';
    const proc = spawn(cmd, args, {
      cwd: this.d.dir, stdio: ['pipe', 'pipe', 'pipe'],
      // 打包后 node 是 Electron 主可执行文件，须带 ELECTRON_RUN_AS_NODE=1 才以 Node 模式运行
      env: {
        PATH: withUserBin(process.env.PATH ?? '/usr/bin:/bin', home),
        HOME: home,
        LANG: process.env.LANG ?? 'en_US.UTF-8',
        NO_COLOR: '1',
        ANTEVORO_PLUGIN: name,
        ...(isNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
    });
    this.proc = proc;
    this.startedAt = Date.now();
    proc.stdin!.on('error', () => { /* 对端没了，exit 会收尾 */ });
    createInterface({ input: proc.stdout! }).on('line', (line) => this.line(line));
    proc.stderr!.on('data', (b: Buffer) => { const t = b.toString().trim(); if (t) this.d.log(`[plugin:${name}] ${t.slice(0, 200)}`); });
    let ended = false;
    const end = (note: string): void => { if (ended) return; ended = true; this.gone(proc, note); };
    proc.on('error', (e) => end(`起不来：${e.message}`));
    proc.on('exit', (code, signal) => end(`退出（code ${code}, signal ${signal}）`));
    this.send({ t: 'init', protocol: PROTOCOL_VERSION, config: this.d.config, exclude: this.d.exclude });
    this.d.onState(true, null);
  }

  private gone(proc: ChildProcess, note: string): void {
    if (this.proc === proc) this.proc = null;
    for (const id of [...this.waiting.keys()]) this.settle(id, { ok: false, error: '插件退出了' });
    if (this.stopped) return;
    if (Date.now() - this.startedAt > STABLE_MS) this.crashes = 0;
    const wait = RESTART_BACKOFF_MS[Math.min(this.crashes, RESTART_BACKOFF_MS.length - 1)]!;
    this.crashes++;
    const why = `${note}，${wait / 1000} 秒后重拉`;
    this.d.onState(false, why);
    this.d.log(`[plugin:${this.d.manifest.name}] ${why}`);
    this.timer = setTimeout(() => { this.timer = null; if (!this.stopped) this.start(); }, wait);
  }

  private line(raw: string): void {
    if (!raw.trim()) return;
    if (raw.length > MAX_LINE) {
      const id = [...this.waiting.keys()].find((x) => raw.includes(`"${x}"`));   // 长的一行只收在等的那个结果
      if (!id || raw.length > MAX_RESULT) {
        const mb = (n: number): string => `${(n / 1024 / 1024).toFixed(1)} MB`;
        this.d.onBad(`一行太长（${mb(raw.length)}），丢掉`);
        // 答了但收不下：当场告诉等的人，不让它白等到超时
        if (id) this.settle(id, { ok: false, error: `插件答了，但结果有 ${mb(raw.length)}，超过上限 ${mb(MAX_RESULT)}，没收` });
        return;
      }
    }
    const p = parseLine(raw);
    if (!p.ok) { this.d.onBad(p.why); return; }
    const m = p.msg;
    if (m.t === 'result') this.settle(m.id, m.ok ? { ok: true, data: m.data } : { ok: false, error: m.error ?? '插件没说原因' });
    else this.d.onMsg(m);
  }

  private settle(id: string, r: QueryResult): void {
    const w = this.waiting.get(id);
    if (!w) return;
    clearTimeout(w.timer);
    this.waiting.delete(id);
    w.done(r);
  }

  send(m: HostMsg): boolean {
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed) return false;
    try { stdin.write(encode(m)); return true; } catch { return false; }
  }

  // 查询与动作同一条通道：daemon 发 op+params，插件回 result。谁发起、经什么校验、怎么记账在宿主那层管
  request(op: string, params: Record<string, unknown>): Promise<QueryResult> {
    if (!this.alive) return Promise.resolve({ ok: false, error: '插件没在跑' });
    const id = `q${++this.seq}-${Date.now().toString(36)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.waiting.delete(id); resolve({ ok: false, error: `插件 ${QUERY_TIMEOUT_MS / 1000} 秒没答` }); }, QUERY_TIMEOUT_MS);
      this.waiting.set(id, { done: resolve, timer });
      if (!this.send({ t: 'query', id, op, params })) { clearTimeout(timer); this.waiting.delete(id); resolve({ ok: false, error: '写不进插件' }); }
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const proc = this.proc;
    if (!proc) return;
    this.send({ t: 'stop' });
    setTimeout(() => { try { proc.kill('SIGTERM'); } catch { /* 已经退了 */ } }, 1500).unref();
  }
}

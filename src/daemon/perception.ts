import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import type { Store } from '../store/repo.ts';
import type { SignalBus } from './bus.ts';
import type { PerceptionConfig } from '../shared/config.ts';
import type { Lang } from '../shared/locale.ts';
import type { Events } from './events.ts';

// 感知的免费层（product-design §4.2、architecture §4.6，阶段 III 第一批）。
// 一个不申请任何权限的 Swift 小进程（perception/main.swift）报：前台应用、睡眠与唤醒、锁屏与解锁、键鼠空闲、全屏、浏览器当前标签（只在用户早已授权时）。
// 这里只做三件事：守着它、把它的事件变成状态与活动账、给注意状态和摘要用。排除名单在助手里就生效，名字和标题不出那个进程。
// 它不在也能活：注意状态退回只看键鼠空闲，睡醒改由 sysctl 的 kern.waketime 探。

export const HELPER_SOURCE = fileURLToPath(new URL('../../perception/main.swift', import.meta.url));
export const DESKTOP_SOURCE = fileURLToPath(new URL('../../perception/desktop.swift', import.meta.url));
export const LOOK_SOURCE = fileURLToPath(new URL('../../perception/look.swift', import.meta.url));

// doc：前台窗口正在编辑的文件路径（助手读 AXDocument，要辅助功能权限与 titles 开着）；没有或不是本地文件就是 null
export interface Front { app: string; bundle: string; excluded: boolean; fullscreen: boolean; title: string | null; host: string | null; doc?: string | null }

// macOS TCC 归属到启动感知助手的 responsible 进程：打包版是 Antevoro，源码模式是 node
export function tccSubjectName(execPath: string = process.execPath): string {
  const m = /\/([^/]+)\.app\/Contents\/MacOS\/[^/]+$/.exec(execPath);
  if (m) return m[1]!;
  return basename(execPath) || 'Antevoro';
}

export function tccBundleId(execPath: string = process.execPath): string | null {
  const m = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath);
  if (!m) return null;
  const plist = join(m[1]!, 'Contents', 'Info.plist');
  if (existsSync(plist)) {
    try {
      const xml = readFileSync(plist, 'utf8');
      const id = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(xml)?.[1]?.trim();
      if (id) return id;
    } catch { /* fallback below */ }
  }
  return basename(m[1]!) === 'Antevoro.app' ? 'co.antevoro.app' : null;
}

export function resetAccessibilityTcc(bundleId: string): boolean {
  if (process.platform !== 'darwin' || !/^[A-Za-z0-9.-]+$/.test(bundleId)) return false;
  try {
    execFileSync('tccutil', ['reset', 'Accessibility', bundleId], { stdio: 'ignore', timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export function fileUrlPath(v: unknown): string | null {
  if (typeof v !== 'string' || !v.startsWith('file://')) return null;
  try { return fileURLToPath(v); } catch { return null; }
}
export interface PerceptionSnapshot {
  alive: boolean;
  reason: string | null;            // 助手没起来的原因
  front: Front | null;
  frontSince?: string | null;       // 当前这一前台段从什么时候开始（摘要里的停留时长）
  idleSeconds: number | null;
  locked: boolean;
  asleep: boolean;
  lastSleepAt: string | null;
  lastWakeAt: string | null;
  lastUnlockAt: string | null;
  browsers: Record<string, string>; // bundle → granted | denied | not-running | would-prompt | off
  accessibility: boolean | null;    // 辅助功能权限（窗口标题、agent 配方要它）；null 不知道
  sampleAt: string | null;
}
export interface ActivitySegment { start: string; end: string; app: string; host: string | null; title: string | null; seconds: number }
export interface ActivitySummary {
  sinceMinute: string;
  activeSeconds: number;
  apps: Array<{ app: string; seconds: number }>;
  hosts: Array<{ host: string; seconds: number }>;
  titles: Array<{ app: string; title: string; seconds: number }>;
  segments: ActivitySegment[];
}

export interface PerceptionDeps { home: string; config: PerceptionConfig; store: Store; bus: SignalBus; log: (l: string) => void; onWake?: (asleepMs: number) => void; events?: Events; execPath?: string; resetAccessibility?: (bundleId: string) => boolean }
export const stateFile = (home: string): string => join(home, 'state', 'perception.json');

const ACTIVE_IDLE_MAX_S = 120;       // 空闲超过这么久的采样不算在用
const FRONT_DWELL_MS = 30_000;      // 停够这么久才成一信号：快速 alt-tab 不报
const FRONT_SIGNAL_PER_HOUR = 60;   // 信号表兜底，别让反复切换把库刷满
const RESTART_BACKOFF_MS = [5_000, 30_000, 120_000, 300_000];

export class Perception {
  private d: PerceptionDeps;
  private binPath: string | null = null;
  private proc: ChildProcess | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private crashes = 0;
  private stopped = false;
  private state: PerceptionSnapshot = { alive: false, reason: null, front: null, frontSince: null, idleSeconds: null, locked: false, asleep: false, lastSleepAt: null, lastWakeAt: null, lastUnlockAt: null, browsers: {}, accessibility: null, sampleAt: null };
  private segment: { key: string; app: string; host: string | null; title: string | null; since: number; emitted: boolean } | null = null;
  private frontSignals: number[] = [];
  private seq = 0;
  private buckets = new Map<string, { minute: string; app: string; host: string | null; title: string | null; seconds: number }>();
  private lastFlushMinute = '';
  private lastPrune = 0;
  private lastSysctlWake: number | null = null;
  private lastStateWrite = 0;
  private lastPushed = '';

  private push(kind: string): void {
    const s = this.state;
    this.d.events?.emit('perception', { event: kind, front: s.front, locked: s.locked, asleep: s.asleep, idleSeconds: s.idleSeconds, accessibility: s.accessibility });
  }

  constructor(deps: PerceptionDeps) { this.d = deps; }

  snapshot(): PerceptionSnapshot { return { ...this.state, front: this.state.front ? { ...this.state.front } : null, browsers: { ...this.state.browsers } }; }

  async start(): Promise<void> {
    if (!this.d.config.enabled) { this.state.reason = '配置关掉了（[perception] enabled = false）'; this.d.log('[perception] disabled by config'); this.writeState(0); return; }
    const bin = buildHelper(this.d.home, this.d.log);
    if (!bin.ok) { this.state.reason = bin.why; this.d.log(`[perception] helper unavailable: ${bin.why}`); this.writeState(0); return; }
    this.binPath = bin.path;
    this.spawnHelper(bin.path);
  }

  stop(): void {
    this.stopped = true;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    this.flush(true);
    if (this.proc) { this.proc.kill('SIGTERM'); this.proc = null; }
    this.state.alive = false;
    this.writeState(0);
  }

  private spawnHelper(path: string): void {
    const c = this.d.config;
    const args = ['--sample-ms', String(c.sampleSeconds * 1000), '--exclude', c.excludedApps.join(','), ...(c.browser ? [] : ['--no-browser']), ...(c.titles ? [] : ['--no-titles'])];
    const proc = spawn(path, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '' } });
    this.proc = proc;
    this.state.alive = true; this.state.reason = null;
    let scheduledRestart = false;
    const scheduleRestart = (why: string) => {
      if (this.proc === proc) this.proc = null;
      this.state.alive = false;
      if (this.stopped || scheduledRestart) return;
      scheduledRestart = true;
      const wait = RESTART_BACKOFF_MS[Math.min(this.crashes, RESTART_BACKOFF_MS.length - 1)]!;
      this.crashes++;
      this.state.reason = `${why}，${wait / 1000} 秒后重拉`;
      this.d.log(`[perception] ${why}; restarting in ${wait / 1000}s`);
      this.restartTimer = setTimeout(() => { this.restartTimer = null; if (!this.stopped) this.spawnHelper(path); }, wait);
    };
    proc.stdin?.on('error', () => { /* 助手退出后再写不能带走 daemon */ });
    const rl = createInterface({ input: proc.stdout! });
    rl.on('error', () => { /* 随 exit 收尾 */ });
    rl.on('line', (line) => { try { this.ingestLine(line); } catch (e) { this.d.log(`[perception] bad line: ${e instanceof Error ? e.message : e}`); } });
    proc.stderr!.on('data', (b: Buffer) => { const t = b.toString().trim(); if (t) this.d.log(`[perception] ${t.slice(0, 200)}`); });
    proc.on('error', (e) => scheduleRestart(`助手启动失败（${e.message}）`));
    proc.on('exit', (code, signal) => scheduleRestart(`助手退出（code ${code}, signal ${signal}）`));
    this.d.log(`[perception] helper started pid ${proc.pid}, sample ${c.sampleSeconds}s, excluded ${c.excludedApps.length} apps${c.browser ? '' : ', browser off'}`);
  }

  // 助手的一行事件。公开给测试
  ingestLine(line: string, now: Date = new Date()): void {
    if (!line.trim()) return;
    const e = JSON.parse(line) as Record<string, unknown>;
    const ts = typeof e.ts === 'string' ? e.ts : now.toISOString();
    this.handle(e, ts);
    const kind = String(e.kind ?? '');
    if (kind !== 'sample' && kind !== 'browsers' && kind !== 'grant' && kind !== 'hello') this.push(kind);
    this.writeState(e.kind === 'sample' ? 30_000 : 0);
  }

  // CLI（status、perception）在另一个进程里，看这个文件
  private writeState(minIntervalMs: number): void {
    const t = Date.now();
    if (t - this.lastStateWrite < minIntervalMs) return;
    this.lastStateWrite = t;
    try { mkdirSync(join(this.d.home, 'state'), { recursive: true }); writeFileSync(stateFile(this.d.home), JSON.stringify({ ...this.snapshot(), writtenAt: new Date(t).toISOString() })); } catch { /* 下次再写 */ }
  }

  private handle(e: Record<string, unknown>, ts: string): void {
    switch (e.kind) {
      case 'hello': {
        this.crashes = 0;
        this.state.browsers = (e.browsers && typeof e.browsers === 'object' ? e.browsers : {}) as Record<string, string>;
        this.state.locked = !!e.locked;
        if (typeof e.ax === 'boolean') this.state.accessibility = e.ax;
        return;
      }
      case 'browsers': { this.state.browsers = (e.browsers && typeof e.browsers === 'object' ? e.browsers : {}) as Record<string, string>; return; }
      case 'grant': {
        if (e.what === 'accessibility') { this.state.accessibility = e.result === 'granted'; this.d.log(`[perception] accessibility: ${String(e.result)}`); return; }
        this.d.log(`[perception] browser grant ${String(e.bundle)}: ${String(e.result)}`); return;
      }
      case 'front': {
        this.state.front = e.excluded ? { app: '', bundle: '', excluded: true, fullscreen: false, title: null, host: null } : { app: String(e.app ?? ''), bundle: String(e.bundle ?? ''), excluded: false, fullscreen: false, title: null, host: null };
        if (e.excluded) { this.segment = null; this.state.frontSince = null; }
        return;
      }
      case 'launch': case 'quit': {
        const app = typeof e.app === 'string' ? e.app.trim() : '';
        if (!app || e.excluded) return;
        const bundle = typeof e.bundle === 'string' ? e.bundle : '';
        this.d.bus.emit({
          id: `${String(e.kind)}-${new Date(ts).getTime().toString(36)}-${this.seq++}`, ts, source: 'perception',
          type: e.kind === 'launch' ? 'app.launched' : 'app.quit', ...(bundle ? { key: bundle } : {}),
          summary: `用户${e.kind === 'launch' ? '打开了' : '关掉了'} ${app}`, salience: 0,
        });
        return;
      }
      case 'sample': {
        this.state.sampleAt = ts;
        this.state.idleSeconds = typeof e.idle_s === 'number' ? e.idle_s : null;
        this.state.locked = !!e.locked;
        this.state.asleep = !!e.asleep;
        if (typeof e.ax === 'boolean') this.state.accessibility = e.ax;
        if (e.excluded) { this.state.front = { app: '', bundle: '', excluded: true, fullscreen: false, title: null, host: null }; this.trackFront(ts, null); return; }
        if (typeof e.app !== 'string') { this.state.front = null; this.trackFront(ts, null); return; }
        const tab = e.tab && typeof e.tab === 'object' ? (e.tab as { title?: string; url?: string }) : null;
        const host = tab?.url ? hostOf(tab.url) : null;
        const hostExcluded = !!host && this.d.config.excludedHosts.some((h) => host === h || host.endsWith(`.${h}`));
        const winTitle = typeof e.title === 'string' && e.title ? e.title.slice(0, 120) : null;   // 窗口标题（辅助功能权限）；浏览器用标签标题
        this.state.front = { app: e.app, bundle: String(e.bundle ?? ''), excluded: false, fullscreen: !!e.fullscreen, title: hostExcluded ? null : (tab?.title?.slice(0, 120) ?? winTitle), host: hostExcluded ? null : host, doc: hostExcluded ? null : fileUrlPath(e.doc) };
        const idle = this.state.idleSeconds ?? 0;
        const active = !this.state.locked && !this.state.asleep && idle < ACTIVE_IDLE_MAX_S && !hostExcluded;
        if (active) this.account(ts, this.state.front);
        this.trackFront(ts, active ? this.state.front : null);
        this.flush(false, ts);
        const key = `${this.state.front.app}|${this.state.front.host ?? ''}|${this.state.front.title ?? ''}`;
        if (key !== this.lastPushed) { this.lastPushed = key; this.push('front'); }
        return;
      }
      case 'sleep': {
        this.state.asleep = true; this.state.lastSleepAt = ts;
        this.segment = null; this.state.frontSince = null;
        this.d.bus.emit({ id: `sleep-${Date.now()}-${this.seq++}`, ts, source: 'perception', type: 'system.sleep', summary: '电脑睡了', salience: 1 });
        this.flush(true);
        return;
      }
      case 'wake': {
        const asleepMs = this.state.lastSleepAt ? Math.max(0, new Date(ts).getTime() - new Date(this.state.lastSleepAt).getTime()) : 0;
        this.state.asleep = false; this.state.lastWakeAt = ts;
        this.state.frontSince = null;
        this.d.bus.emit({ id: `wake-${Date.now()}-${this.seq++}`, ts, source: 'perception', type: 'system.wake', summary: `电脑醒了${asleepMs ? `，睡了 ${Math.round(asleepMs / 60_000)} 分钟` : ''}`, salience: 1 });
        this.d.store.insertAttention({ ts, state: 'gap', source: 'wake', inboxReadAt: null, nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });
        this.d.onWake?.(asleepMs);
        return;
      }
      case 'lock': case 'session_inactive': { this.state.locked = true; this.segment = null; this.state.frontSince = null; this.flush(true); return; }
      case 'unlock': case 'session_active': {
        this.state.locked = false; this.state.lastUnlockAt = ts;
        this.state.frontSince = null;
        this.d.store.insertAttention({ ts, state: 'gap', source: 'unlock', inboxReadAt: null, nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });
        return;
      }
      default: return;
    }
  }

  // 前台这一段够久就发一条信号：salience 0/1，不叫醒心智，只让触发器和主动观察看得见。
  // 收尾时补发上一段；重复采样不重复发；排除名单和空闲/锁屏/睡着都收尾不发
  private trackFront(ts: string, front: Front | null): void {
    const nowMs = new Date(ts).getTime();
    if (!Number.isFinite(nowMs)) return;
    if (!front) { this.segment = null; this.state.frontSince = null; return; }
    const key = `${front.app}|${front.bundle}|${front.host ?? ''}|${front.title ?? ''}`;
    if (!this.segment || this.segment.key !== key) {
      if (this.segment) this.emitFrontDue(this.segment, nowMs);
      this.segment = { key, app: front.app, host: front.host, title: front.title, since: nowMs, emitted: false };
      this.state.frontSince = ts;
    }
    this.emitFrontDue(this.segment, nowMs);
  }

  private emitFrontDue(seg: { app: string; host: string | null; title: string | null; since: number; emitted: boolean }, nowMs: number): void {
    if (seg.emitted || nowMs - seg.since < FRONT_DWELL_MS) return;
    seg.emitted = true;
    const cutoff = nowMs - 3_600_000;
    this.frontSignals = this.frontSignals.filter((t) => t > cutoff);
    if (this.frontSignals.length >= FRONT_SIGNAL_PER_HOUR) return;
    this.frontSignals.push(nowMs);
    const seconds = Math.round((nowMs - seg.since) / 1000);
    const browser = !!seg.host;
    this.d.bus.emit({
      id: `front-${nowMs.toString(36)}-${this.seq++}`, ts: new Date(nowMs).toISOString(), source: 'perception',
      type: browser ? 'browser.tab' : 'app.front', key: `front:${seg.app}|${seg.host ?? ''}`,
      summary: browser ? `用户在 ${seg.host} 停留 ${seconds} 秒：${seg.title ?? seg.host}` : `用户在 ${seg.app} 停留 ${seconds} 秒${seg.title ? `：${seg.title}` : ''}`,
      salience: browser ? 1 : 0,
    });
  }

  private account(ts: string, f: Front): void {
    const minute = ts.slice(0, 16);
    const key = `${minute}|${f.app}|${f.host ?? ''}|${f.title ?? ''}`;
    const b = this.buckets.get(key) ?? { minute, app: f.app, host: f.host, title: f.title, seconds: 0 };
    b.seconds += this.d.config.sampleSeconds;
    this.buckets.set(key, b);
  }

  // 分钟一换就把上一分钟写库；停机或锁屏时全写
  private flush(all: boolean, ts = new Date().toISOString()): void {
    const minute = ts.slice(0, 16);
    if (!all && minute === this.lastFlushMinute) return;
    this.lastFlushMinute = minute;
    const rows = [...this.buckets.values()].filter((b) => all || b.minute < minute);
    if (rows.length) {
      try { this.d.store.addActivity(rows.map((b) => ({ ...b, seconds: Math.min(b.seconds, 60) }))); } catch (e) { this.d.log(`[perception] activity write failed: ${e instanceof Error ? e.message : e}`); }
      for (const [k, b] of this.buckets) if (all || b.minute < minute) this.buckets.delete(k);
    }
    const nowMs = new Date(ts).getTime();
    if (nowMs - this.lastPrune > 3_600_000) {
      this.lastPrune = nowMs;
      const before = new Date(nowMs - this.d.config.retentionDays * 86_400_000).toISOString().slice(0, 16);
      try { const n = this.d.store.pruneActivity(before); if (n) this.d.log(`[perception] pruned ${n} activity rows older than ${this.d.config.retentionDays} days`); } catch { /* 下次再试 */ }
    }
  }

  // 让在跑的助手去弹浏览器授权框（TCC 归属当前常驻进程；终端里跑会授到终端名下）
  requestBrowserGrant(lang: Lang = 'zh'): { ok: boolean; detail: string } {
    const zh = lang === 'zh';
    if (!this.proc?.stdin || !this.state.alive) {
      return {
        ok: false,
        detail: zh
          ? `助手没在跑${this.state.reason ? `（${this.state.reason}）` : ''}`
          : `Perception helper is not running${this.state.reason ? ` (${this.state.reason})` : ''}`,
      };
    }
    this.proc.stdin.write('grant-browser\n');
    const subject = tccSubjectName();
    return {
      ok: true,
      detail: zh
        ? `已请求浏览器自动化授权（归属 ${subject}）：请在系统弹框点“允许”；若未弹窗，可在“系统设置 → 隐私与安全性 → 自动化”中为 ${subject} 开启`
        : `Requested browser Automation permission for ${subject}: click Allow in the macOS prompt, or enable ${subject} in System Settings → Privacy & Security → Automation`,
    };
  }

  // 辅助功能权限（窗口标题、look、agent 配方）：打包版 TCC 归属 Antevoro，源码版归属 node
  requestAccessibilityGrant(lang: Lang = 'zh'): { ok: boolean; detail: string } {
    const zh = lang === 'zh';
    if (!this.proc?.stdin || !this.state.alive) {
      return {
        ok: false,
        detail: zh
          ? `助手没在跑${this.state.reason ? `（${this.state.reason}）` : ''}`
          : `Perception helper is not running${this.state.reason ? ` (${this.state.reason})` : ''}`,
      };
    }
    if (this.state.accessibility) {
      return { ok: true, detail: zh ? '辅助功能权限已经有了' : 'Accessibility permission is already granted' };
    }
    const execPath = this.d.execPath ?? process.execPath;
    const bundleId = tccBundleId(execPath);
    let didReset = false;
    if (this.state.accessibility === false && bundleId) {
      didReset = (this.d.resetAccessibility ?? resetAccessibilityTcc)(bundleId);
      if (didReset) this.d.log(`[perception] reset stale Accessibility TCC entry for ${bundleId}`);
    }
    this.proc.stdin.write('grant-accessibility\n');
    const subject = tccSubjectName(execPath);
    return {
      ok: true,
      detail: zh
        ? `${didReset ? '已清理旧记录并请求' : '已请求'}辅助功能权限：请在“系统设置 → 隐私与安全性 → 辅助功能”中勾上 ${subject}；勾完无需重启，助手每 5 秒会自动复检`
        : `${didReset ? 'Cleared any stale entry and requested' : 'Requested'} Accessibility permission: enable ${subject} in System Settings → Privacy & Security → Accessibility. No restart needed; the helper re-checks automatically`,
    };
  }

  helperPath(): string | null { return this.binPath; }

  // 每拍：助手不在时用 sysctl 探睡醒（kern.waketime 变了就是醒过一次）
  poll(now: Date): void {
    if (this.state.alive || !this.d.config.enabled) return;
    const t = sysctlWake();
    if (!t) return;
    if (this.lastSysctlWake === null) { this.lastSysctlWake = t.wake; return; }
    if (t.wake === this.lastSysctlWake) return;
    this.lastSysctlWake = t.wake;
    const asleepMs = t.sleep && t.wake > t.sleep ? (t.wake - t.sleep) * 1000 : 0;
    const ts = now.toISOString();
    this.state.lastWakeAt = ts;
    this.d.bus.emit({ id: `wake-${Date.now()}-${this.seq++}`, ts, source: 'perception', type: 'system.wake', summary: `电脑醒了${asleepMs ? `，睡了 ${Math.round(asleepMs / 60_000)} 分钟` : ''}（sysctl）`, salience: 1 });
    this.d.store.insertAttention({ ts, state: 'gap', source: 'wake', inboxReadAt: null, nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });
    this.d.onWake?.(asleepMs);
  }

  // 给摘要：自某一刻起你在哪些应用、站点、标签上花了时间（排除名单里的从未进来）
  activitySince(sinceTs: string | null, now: Date = new Date()): ActivitySummary {
    const sinceMinute = (sinceTs ?? new Date(now.getTime() - 8 * 3_600_000).toISOString()).slice(0, 16);
    const rows = [...this.d.store.activitySince(sinceMinute), ...[...this.buckets.values()].filter((b) => b.minute >= sinceMinute)];
    return summarize(rows, sinceMinute);
  }
}

export function summarize(rows: Array<{ minute: string; app: string; host: string | null; title: string | null; seconds: number }>, sinceMinute: string): ActivitySummary {
  const apps = new Map<string, number>(); const hosts = new Map<string, number>(); const titles = new Map<string, { app: string; title: string; seconds: number }>();
  let total = 0;
  for (const r of rows) {
    total += r.seconds;
    apps.set(r.app, (apps.get(r.app) ?? 0) + r.seconds);
    if (r.host) hosts.set(r.host, (hosts.get(r.host) ?? 0) + r.seconds);
    if (r.title) { const k = `${r.app}|${r.title}`; const t = titles.get(k) ?? { app: r.app, title: r.title, seconds: 0 }; t.seconds += r.seconds; titles.set(k, t); }
  }
  const top = <T>(m: Map<string, T>, pick: (k: string, v: T) => { seconds: number } & Record<string, unknown>, n: number) => [...m.entries()].map(([k, v]) => pick(k, v)).sort((a, b) => b.seconds - a.seconds).slice(0, n);
  // 分钟账按顺序并成段：同一应用/站点/标题连续几分钟就是一段，换走或断档就另起
  const segments: ActivitySegment[] = [];
  const minuteMs = (m: string) => Date.parse(`${m}:00Z`);
  let lastKey = '';
  for (const r of [...rows].sort((a, b) => a.minute.localeCompare(b.minute))) {
    const key = `${r.app}\u0000${r.host ?? ''}\u0000${r.title ?? ''}`;
    const last = segments[segments.length - 1];
    const adjacent = !!last && (r.minute === last.end || minuteMs(r.minute) - minuteMs(last.end) === 60_000);
    if (last && key === lastKey && adjacent) { last.end = r.minute; last.seconds += r.seconds; }
    else { segments.push({ start: r.minute, end: r.minute, app: r.app, host: r.host, title: r.title, seconds: r.seconds }); lastKey = key; }
  }
  return {
    sinceMinute, activeSeconds: total,
    apps: top(apps, (app, seconds) => ({ app, seconds }), 6) as ActivitySummary['apps'],
    hosts: top(hosts, (host, seconds) => ({ host, seconds }), 6) as ActivitySummary['hosts'],
    titles: top(titles, (_k, v) => v, 5) as ActivitySummary['titles'],
    segments: segments.slice(-240),
  };
}

export function hostOf(url: string): string | null {
  try { const h = new URL(url).hostname.toLowerCase(); return h.replace(/^www\./, '') || null; } catch { return null; }
}

function sysctlWake(): { wake: number; sleep: number | null } | null {
  try {
    const out = execFileSync('sysctl', ['-n', 'kern.waketime', 'kern.sleeptime'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const nums = [...out.matchAll(/sec = (\d+)/g)].map((m) => Number(m[1]));
    if (!nums.length) return null;
    return { wake: nums[0]!, sleep: nums[1] ?? null };
  } catch { return null; }
}

function fileSha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export type BundledHelperSyncResult = 'copied' | 'unchanged' | 'unavailable';

// 打包时预编译的助手：源码哈希对得上时，若目标不存在或二进制内容（如代码签名）不同则原子替换，一致则跳过
export function syncBundledHelper(o: { bundled: string; bundledStamp: string; dest: string; destStamp: string; hash: string }): BundledHelperSyncResult {
  if (!existsSync(o.bundled) || !existsSync(o.bundledStamp)) return 'unavailable';
  let tmpDest: string | null = null;
  try {
    if (readFileSync(o.bundledStamp, 'utf8').trim() !== o.hash) return 'unavailable';
    if (
      existsSync(o.dest)
      && existsSync(o.destStamp)
      && readFileSync(o.destStamp, 'utf8').trim() === o.hash
      && (statSync(o.dest).mode & 0o111) !== 0
      && fileSha256(o.dest) === fileSha256(o.bundled)
    ) {
      return 'unchanged';
    }
    mkdirSync(dirname(o.dest), { recursive: true });
    tmpDest = join(dirname(o.dest), `.${basename(o.dest)}.tmp.${process.pid}.${Date.now()}`);
    copyFileSync(o.bundled, tmpDest);
    chmodSync(tmpDest, 0o755);
    renameSync(tmpDest, o.dest);
    tmpDest = null;
    writeFileSync(o.destStamp, o.hash);
    return 'copied';
  } catch {
    if (tmpDest) rmSync(tmpDest, { force: true });
    return 'unavailable';
  }
}

export function useBundledHelper(o: { bundled: string; bundledStamp: string; dest: string; destStamp: string; hash: string }): boolean {
  return syncBundledHelper(o) !== 'unavailable';
}

// 编译助手到 ~/.antevoro/bin/，优先同步包内预编译版（感知签名/产物变更），源码模式按源码哈希缓存
export function buildHelper(
  home: string,
  log: (l: string) => void,
  bundledPath: string = fileURLToPath(new URL('../../bin/antevoro-perception', import.meta.url)),
): { ok: true; path: string } | { ok: false; why: string } {
  if (process.platform !== 'darwin') return { ok: false, why: '只有 macOS 有感知助手' };
  if (!existsSync(HELPER_SOURCE)) return { ok: false, why: `找不到助手源码 ${HELPER_SOURCE}` };
  const dir = join(home, 'bin');
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, 'antevoro-perception');
  const stamp = `${bin}.hash`;
  const hash = createHash('sha256').update(readFileSync(HELPER_SOURCE)).update(readFileSync(DESKTOP_SOURCE)).update(readFileSync(LOOK_SOURCE)).digest('hex');
  // 打包版先核对预编译助手：源码哈希不变但签名/二进制更新时原子同步，完全一致时静默复用
  const synced = syncBundledHelper({ bundled: bundledPath, bundledStamp: `${bundledPath}.hash`, dest: bin, destStamp: stamp, hash });
  if (synced !== 'unavailable') {
    if (synced === 'copied') log('[perception] helper taken from the bundled build');
    return { ok: true, path: bin };
  }
  if (existsSync(bin) && existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === hash) return { ok: true, path: bin };
  // launchd 下没有 shell 环境：工具链的 swiftc 直接调找不到标准库，要经 xcrun 并显式给 SDK（2026-10-31 实测 unable to load standard library）
  let sdk: string;
  try { sdk = execFileSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return { ok: false, why: '没有 Swift 工具链（装 Xcode 命令行工具：xcode-select --install）' }; }
  const t0 = Date.now();
  const tmpBin = join(dir, `.antevoro-perception.tmp.${process.pid}.${Date.now()}`);
  try {
    execFileSync('xcrun', ['--sdk', 'macosx', 'swiftc', '-O', '-sdk', sdk, '-o', tmpBin, HELPER_SOURCE, DESKTOP_SOURCE, LOOK_SOURCE], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '' } });
    chmodSync(tmpBin, 0o755);
    renameSync(tmpBin, bin);
  } catch (e) {
    rmSync(tmpBin, { force: true });
    const err = e as { stderr?: Buffer | string; message?: string };
    return { ok: false, why: `编译失败：${String(err.stderr ?? err.message ?? e).slice(0, 300)}` };
  }
  writeFileSync(stamp, hash);
  log(`[perception] helper compiled in ${Math.round((Date.now() - t0) / 1000)}s → ${bin}`);
  return { ok: true, path: bin };
}

// 用户主动要求给浏览器授权：这时才允许系统弹窗
export function grantBrowser(home: string, log: (l: string) => void): Array<{ bundle: string; result: string }> {
  const bin = buildHelper(home, log);
  if (!bin.ok) throw new Error(bin.why);
  const out = execFileSync(bin.path, ['--grant-browser'], { encoding: 'utf8', timeout: 120_000 });
  return out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { bundle: string; result: string });
}

// PDF 的文字（web_fetch 用）：助手的 --pdf-text 模式经 PDFKit 读，不申请任何权限
export function pdfText(helper: string | null, file: string): Promise<string | null> {
  if (!helper) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(helper, ['--pdf-text', file], { timeout: 30_000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (err, out) => resolve(err ? null : out));
  });
}

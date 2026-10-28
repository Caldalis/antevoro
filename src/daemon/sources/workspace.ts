import { execFileSync } from 'node:child_process';
import { watch, type FSWatcher } from 'node:fs';
import { relative } from 'node:path';
import type { SignalBus } from '../bus.ts';

// 工作区的两个便宜信号源（architecture-v3 §4.1）：git 提交与用户工作树里的文件改动。
// 都是显著度 1，自己不叫醒心智；心智可以 schedule_wake 订阅，摘要里也能看到。

const FS_COALESCE_MS = 90_000;
const IGNORE = /(^|\/)(\.git|node_modules|\.pnpm-store|dist|build|data|\.DS_Store)(\/|$)|\.(sqlite|sqlite-wal|sqlite-shm|log|tmp)$/;

export interface WorkspaceSnapshot {
  branch: string;
  head: string;
  headSubject: string;
  dirtyFiles: number;
  commitsSince: Array<{ hash: string; subject: string; when: string }>;
}

export class WorkspaceSource {
  private root: string;
  private bus: SignalBus;
  private log: (l: string) => void;
  private lastHead: string | null = null;
  private watcher: FSWatcher | null = null;
  private pendingPaths = new Set<string>();
  private flushTimer: NodeJS.Timeout | null = null;
  private quietUntil = 0;

  constructor(root: string, bus: SignalBus, log: (l: string) => void) {
    this.root = root; this.bus = bus; this.log = log;
  }

  private git(...args: string[]): string | null {
    try { return execFileSync('git', args, { cwd: this.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
  }

  start(): void {
    this.lastHead = this.git('rev-parse', 'HEAD');
    try {
      this.watcher = watch(this.root, { recursive: true }, (_e, filename) => {
        if (!filename || IGNORE.test(String(filename))) return;
        if (Date.now() < this.quietUntil) return;
        this.pendingPaths.add(String(filename));
        if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushFs(), FS_COALESCE_MS);
      });
    } catch (e) {
      this.log(`[workspace] cannot watch ${this.root}: ${e instanceof Error ? e.message : e}`);
    }
  }

  stop(): void {
    this.watcher?.close();
    if (this.flushTimer) clearTimeout(this.flushTimer);
  }

  // 落地刚改过用户的工作树：接下来一小段时间的文件事件不算用户编辑，新 HEAD 也不算用户提交
  noteLanded(): void {
    this.quietUntil = Date.now() + 15_000;
    this.pendingPaths.clear();
    this.lastHead = this.git('rev-parse', 'HEAD');
  }

  private flushFs(): void {
    this.flushTimer = null;
    const paths = [...this.pendingPaths].slice(0, 8);
    const n = this.pendingPaths.size;
    this.pendingPaths.clear();
    if (!n) return;
    this.bus.emit({
      id: `fs-${Date.now()}`, ts: new Date().toISOString(), source: 'fs', type: 'fs.userEdited', key: this.root,
      summary: `用户的工作树里 ${n} 个文件有改动：${paths.join('、')}${n > paths.length ? ' …' : ''}`, salience: 1,
    });
  }

  // 每拍一次：HEAD 动了就是有新提交（或切分支、落地）
  poll(): void {
    const head = this.git('rev-parse', 'HEAD');
    if (!head || head === this.lastHead) return;
    const prev = this.lastHead;
    this.lastHead = head;
    const branch = this.git('symbolic-ref', '--short', 'HEAD') ?? 'HEAD';
    const range = prev && this.git('merge-base', '--is-ancestor', prev, head) !== null ? `${prev}..${head}` : `${head}~3..${head}`;
    const log = this.git('log', '--format=%h %s', '--max-count=8', range) ?? this.git('log', '--format=%h %s', '-1', head) ?? '';
    const lines = log.split('\n').filter(Boolean);
    this.bus.emit({
      id: `git-${head.slice(0, 8)}`, ts: new Date().toISOString(), source: 'git', type: 'git.committed', key: branch,
      summary: `${branch} 有新提交（${lines.length} 个）：${lines.slice(0, 4).join('；')}`, salience: 1,
    });
  }

  snapshot(sinceTs: string | null): WorkspaceSnapshot {
    const branch = this.git('symbolic-ref', '--short', 'HEAD') ?? 'HEAD';
    const head = this.git('rev-parse', '--short', 'HEAD') ?? '';
    const headSubject = this.git('log', '-1', '--format=%s') ?? '';
    const dirty = (this.git('status', '--porcelain') ?? '').split('\n').filter(Boolean);
    const since = sinceTs ? (this.git('log', `--since=${sinceTs}`, '--format=%h%x09%s%x09%cr', '--max-count=10') ?? '') : '';
    const commitsSince = since.split('\n').filter(Boolean).map((l) => { const [hash, subject, when] = l.split('\t'); return { hash: hash ?? '', subject: subject ?? '', when: when ?? '' }; });
    return { branch, head, headSubject, dirtyFiles: dirty.length, commitsSince };
  }

  relative(p: string): string { return relative(this.root, p); }
}

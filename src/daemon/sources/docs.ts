import { existsSync, readdirSync, statSync, watch, type Dirent, type FSWatcher } from 'node:fs';
import { basename, extname, join, relative, sep } from 'node:path';
import type { SignalBus } from '../bus.ts';
import type { Workspace } from '../workspace.ts';

// 非 git 目录的文档动静：笔记、表格、文稿、幻灯片所在的目录没有提交可看，只能看文件本身。
// 信号只带文件名、类型与条数，不带内容（内容要读用 read_doc）；显著度 1，自己不叫醒心智，心智可以订阅 fs.docChanged。

const COALESCE_MS = 90_000;
const FILE_COOLDOWN_MS = 10 * 60_000;
const SYNC_MS = 60_000;
const MAX_DEPTH = 5;
const MAX_SCANNED = 20_000;
const NOISE = /(^|\/)(\.|~\$)|(^|\/)(node_modules|__pycache__|Library)(\/|$)|\.(tmp|swp|part|crdownload|log|sqlite|sqlite-wal|sqlite-shm)$|~$/;

export type DocClass = '表格' | '文档' | '幻灯片' | 'PDF' | '文本' | '其他';
const CLASS_BY_EXT: Record<string, DocClass> = {
  '.xlsx': '表格', '.xlsm': '表格', '.xls': '表格', '.csv': '表格', '.tsv': '表格', '.numbers': '表格',
  '.docx': '文档', '.docm': '文档', '.doc': '文档', '.rtf': '文档', '.odt': '文档', '.pages': '文档',
  '.pptx': '幻灯片', '.pptm': '幻灯片', '.ppt': '幻灯片', '.key': '幻灯片',
  '.pdf': 'PDF', '.md': '文本', '.markdown': '文本', '.txt': '文本', '.org': '文本', '.tex': '文本',
};
export const docClass = (file: string): DocClass => CLASS_BY_EXT[extname(file).toLowerCase()] ?? '其他';

export function describeClasses(files: string[]): string {
  const n = new Map<DocClass, number>();
  for (const f of files) n.set(docClass(f), (n.get(docClass(f)) ?? 0) + 1);
  return [...n].map(([c, k]) => `${c} ${k}`).join('、');
}

const inside = (p: string, base: string): boolean => p === base || p.startsWith(base + sep);
const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };
let seq = 0;

// 一个目录的监听：同一个文件 10 分钟内只报一次，90 秒内的动静并成一条
export class DirSource {
  readonly dir: string;
  readonly recursive: boolean;
  private bus: SignalBus;
  private skip: (abs: string) => boolean;
  private log: (l: string) => void;
  private watcher: FSWatcher | null = null;
  private pending = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private quietUntil = 0;
  private reportedAt = new Map<string, number>();

  constructor(dir: string, recursive: boolean, bus: SignalBus, skip: (abs: string) => boolean, log: (l: string) => void) {
    this.dir = dir; this.recursive = recursive; this.bus = bus; this.skip = skip; this.log = log;
  }

  start(): void {
    try {
      this.watcher = watch(this.dir, { recursive: this.recursive }, (_e, filename) => { if (filename) this.touch(String(filename)); });
      this.watcher.on('error', (e) => {
        this.log(`[docs] watcher error ${this.dir}: ${e.message}`);
        this.watcher?.close();
        this.watcher = null;
      });
    } catch (e) {
      this.log(`[docs] cannot watch ${this.dir}: ${e instanceof Error ? e.message : e}`);
    }
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // 落地刚改过这个目录：接下来一小段时间的文件事件不算用户改的
  quiet(ms = 15_000): void {
    this.quietUntil = Date.now() + ms;
    this.pending.clear();
  }

  touch(rel: string): void {
    if (Date.now() < this.quietUntil || NOISE.test(rel) || this.skip(join(this.dir, rel))) return;
    this.pending.add(rel);
    if (!this.timer) { this.timer = setTimeout(() => this.flush(), COALESCE_MS); this.timer.unref(); }
  }

  flush(now = Date.now()): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // 目录、已经删掉的都不报：只报还在的文件
    const fresh = [...this.pending].filter((p) => now - (this.reportedAt.get(p) ?? 0) >= FILE_COOLDOWN_MS && isFile(join(this.dir, p)));
    this.pending.clear();
    for (const [p, t] of this.reportedAt) if (now - t > FILE_COOLDOWN_MS) this.reportedAt.delete(p);
    for (const p of fresh) this.reportedAt.set(p, now);
    if (!fresh.length) return;
    const shown = fresh.slice(0, 8);
    const where = this.recursive ? basename(this.dir) : `${basename(this.dir)}（顶层散放的文件）`;
    this.bus.emit({
      id: `doc-${now}-${seq++}`, ts: new Date(now).toISOString(), source: 'fs', type: 'fs.docChanged', key: this.dir,
      summary: `${where} 里 ${fresh.length} 个文件有改动（${describeClasses(fresh)}）：${shown.join('、')}${fresh.length > shown.length ? ' …' : ''}`, salience: 1,
    });
  }
}

export interface DocTarget { dir: string; recursive: boolean }

// 要看的目录：不是仓库的顶层目录整棵递归；根目录自己（不在仓库里时）只看顶层散放的文件。被更大的递归目录盖住的不重复
export function docTargets(ws: Workspace): DocTarget[] {
  const repos = ws.repos().map((r) => r.path);
  const want = new Map<string, boolean>();
  for (const r of ws.roots) if (existsSync(r) && !repos.some((p) => inside(r, p))) want.set(r, false);
  for (const d of ws.plainDirs()) want.set(d, true);
  const rec = [...want].filter(([, v]) => v).map(([d]) => d);
  return [...want]
    .filter(([d, v]) => (v ? !rec.some((o) => o !== d && inside(d, o)) : !rec.some((o) => inside(d, o))))
    .map(([dir, recursive]) => ({ dir, recursive }))
    .sort((a, b) => a.dir.localeCompare(b.dir));
}

export class DocSources {
  private sources = new Map<string, DirSource>();
  private syncedAt = 0;
  private ws: Workspace;
  private bus: SignalBus;
  private log: (l: string) => void;
  constructor(ws: Workspace, bus: SignalBus, log: (l: string) => void) { this.ws = ws; this.bus = bus; this.log = log; }

  start(): void { this.sync(true); }

  stop(): void { for (const s of this.sources.values()) s.stop(); this.sources.clear(); }

  // 每拍调一次，真正重扫最多每分钟一次（列目录要碰盘）
  poll(): void { this.sync(false); }

  // 工作区范围刚变了：不等一分钟，立刻按新范围重扫
  resync(): void { this.sync(true); }

  watching(): DocTarget[] {
    return [...this.sources.values()].map((s) => ({ dir: s.dir, recursive: s.recursive })).sort((a, b) => a.dir.localeCompare(b.dir));
  }

  noteLanded(path: string): void {
    for (const s of this.sources.values()) if (inside(path, s.dir) || inside(s.dir, path)) s.quiet();
  }

  private sync(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.syncedAt < SYNC_MS) return;
    this.syncedAt = now;
    const want = new Map<string, DocTarget>(docTargets(this.ws).map((t) => [`${t.dir}|${t.recursive}`, t] as const));
    for (const [k, s] of this.sources) if (!want.has(k)) { s.stop(); this.sources.delete(k); this.log(`[docs] gone: ${s.dir}`); }
    for (const [k, t] of want) {
      if (this.sources.has(k)) continue;
      const s = new DirSource(t.dir, t.recursive, this.bus, (abs) => this.ws.repos().some((r) => inside(abs, r.path)), this.log);
      s.start();
      this.sources.set(k, s);
      this.log(`[docs] watching ${t.dir}${t.recursive ? '' : '（只看顶层散放的文件）'}`);
    }
  }
}

export interface RecentDoc { path: string; base: string; rel: string; cls: DocClass; mtimeMs: number; size: number }
export interface DocScan { files: RecentDoc[]; recent: number; scanned: number; truncated: boolean }

function walk(base: string, dir: string, maxDepth: number, depth: number, repos: string[], out: RecentDoc[], budget: { left: number }): void {
  let entries: Dirent[];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (budget.left <= 0) return;
    if (NOISE.test(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < maxDepth && !existsSync(join(p, '.git')) && !repos.some((r) => inside(p, r))) walk(base, p, maxDepth, depth + 1, repos, out, budget);
      continue;
    }
    if (!e.isFile()) continue;
    budget.left--;
    try { const st = statSync(p); out.push({ path: p, base, rel: relative(base, p), cls: docClass(p), mtimeMs: st.mtimeMs, size: st.size }); } catch { /* 刚被删 */ }
  }
}

// 自某一刻以来动过的文件（新的在前）：醒来时算一次给摘要用，不进每拍。软链不跟，嵌套的仓库不进
export function recentDocs(ws: Workspace, sinceMs: number, limit = 40): DocScan {
  const repos = ws.repos().map((r) => r.path);
  const all: RecentDoc[] = [];
  const budget = { left: MAX_SCANNED };
  for (const t of docTargets(ws)) walk(t.dir, t.dir, t.recursive ? MAX_DEPTH : 0, 0, repos, all, budget);
  const recent = all.filter((f) => f.mtimeMs >= sinceMs).sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { files: recent.slice(0, limit), recent: recent.length, scanned: all.length, truncated: budget.left <= 0 };
}

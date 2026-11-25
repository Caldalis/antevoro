import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';

// 工作区（architecture-v3 §3.6）：config 里的 roots 是它能看、能碰的全部目录。
// 里面的 git 仓库由这里发现；手的 worktree 只从这些仓库建；落地配方里的路径出了工作区直接拒。

export interface RepoInfo { path: string; name: string }

const SKIP_DIR = /^(\.|node_modules$|target$|dist$|build$|vendor$|__pycache__$|Library$)/;
const SCAN_DEPTH = 2;
const RESCAN_MS = 10 * 60_000;

const normalize = (roots: string[]): string[] => [...new Set(roots.map((r) => resolve(r)))];

export class Workspace {
  private list: string[];
  private cache: RepoInfo[] | null = null;
  private scannedAt = 0;

  constructor(roots: string[]) {
    this.list = normalize(roots);
  }

  // 返回副本：外面改不动它，要改走 setRoots、addRoot
  get roots(): string[] { return [...this.list]; }

  // 热加载（加目录、改配置不用重启）：范围变了才清掉仓库缓存，监听与摘要下一拍按新范围走。返回有没有变
  setRoots(roots: string[]): boolean {
    const next = normalize(roots);
    if (next.length === this.list.length && next.every((r, i) => r === this.list[i])) return false;
    this.list = next;
    this.cache = null;
    return true;
  }

  addRoot(path: string): boolean { return this.setRoots([...this.list, path]); }

  // 路径在某个 root 之内（含 root 本身）
  contains(path: string): boolean {
    const abs = resolve(path);
    return this.roots.some((r) => abs === r || abs.startsWith(r + sep));
  }

  repos(force = false): RepoInfo[] {
    if (!force && this.cache && Date.now() - this.scannedAt < RESCAN_MS) return this.cache;
    const found = new Map<string, RepoInfo>();
    for (const root of this.roots) scan(root, 0, found);
    this.cache = [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
    this.scannedAt = Date.now();
    return this.cache;
  }

  // 一个路径所在的仓库（最近的那个）；不在工作区内返回 null
  repoFor(path: string): RepoInfo | null {
    if (!this.contains(path)) return null;
    const abs = resolve(path);
    const hit = this.repos().filter((r) => abs === r.path || abs.startsWith(r.path + sep)).sort((a, b) => b.path.length - a.path.length)[0];
    if (hit) return hit;
    const top = gitTopLevel(abs);
    return top && this.contains(top) ? { path: top, name: basename(top) } : null;
  }

  // 心智或配方给的仓库：绝对路径、相对 root 的路径或仓库名；只有一个仓库时可以不给
  resolveRepo(given: string | null | undefined, fallback: string | null = null): { ok: true; repo: RepoInfo } | { ok: false; why: string } {
    const repos = this.repos();
    const pick = (s: string): RepoInfo | null => {
      const abs = resolve(s.replace(/^~(?=$|\/)/, process.env.HOME ?? ''));
      return repos.find((r) => r.path === abs) ?? this.repoFor(abs) ?? repos.find((r) => r.name === s) ?? null;
    };
    const want = given?.trim() || fallback?.trim() || null;
    if (want) {
      const r = pick(want);
      if (!r) return { ok: false, why: `${want} 不是工作区里的仓库。工作区仓库：${repos.map((r) => r.name).join('、') || '（没有发现 git 仓库）'}` };
      return { ok: true, repo: r };
    }
    if (repos.length === 1) return { ok: true, repo: repos[0]! };
    if (!repos.length) return { ok: false, why: `工作区 ${this.roots.join('、')} 里没有发现 git 仓库` };
    return { ok: false, why: `工作区里有 ${repos.length} 个仓库（${repos.map((r) => r.name).join('、')}），要指明 repo` };
  }

  // roots 下不是 git 仓库、也不在仓库里的顶层目录（笔记、文稿、配置）：copy 的手能去的地方
  plainDirs(): string[] {
    const out: string[] = [];
    for (const root of this.roots) {
      let entries: string[] = [];
      try { entries = readdirSync(root); } catch { continue; }
      for (const e of entries.sort()) {
        if (SKIP_DIR.test(e)) continue;
        const p = join(root, e);
        try { if (!statSync(p).isDirectory()) continue; } catch { continue; }
        if (existsSync(join(p, '.git')) || this.repoFor(p)) continue;
        out.push(p);
      }
    }
    return out;
  }

  describe(): string { return this.roots.join('、'); }
}

function scan(dir: string, depth: number, out: Map<string, RepoInfo>): void {
  if (!existsSync(dir)) return;
  if (existsSync(join(dir, '.git'))) { out.set(dir, { path: dir, name: basename(dir) }); return; }
  if (depth >= SCAN_DEPTH) return;
  let entries: string[] = [];
  try { entries = readdirSync(dir); } catch { return; }
  for (const e of entries) {
    if (SKIP_DIR.test(e)) continue;
    const p = join(dir, e);
    try { if (!statSync(p).isDirectory()) continue; } catch { continue; }
    scan(p, depth + 1, out);
  }
}

export function gitTopLevel(cwd: string): string | null {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

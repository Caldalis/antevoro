import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { Changes } from './risk.ts';
import type { HandPermissions } from '../codex/permissions.ts';
import { ENV_EXCLUDE, secretPaths } from './worktree.ts';

// 普通目录的手（architecture-v3 §6.1，2026-10-30）：不是 git 仓库的目录没有 worktree 可建，手在一份副本里干活，
// 成果经 fs.apply 配方落回原目录。副本建好时记下每个文件的哈希（清单）：完成时比出改动，落地时核对原目录没被用户动过。

export const COPY_IGNORE = /(^|\/)(\.git|node_modules|\.pnpm-store|dist|build|target|__pycache__|\.DS_Store|\.venv)(\/|$)/;
const MAX_FILES = 20_000;

export interface CopyContext { path: string; dir: string; handId: string; createdAt: string }
export type Manifest = Record<string, string>;   // 相对路径 → sha256

export const sha256File = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex');

// 目录里全部普通文件的相对路径（按 COPY_IGNORE 排除），排序
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let entries: string[] = [];
    try { entries = readdirSync(d); } catch { return; }
    for (const e of entries.sort()) {
      const p = join(d, e);
      const rel = relative(dir, p);
      if (COPY_IGNORE.test(rel)) continue;
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) { out.push(rel); if (out.length > MAX_FILES) throw new Error(`目录里超过 ${MAX_FILES} 个文件，不适合复制`); }
    }
  };
  walk(dir);
  return out;
}

export function manifestOf(dir: string): Manifest {
  const m: Manifest = {};
  for (const f of listFiles(dir)) m[f] = sha256File(join(dir, f));
  return m;
}

export class CopyManager {
  private copyRoot: string;
  private repos: () => string[];
  constructor(copyRoot: string, repos: () => string[]) { this.copyRoot = copyRoot; this.repos = repos; }

  manifestPath(ctx: { path: string }): string { return join(this.copyRoot, `${basename(ctx.path)}.manifest.json`); }

  // 每只手一份副本；清单放在副本旁边、副本之外（手写不到）
  create(dir: string, handId: string): CopyContext {
    const short = handId.replace(/^hand-/, '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'adhoc';
    const path = join(this.copyRoot, `cp-${short}`);
    mkdirSync(this.copyRoot, { recursive: true });
    if (existsSync(path)) rmSync(path, { recursive: true, force: true });
    cpSync(dir, path, { recursive: true, filter: (src) => !COPY_IGNORE.test(relative(dir, src) || '') });
    const ctx: CopyContext = { path, dir, handId, createdAt: new Date().toISOString() };
    writeFileSync(this.manifestPath(ctx), JSON.stringify({ dir, handId, createdAt: ctx.createdAt, files: manifestOf(dir) }));
    return ctx;
  }

  manifest(ctx: { path: string }): { dir: string; files: Manifest } | null {
    try { return JSON.parse(readFileSync(this.manifestPath(ctx), 'utf8')) as { dir: string; files: Manifest }; } catch { return null; }
  }

  // 副本可写，原目录只读（:workspace 只放开 cwd）；凭据禁读；敏感环境变量剔除
  handPermissions(network: boolean): HandPermissions {
    return { base: ':workspace', writeRoots: [], denyPaths: secretPaths(this.repos()), network, envExclude: [...ENV_EXCLUDE] };
  }

  // 副本相对建副本时的改动：按哈希比
  analyzeChanges(ctx: CopyContext): Changes {
    const base = this.manifest(ctx)?.files ?? manifestOf(ctx.dir);
    const now = manifestOf(ctx.path);
    const modified: string[] = [], created: string[] = [], deleted: string[] = [];
    for (const [f, h] of Object.entries(now)) { if (!(f in base)) created.push(f); else if (base[f] !== h) modified.push(f); }
    for (const f of Object.keys(base)) if (!(f in now)) deleted.push(f);
    return { modified, created, deleted, commits: [] };
  }

  cleanup(ctx: { path: string }): void {
    rmSync(ctx.path, { recursive: true, force: true });
    rmSync(this.manifestPath(ctx), { force: true });
  }
}

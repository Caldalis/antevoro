import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { HandPermissions } from '../codex/permissions.ts';
import { ENV_EXCLUDE, secretPaths, pnpmWritable, gitPath } from './worktree.ts';

// 旁路手的快照（product-design §2.3、architecture §6.7，D40）：你正在改的东西的一份只读快照，含未提交的改动与未跟踪的新文件。
// 手可以在里面跑测试、类型检查、查文档；不能 commit（对象库不可写）、不能带走改动（完成即删）；产物只能是发现，publish(decide) 在收件箱层直接拒。
// 和 worktree 手的区别：不建分支、不走 HEAD 之外的任何引用，所以用户仓库里不会多出任何东西。

export interface SidecarContext { path: string; repo: string; handId: string; head: string; branch: string; dirtyFiles: number; createdAt: string }

export class SidecarManager {
  private root: string;
  private repos: () => string[];
  constructor(root: string, repos: () => string[]) { this.root = root; this.repos = repos; }

  create(repo: string, handId: string): SidecarContext {
    const short = handId.replace(/^hand-/, '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'adhoc';
    const path = join(this.root, `sc-${short}`);
    mkdirSync(this.root, { recursive: true });
    const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
    const head = git(repo, 'rev-parse', 'HEAD');
    let branch = 'HEAD';
    try { branch = git(repo, 'symbolic-ref', '--short', 'HEAD'); } catch { /* detached */ }
    git(repo, 'worktree', 'add', '--detach', path, head);
    // 已跟踪文件的未提交改动：二进制也带上；一次 apply 失败就按文件逐个来，坏一个不影响其余
    const diff = execFileSync('git', ['diff', '--binary', 'HEAD'], { cwd: repo, maxBuffer: 256 * 1024 * 1024 });
    if (diff.length) {
      try { execFileSync('git', ['apply', '--whitespace=nowarn'], { cwd: path, input: diff, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch { for (const f of git(repo, 'diff', '--name-only', 'HEAD').split('\n').filter(Boolean)) { try { if (existsSync(join(repo, f))) { mkdirSync(dirname(join(path, f)), { recursive: true }); cpSync(join(repo, f), join(path, f)); } } catch { /* 单个文件复制不了就算了 */ } } }
    }
    // 未跟踪、未被忽略的新文件
    const untracked = git(repo, 'ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean);
    for (const f of untracked) { try { mkdirSync(dirname(join(path, f)), { recursive: true }); cpSync(join(repo, f), join(path, f), { recursive: true }); } catch { /* 同上 */ } }
    const dirtyFiles = git(repo, 'status', '--porcelain').split('\n').filter(Boolean).length;
    return { path, repo, handId, head: head.slice(0, 8), branch, dirtyFiles, createdAt: new Date().toISOString() };
  }

  // 快照可写（装依赖、跑测试要落盘），自己的 worktree 元数据可写（git status 要锁 index）；对象库与引用不开，所以 commit 不了
  handPermissions(ctx: SidecarContext | null, network: boolean): HandPermissions {
    const writeRoots: string[] = [];
    if (ctx && existsSync(ctx.path)) { try { writeRoots.push(gitPath(ctx.path, '--git-dir')); } catch { /* 快照坏了，下面会失败 */ } }
    writeRoots.push(...pnpmWritable());
    return { base: ':workspace', writeRoots, denyPaths: secretPaths(this.repos()), network, envExclude: [...ENV_EXCLUDE] };
  }

  cleanup(ctx: { path: string; repo: string }): void {
    try { execFileSync('git', ['worktree', 'remove', '--force', ctx.path], { cwd: ctx.repo, stdio: 'ignore' }); } catch { /* 下面硬删 */ }
    if (existsSync(ctx.path)) rmSync(ctx.path, { recursive: true, force: true });
    try { execFileSync('git', ['worktree', 'prune'], { cwd: ctx.repo, stdio: 'ignore' }); } catch { /* 忽略 */ }
  }
}

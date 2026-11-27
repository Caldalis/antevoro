import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HandPermissions } from '../codex/permissions.ts';
import type { Changes } from './risk.ts';
import { ENV_EXCLUDE, secretPaths } from './worktree.ts';
import { listFiles } from './copydir.ts';

// 临时目录的手（scratch）：cwd 是系统 tmp 下的空目录，不复制原目录；原目录手直接按绝对路径读，写只落在这个目录里。
// 产出的新文件经 fs.apply 交给任务指定的目录（那里已有同名文件就不落地）；没有交付目录的任务，目录随手的处置一起删。

export const scratchRoot = (): string => join(tmpdir(), 'antevoro-scratch');

export interface ScratchContext { path: string; handId: string; createdAt: string }

export class ScratchManager {
  private root: string;
  private repos: () => string[];
  constructor(root: string, repos: () => string[]) { this.root = root; this.repos = repos; }

  create(handId: string): ScratchContext {
    const short = handId.replace(/^hand-/, '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'adhoc';
    const path = join(this.root, `sx-${short}`);
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, { recursive: true });
    return { path, handId, createdAt: new Date().toISOString() };
  }

  // daemon 重启后接回手：系统可能已经清过 tmp，目录没了就补一个空的（里面原有的东西找不回，手会在报告里说）
  ensure(path: string): void { mkdirSync(path, { recursive: true }); }

  // 目录可写；其余只读；凭据禁读；敏感环境变量剔除。和 copy 同一个底座，区别只在不复制原目录
  handPermissions(network: boolean): HandPermissions {
    return { base: ':workspace', writeRoots: [], denyPaths: secretPaths(this.repos()), network, envExclude: [...ENV_EXCLUDE] };
  }

  // 目录里的文件全算新增：它从空目录开始
  analyzeChanges(ctx: { path: string }): Changes {
    return { modified: [], created: listFiles(ctx.path), deleted: [], commits: [] };
  }

  cleanup(ctx: { path: string }): void { rmSync(ctx.path, { recursive: true, force: true }); }
}

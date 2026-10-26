import { execSync } from 'node:child_process';
import { execCodex } from '../codex/exec.ts';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { WorktreeContext, WorkIntent, WorkResult } from '../shared/types-v2.ts';

/**
 * Worktree 管理器
 *
 * 职责：
 * 1. 创建隔离的 git worktree
 * 2. 在 worktree 中执行 AI 任务
 * 3. 分析变更内容
 * 4. 清理 worktree
 */
export class WorktreeManager {
  private workspaceRoot: string;
  private worktreeRoot: string;

  constructor(workspaceRoot: string, worktreeRoot: string) {
    this.workspaceRoot = workspaceRoot;
    this.worktreeRoot = worktreeRoot;
  }

  /**
   * 为目标创建 worktree
   */
  async create(goalId: string, baseBranch: string = 'main'): Promise<WorktreeContext> {
    const timestamp = Date.now();
    const shortId = goalId.replace(/^goal-/, '').slice(0, 8);
    const dirName = `wt-${shortId}-${timestamp}`;
    const path = join(this.worktreeRoot, dirName);
    const workBranch = `work/${shortId}-${timestamp}`;

    // 创建 worktree + 新分支
    execSync(
      `git worktree add -b "${workBranch}" "${path}" "${baseBranch}"`,
      { cwd: this.workspaceRoot, stdio: 'pipe' }
    );

    console.log(`[worktree] created ${path} (branch: ${workBranch})`);

    return {
      path,
      goalId,
      createdAt: new Date().toISOString(),
      baseBranch,
      workBranch,
      threadId: null,
    };
  }

  getWorkspaceRoot(): string {
    return this.workspaceRoot;
  }

  // 非只读任务给写权限，并放开仓库的 .git，否则 worktree 里 commit 不了
  async runWork(context: WorktreeContext, intent: WorkIntent, charter: string, codexHome: string): Promise<WorkResult> {
    const readOnly = intent.safetyLevel === 'read-only';
    const gitDir = resolve(
      context.path,
      execSync('git rev-parse --git-common-dir', { cwd: context.path, encoding: 'utf8' }).trim()
    );
    return runHand(
      buildWorkPrompt(intent, charter),
      context.path,
      readOnly ? 'read-only' : 'workspace-write',
      readOnly ? [] : [gitDir],
      codexHome
    );
  }

  // 只读任务直接在工作区跑，不建 worktree
  async runReadOnly(intent: WorkIntent, charter: string, codexHome: string): Promise<WorkResult> {
    return runHand(buildWorkPrompt(intent, charter), this.workspaceRoot, 'read-only', [], codexHome);
  }

  /**
   * 分析 worktree 中的变更
   */
  analyzeChanges(context: WorktreeContext): {
    modified: string[];
    created: string[];
    deleted: string[];
    commits: Array<{ hash: string; message: string }>;
  } {
    const cwd = context.path;

    // git status --porcelain
    const statusOutput = execSync('git status --porcelain', { cwd, encoding: 'utf8' });
    const lines = statusOutput.trim().split('\n').filter(Boolean);

    const modified: string[] = [];
    const created: string[] = [];
    const deleted: string[] = [];

    for (const line of lines) {
      const status = line.slice(0, 2);
      const file = line.slice(3);

      if (status.includes('M')) modified.push(file);
      else if (status.includes('A') || status.includes('?')) created.push(file);
      else if (status.includes('D')) deleted.push(file);
    }

    // git log 获取新 commits
    const logOutput = execSync(
      `git log ${context.baseBranch}..${context.workBranch} --format="%H %s"`,
      { cwd, encoding: 'utf8' }
    ).trim();

    const commits = logOutput
      ? logOutput.split('\n').map(line => {
          const parts = line.split(' ');
          const hash = parts[0] ?? '';
          const message = parts.slice(1).join(' ');
          return { hash, message };
        })
      : [];

    return { modified, created, deleted, commits };
  }

  /**
   * 清理 worktree
   */
  async cleanup(context: WorktreeContext): Promise<void> {
    if (!existsSync(context.path)) {
      console.log(`[worktree] ${context.path} already gone`);
      return;
    }

    try {
      // git worktree remove
      execSync(`git worktree remove "${context.path}" --force`, {
        cwd: this.workspaceRoot,
        stdio: 'pipe',
      });
      console.log(`[worktree] removed ${context.path}`);
    } catch (e) {
      // 如果 git worktree remove 失败，手动删除目录
      console.warn(`[worktree] git worktree remove failed, force delete: ${e}`);
      rmSync(context.path, { recursive: true, force: true });
    }

    // 删除分支（如果没有 merge）
    try {
      execSync(`git branch -D "${context.workBranch}"`, {
        cwd: this.workspaceRoot,
        stdio: 'pipe',
      });
    } catch (e) {
      // 分支可能已经 merge，忽略错误
    }
  }

  /**
   * 列出所有活跃的 worktree
   */
  listActive(): WorktreeContext[] {
    const output = execSync('git worktree list --porcelain', {
      cwd: this.workspaceRoot,
      encoding: 'utf8',
    });

    const contexts: WorktreeContext[] = [];
    const blocks = output.split('\n\n');

    for (const block of blocks) {
      const lines = block.trim().split('\n');
      const worktreeLine = lines.find(l => l.startsWith('worktree '));
      const branchLine = lines.find(l => l.startsWith('branch '));

      if (!worktreeLine) continue;

      const path = worktreeLine.replace('worktree ', '');
      if (!path.includes(this.worktreeRoot)) continue; // 只关心我们管理的

      const branch = branchLine?.replace('branch refs/heads/', '') ?? '';
      const match = path.match(/wt-(\w+)-(\d+)/);
      if (!match) continue;

      const shortId = match[1] ?? '';
      const timestamp = match[2] ?? '0';
      contexts.push({
        path,
        goalId: `goal-${shortId}`,
        createdAt: new Date(parseInt(timestamp, 10)).toISOString(),
        baseBranch: 'main',
        workBranch: branch,
        threadId: null,
      });
    }

    return contexts;
  }
}

function buildWorkPrompt(intent: WorkIntent, charter: string): string {
  return `${charter}

## 当前任务

${intent.what}

**为什么做这个**：${intent.why}

**安全级别**：${intent.safetyLevel}
- read-only：只读，不能修改文件或执行副作用命令
- reversible：可以修改文件、commit，但必须在 git 控制下，可回滚
- needs-confirmation：可以做任何准备，最终需要用户确认

请自主规划步骤，完成任务。任务完成后，总结你做了什么、发现了什么、有什么建议。

用自然语言报告结果，不需要严格的 JSON schema。
`;
}

async function runHand(
  prompt: string,
  cwd: string,
  sandbox: 'read-only' | 'workspace-write',
  addDirs: string[],
  codexHome: string
): Promise<WorkResult> {
  const result = await execCodex(prompt, {
    model: 'deepseek-v4.1-flash-mb',
    modelProvider: 'modelbest',
    cwd,
    sandbox,
    addDirs,
    approvalPolicy: 'never',
    developerInstructions: '',
    codexHome,
  });
  return {
    status: result.errors.length > 0 ? 'failed' : 'completed',
    summary: result.output.trim(),
    operations: [],
  };
}

import { execSync, spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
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

  /**
   * 在 worktree 中执行任务
   *
   * 启动 codex thread，传入 intent，等待完成
   */
  async runWork(
    context: WorktreeContext,
    intent: WorkIntent,
    charter: string,
    codexHome: string
  ): Promise<WorkResult> {
    const prompt = buildWorkPrompt(intent, charter);

    // 启动 codex exec
    const proc = spawn('codex', [
      'exec', '-',
      '--json',
      '--ephemeral',
      '-C', context.path,
    ], {
      env: { ...process.env, CODEX_HOME: codexHome },
      cwd: context.path,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';

      proc.stdout?.on('data', (chunk) => { stdout += chunk; });
      proc.stderr?.on('data', (chunk) => { stderr += chunk; });

      proc.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`codex exec failed with code ${code}\nstderr: ${stderr}`));
          return;
        }

        try {
          // 解析 codex 的 JSONL 输出，找最后一个 turn 完成事件
          const result = parseCodexOutput(stdout);
          resolve(result);
        } catch (e) {
          reject(new Error(`failed to parse codex output: ${e}`));
        }
      });

      // 发送 prompt
      if (proc.stdin) {
        proc.stdin.write(prompt);
        proc.stdin.end();
      }
    });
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

function parseCodexOutput(stdout: string): WorkResult {
  // 解析 codex exec 的 JSONL 输出
  // 每行是一个事件：turn/start、turn/progress、turn/complete

  const lines = stdout.trim().split('\n');
  let finalOutput = '';
  let totalTokens = 0;

  for (const line of lines) {
    if (!line.trim()) continue;

    try {
      const event = JSON.parse(line);

      if (event.type === 'turn/complete') {
        finalOutput = event.output || '';
        totalTokens = event.usage?.totalTokens || 0;
      }
    } catch (e) {
      // 忽略非 JSON 行
    }
  }

  // AI 的输出是自然语言，我们尽力解析
  // 但不强制 schema，保持开放性

  return {
    status: 'completed',
    summary: finalOutput.slice(0, 500), // 前 500 字符作为摘要
    operations: [],                      // TODO: 从输出中提取操作
    findings: [],                        // TODO: 从输出中提取发现
    suggestions: [],                     // TODO: 从输出中提取建议
  };
}

import { execSync, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { execCodex, permissionFlags, scrubEnv, type HandPermissions } from '../codex/exec.ts';
import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { WorktreeContext, WorkIntent, WorkResult } from '../shared/types-v2.ts';

const execFileP = promisify(execFile);

// 手联网时能到的域名上限：包管理和代码托管的端点。chief 可以收窄，不能放宽。
// 这是安全边界，放在代码里，不交给模型（D47）。
export const NETWORK_ALLOWLIST: readonly string[] = [
  'registry.npmjs.org', 'registry.yarnpkg.com',
  'pypi.org', 'files.pythonhosted.org',
  'github.com', 'api.github.com', 'codeload.github.com',
  'objects.githubusercontent.com', 'raw.githubusercontent.com',
];

// 从手执行的命令里剔除的环境变量：模型 key、各种 token、ssh agent
export const ENV_EXCLUDE: readonly string[] = [
  'ANTEVORO_*', '*_API_KEY', '*_TOKEN', '*SECRET*', '*PASSWORD*', 'SSH_AUTH_SOCK', 'GH_*', 'GITHUB_*',
];

// 手不准读的凭据位置。不存在的路径 codex 也接受。
function secretPaths(workspaceRoot: string): string[] {
  const h = homedir();
  return [
    join(h, '.ssh'), join(h, '.gnupg'), join(h, '.aws'), join(h, '.config', 'gh'),
    join(h, '.netrc'), join(h, '.npmrc'), join(h, '.git-credentials'), join(h, '.docker'),
    join(h, 'Library', 'Keychains'), join(h, '.antevoro', 'codex', 'auth.json'),
    join(workspaceRoot, 'codex-key.md'),
  ];
}

// pnpm 的内容寻址 store 和缓存：装依赖要写它们。
// 沙箱里 pnpm 写不了 store 的父目录，会悄悄在工作目录里另建 .pnpm-store（2026-10-26 端到端实测），
// 所以 store 根目录必须显式传给它（--store-dir 或 pnpm_config_store_dir），只放开带版本号的那一层。
interface PnpmStore { root: string | null; writable: string[] }
let pnpmStoreCache: PnpmStore | null = null;
function pnpmStore(): PnpmStore {
  if (pnpmStoreCache) return pnpmStoreCache;
  const cache = join(homedir(), 'Library', 'Caches', 'pnpm');
  try {
    const versioned = execSync('pnpm store path', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    pnpmStoreCache = { root: dirname(versioned), writable: [cache, versioned] };
  } catch {
    pnpmStoreCache = { root: null, writable: [cache] };  // 没装 pnpm
  }
  return pnpmStoreCache;
}

// 给手的进程加的环境：让手自己跑 pnpm 时也用主 store，不在 worktree 里另建；
// 关掉 git 的自动维护，否则提交后它要写主 .git 下的 packed-refs，被沙箱拦下报警告
function handEnv(): Record<string, string> {
  const root = pnpmStore().root;
  return {
    ...(root ? { pnpm_config_store_dir: root } : {}),
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'gc.auto', GIT_CONFIG_VALUE_0: '0',
    GIT_CONFIG_KEY_1: 'maintenance.auto', GIT_CONFIG_VALUE_1: 'false',
  };
}

// 不该被 daemon 自动提交的目录：依赖和包管理缓存
const JUNK_PATH = /(^|\/)(node_modules|\.pnpm-store)(\/|$)/;

// chief 要的域名与白名单取交集。没指定就给整份白名单；指定了但全在白名单外，就断网。
export function resolveDomains(network?: { enabled: boolean; domains?: string[] }): string[] {
  if (!network?.enabled) return [];
  const asked = (network.domains ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean);
  if (!asked.length) return [...NETWORK_ALLOWLIST];
  const dropped = asked.filter((d) => !NETWORK_ALLOWLIST.includes(d));
  if (dropped.length) console.warn(`[hand] 不在联网白名单里，已忽略：${dropped.join('、')}`);
  return asked.filter((d) => NETWORK_ALLOWLIST.includes(d));
}

const gitPath = (cwd: string, flag: string): string =>
  execFileSync('git', ['rev-parse', '--path-format=absolute', flag], { cwd, encoding: 'utf8' }).trim();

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
  // 基分支默认取工作区当前所在的分支；goalId 来自模型，进路径和分支名之前先清洗
  async create(goalId: string, baseBranch: string = this.currentBranch()): Promise<WorktreeContext> {
    const timestamp = Date.now();
    const shortId = goalId.replace(/^goal-/, '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8) || 'adhoc';
    const dirName = `wt-${shortId}-${timestamp}`;
    const path = join(this.worktreeRoot, dirName);
    const workBranch = `work/${shortId}-${timestamp}`;

    // 创建 worktree + 新分支（参数数组，不经 shell）
    execFileSync('git', ['worktree', 'add', '-b', workBranch, path, baseBranch], {
      cwd: this.workspaceRoot,
      stdio: 'pipe',
    });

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

  currentBranch(): string {
    try {
      return execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: this.workspaceRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'main';
    } catch {
      return 'main';
    }
  }

  // 手的沙箱。worktree 可写；.git 只放开这只手需要的几块：对象库、它自己的 worktree 元数据、
  // work/ 命名空间下的分支。hooks、config、主分支都写不到（2026-10-26 实测）。
  // 联网走白名单，凭据目录禁读，敏感环境变量剔除。
  handPermissions(ctx: WorktreeContext | null, network?: { enabled: boolean; domains?: string[] }): HandPermissions {
    const writeRoots: string[] = [];
    if (ctx) {
      const common = gitPath(ctx.path, '--git-common-dir');
      const own = gitPath(ctx.path, '--git-dir');
      const ns = ctx.workBranch.split('/')[0] || 'work';
      writeRoots.push(
        join(common, 'objects'), own,
        join(common, 'refs', 'heads', ns), join(common, 'logs', 'refs', 'heads', ns),
      );
    }
    writeRoots.push(...pnpmStore().writable);
    const domains = resolveDomains(network);
    return {
      base: ctx ? ':workspace' : ':read-only',
      writeRoots,
      denyPaths: secretPaths(this.workspaceRoot),
      network: { enabled: domains.length > 0, domains },
      envExclude: [...ENV_EXCLUDE],
    };
  }

  // 手开工前由 daemon 把依赖装好：只认 pnpm 锁文件，按锁装、不升级；同一套沙箱，只到 npm registry。
  // 失败不致命，原因写进手的提示里，让它自己处理。
  async prepareDeps(ctx: WorktreeContext, codexHome: string): Promise<string> {
    if (!existsSync(join(ctx.path, 'pnpm-lock.yaml'))) return '';
    const perms = this.handPermissions(ctx, { enabled: true, domains: ['registry.npmjs.org'] });
    const root = pnpmStore().root;
    const args = [
      'sandbox', '-C', ctx.path, ...permissionFlags(perms), '-P', 'hand', '--',
      'pnpm', 'install', '--frozen-lockfile', '--prefer-offline', ...(root ? ['--store-dir', root] : []),
    ];
    const t0 = Date.now();
    try {
      await execFileP('codex', args, {
        cwd: ctx.path,
        env: { ...scrubEnv(process.env, perms.envExclude), ...handEnv(), CODEX_HOME: codexHome },
        timeout: 300_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      console.log(`[worktree] deps installed in ${Math.round((Date.now() - t0) / 1000)}s`);
      return '依赖已按 pnpm-lock.yaml 装好，node_modules 就绪。';
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; message?: string };
      const tail = `${err.stdout ?? ''}\n${err.stderr ?? ''}`
        .split('\n').filter((l) => l.trim() && !/^\([\w.-]+\) /.test(l)).slice(-8).join('\n');
      console.warn(`[worktree] deps install failed: ${err.message ?? e}`);
      return `依赖安装失败，你可能要自己处理：\n${tail || err.message || String(e)}`;
    }
  }

  async runWork(context: WorktreeContext, intent: WorkIntent, charter: string, codexHome: string, depsNote = ''): Promise<WorkResult> {
    const readOnly = intent.safetyLevel === 'read-only';
    const perms = this.handPermissions(readOnly ? null : context, intent.network);
    const env = { workBranch: readOnly ? null : context.workBranch, depsNote, domains: perms.network.domains };
    return runHand(buildWorkPrompt(intent, charter, env), context.path, readOnly ? 'read-only' : 'workspace-write', perms, codexHome);
  }

  // 只读任务直接在工作区跑，不建 worktree
  async runReadOnly(intent: WorkIntent, charter: string, codexHome: string): Promise<WorkResult> {
    const perms = this.handPermissions(null, intent.network);
    const env = { workBranch: null, depsNote: '', domains: perms.network.domains };
    return runHand(buildWorkPrompt(intent, charter, env), this.workspaceRoot, 'read-only', perms, codexHome);
  }

  /**
   * 分析 worktree 中的变更
   */
  // 相对出发点的全部改动：已提交的和没提交的都算，风险评估看的是最终会落地的东西
  analyzeChanges(context: WorktreeContext): {
    modified: string[];
    created: string[];
    deleted: string[];
    commits: Array<{ hash: string; message: string }>;
  } {
    const cwd = context.path;
    const run = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

    const modified: string[] = [];
    const created: string[] = [];
    const deleted: string[] = [];

    for (const line of run('diff', '--name-status', '--no-renames', context.baseBranch).split('\n').filter(Boolean)) {
      const [status, ...rest] = line.split('\t');
      const file = rest.join('\t');
      if (status === 'A') created.push(file);
      else if (status === 'D') deleted.push(file);
      else modified.push(file);
    }
    for (const file of run('ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean)) created.push(file);

    const logOutput = run('log', `${context.baseBranch}..${context.workBranch}`, '--format=%H %s');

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

  // 手留下的没提交改动补成一个提交。
  // 'refused'：里面有依赖目录之类不该提交的东西，不补；worktree 保持不干净，落地会被拒绝。失败同理
  commitLeftovers(context: WorktreeContext): 'clean' | 'committed' | 'refused' {
    const cwd = context.path;
    try {
      const status = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' });
      const paths = status.split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, ''));
      if (!paths.length) return 'clean';
      const junk = paths.filter((p) => JUNK_PATH.test(p));
      if (junk.length) {
        console.warn(`[worktree] 不补提交，里面有依赖目录：${junk.slice(0, 3).join('、')}`);
        return 'refused';
      }
      execFileSync('git', ['add', '-A'], { cwd, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'antevoro：手留下的未提交改动'], { cwd, stdio: 'pipe' });
      return 'committed';
    } catch (e) {
      console.warn(`[worktree] commit leftovers failed: ${e}`);
      return 'refused';
    }
  }

  /**
   * 清理 worktree
   */
  async cleanup(context: WorktreeContext): Promise<void> {
    if (existsSync(context.path)) {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', context.path], { cwd: this.workspaceRoot, stdio: 'pipe' });
        console.log(`[worktree] removed ${context.path}`);
      } catch (e) {
        console.warn(`[worktree] git worktree remove failed, force delete: ${e}`);
        rmSync(context.path, { recursive: true, force: true });
        try { execFileSync('git', ['worktree', 'prune'], { cwd: this.workspaceRoot, stdio: 'pipe' }); } catch { /* 忽略 */ }
      }
    }
    try {
      execFileSync('git', ['branch', '-D', context.workBranch], { cwd: this.workspaceRoot, stdio: 'pipe' });
    } catch {
      // 分支可能已经不在了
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

interface HandEnv { workBranch: string | null; depsNote: string; domains: string[] }

function buildWorkPrompt(intent: WorkIntent, charter: string, env: HandEnv): string {
  const L: string[] = [charter, '', '## 当前任务', '', intent.what, '', `**为什么做这个**：${intent.why}`, '', `**安全级别**：${intent.safetyLevel}`, '', '## 你的环境', ''];
  L.push(env.workBranch
    ? `- 你在一个独立的 git worktree 里，分支 \`${env.workBranch}\`。改完就在这个分支上 commit。不要切分支，不要 push，不要动别的分支。`
    : '- 只读：不能修改文件。');
  L.push(env.domains.length
    ? `- 联网：只能访问 ${env.domains.join('、')}。`
    : '- 没有网络。如果任务离不开网络，在报告里说清楚卡在哪。');
  if (env.depsNote) L.push(`- ${env.depsNote.replace(/\n/g, '\n  ')}`);
  L.push('- 凭据目录（~/.ssh、~/.config/gh 等）和带 token 的环境变量都拿不到，这是故意的。');
  L.push('', '请自主规划步骤，完成任务。完成后用自然语言总结：做了什么、发现了什么、有什么建议。');
  return L.join('\n') + '\n';
}

async function runHand(
  prompt: string,
  cwd: string,
  sandbox: 'read-only' | 'workspace-write',
  permissions: HandPermissions,
  codexHome: string
): Promise<WorkResult> {
  const result = await execCodex(prompt, {
    model: 'deepseek-v4.1-flash-mb',
    modelProvider: 'modelbest',
    cwd,
    sandbox,
    permissions,
    extraEnv: handEnv(),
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

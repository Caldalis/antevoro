import { execSync, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { permissionConfig, permissionFlags, scrubEnv, type HandPermissions } from '../codex/permissions.ts';
import type { JsonValue } from '../codex/types.ts';
import type { Changes } from './risk.ts';
import type { HandScale } from '../shared/types.ts';
import { ANTEVORO_HOME } from '../shared/config.ts';
import { codexBin } from '../shared/codex-bin.ts';

const execFileP = promisify(execFile);

// 在手的沙箱里按 pnpm 锁文件装依赖；worktree 手与旁路手共用
export async function installDeps(path: string, perms: HandPermissions, codexHome: string): Promise<string> {
  if (!existsSync(join(path, 'pnpm-lock.yaml'))) return '';
  const root = pnpmStore().root;
  const args = ['sandbox', '-C', path, ...permissionFlags(perms), '-P', 'hand', '--', 'pnpm', 'install', '--frozen-lockfile', '--prefer-offline', ...(root ? ['--store-dir', root] : [])];
  const t0 = Date.now();
  try {
    await execFileP(codexBin(), args, { cwd: path, env: { ...scrubEnv(process.env, perms.envExclude), ...handEnv(), CODEX_HOME: codexHome }, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
    return `依赖已按 pnpm-lock.yaml 装好（${Math.round((Date.now() - t0) / 1000)} 秒），node_modules 就绪。`;
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    const tail = `${err.stdout ?? ''}\n${err.stderr ?? ''}`.split('\n').filter((l) => l.trim() && !/^\([\w.-]+\) /.test(l)).slice(-8).join('\n');
    return `依赖安装失败，你可能要自己处理：\n${tail || err.message || String(e)}`;
  }
}
export const pnpmWritable = (): string[] => pnpmStore().writable;

// 手的 worktree 与沙箱（architecture-v3 §6.2）。固定在这里的只有保护用户的几条：
// 只写自己的副本、.git 只放开几块、凭据禁读、敏感环境变量剔除。网络默认全开（D55），由派发时决定。

export const ENV_EXCLUDE: readonly string[] = [
  'ANTEVORO_*', '*_API_KEY', '*_TOKEN', '*SECRET*', '*PASSWORD*', 'SSH_AUTH_SOCK', 'GH_*', 'GITHUB_*',
];

// 手、验证、shell 配方都读不到的路径：凭据目录、模型 key（secrets/）、lark-cli 登录态、仓库里的 codex-key.md
// 手禁读的凭据：ssh、gpg、云与容器、包管理器、公司内部 CLI 的令牌。只读沙箱只拦写文件，不拦带着令牌的网络请求：
// 2026-10-30 阶段 II 第一只只读手就用 ~/.config/appctl 的令牌查了发布平台，同一个令牌也能发布、回滚
const CREDENTIAL_PATHS = [
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.hcloud', '.config/gh', '.config/gcloud', '.config/appctl', '.config/lisctl', '.lisctl',
  '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.vault-token', '.cargo/credentials', '.cargo/credentials.toml', '.gem/credentials',
  '.terraform.d/credentials.tfrc.json', '.huggingface', '.cache/huggingface/token', '.codex/auth.json', '.claude/.credentials.json', '.claude.json',
  'Library/Keychains', '.lark-cli', 'Library/Application Support/lark-cli',
];
export function secretPaths(repos: string[]): string[] {
  const h = homedir();
  const homes = [...new Set([join(h, '.antevoro'), ANTEVORO_HOME])];
  return [
    ...CREDENTIAL_PATHS.map((p) => join(h, p)),
    ...homes.flatMap((home) => [join(home, 'codex', 'auth.json'), join(home, 'secrets')]),
    ...repos.map((r) => join(r, 'codex-key.md')),
  ];
}

// 心智、对手、回放这些只读线程的权限档：只读之上再禁读凭据、关网。
// 2026-10-30 实测：thread/start 只给 sandbox:'read-only' 时线程读得到 ~/.ssh、appctl 令牌、secrets/；带命名权限档（extends ':read-only' 加 filesystem deny）就读不到，thread/resume 换档也生效
export function readOnlyThread(profile: string, repos: string[]): { permissions: string; config: Record<string, JsonValue> } {
  return { permissions: profile, config: permissionConfig({ base: ':read-only', writeRoots: [], denyPaths: secretPaths(repos), network: false, envExclude: [...ENV_EXCLUDE] }, profile) };
}

// pnpm 的内容寻址 store：沙箱里 pnpm 写不了 store 的父目录会悄悄在 cwd 另建，所以必须显式指过去（D48）。
interface PnpmStore { root: string | null; writable: string[] }
let pnpmStoreCache: PnpmStore | null = null;
function pnpmStore(): PnpmStore {
  if (pnpmStoreCache) return pnpmStoreCache;
  const cache = join(homedir(), 'Library', 'Caches', 'pnpm');
  try {
    const versioned = execSync('pnpm store path', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    pnpmStoreCache = { root: dirname(versioned), writable: [cache, versioned] };
  } catch {
    pnpmStoreCache = { root: null, writable: [cache] };
  }
  return pnpmStoreCache;
}

// 给跑手的进程（app-server 或 codex sandbox）加的环境：pnpm 用主 store；关掉 git 自动维护，免得提交后 gc 去写主 .git 的 pack。
// 提交时的 packed-refs.lock 警告与此无关：git 建新引用要拿这把锁核对 packed-refs，放开那一个文件即可（10-27 实测）
export function handEnv(): Record<string, string> {
  const root = pnpmStore().root;
  return {
    ...(root ? { pnpm_config_store_dir: root } : {}),
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'gc.auto', GIT_CONFIG_VALUE_0: '0',
    GIT_CONFIG_KEY_1: 'maintenance.auto', GIT_CONFIG_VALUE_1: 'false',
  };
}

const JUNK_PATH = /(^|\/)(node_modules|\.pnpm-store)(\/|$)/;

export const gitPath = (cwd: string, flag: string): string =>
  execFileSync('git', ['rev-parse', '--path-format=absolute', flag], { cwd, encoding: 'utf8' }).trim();

export interface WorktreeContext { path: string; repo: string; handId: string; baseBranch: string; workBranch: string; baseSha: string; createdAt: string }

// worktree 属于哪个仓库：common dir 的上一级
export function repoOfWorktree(worktree: string): string | null {
  if (!existsSync(worktree)) return null;
  try { return dirname(gitPath(worktree, '--git-common-dir')); } catch { return null; }
}

export class WorktreeManager {
  private worktreeRoot: string;
  private repos: () => string[];

  // repos：工作区里的全部仓库，给凭据禁读名单用
  constructor(worktreeRoot: string, repos: () => string[]) {
    this.worktreeRoot = worktreeRoot;
    this.repos = repos;
  }

  currentBranch(repo: string): string {
    try {
      return execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'main';
    } catch {
      return 'main';
    }
  }

  // 每只手一个 worktree 和一条 work/ 分支，从那个仓库的当前分支出发
  create(repo: string, handId: string, baseBranch: string = this.currentBranch(repo)): WorktreeContext {
    const short = handId.replace(/^hand-/, '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'adhoc';
    const path = join(this.worktreeRoot, `wt-${short}`);
    const workBranch = `work/${short}`;
    const baseSha = execFileSync('git', ['rev-parse', baseBranch], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['worktree', 'add', '-b', workBranch, path, baseBranch], { cwd: repo, stdio: 'pipe' });
    return { path, repo, handId, baseBranch, workBranch, baseSha, createdAt: new Date().toISOString() };
  }

  // 手完成后的改动规模与基线漂移（一句事实，不拦）：从出发点到工作分支的增删行数；
  // 出发 sha 不在工作分支的历史里就是漂了（CMS 那只手把分支重新对齐到了 origin/master：多出 35 个提交、104 个文件，任何东西没拦、也没标）
  measure(ctx: WorktreeContext, baseSha: string | null): HandScale {
    const run = (...args: string[]) => { try { return execFileSync('git', args, { cwd: ctx.path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
    const stat = run('diff', '--shortstat', ctx.baseBranch);
    const insertions = Number(/(\d+) insertion/.exec(stat)?.[1] ?? 0);
    const deletions = Number(/(\d+) deletion/.exec(stat)?.[1] ?? 0);
    const files = Number(/(\d+) file/.exec(stat)?.[1] ?? 0);
    let drift: string | null = null;
    if (baseSha) {
      let ancestor = false;
      try { execFileSync('git', ['merge-base', '--is-ancestor', baseSha, ctx.workBranch], { cwd: ctx.path, stdio: 'ignore' }); ancestor = true; } catch { ancestor = false; }
      if (!ancestor) {
        const extra = run('rev-list', '--count', `${baseSha}..${ctx.workBranch}`);
        drift = `基线漂了：派手时 ${baseSha.slice(0, 7)} 不在工作分支的历史里，工作分支比出发点多 ${extra} 个提交，这次的 diff 不是从派手那一点长出来的`;
      }
    }
    return { files, insertions, deletions, baseSha, drift };
  }

  // 手的权限档。worktree 可写；.git 只放开对象库、它自己的 worktree 元数据、work/ 命名空间下的分支；凭据禁读；敏感环境变量剔除。
  handPermissions(ctx: WorktreeContext | null, network: boolean): HandPermissions {
    const writeRoots: string[] = [];
    if (ctx) {
      const common = gitPath(ctx.path, '--git-common-dir');
      const own = gitPath(ctx.path, '--git-dir');
      const ns = ctx.workBranch.split('/')[0] || 'work';
      // packed-refs.lock：git 建新引用时要拿这把锁核对，拿不到只是警告；放开它消掉警告。packed-refs 本身仍写不了。
      writeRoots.push(join(common, 'objects'), own, join(common, 'refs', 'heads', ns), join(common, 'logs', 'refs', 'heads', ns), join(common, 'packed-refs.lock'));
    }
    writeRoots.push(...pnpmStore().writable);
    if (!ctx) writeRoots.push(tmpdir(), '/tmp');   // 只读的手也能在系统 tmp 里放中间产物；工作区和家目录仍然写不了
    return { base: ctx ? ':workspace' : ':read-only', writeRoots, denyPaths: secretPaths(this.repos()), network, envExclude: [...ENV_EXCLUDE] };
  }

  // 手开工前由 daemon 把依赖装好：只认 pnpm 锁文件，按锁装；同一套沙箱。失败不致命，原因写进手的提示。
  prepareDeps(ctx: WorktreeContext, codexHome: string): Promise<string> { return installDeps(ctx.path, this.handPermissions(ctx, true), codexHome); }

  // 相对出发分支的全部改动：已提交的和没提交的都算
  analyzeChanges(ctx: WorktreeContext): Changes {
    const run = (...args: string[]) => execFileSync('git', args, { cwd: ctx.path, encoding: 'utf8' }).trim();
    const modified: string[] = []; const created: string[] = []; const deleted: string[] = [];
    for (const line of run('diff', '--name-status', '--no-renames', ctx.baseBranch).split('\n').filter(Boolean)) {
      const [status, ...rest] = line.split('\t');
      const file = rest.join('\t');
      if (status === 'A') created.push(file); else if (status === 'D') deleted.push(file); else modified.push(file);
    }
    for (const file of run('ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean)) created.push(file);
    const log = run('log', `${ctx.baseBranch}..${ctx.workBranch}`, '--format=%H %s');
    const commits = log ? log.split('\n').map((l) => { const [hash, ...m] = l.split(' '); return { hash: hash ?? '', message: m.join(' ') }; }) : [];
    return { modified, created, deleted, commits };
  }

  // 手留下的未提交改动补成一个提交；里面有依赖目录就拒绝
  commitLeftovers(ctx: WorktreeContext): 'clean' | 'committed' | 'refused' {
    try {
      const status = execFileSync('git', ['status', '--porcelain'], { cwd: ctx.path, encoding: 'utf8' });
      const paths = status.split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, ''));
      if (!paths.length) return 'clean';
      if (paths.some((p) => JUNK_PATH.test(p))) return 'refused';
      execFileSync('git', ['add', '-A'], { cwd: ctx.path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'antevoro：手留下的未提交改动'], { cwd: ctx.path, stdio: 'pipe' });
      return 'committed';
    } catch {
      return 'refused';
    }
  }

  cleanup(ctx: { path: string; repo: string; workBranch: string | null }): void {
    if (existsSync(ctx.path)) {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', ctx.path], { cwd: ctx.repo, stdio: 'pipe' });
      } catch {
        rmSync(ctx.path, { recursive: true, force: true });
        try { execFileSync('git', ['worktree', 'prune'], { cwd: ctx.repo, stdio: 'pipe' }); } catch { /* 忽略 */ }
      }
    }
    if (ctx.workBranch) {
      try { execFileSync('git', ['branch', '-D', ctx.workBranch], { cwd: ctx.repo, stdio: 'pipe' }); } catch { /* 分支可能已经不在 */ }
    }
  }
}

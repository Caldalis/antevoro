import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { permissionFlags, scrubEnv, type HandPermissions } from '../../codex/permissions.ts';
import { ENV_EXCLUDE, handEnv } from '../worktree.ts';
import type { ShellRecipe, ShellUndo, LandResult, UndoResult } from './types.ts';
import type { Workspace } from '../workspace.ts';

const execFileP = promisify(execFile);

// shell 配方（architecture-v3 §7.3）：命令经沙箱跑在工作区内的一个目录里，只能写那个目录；凭据禁读。
// 默认 R3；声明了撤销命令且对手认可才是 R2。后置条件：退出码 0，可选输出里要含某段文字。

export interface ShellRun { exitCode: number | null; stdout: string; stderr: string; durationMs: number; timedOut: boolean }
export type ShellRunner = (cwd: string, cmd: string, network: boolean) => Promise<ShellRun>;

const TIMEOUT_MS = 10 * 60_000;

export function validateShell(workspace: Workspace, cwdGiven: string | null | undefined, cmd: string | null | undefined, repoFallback: string | null): { ok: true; cwd: string } | { ok: false; why: string } {
  if (!cmd?.trim()) return { ok: false, why: 'shell 要有 cmd' };
  const cwd = resolve((cwdGiven?.trim() || repoFallback || workspace.roots[0] || '').replace(/^~(?=$|\/)/, homedir()));
  if (!cwd) return { ok: false, why: 'shell 要有 cwd' };
  if (!workspace.contains(cwd)) return { ok: false, why: `cwd ${cwd} 不在工作区 ${workspace.describe()} 内` };
  if (!existsSync(cwd)) return { ok: false, why: `cwd ${cwd} 不存在` };
  return { ok: true, cwd };
}

// 用户点头、对手看过的命令：能写 cwd，也能写 cwd 所属仓库的 .git（打 tag、改引用都要）；:workspace 默认不放 .git，要显式给。凭据仍禁读
export function shellPerms(cwd: string, network: boolean, repos: string[]): HandPermissions {
  const h = homedir();
  const writeRoots: string[] = [];
  const gitDir = gitCommonDir(cwd);   // git 给的是真实路径（macOS 的 /var 是 /private/var），仓库路径也要按真实路径比
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
  if (gitDir && repos.some((r) => { const rr = real(r); return gitDir === join(rr, '.git') || gitDir.startsWith(rr + '/'); })) writeRoots.push(gitDir);
  return {
    base: ':workspace', writeRoots, network, envExclude: [...ENV_EXCLUDE],
    denyPaths: [join(h, '.ssh'), join(h, '.gnupg'), join(h, '.aws'), join(h, '.config', 'gh'), join(h, '.netrc'), join(h, '.npmrc'), join(h, '.git-credentials'), join(h, '.docker'), join(h, 'Library', 'Keychains'), join(h, '.lark-cli'), join(h, 'Library', 'Application Support', 'lark-cli'), ...repos.map((r) => join(r, 'codex-key.md'))].filter((p) => p !== cwd),
  };
}

function gitCommonDir(cwd: string): string | null {
  try { return execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

// 默认执行器：codex sandbox，工作区写权限只给 cwd
export function codexShellRunner(codexHome: string, repos: () => string[]): ShellRunner {
  return async (cwd, cmd, network) => {
    const p = shellPerms(cwd, network, repos());
    const args = ['sandbox', '-C', cwd, ...permissionFlags(p), '-P', 'hand', '--', '/bin/zsh', '-c', cmd];
    const t0 = Date.now();
    try {
      const { stdout, stderr } = await execFileP('codex', args, { cwd, env: { ...scrubEnv(process.env, p.envExclude), ...handEnv(), CODEX_HOME: codexHome }, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
      return { exitCode: 0, stdout, stderr, durationMs: Date.now() - t0, timedOut: false };
    } catch (e) {
      const err = e as { code?: number | string; killed?: boolean; stdout?: string; stderr?: string };
      return { exitCode: typeof err.code === 'number' ? err.code : null, stdout: err.stdout ?? '', stderr: err.stderr ?? '', durationMs: Date.now() - t0, timedOut: !!err.killed };
    }
  };
}

export const tailOf = (s: string, n = 1500): string => s.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').filter((l) => !/^\([\w.-]+\) /.test(l)).slice(-20).join('\n').slice(-n);

export async function landShell(r: ShellRecipe, run: ShellRunner): Promise<LandResult> {
  const out = await run(r.cwd, r.cmd, r.network);
  const tail = tailOf(`${out.stdout}\n${out.stderr}`);
  if (out.timedOut) return { ok: false, why: `命令超过 ${TIMEOUT_MS / 60_000} 分钟没跑完，杀掉了${tail ? `：\n${tail}` : ''}` };
  if (out.exitCode !== 0) return { ok: false, why: `后置条件不过：退出码 ${out.exitCode ?? '?'}${tail ? `\n${tail}` : ''}` };
  if (r.expect && !`${out.stdout}\n${out.stderr}`.includes(r.expect)) {
    const undone = r.undoCmd ? await run(r.cwd, r.undoCmd, r.network) : null;
    return { ok: false, why: `后置条件不过：输出里没有「${r.expect}」${undone ? `；已执行撤销命令（退出码 ${undone.exitCode}）` : ''}`, undone: !!undone && undone.exitCode === 0 };
  }
  return { ok: true, detail: `退出码 0，${Math.round(out.durationMs / 1000)} 秒${tail ? `\n${tail}` : ''}`, undo: r.undoCmd ? { kind: 'shell.undo', cwd: r.cwd, cmd: r.undoCmd, network: r.network } : null, postcondition: `退出码 0${r.expect ? `，输出含「${r.expect}」` : ''}` };
}

export async function undoShell(u: ShellUndo, run: ShellRunner): Promise<UndoResult> {
  const out = await run(u.cwd, u.cmd, u.network);
  const tail = tailOf(`${out.stdout}\n${out.stderr}`);
  if (out.timedOut || out.exitCode !== 0) return { ok: false, why: `撤销命令退出码 ${out.exitCode ?? '超时'}${tail ? `\n${tail}` : ''}` };
  return { ok: true, detail: `撤销命令已执行（退出码 0）${tail ? `\n${tail}` : ''}` };
}

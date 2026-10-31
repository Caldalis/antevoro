import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { permissionFlags, scrubEnv, type HandPermissions } from '../codex/permissions.ts';
import { handEnv } from './worktree.ts';

const execFileP = promisify(execFile);

// 机器验证（architecture-v3 §7.1、product-design §5.4）：手说"测试绿了"不算，daemon 在同一个 worktree、同一套沙箱里自己跑一遍。
// 命令按仓库的构建约定探测，不问模型。结果作为徽章之一，心智和用户都看得到。

// limited：不是代码红，是这个沙箱跑不了（典型：没开网就不能监听端口）。徽章上区分"机器✗"与"机器△"
export interface Verification { command: string; ok: boolean; exitCode: number | null; durationMs: number; tail: string; ranAt: string; limited: string | null }

const SANDBOX_LIMITS: Array<{ re: RegExp; needsNetwork: boolean; why: string }> = [
  { re: /syscall: 'listen'|listen EPERM|EPERM.*listen|EACCES.*listen/i, needsNetwork: true, why: '沙箱没开网络，测试不能监听端口' },
  { re: /ENOTFOUND|ECONNREFUSED.*(registry|npmjs|pypi)|getaddrinfo/i, needsNetwork: true, why: '沙箱没开网络，测试要联网' },
  { re: /EROFS|Read-only file system|Operation not permitted.*(mkdir|open|write)/i, needsNetwork: false, why: '沙箱不许写测试要写的位置' },
  { re: /blocked-by-allowlist|blocked by network policy|private network addresses are blocked|x-proxy-error|docker.*(Cannot connect|permission denied|Operation not permitted)/i, needsNetwork: false, why: '沙箱的网络代理挡了这个地址：只放行公网域名的 HTTP(S)，Docker、unix socket、私网 IP、非 HTTP 的连接不通' },
];

// baseRef 给了就按出发分支上的 package.json 定命令：手改不了"测试命令"来糊弄验证
export function detectVerifyCommand(dir: string, baseRef: string | null = null): string[] | null {
  const has = (f: string) => existsSync(join(dir, f));
  const readPkg = (): string | null => {
    if (baseRef) { try { return execFileSync('git', ['show', `${baseRef}:package.json`], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { /* 出发分支没有 package.json */ } }
    return has('package.json') ? readFileSync(join(dir, 'package.json'), 'utf8') : null;
  };
  const pkgText = readPkg();
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText) as { scripts?: Record<string, string> };
      if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) {
        const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm';
        return [pm, 'test'];
      }
    } catch { /* 坏 package.json：当没有 */ }
  }
  if (has('Cargo.toml')) return ['cargo', 'test', '--quiet'];
  if (has('go.mod')) return ['go', 'test', './...'];
  if (has('pyproject.toml') || has('setup.py') || has('pytest.ini') || has('tests') || has('test')) {
    const pyproject = has('pyproject.toml') ? readFileSync(join(dir, 'pyproject.toml'), 'utf8') : '';
    if (has('pytest.ini') || /\[tool\.pytest/.test(pyproject) || /pytest/.test(pyproject)) return ['python3', '-m', 'pytest', '-q'];
    if (hasPyTests(dir)) return ['python3', '-m', 'unittest', 'discover', '-q'];
  }
  if (has('Makefile') && /^test:/m.test(readFileSync(join(dir, 'Makefile'), 'utf8'))) return ['make', 'test'];
  return null;
}

function hasPyTests(dir: string): boolean {
  for (const sub of ['tests', 'test', '.']) {
    const d = join(dir, sub);
    if (!existsSync(d)) continue;
    try { if (readdirSync(d).some((f) => /^test_.*\.py$|_test\.py$/.test(f))) return true; } catch { /* 忽略 */ }
  }
  return false;
}

// 在 codex sandbox 里跑，权限档与手一致；超时算失败。输出只留尾巴，进徽章细节
export async function runVerification(dir: string, command: string[], perms: HandPermissions, codexHome: string, timeoutMs = 600_000): Promise<Verification> {
  const t0 = Date.now();
  const args = ['sandbox', '-C', dir, ...permissionFlags(perms), '-P', 'hand', '--', ...command];
  const env = { ...scrubEnv(process.env, perms.envExclude), ...handEnv(), CODEX_HOME: codexHome, CI: '1' };
  try {
    const { stdout, stderr } = await execFileP('codex', args, { cwd: dir, env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    return { command: command.join(' '), ok: true, exitCode: 0, durationMs: Date.now() - t0, tail: tailOf(stdout, stderr), ranAt: new Date().toISOString(), limited: null };
  } catch (e) {
    const err = e as { code?: number | string; killed?: boolean; stdout?: string; stderr?: string; message?: string };
    const timedOut = err.killed || err.code === 'ETIMEDOUT';
    const tail = timedOut ? `超过 ${Math.round(timeoutMs / 60_000)} 分钟没跑完，杀掉了` : tailOf(err.stdout ?? '', err.stderr ?? '') || err.message || String(e);
    const full = `${err.stdout ?? ''}\n${err.stderr ?? ''}`;
    const limit = timedOut ? null : SANDBOX_LIMITS.find((l) => l.re.test(full) && (!l.needsNetwork || !perms.network));
    return { command: command.join(' '), ok: false, exitCode: typeof err.code === 'number' ? err.code : null, durationMs: Date.now() - t0, tail, ranAt: new Date().toISOString(), limited: limit ? `${limit.why}${limit.needsNetwork ? '；要真验证就让手带 network: true 重派' : ''}` : null };
  }
}

function tailOf(stdout: string, stderr: string): string {
  const lines = `${stdout}\n${stderr}`.split('\n').map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).filter((l) => l.trim() && !/^\([\w.-]+\) /.test(l));
  return lines.slice(-25).join('\n').slice(-3000);
}

export function verificationBadge(v: Verification | null): string {
  if (!v) return '未机器验证';
  return v.ok ? '机器✓' : v.limited ? '机器△' : '机器✗';
}

export function describeVerification(v: Verification | null): string {
  if (!v) return '未机器验证（仓库里没有能识别的测试命令）';
  if (v.ok) return `机器✓ ${v.command}，${Math.round(v.durationMs / 1000)} 秒`;
  if (v.limited) return `机器△ ${v.command} 没跑成：${v.limited}`;
  return `机器✗ ${v.command}，${Math.round(v.durationMs / 1000)} 秒，退出码 ${v.exitCode ?? '超时'}`;
}

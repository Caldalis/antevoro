import { spawn } from 'node:child_process';
import { readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// 手的沙箱权限。只在 sandbox='workspace-write' 时用；给出就走 permission profile 形式
// （default_permissions + [permissions.hand]），不再传 -s（两者在 0.162.1 不能并存）。
export interface HandPermissions {
  base: ':workspace' | ':read-only';  // 继承的内置档：worktree 里干活用 :workspace，只读任务用 :read-only
  writeRoots: string[];   // 工作目录之外额外放开写的绝对路径（worktree 的 .git 片段、pnpm store 等）
  denyPaths: string[];    // 明确禁读的绝对路径（各种凭据目录）
  network: { enabled: boolean; domains: string[] };  // domains 为白名单；enabled=false 则全断
  envExclude: string[];   // 从手执行的 shell 命令里剔除的环境变量通配（防止把模型 key 带出去）
}

export interface ExecOptions {
  model: string;
  modelProvider: string;
  cwd: string;
  sandbox: 'read-only' | 'workspace-write';
  permissions?: HandPermissions;  // 见上；给出时取代 sandbox 的 -s 形式
  extraEnv?: Record<string, string>;  // 追加给 codex 进程（及手的命令）的环境变量
  approvalPolicy: 'never' | 'ask';
  developerInstructions: string;
  codexHome: string;
}

// 把字符串数组渲染成 TOML 内联数组：["a","b"]。JSON 转义对常见路径与通配符与 TOML 基本字符串兼容。
function tomlArray(items: string[]): string {
  return `[${items.map((s) => JSON.stringify(s)).join(',')}]`;
}

// 把 {路径: 取值} 渲染成 TOML 内联表：{"/p"="write","/q"="none"}。
function tomlMap(entries: Array<[string, string]>): string {
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(',')}}`;
}

// 环境变量通配（只支持 *）→ 剔除后的环境。给 daemon 自己 spawn 的沙箱命令用（codex sandbox 不读 shell_environment_policy）。
export function scrubEnv(env: NodeJS.ProcessEnv, patterns: readonly string[]): NodeJS.ProcessEnv {
  const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const res = patterns.map((p) => new RegExp(`^${p.split('*').map(esc).join('.*')}$`));
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!res.some((r) => r.test(k))) out[k] = v;
  return out;
}

// 手的权限 → 一组 codex `-c` 覆盖。核实于 codex-cli 0.162.1。
// 联网失败即关闭：enabled 但白名单为空时按断网处理，绝不退化成"不限域名"。
export function permissionFlags(p: HandPermissions): string[] {
  const flags: string[] = [
    '-c', 'default_permissions="hand"',
    '-c', `permissions.hand.extends=${JSON.stringify(p.base)}`,
  ];
  const fs: Array<[string, string]> = [];
  for (const r of p.writeRoots) fs.push([r, 'write']);
  for (const d of p.denyPaths) fs.push([d, 'none']);
  if (fs.length) flags.push('-c', `permissions.hand.filesystem=${tomlMap(fs)}`);

  if (p.network.enabled && p.network.domains.length) {
    flags.push('-c', 'features.network_proxy=true');
    flags.push('-c', 'permissions.hand.network.enabled=true');
    const domains = tomlMap(p.network.domains.map((d) => [d, 'allow'] as [string, string]));
    flags.push('-c', `permissions.hand.network.domains=${domains}`);
  } else {
    flags.push('-c', 'permissions.hand.network.enabled=false');
  }

  if (p.envExclude.length) {
    flags.push('-c', `shell_environment_policy.exclude=${tomlArray(p.envExclude)}`);
  }
  return flags;
}

export interface ExecResult {
  output: string;
  usage?: {
    totalTokens: number;
  };
  errors: string[];
}

export async function execCodex(prompt: string, opts: ExecOptions): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    // Temporary output file
    const outPath = join(opts.codexHome, '.tmp', `out-${Date.now()}.json`);
    mkdirSync(join(opts.codexHome, '.tmp'), { recursive: true });

    const useProfile = !!opts.permissions;
    const args = [
      'exec',
      '-',
      '--json',
      '--skip-git-repo-check',
      '-o', outPath,
      '--ephemeral',
      '-C', opts.cwd,
      // 有 permissions 就走 profile（不能再传 -s）；否则退回简单 -s 形式。
      ...(useProfile ? permissionFlags(opts.permissions!) : ['-s', opts.sandbox]),
    ];

    const env = {
      ...process.env,
      ...(opts.extraEnv ?? {}),
      CODEX_HOME: opts.codexHome,
    };

    const proc = spawn('codex', args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let usage: any = null;
    const errors: string[] = [];
    let buf = '';

    proc.stdin.end(opts.developerInstructions + '\n\n' + prompt);

    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;

        try {
          const ev = JSON.parse(line) as {
            type?: string;
            usage?: Record<string, number>;
            message?: string;
            item?: { type?: string; message?: string };
          };

          if (ev.type === 'turn.completed' && ev.usage) {
            usage = ev.usage;
          }
          if (ev.type === 'error' && ev.message) {
            errors.push(ev.message);
          }
          if (ev.item?.type === 'error' && ev.item.message && !/Model metadata/.test(ev.item.message)) {
            errors.push(ev.item.message);
          }
        } catch (e) {
          // Skip non-JSON lines
        }
      }
    });

    const stderr: string[] = [];
    proc.stderr.on('data', (chunk) => {
      stderr.push(chunk.toString());
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn codex: ${err.message}`));
    });

    proc.on('exit', (code) => {
      if (code === 0) {
        try {
          const output = readFileSync(outPath, 'utf8');
          rmSync(outPath, { force: true });

          resolve({
            output,
            usage: usage ? { totalTokens: usage.input_tokens + usage.output_tokens } : undefined,
            errors,
          });
        } catch (e) {
          reject(new Error(`Failed to read codex output from ${outPath}: ${e}`));
        }
      } else {
        rmSync(outPath, { force: true });
        reject(new Error(`codex exec exited with code ${code}\nstderr: ${stderr.join('')}\nerrors: ${errors.join(', ')}`));
      }
    });
  });
}

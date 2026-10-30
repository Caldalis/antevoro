import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 模型 key 等密钥（architecture-v3 §3.6）：放 ~/.antevoro/secrets/<环境变量名>，一文件一值，0600。
// daemon 启动时读进 app-server 的环境（codex 的 provider 按 env_key 取），不进 daemon 自己的 process.env，所以手的沙箱、验证、shell 配方都拿不到。
// launchd 常驻时没有 shell 环境，key 只能从这里来。

export const SECRETS_DIR = 'secrets';
const NAME = /^[A-Z][A-Z0-9_]*$/;

export function secretsDir(home: string): string { return join(home, SECRETS_DIR); }

export interface SecretsLoaded { env: Record<string, string>; warnings: string[] }

export function loadSecrets(home: string): SecretsLoaded {
  const dir = secretsDir(home);
  const env: Record<string, string> = {};
  const warnings: string[] = [];
  if (!existsSync(dir)) return { env, warnings };
  for (const name of readdirSync(dir).sort()) {
    if (!NAME.test(name)) continue;
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (!st.isFile()) continue;
      if (st.mode & 0o077) warnings.push(`${path} 别人也能读（mode ${(st.mode & 0o777).toString(8)}）；chmod 600 它`);
      const value = readFileSync(path, 'utf8').trim();
      if (value) env[name] = value;
    } catch (e) {
      warnings.push(`${path} 读不了：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { env, warnings };
}

export function writeSecret(home: string, name: string, value: string): string {
  if (!NAME.test(name)) throw new Error(`${name} 不是环境变量名（大写字母、数字、下划线）`);
  const dir = secretsDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, name);
  writeFileSync(path, `${value.trim()}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

export function listSecrets(home: string): Array<{ name: string; mode: string; bytes: number }> {
  const dir = secretsDir(home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => NAME.test(n)).sort().map((name) => {
    const st = statSync(join(dir, name));
    return { name, mode: (st.mode & 0o777).toString(8), bytes: st.size };
  });
}

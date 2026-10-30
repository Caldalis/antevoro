import type { JsonValue } from './types.ts';

// 手的权限档。两种渲染：给 app-server thread/start 的 config 对象（点号键，RESULTS A9），
// 和给 `codex sandbox` 子命令的 -c 参数（daemon 自己跑装依赖时用）。
export interface HandPermissions {
  base: ':workspace' | ':read-only';
  writeRoots: string[];       // 工作目录之外额外放开写的绝对路径
  denyPaths: string[];        // 禁读的绝对路径
  network: boolean;           // true 即全网（不开 network_proxy，D55）
  envExclude: string[];       // 从手的 shell 里剔除的环境变量通配
}

export const PROFILE = 'hand';

export function permissionConfig(p: HandPermissions, profile: string = PROFILE): Record<string, JsonValue> {
  const fs: Record<string, JsonValue> = {};
  for (const r of p.writeRoots) fs[r] = 'write';
  for (const d of p.denyPaths) fs[d] = 'none';
  const cfg: Record<string, JsonValue> = {
    [`permissions.${profile}.extends`]: p.base,
    [`permissions.${profile}.network.enabled`]: p.network,
  };
  if (Object.keys(fs).length) cfg[`permissions.${profile}.filesystem`] = fs;
  if (p.envExclude.length) cfg['shell_environment_policy.exclude'] = p.envExclude;
  return cfg;
}

const tomlArray = (items: string[]) => `[${items.map((s) => JSON.stringify(s)).join(',')}]`;
const tomlMap = (entries: Array<[string, string]>) => `{${entries.map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(',')}}`;

export function permissionFlags(p: HandPermissions): string[] {
  const flags = ['-c', `default_permissions="${PROFILE}"`, '-c', `permissions.${PROFILE}.extends=${JSON.stringify(p.base)}`];
  const fs: Array<[string, string]> = [];
  for (const r of p.writeRoots) fs.push([r, 'write']);
  for (const d of p.denyPaths) fs.push([d, 'none']);
  if (fs.length) flags.push('-c', `permissions.${PROFILE}.filesystem=${tomlMap(fs)}`);
  flags.push('-c', `permissions.${PROFILE}.network.enabled=${p.network ? 'true' : 'false'}`);
  if (p.envExclude.length) flags.push('-c', `shell_environment_policy.exclude=${tomlArray(p.envExclude)}`);
  return flags;
}

// `codex sandbox` 不读 shell_environment_policy，daemon 自己 spawn 时先把敏感变量剔掉
export function scrubEnv(env: NodeJS.ProcessEnv, patterns: readonly string[]): NodeJS.ProcessEnv {
  const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const res = patterns.map((p) => new RegExp(`^${p.split('*').map(esc).join('.*')}$`));
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!res.some((r) => r.test(k))) out[k] = v;
  return out;
}

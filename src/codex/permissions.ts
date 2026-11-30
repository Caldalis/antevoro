import type { JsonValue, SandboxMode } from './types.ts';
import { TLDS } from './tlds.ts';

// 手的权限档。两种渲染：给 app-server thread/start 的 config 对象（点号键，RESULTS A9），
// 和给 `codex sandbox` 子命令的 -c 参数（daemon 自己跑装依赖时用）。
export interface HandPermissions {
  base: ':workspace' | ':read-only';
  writeRoots: string[];       // 工作目录之外额外放开写的绝对路径
  denyPaths: string[];        // 禁读的绝对路径
  readAllow?: string[];       // 禁读目录里面单独放开的路径（只读）：父目录仍禁读，只有它能读
  network: boolean;           // true 即任何公网域名的 HTTP(S) 都通（经沙箱代理，见下）；false 一点网都没有
  envExclude: string[];       // 从手的 shell 里剔除的环境变量通配
  full?: boolean;             // 不设限：线程用 danger-full-access，不套命名权限档（经 threadAccess）
}

// 手的网络怎么通（2026-10-31，D62）：开着网的沙箱能连本机任何 unix socket，连上 Docker 守护进程就能挂载任意宿主目录，等于绕开沙箱
// （阶段 II 第二天的第一只旁路手就顺手 docker build 了一次）。所以网络经 codex 的 network_proxy 走：seatbelt 里只剩到代理的那条口子，
// Docker、unix socket、私网 IP 字面量、原始 TCP 都不通；代理按域名放行，它不认全局通配，就把 IANA 全部顶级域都列上，公网域名照旧全通（D55 的本意）；
// 本机端口照样能监听、能连自己起的服务。真要让手用 Docker 的用户在 config 里 allow_unix_sockets 自己开。
export interface HandNetworkPolicy { proxy: boolean; unixSockets: string[] }
let networkPolicy: HandNetworkPolicy = { proxy: true, unixSockets: [] };
export function setHandNetworkPolicy(p: Partial<HandNetworkPolicy>): void { networkPolicy = { ...networkPolicy, ...p, unixSockets: [...(p.unixSockets ?? networkPolicy.unixSockets)] }; }
export function handNetworkPolicy(): HandNetworkPolicy { return { ...networkPolicy, unixSockets: [...networkPolicy.unixSockets] }; }
const domainTable = (): Record<string, string> => Object.fromEntries(TLDS.flatMap((t) => [[`**.${t}`, 'allow'], [`*.${t}`, 'allow']]));
const socketTable = (): Record<string, string> => Object.fromEntries(networkPolicy.unixSockets.map((s) => [s.replace(/^~(?=$|\/)/, process.env.HOME ?? ''), 'allow']));

export const PROFILE = 'hand';

export function permissionConfig(p: HandPermissions, profile: string = PROFILE): Record<string, JsonValue> {
  const fs: Record<string, JsonValue> = {};
  for (const r of p.writeRoots) fs[r] = 'write';
  for (const d of p.denyPaths) fs[d] = 'none';
  for (const r of p.readAllow ?? []) fs[r] = 'read';
  const cfg: Record<string, JsonValue> = {
    [`permissions.${profile}.extends`]: p.base,
    [`permissions.${profile}.network.enabled`]: p.network,
  };
  if (Object.keys(fs).length) cfg[`permissions.${profile}.filesystem`] = fs;
  if (p.network && networkPolicy.proxy) {
    cfg['features.network_proxy'] = true;
    cfg[`permissions.${profile}.network.allow_local_binding`] = true;
    cfg[`permissions.${profile}.network.domains`] = domainTable();
    if (networkPolicy.unixSockets.length) cfg[`permissions.${profile}.network.unix_sockets`] = socketTable();
  }
  if (p.envExclude.length) cfg['shell_environment_policy.exclude'] = p.envExclude;
  return cfg;
}

// 手的线程怎么起：默认档是命名权限档；不设限（full）用 danger-full-access，协议不允许它和 permissions 同给，所以只剩环境变量剔除
export function threadAccess(p: HandPermissions, profile: string = PROFILE): { permissions?: string; sandbox?: SandboxMode; config: Record<string, JsonValue> } {
  if (!p.full) return { permissions: profile, config: permissionConfig(p, profile) };
  return { sandbox: 'danger-full-access', config: p.envExclude.length ? { 'shell_environment_policy.exclude': p.envExclude } : {} };
}

const tomlArray = (items: string[]) => `[${items.map((s) => JSON.stringify(s)).join(',')}]`;
const tomlMap = (entries: Array<[string, string]>) => `{${entries.map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(',')}}`;

export function permissionFlags(p: HandPermissions): string[] {
  const flags = ['-c', `default_permissions="${PROFILE}"`, '-c', `permissions.${PROFILE}.extends=${JSON.stringify(p.base)}`];
  const fs: Array<[string, string]> = [];
  for (const r of p.writeRoots) fs.push([r, 'write']);
  for (const d of p.denyPaths) fs.push([d, 'none']);
  for (const r of p.readAllow ?? []) fs.push([r, 'read']);
  if (fs.length) flags.push('-c', `permissions.${PROFILE}.filesystem=${tomlMap(fs)}`);
  flags.push('-c', `permissions.${PROFILE}.network.enabled=${p.network ? 'true' : 'false'}`);
  if (p.network && networkPolicy.proxy) {
    flags.push('-c', 'features.network_proxy=true', '-c', `permissions.${PROFILE}.network.allow_local_binding=true`, '-c', `permissions.${PROFILE}.network.domains=${tomlMap(Object.entries(domainTable()))}`);
    if (networkPolicy.unixSockets.length) flags.push('-c', `permissions.${PROFILE}.network.unix_sockets=${tomlMap(Object.entries(socketTable()))}`);
  }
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

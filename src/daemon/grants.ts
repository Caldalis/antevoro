import { homedir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import type { HandPermissions } from '../codex/permissions.ts';
import type { HandGrant } from '../shared/types.ts';
import type { Lang } from '../shared/lang.ts';

// 一次放行：手被权限挡住时，用户点头放开的那几项。只对这只手的这一次任务生效，手处置掉就没了；碰到凭据目录的另算（R3，要单独 confirm）

export const MAX_GRANTS = 8;

const inside = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
const expand = (p: string): string => (p === '~' || p.startsWith('~/') ? homedir() + p.slice(1) : p);

export type ParsedGrants = { ok: true; grants: HandGrant[]; credential: boolean } | { ok: false; why: string };

// 校验心智给的放行项。secrets 是凭据禁读名单：碰到它的算凭据类；放行只能对整个凭据目录，不能只放里面一个文件（沙箱按目录禁读）
export function parseGrants(raw: unknown, secrets: string[]): ParsedGrants {
  if (!Array.isArray(raw) || !raw.length) return { ok: false, why: 'grants 至少给一项' };
  if (raw.length > MAX_GRANTS) return { ok: false, why: `一次最多放行 ${MAX_GRANTS} 项` };
  const grants: HandGrant[] = [];
  let credential = false;
  for (const x of raw as Array<{ mode?: unknown; path?: unknown } | null>) {
    const mode = x?.mode;
    if (mode === 'network') { if (!grants.some((g) => g.mode === 'network')) grants.push({ mode: 'network' }); continue; }
    if (mode !== 'write' && mode !== 'unlock') return { ok: false, why: `mode 只能是 write、unlock 或 network，收到 ${String(mode)}` };
    const rawPath = x?.path;
    const given = typeof rawPath === 'string' ? expand(rawPath.trim()) : '';
    if (!given || !isAbsolute(given) || given.split('/').includes('..')) return { ok: false, why: `${mode} 要给绝对路径（不含 ..），收到 ${String(rawPath)}` };
    const path = resolve(given);
    if (path === '/' || path === homedir()) return { ok: false, why: `${path} 太宽：给到具体的目录` };
    const tight = secrets.find((s) => s !== path && inside(path, s));
    if (tight && mode === 'write') return { ok: false, why: `${path} 在凭据目录 ${tight} 里面：写不能放进凭据目录里；只需要读的话用 unlock` };
    const touches = secrets.some((s) => inside(s, path) || inside(path, s));
    if (mode === 'unlock' && !touches) return { ok: false, why: `${path} 本来就能读，不用放行` };
    if (touches) credential = true;
    if (!grants.some((g) => g.mode === mode && 'path' in g && g.path === path)) grants.push({ mode, path });
  }
  return { ok: true, grants, credential };
}

// 在手的默认权限档上叠加放行项：可写的路径加进 writeRoots；放开禁读的用 unlock——给的是禁读本身或它的上级就摘掉那条禁读，给的是禁读里面的具体路径就保留父目录禁读、只给它单独加一条 read；开网
export function applyGrants(base: HandPermissions, grants: HandGrant[] | null | undefined): HandPermissions {
  if (!grants?.length) return base;
  const writeRoots = [...base.writeRoots];
  const readAllow = [...(base.readAllow ?? [])];
  let denyPaths = [...base.denyPaths];
  let network = base.network;
  for (const g of grants) {
    if (g.mode === 'network') { network = true; continue; }
    if (g.mode === 'write') { if (!writeRoots.includes(g.path)) writeRoots.push(g.path); continue; }
    denyPaths = denyPaths.filter((d) => !inside(d, g.path));
    if (denyPaths.some((d) => inside(g.path, d)) && !readAllow.includes(g.path)) readAllow.push(g.path);
  }
  return { ...base, writeRoots, denyPaths, readAllow: readAllow.length ? readAllow : undefined, network };
}

export const describeGrants = (gs: HandGrant[], lang: Lang = 'en'): string =>
  lang === 'zh'
    ? gs.map((g) => (g.mode === 'network' ? '开网（经沙箱代理，公网域名）' : g.mode === 'write' ? `可写 ${g.path}` : `可读 ${g.path}`)).join('；')
    : gs.map((g) => (g.mode === 'network' ? 'network (via sandbox proxy, public domains)' : g.mode === 'write' ? `write ${g.path}` : `read ${g.path}`)).join('; ');

import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { sep } from 'node:path';
import type { Workspace } from './workspace.ts';
import { secretPaths } from './worktree.ts';
import { readConfig, writeConfig } from '../desktop/bridge/configfile.ts';

// 把一个目录加进工作区：提议时和用户点头落地时各核对一遍，落地时写进 config.toml 的 [workspaces] roots

const inside = (p: string, base: string): boolean => p === base || p.startsWith(base + sep);
const real = (p: string): string | null => { try { return realpathSync(p); } catch { return null; } };

export function checkWorkspaceDir(ws: Workspace, given: string): { ok: true; dir: string } | { ok: false; why: string } {
  const raw = String(given ?? '').trim().replace(/^~(?=$|\/)/, homedir());
  if (!raw.startsWith('/')) return { ok: false, why: '要给绝对路径，或 ~/ 开头' };
  const dir = real(raw);
  if (!dir) return { ok: false, why: `${given} 不存在` };
  if (!statSync(dir).isDirectory()) return { ok: false, why: `${given} 不是目录` };
  if (dir === '/' || dir === (real(homedir()) ?? homedir())) return { ok: false, why: `${given} 太宽：整个家目录或根目录放进工作区，读文档和派手就能碰到所有东西。给具体放文档的那个目录` };
  if (ws.contains(dir) || ws.roots.some((r) => inside(dir, real(r) ?? r))) return { ok: false, why: `${given} 已经在工作区里了` };
  const secret = secretPaths([]).map((s) => real(s) ?? s).find((s) => inside(dir, s) || inside(s, dir));
  if (secret) return { ok: false, why: `${given} 和凭据目录 ${secret} 重叠，不能放进工作区` };
  return { ok: true, dir };
}

export function addWorkspaceDir(ws: Workspace, home: string, given: string): { ok: true; dir: string; detail: string } | { ok: false; detail: string } {
  const c = checkWorkspaceDir(ws, given);
  if (!c.ok) return { ok: false, detail: c.why };
  try {
    const cur = readConfig(home);
    if (cur.error) return { ok: false, detail: `config.toml 读不了：${cur.error}` };
    // 文件里没写 roots 时工作区是启动时退回的那组：写的时候带上它，不然加一个目录反而把原来的顶掉
    const base = cur.workspaces.roots.length ? cur.workspaces.roots : ws.roots;
    writeConfig(home, [{ section: 'workspaces', key: 'roots', value: [...new Set([...base, c.dir])] }]);
  } catch (e) {
    return { ok: false, detail: `没写进 config.toml：${e instanceof Error ? e.message : String(e)}` };
  }
  return { ok: true, dir: c.dir, detail: `已加进工作区：${c.dir}（写进 config.toml 的 [workspaces] roots，已生效；要去掉就在 设置 → 工作区 里删）` };
}

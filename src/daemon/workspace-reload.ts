import { loadConfig } from '../shared/config.ts';
import type { Workspace } from './workspace.ts';

// 配置里的工作区范围改了，不重启就生效。roots 没配或清空时退回启动时定下的那组（当前仓库或目录）；配置读不了就不动
export function reloadWorkspaceRoots(ws: Workspace, home: string, fallback: string[]): { changed: boolean; error?: string } {
  let roots: string[];
  try { roots = loadConfig(home).workspaces.roots; } catch (e) { return { changed: false, error: e instanceof Error ? e.message : String(e) }; }
  return { changed: ws.setRoots(roots.length ? roots : fallback) };
}

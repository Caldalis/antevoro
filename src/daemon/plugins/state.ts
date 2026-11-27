import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { localTime } from '../../shared/time.ts';
import type { PluginAction, PluginQuery } from './protocol.ts';

// 插件的状态文件：宿主写，CLI、桌面端、自省读。单独成模块，读的一方不用把拉进程那一套也引进来

export const pluginStateFile = (home: string): string => join(home, 'state', 'plugins.json');

export interface PluginStatus {
  name: string; label: string; about: string; enabled: boolean; alive: boolean;
  health: 'starting' | 'ok' | 'needs_auth' | 'error' | 'off' | 'invalid';
  detail: string; hint: string | null; line: string; lastSignalAt: string | null;
  sentThisHour: number; droppedThisHour: number; focused: boolean; queries: PluginQuery[]; actions: PluginAction[]; tell?: boolean;
}

export function readPlugins(home: string): PluginStatus[] | null {
  try {
    if (!existsSync(pluginStateFile(home))) return null;
    const r = JSON.parse(readFileSync(pluginStateFile(home), 'utf8')) as { plugins?: PluginStatus[] };
    return Array.isArray(r.plugins) ? r.plugins : null;
  } catch { return null; }
}

export const anyFocused = (list: PluginStatus[] | null): boolean => !!list?.some((p) => p.focused);

const WORD: Record<PluginStatus['health'], string> = { starting: '启动中', ok: '在跑', needs_auth: '缺授权', error: '出错', off: '没开', invalid: '配置不合规' };

export function describePlugin(p: PluginStatus, verbose: boolean): string[] {
  const head = `${p.label} ${WORD[p.health]}${p.line ? `：${p.line}` : ''}`;
  if (!verbose) return [head];
  const L = [head];
  if (p.health !== 'ok' && p.detail) L.push(`  ${p.detail}`);
  if (p.health !== 'ok' && p.hint) L.push(`  怎么办：${p.hint}`);
  L.push(`  ${p.about ? `${p.about}；` : ''}${p.lastSignalAt ? `上次来信 ${localTime(p.lastSignalAt)}` : '还没来过信'}；本小时 ${p.sentThisHour} 条${p.droppedThisHour ? `，限流丢了 ${p.droppedThisHour} 条` : ''}${p.queries.length ? `；可查：${p.queries.map((q) => q.op).join('、')}` : ''}${p.actions.length ? `；可做：${p.actions.map((a) => `${a.op}${a.effect === 'send' && !a.reversible ? '（发出去收不回）' : ''}`).join('、')}` : ''}`);
  return L;
}

export function describePlugins(list: PluginStatus[] | null, verbose: boolean): string[] {
  if (!list) return ['插件：还没有状态（daemon 没起来过？）'];
  if (!list.length) return ['插件：没有（~/.antevoro/plugins/<名字>/ 里放 plugin.json 和可执行文件即可）'];
  return list.flatMap((p) => describePlugin(p, verbose));
}

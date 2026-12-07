import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { localTime } from '../../shared/time.ts';
import type { Lang } from '../../shared/lang.ts';
import type { PluginAction, PluginQuery } from './protocol.ts';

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

const WORD_ZH: Record<PluginStatus['health'], string> = { starting: '启动中', ok: '在跑', needs_auth: '缺授权', error: '出错', off: '没开', invalid: '配置不合规' };
const WORD_EN: Record<PluginStatus['health'], string> = { starting: 'starting', ok: 'running', needs_auth: 'needs auth', error: 'error', off: 'off', invalid: 'invalid config' };
const PLUGIN_LABEL_EN: Record<string, string> = { lark: 'Lark', gmail: 'Gmail' };

export const pluginDisplayLabel = (p: Pick<PluginStatus, 'name' | 'label'>, lang: Lang = 'en'): string =>
  lang === 'zh' ? p.label : (PLUGIN_LABEL_EN[p.name] ?? p.label);

export function describePlugin(p: PluginStatus, verbose: boolean, lang: Lang = 'en'): string[] {
  if (lang === 'zh') {
    const head = `${p.label} ${WORD_ZH[p.health]}${p.line ? `：${p.line}` : ''}`;
    if (!verbose) return [head];
    const L = [head];
    if (p.health !== 'ok' && p.detail) L.push(`  ${p.detail}`);
    if (p.health !== 'ok' && p.hint) L.push(`  怎么办：${p.hint}`);
    L.push(`  ${p.about ? `${p.about}；` : ''}${p.lastSignalAt ? `上次来信 ${localTime(p.lastSignalAt)}` : '还没来过信'}；本小时 ${p.sentThisHour} 条${p.droppedThisHour ? `，限流丢了 ${p.droppedThisHour} 条` : ''}${p.queries.length ? `；可查：${p.queries.map((q) => q.op).join('、')}` : ''}${p.actions.length ? `；可做：${p.actions.map((a) => `${a.op}${a.effect === 'send' && !a.reversible ? '（发出去收不回）' : ''}`).join('、')}` : ''}`);
    return L;
  }
  const label = pluginDisplayLabel(p, 'en');
  const head = `${label}: ${WORD_EN[p.health]}${p.line ? ` — ${p.line}` : ''}`;
  if (!verbose) return [head];
  const L = [head];
  if (p.health !== 'ok' && p.detail) L.push(`  ${p.detail}`);
  if (p.health !== 'ok' && p.hint) L.push(`  Fix: ${p.hint}`);
  const parts: string[] = [];
  parts.push(p.lastSignalAt ? `Last signal ${localTime(p.lastSignalAt)}` : 'No signals yet');
  parts.push(`${p.sentThisHour} this hour${p.droppedThisHour ? ` (${p.droppedThisHour} rate-limited)` : ''}`);
  if (p.queries.length) parts.push(`Queries: ${p.queries.map((q) => q.op).join(', ')}`);
  if (p.actions.length) parts.push(`Actions: ${p.actions.map((a) => `${a.op}${a.effect === 'send' && !a.reversible ? ' (irreversible)' : ''}`).join(', ')}`);
  L.push(`  ${parts.join(' · ')}`);
  return L;
}

export function describePlugins(list: PluginStatus[] | null, verbose: boolean, lang: Lang = 'en'): string[] {
  if (lang === 'zh') {
    if (!list) return ['插件：还没有状态（daemon 没起来过？）'];
    if (!list.length) return ['插件：没有（~/.antevoro/plugins/<名字>/ 里放 plugin.json 和可执行文件即可）'];
    return list.flatMap((p) => describePlugin(p, verbose, 'zh'));
  }
  if (!list) return ['Plugins: no status yet (service has not started)'];
  if (!list.length) return ['Plugins: none (place plugin.json and executable under ~/.antevoro/plugins/<name>/)'];
  return list.flatMap((p) => describePlugin(p, verbose, 'en'));
}

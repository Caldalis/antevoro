import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseToml, stripComment, type TomlValue } from '../../shared/toml.ts';
import { loadConfig } from '../../shared/config.ts';
import type { Lang } from '../../shared/lang.ts';
import { writeAtomic } from '../../daemon/sources/spool.ts';
import type { ConfigChange, ConfigData, ConfigValue, ModelRoleView } from '../api.ts';

// config.toml 的读与就地改：只换被改的那个值，注释、顺序、界面不认识的键都原样留着。
// 界面能改的键在 FIELDS 里列死，值按类型核对；写之前重新解析一遍确认改对了，写之前留一份 .bak。

type Kind = 'string' | 'bool' | 'int' | 'strings' | { oneOf: readonly string[] };
interface Field { kind: Kind; optional?: boolean; min?: number; max?: number }

const ROLE: Record<string, Field> = { model: { kind: 'string' }, provider: { kind: 'string' }, effort: { kind: { oneOf: ['low', 'medium', 'high', 'xhigh'] }, optional: true } };
export const FIELDS: Record<string, Record<string, Field>> = {
  'models.chief': ROLE,
  'models.hand': ROLE,
  'models.adversary': ROLE,
  workspaces: { roots: { kind: 'strings' } },
  chief: { rotate: { kind: { oneOf: ['daily', 'never'] } } },
  perception: { enabled: { kind: 'bool' }, browser: { kind: 'bool' }, titles: { kind: 'bool' }, excluded_apps: { kind: 'strings' }, excluded_hosts: { kind: 'strings' }, retention_days: { kind: 'int', min: 1, max: 3650 }, look_browser: { kind: 'bool' }, look_terminal: { kind: 'bool' }, look_editor: { kind: 'bool' }, look_chat: { kind: 'bool' }, look_other: { kind: 'bool' }, look_screen: { kind: 'bool' } },
  nudge: { tier3: { kind: { oneOf: ['notification', 'lark'] } }, lark_chat_id: { kind: 'string', optional: true }, lark_user_id: { kind: 'string', optional: true } },  hands: { network_proxy: { kind: 'bool' }, allow_unix_sockets: { kind: 'strings' } },
  landing: { allowed_hosts: { kind: 'strings' }, denied_hosts: { kind: 'strings' }, allowed_apps: { kind: 'strings' }, denied_apps: { kind: 'strings' }, takeover_after_min: { kind: 'int', min: 0, max: 120 } },
  web: { enabled: { kind: 'bool' }, blocked_domains: { kind: 'strings' }, max_calls_per_day: { kind: 'int', min: 1, max: 5000 } },
  // 感知插件：邮件这类要凭据的，设置页里填 token 文件；exclude、每小时上限对所有插件通用
  'plugins.gmail': { enabled: { kind: 'bool' }, token_file: { kind: 'string', optional: true }, poll_every_min: { kind: 'int', min: 1, max: 60 }, exclude: { kind: 'strings' }, max_per_hour: { kind: 'int', min: 1, max: 600 } },
  'plugins.lark': {
    enabled: { kind: 'bool' }, exclude: { kind: 'strings' }, max_per_hour: { kind: 'int', min: 1, max: 600 },
    calendar: { kind: 'bool' }, meetings: { kind: 'bool' }, mentions: { kind: 'bool' }, allow_tell: { kind: 'bool' },
    calendar_lookahead_hours: { kind: 'int', min: 1, max: 720 }, calendar_every_min: { kind: 'int', min: 1, max: 240 },
    meetings_every_sec: { kind: 'int', min: 30, max: 3600 }, mentions_every_min: { kind: 'int', min: 1, max: 60 },
  },
};

export function validateChange(c: ConfigChange, lang: Lang = 'en'): string | null {
  const zh = lang === 'zh';
  const f = FIELDS[c.section]?.[c.key];
  if (!f) return zh ? `[${c.section}] ${c.key} 不是界面能改的配置项` : `[${c.section}] ${c.key} is not editable from Settings`;
  const v = c.value;
  if (v === null) return f.optional ? null : (zh ? `[${c.section}] ${c.key} 不能留空` : `[${c.section}] ${c.key} cannot be empty`);
  if (f.kind === 'string') return typeof v === 'string' && v.trim() && !/[\n\r]/.test(v) ? null : (zh ? `${c.key} 要是一行非空文字` : `${c.key} must be a non-empty single-line string`);
  if (f.kind === 'bool') return typeof v === 'boolean' ? null : (zh ? `${c.key} 要是开或关` : `${c.key} must be true or false`);
  if (f.kind === 'int') return typeof v === 'number' && Number.isInteger(v) && v >= (f.min ?? -Infinity) && v <= (f.max ?? Infinity) ? null : (zh ? `${c.key} 要是 ${f.min ?? ''} 到 ${f.max ?? ''} 之间的整数` : `${c.key} must be an integer between ${f.min ?? ''} and ${f.max ?? ''}`);
  if (f.kind === 'strings') return Array.isArray(v) && v.every((s) => typeof s === 'string' && s.trim() && !/[\n\r]/.test(s)) ? null : (zh ? `${c.key} 要是一组非空文字` : `${c.key} must be a list of non-empty strings`);
  return typeof v === 'string' && f.kind.oneOf.includes(v) ? null : (zh ? `${c.key} 只能是 ${f.kind.oneOf.join('、')}` : `${c.key} must be one of: ${f.kind.oneOf.join(', ')}`);
}

export function formatValue(v: ConfigValue): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) >= 10_000 ? String(v).replace(/\B(?=(\d{3})+(?!\d))/g, '_') : String(v);
  return `[${v.map((s) => JSON.stringify(s)).join(', ')}]`;
}

const headerOf = (line: string): string | null => {
  const m = /^\[([^\]]+)\]$/.exec(stripComment(line).trim());
  return m ? m[1]!.split('.').map((s) => s.trim().replace(/^"|"$/g, '')).join('.') : null;
};

// 一节的范围：表头那一行到下一个表头之前
function sectionSpan(lines: string[], section: string): [number, number] | null {
  const start = lines.findIndex((l) => headerOf(l) === section);
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && headerOf(lines[end]!) === null) end++;
  return [start, end];
}

// 一节里每个 key = value 占哪几行（多行数组占多行）
function keyLines(lines: string[], [start, end]: [number, number]): Array<{ key: string; from: number; to: number }> {
  const out: Array<{ key: string; from: number; to: number }> = [];
  for (let i = start + 1; i < end; i++) {
    const line = stripComment(lines[i]!).trim();
    const eq = line.indexOf('=');
    if (!line || eq < 0) continue;
    const from = i;
    let raw = line.slice(eq + 1).trim();
    if (raw.startsWith('[')) while (!raw.endsWith(']') && i + 1 < end) raw += ' ' + stripComment(lines[++i]!).trim();
    out.push({ key: line.slice(0, eq).trim().replace(/^"|"$/g, ''), from, to: i });
  }
  return out;
}

export function applyChanges(text: string, changes: ConfigChange[]): string {
  let lines = text.split('\n');
  for (const c of changes) {
    const span = sectionSpan(lines, c.section);
    if (!span) {
      if (c.value === null) continue;
      while (lines.length && lines.at(-1)!.trim() === '') lines.pop();
      lines.push('', `[${c.section}]`, `${c.key} = ${formatValue(c.value)}`, '');
      continue;
    }
    const keys = keyLines(lines, span);
    const hit = keys.find((k) => k.key === c.key);
    if (hit) {
      if (c.value === null) { lines = [...lines.slice(0, hit.from), ...lines.slice(hit.to + 1)]; continue; }
      // 行尾注释只在原来是单行时留着
      const tail = hit.from === hit.to ? lines[hit.from]!.slice(stripComment(lines[hit.from]!).length) : '';
      lines = [...lines.slice(0, hit.from), `${c.key} = ${formatValue(c.value)}${tail ? `  ${tail.trim()}` : ''}`, ...lines.slice(hit.to + 1)];
      continue;
    }
    if (c.value === null) continue;
    // 新键放在这一节最后一个键后面：节尾的注释多半是下一节的说明，不插到它们后面
    const at = (keys.at(-1)?.to ?? span[0]) + 1;
    lines = [...lines.slice(0, at), `${c.key} = ${formatValue(c.value)}`, ...lines.slice(at)];
  }
  return lines.join('\n');
}

const lookup = (root: Record<string, TomlValue>, section: string, key: string): TomlValue | undefined => {
  let t: TomlValue | undefined = root;
  for (const part of [...section.split('.'), key]) t = t && typeof t === 'object' && !Array.isArray(t) ? t[part] : undefined;
  return t;
};

// 改完重新解析：每一处都确实变成了想要的值才算数
export function editConfig(text: string, changes: ConfigChange[], lang: Lang = 'en'): string {
  for (const c of changes) { const bad = validateChange(c, lang); if (bad) throw new Error(bad); }
  const next = applyChanges(text, changes);
  const parsed = parseToml(next);
  for (const c of changes) {
    const got = lookup(parsed, c.section, c.key);
    if (c.value === null ? got !== undefined : JSON.stringify(got) !== JSON.stringify(c.value)) {
      throw new Error(lang === 'zh' ? `[${c.section}] ${c.key} 没有改成功，配置文件没有动` : `Failed to update [${c.section}] ${c.key}; config file left untouched`);
    }
  }
  return next;
}

export const configPath = (home: string): string => join(home, 'config.toml');

export function readConfig(home: string): ConfigData {
  const path = configPath(home);
  const exists = existsSync(path);
  let error: string | null = null;
  let cfg;
  try { cfg = loadConfig(home); } catch (e) { error = (e as Error).message; cfg = loadConfig(join(home, '.no-such-dir')); }
  const raw = exists && !error ? parseToml(readFileSync(path, 'utf8')) : {};
  const role = (r: { model: string; provider: string; effort?: string }): ModelRoleView => ({ model: r.model, provider: r.provider, effort: (r.effort as ModelRoleView['effort']) ?? null });
  const own = (section: string, key: string): string[] => { const v = lookup(raw, section, key); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; };
  return {
    path, exists, error,
    models: { chief: role(cfg.models.chief), hand: role(cfg.models.hand), adversary: role(cfg.models.adversary) },
    workspaces: { roots: own('workspaces', 'roots') },
    chief: { rotate: cfg.chief.rotate },
    // excluded_apps 给的是文件里写的那份；默认名单（密码管理器这类）不管写没写都生效
    perception: { enabled: cfg.perception.enabled, browser: cfg.perception.browser, titles: cfg.perception.titles, excluded_apps: exists ? own('perception', 'excluded_apps') : cfg.perception.excludedApps, excluded_hosts: cfg.perception.excludedHosts, retention_days: cfg.perception.retentionDays, look_browser: cfg.perception.look.browser, look_terminal: cfg.perception.look.terminal, look_editor: cfg.perception.look.editor, look_chat: cfg.perception.look.chat, look_other: cfg.perception.look.other, look_screen: cfg.perception.look.screen },
    nudge: { tier3: cfg.nudge.tier3, lark_chat_id: cfg.nudge.larkChatId ?? '', lark_user_id: cfg.nudge.larkUserId ?? '' },
    hands: { network_proxy: cfg.hands.networkProxy, allow_unix_sockets: own('hands', 'allow_unix_sockets') },
    landing: { allowed_hosts: cfg.landing.allowedHosts, denied_hosts: cfg.landing.deniedHosts, allowed_apps: cfg.landing.allowedApps, denied_apps: cfg.landing.deniedApps, takeover_after_min: cfg.landing.takeoverAfterMin },
    web: { enabled: cfg.web.enabled, blocked_domains: cfg.web.blockedDomains, max_calls_per_day: cfg.web.maxCallsPerDay },
    plugins: {
      gmail: {
        enabled: cfg.plugins.gmail?.enabled === true,
        token_file: typeof cfg.plugins.gmail?.options.token_file === 'string' ? cfg.plugins.gmail.options.token_file : '',
        poll_every_min: typeof cfg.plugins.gmail?.options.poll_every_min === 'number' ? cfg.plugins.gmail.options.poll_every_min : 5,
        exclude: cfg.plugins.gmail?.exclude ?? [],
        max_per_hour: cfg.plugins.gmail?.maxPerHour ?? 30,
      },
      lark: (() => {
        const l = cfg.plugins.lark;
        const o = l?.options ?? {};
        const b = (k: string): boolean => (typeof o[k] === 'boolean' ? o[k] as boolean : true);
        const n = (k: string, d: number, min: number, max: number): number => (typeof o[k] === 'number' ? Math.min(max, Math.max(min, Math.round(o[k] as number))) : d);
        return {
          enabled: l?.enabled ?? true,
          calendar: b('calendar'), meetings: b('meetings'), mentions: b('mentions'), allow_tell: o.allow_tell === true,
          calendar_lookahead_hours: n('calendar_lookahead_hours', 36, 1, 720),
          calendar_every_min: n('calendar_every_min', 15, 1, 240), meetings_every_sec: n('meetings_every_sec', 120, 30, 3600), mentions_every_min: n('mentions_every_min', 5, 1, 60),
          exclude: l?.exclude ?? [], max_per_hour: l?.maxPerHour ?? 30,
        };
      })(),
    },
  };
}

export function writeConfig(home: string, changes: ConfigChange[], lang: Lang = 'en'): void {
  const path = configPath(home);
  if (!existsSync(path)) throw new Error(lang === 'zh' ? `${path} 不存在：先启动一次 antevoro` : `${path} does not exist: start Antevoro once first`);
  const next = editConfig(readFileSync(path, 'utf8'), changes, lang);
  copyFileSync(path, `${path}.bak`);
  writeAtomic(path, next);
}

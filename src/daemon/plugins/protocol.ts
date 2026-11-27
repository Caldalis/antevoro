import type { Salience } from '../../shared/types.ts';

// 插件协议 v1：插件是 ~/.antevoro/plugins/<名字>/ 里的一个可执行文件。
// 它 stdout 一行一个 JSON 往外说，stdin 一行一个 JSON 听 daemon 说；不碰库，也不能自己叫醒心智。
// 说的每一句都先在这里校验、降级，才轮得到进总线。

export const PROTOCOL_VERSION = 1;
export const SALIENCE_CAP = 2;   // 插件信号最高显著度：3 留给用户说话
const RESERVED = /^(user|system|hand|guard|inbox|decide|memory|shell|fs|git|builtin|tick)([.]|$)/;
const TYPE = /^[a-z][a-z0-9_]*([.][a-z0-9_]+)+$/i;
const NAME = /^[a-z][a-z0-9-]{0,23}$/;
const OP = /^[a-z][a-z0-9_.]*$/;

// 插件 -> daemon
export type PluginMsg =
  | { t: 'hello'; protocol: number; version: string | null }
  | { t: 'signal'; type: string; key: string | null; summary: string; salience: Salience; capped: boolean }
  | { t: 'state'; line: string; digest: string[] }   // line：状态页一行；digest：进摘要的几行
  | { t: 'attention'; focused: boolean; why: string }   // 插件认为用户此刻在专注（比如开会）
  | { t: 'health'; status: 'ok' | 'needs_auth' | 'error'; detail: string; hint: string | null }
  | { t: 'tell'; id: string; text: string; from: string | null }   // 用户本人对它说的话；宿主只在清单声明 tell 且设置里开了 allow_tell 时才收
  | { t: 'result'; id: string; ok: boolean; data: unknown; error: string | null };

// daemon -> 插件
export type HostMsg =
  | { t: 'init'; protocol: number; config: Record<string, unknown>; exclude: string[] }
  | { t: 'tick'; now: string }   // 每拍一次，插件按自己的节奏决定要不要轮询；暗醒时 daemon 不发
  | { t: 'query'; id: string; op: string; params: Record<string, unknown> }
  | { t: 'reply'; id: string; text: string }   // 心智对那句话想完后的结果，交回给插件转述
  | { t: 'stop' };

export const encode = (m: HostMsg): string => JSON.stringify(m) + '\n';

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.slice(0, max) : null);
const strs = (v: unknown, n: number, max: number): string[] => (Array.isArray(v) ? v.map((x) => str(x, max)).filter((x): x is string => x !== null).slice(0, n) : []);

export type Parsed = { ok: true; msg: PluginMsg } | { ok: false; why: string };

export function parseLine(line: string): Parsed {
  let r: Record<string, unknown>;
  try { r = JSON.parse(line) as Record<string, unknown>; } catch { return { ok: false, why: '不是 JSON' }; }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { ok: false, why: '不是对象' };
  switch (r.t) {
    case 'hello': return { ok: true, msg: { t: 'hello', protocol: Number(r.protocol) || 0, version: str(r.version, 40) } };
    case 'signal': {
      const type = str(r.type, 80), summary = str(r.summary, 600);
      if (!type || !TYPE.test(type)) return { ok: false, why: `信号类型不合规：${String(r.type).slice(0, 40)}` };
      if (RESERVED.test(type)) return { ok: false, why: `信号类型 ${type} 用了保留前缀` };
      if (!summary) return { ok: false, why: '信号没有 summary' };
      const want = Number(r.salience);
      const salience = (Number.isInteger(want) && want >= 0 ? Math.min(want, SALIENCE_CAP) : 1) as Salience;
      return { ok: true, msg: { t: 'signal', type, key: str(r.key, 200), summary, salience, capped: want > SALIENCE_CAP } };
    }
    case 'state': return { ok: true, msg: { t: 'state', line: str(r.line, 300) ?? '', digest: strs(r.digest, 6, 400) } };
    case 'attention': return { ok: true, msg: { t: 'attention', focused: r.focused === true, why: str(r.why, 120) ?? '' } };
    case 'health': {
      const status = r.status === 'needs_auth' || r.status === 'error' ? r.status : 'ok';
      return { ok: true, msg: { t: 'health', status, detail: str(r.detail, 400) ?? '', hint: str(r.hint, 300) } };
    }
    case 'tell': {
      const id = str(r.id, 60), text = str(r.text, 2000);
      return id && text?.trim() ? { ok: true, msg: { t: 'tell', id, text, from: str(r.from, 80) } } : { ok: false, why: 'tell 要有 id 和 text' };
    }
    case 'result': {
      const id = str(r.id, 60);
      return id ? { ok: true, msg: { t: 'result', id, ok: r.ok === true, data: r.data ?? null, error: str(r.error, 300) } } : { ok: false, why: 'result 没有 id' };
    }
    default: return { ok: false, why: `不认识的消息 ${String(r.t).slice(0, 20)}` };
  }
}

// plugin.json。queries 是心智能经 plugin_query 向插件发的只读查询；actions 是插件能替心智执行的动作——
// 动作不能由插件自己发起，只能经 publish(decide) 带 plugin.action 配方、用户点头或按等级落地。
// effect 决定 R 等级：draft 或别的 R1，send 可撤 R2、不可撤 R3；reversible 只是插件声明的下限，daemon 不信任心智改写。
export interface PluginQuery { op: string; about: string }
export interface PluginAction { op: string; about: string; effect: 'draft' | 'send' | 'other'; reversible: boolean }
export interface Manifest { name: string; label: string; about: string; command: string[]; queries: PluginQuery[]; actions: PluginAction[]; enabledDefault: boolean; tell: boolean }

export function parseManifest(raw: unknown): { ok: true; manifest: Manifest } | { ok: false; why: string } {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  if (!r) return { ok: false, why: 'plugin.json 不是对象' };
  const name = str(r.name, 24);
  if (!name || !NAME.test(name)) return { ok: false, why: '名字要小写字母开头，只含小写字母、数字、连字符，最长 24' };
  if (Number(r.protocol) !== PROTOCOL_VERSION) return { ok: false, why: `协议版本 ${String(r.protocol)}，daemon 只认 ${PROTOCOL_VERSION}` };
  const command = strs(r.command, 12, 300);
  if (!command.length) return { ok: false, why: '没有 command' };
  const queries = (Array.isArray(r.queries) ? r.queries : []).slice(0, 20).flatMap((q: unknown) => {
    const x = q && typeof q === 'object' ? q as Record<string, unknown> : {};
    const op = str(x.op, 40), about = str(x.about, 300);
    return op && OP.test(op) && about ? [{ op, about }] : [];
  });
  const actions = (Array.isArray(r.actions) ? r.actions : []).slice(0, 20).flatMap((q: unknown) => {
    const x = q && typeof q === 'object' ? q as Record<string, unknown> : {};
    const op = str(x.op, 40), about = str(x.about, 300);
    if (!op || !OP.test(op) || !about) return [];
    const effect: PluginAction['effect'] = x.effect === 'send' ? 'send' : x.effect === 'draft' ? 'draft' : 'other';
    return [{ op, about, effect, reversible: x.reversible === true }];
  });
  return { ok: true, manifest: { name, label: str(r.label, 20) ?? name, about: str(r.about, 200) ?? '', command, queries, actions, enabledDefault: r.enabled_by_default !== false, tell: r.tell === true } };
}

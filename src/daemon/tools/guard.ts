import type { ToolDef } from './types.ts';
import { obj, str } from './types.ts';
import { DEFAULT_GUARD } from '../../shared/types.ts';

// 守卫一件：申请改（architecture-v3 §4.4、§5.3）。改不改由用户决定。

export const requestGuardChange: ToolDef = {
  spec: {
    type: 'function', name: 'request_guard_change',
    description: `申请改一条硬约束，变成一条要用户决定的条目。可改的键：${Object.keys(DEFAULT_GUARD).filter((k) => !k.startsWith('authorityCeiling') && k !== 'trustMode' && k !== 'userTaskAccess').join('、')}。value 用 JSON 字符串。权威上限（authorityCeiling）是用户的阶段门，申请不了。`,
    inputSchema: obj({ key: str(''), value: str('JSON 字符串，如 "6" 或 "\\"04:00\\"" 或 "[{\\"from\\":\\"23:00\\",\\"to\\":\\"07:00\\"}]"'), why: str('') }, ['key', 'value', 'why']),
  },
  async handle(a, ctx) {
    if (!(a.key in DEFAULT_GUARD)) return { ok: false, rejected: `没有叫 ${a.key} 的守卫键` };
    if (a.key === 'trustMode') return { ok: false, rejected: '权限模式是用户自己设的（设置里的权限模式，或 antevoro guard mode），你申请不了；它放得再开，你能做的也只是它之内的事' };
    if (a.key === 'userTaskAccess') return { ok: false, rejected: '这是用户的口子：用户任务里能不能派不受沙箱限制的手，只有用户自己在设置的权限模式页，或用 antevoro guard task 才能改；你申请不了' };
    if (a.key === 'authorityCeiling' || a.key === 'authorityCeilingUntil') return { ok: false, rejected: '权威上限是用户设的阶段门，只能用户自己改（antevoro guard ceiling …）；你能做的是上限内的事' };
    let value: unknown;
    try { value = JSON.parse(a.value); } catch { return { ok: false, rejected: 'value 不是合法 JSON' }; }
    const current = (DEFAULT_GUARD as unknown as Record<string, unknown>)[a.key];
    if (typeof value !== typeof current || Array.isArray(value) !== Array.isArray(current)) return { ok: false, rejected: `value 类型应为 ${Array.isArray(current) ? 'array' : typeof current}` };
    if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
    const r = await ctx.inbox.publish({
      type: 'decide', title: `心智申请改守卫 ${a.key}：${JSON.stringify((ctx.guard as unknown as Record<string, unknown>)[a.key])} → ${a.value}`,
      detail: `为什么：${a.why}`, whyNow: a.why, nudge: 1, goalId: null, handId: null, source: 'chief', memoryIds: [],
      landing: JSON.stringify({ kind: 'guard.set', key: a.key, value }),
    });
    if (!r.ok) return r;
    return { ok: true, pending_user: true, item_id: r.itemId };
  },
};

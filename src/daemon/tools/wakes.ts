import type { ToolDef } from './types.ts';
import { obj, str, num } from './types.ts';
import { FRAMING_KINDS } from '../../shared/types.ts';

// 唤醒三件：约、取消、睡（architecture-v3 §5.3）。触发器的校验在 WakesPort 的实现里（daemon/triggers.ts）。

export const scheduleWake: ToolDef = {
  spec: {
    type: 'function', name: 'schedule_wake',
    description: '约下次醒。when 五选一：{"at": ISO 时间} 一次；{"every": "7d"|"6h"|"30m", "anchor"?: ISO} 周期；{"signal": {"type": "ci.failed", "source"?: "ci", "min_salience"?: 2}} 某种信号出现时（加 "quiet_for_min": 10 表示动静停下来 10 分钟才醒，加 "count": 3, "within_min": 15 表示 15 分钟里凑够 3 条才算；两种都能省掉每次保存都醒）；应用和页面的信号（app.front、browser.tab、app.launched、app.quit）也能订，默认不叫醒你，filter 可按 summary 收窄；{"state": {"query": "lark:calendar.ok", "expect": true}} state/<名>.json 里一条路径等于某值时（边沿触发，一直成立只醒一次）；{"script": {"code": "…", "every": "6h"}} 你自己写的谓词，在只读无网沙箱里跑，stdout 输出一行 JSON {"fire": boolean, "salience": 1, "note": "…"}，条件从不成立变成立才醒。脚本只能读不能动，不许起进程，失败三次自动禁用并在收件箱留一条状态。on_wake 让身体在你醒来前先取好现场（window：最前面的窗口里看得见的文字；activity：最近半小时的活动），省掉醒来先找自己。必须有 why。',
    inputSchema: obj({
      when: { type: 'object', description: 'at / every / signal / state / script 之一', additionalProperties: true },
      why: str('为什么要在那时候醒'),
      goal_id: str('挂在哪个目标上；目标归档则触发器随之禁用'),
      expires_at: str('ISO 时间，过期自动禁用'),
      max_fires: num('最多触发几次'),
      cooldown_ms: num('两次触发最小间隔，不低于守卫下限'),
      on_wake: { type: 'array', items: { type: 'string', enum: [...FRAMING_KINDS, null] }, description: '醒来前先取好的现场：window（最前面的窗口里看得见的文字）、activity（最近半小时的活动）' },
    }, ['when', 'why']),
  },
  handle(a, ctx) {
    if (!ctx.wakes) return { ok: false, rejected: '触发器还没接上' };
    return ctx.wakes.schedule({ when: a.when, why: a.why, goalId: a.goal_id ?? null, expiresAt: a.expires_at ?? null, maxFires: a.max_fires ?? null, cooldownMs: a.cooldown_ms ?? null, onWake: Array.isArray(a.on_wake) ? a.on_wake.filter((k: unknown) => typeof k === 'string') : null });
  },
};

export const cancelWake: ToolDef = {
  spec: {
    type: 'function', name: 'cancel_wake',
    description: '取消你自己约的一次醒（触发器 id）。系统触发器不能取消。',
    inputSchema: obj({ id: str('触发器 id'), why: str('') }, ['id', 'why']),
  },
  handle(a, ctx) {
    if (!ctx.wakes) return { ok: false, rejected: '触发器还没接上' };
    return ctx.wakes.cancel(a.id, a.why);
  },
};

export const sleep: ToolDef = {
  spec: {
    type: 'function', name: 'sleep',
    description: '结束这次唤醒，正式决定。why 必填：你为什么现在停，包括你决定不说话的理由。until 可选：下次一定要醒的时间，会写成一次性触发器；不给就等信号或你约过的时间。调完 sleep 后不要再调别的工具，直接以一两句话收尾（写给下次的自己）。',
    inputSchema: obj({ until: str('ISO 时间'), why: str('') }, ['why']),
  },
  handle(a, ctx) {
    if (ctx.asleep) return { ok: false, rejected: '已经 sleep 过了' };
    let until: string | null = null;
    if (a.until) {
      const t = new Date(a.until);
      if (Number.isNaN(t.getTime())) return { ok: false, rejected: 'until 不是合法的 ISO 时间' };
      if (t.getTime() <= ctx.now().getTime()) return { ok: false, rejected: 'until 已经过去了' };
      until = t.toISOString();
    }
    ctx.asleep = true;
    ctx.endWake?.(until, String(a.why));
    return { ok: true, until, note: '这次唤醒结束。用一两句话写下你想让下次的自己知道的事，然后停。' };
  },
};

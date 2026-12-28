import type { ToolDef } from './types.ts';
import { obj, str, num, bool, arr, enumOf } from './types.ts';
import { SOURCE_TYPES } from '../../shared/types.ts';

// 记忆四件：回想、记住、核对、遗忘（architecture-v3 §5.3）。校验在 Memory 类里，这里只做参数到调用的映射。

export const recall: ToolDef = {
  spec: {
    type: 'function', name: 'recall',
    description: '从记忆里找东西。按关键词全文检索事实、经验、经历、目标，带时间衰减和可信度加权；也可以只按时间段列经历（query 留空）。返回每条的来源类型、可信度、状态和编号。摘要里已经有索引和预取；先看它们够不够，不够再查，不是每次醒来都必须查。',
    inputSchema: obj({
      query: str('关键词或短语；留空则按时间段列'),
      layers: arr(enumOf(['fact', 'experience', 'episode', 'goal'], ''), '要查哪几层，默认 fact 和 experience'),
      since: str('ISO 时间，只要这之后的'),
      until: str('ISO 时间，只要这之前的'),
      limit: num('最多几条，默认 20，上限 100'),
      include_superseded: bool('连被取代的旧版本一起看'),
      include_archived: bool('连已归档的一起看'),
    }),
  },
  handle(a, ctx) {
    const hits = ctx.memory.recall({
      query: a.query, layers: a.layers, since: a.since, until: a.until, limit: a.limit,
      includeSuperseded: a.include_superseded, includeArchived: a.include_archived,
    }, ctx.now());
    return { ok: true, count: hits.length, hits: hits.map(({ score, ...h }) => h) };
  },
};

export const remember: ToolDef = {
  spec: {
    type: 'function', name: 'remember',
    description: '记什么、记多细由你判断；下面是账本字段的用法，不是写作模板。写什么比写多少重要，只留会改变下次判断的。写一条事实或经验。来源类型和可信度（0 到 1）建议都带；缺了按推断处理、可信度封顶 0.7，不会拒。要修正旧的一条就填 supersedes，旧版本会被标记取代但保留。用户亲口说的建议 0.9 而不是 1，因为用户会改主意；网页和推断建议不超过 0.6。会随时间变的事实（版本号、依赖、配置、别人正在做的事）把 volatile 设为 true：整理时身体会优先把它们列出来让你拿证据重核。',
    inputSchema: obj({
      layer: enumOf(['fact', 'experience'], 'fact 是关于用户和世界的判断；experience 是对这个用户什么有效'),
      text: str('一句到几句话，不超过 2000 字'),
      source: obj({ type: enumOf([...SOURCE_TYPES], '来源类型'), ref: str('来源引用：条目 id、手 id、经历 id、URL 等') }, ['type']),
      confidence: num('0 到 1', { minimum: 0, maximum: 1 }),
      supersedes: str('被这条取代的旧记忆 id'),
      tags: arr(str(''), '标签，第一个标签决定它在 world.md 里的小节'),
      goal_id: str('相关的目标 id'),
      volatile: bool('会随时间变的事实：整理时优先重核'),
    }, ['layer', 'text']),
  },
  handle(a, ctx) {
    const r = ctx.memory.remember({
      layer: a.layer, text: a.text, source: a.source ? { type: a.source.type, ref: a.source.ref ?? null } : undefined, confidence: a.confidence,
      supersedes: a.supersedes ?? null, tags: a.tags ?? [], goalId: a.goal_id ?? null, volatile: a.volatile === true,
    }, 'chief', ctx.now());
    return r;
  },
};

export const verifyMemory: ToolDef = {
  spec: {
    type: 'function', name: 'verify_memory',
    description: '拿证据核对一条事实或经验，当时仍成立就调它：记下核对时刻，整理时就不会再把它当可疑的反复报。证据不成立就别调它：用 remember(supersedes) 记新的，或 forget 归档。',
    inputSchema: obj({ id: str('记忆 id'), how: str('拿什么核对的，一句：重新读了哪个文件、派手查了什么、问了用户什么') }, ['id', 'how']),
  },
  handle(a, ctx) {
    const r = ctx.memory.verify(a.id, ctx.now());
    return r.ok ? { ok: true, id: a.id, how: a.how } : r;
  },
};

export const updateMemory: ToolDef = {
  spec: {
    type: 'function', name: 'update_memory',
    description: '改一条已存在事实或经验的易过期标记。整理时看到"高置信的易过期候选"，判断真会随时间变（版本、PR 状态、临时结论、外部状态）就标 volatile=true；确认它其实稳定就标 false。改内容用 remember(supersedes)，核对成立用 verify_memory。',
    inputSchema: obj({ id: str('记忆 id'), volatile: bool('true 标为易过期；false 取消标记'), why: str('为什么这么标，一句') }, ['id', 'volatile', 'why']),
  },
  handle(a, ctx) {
    const r = ctx.memory.setVolatile(a.id, a.volatile === true);
    return r.ok ? { ok: true, id: a.id, volatile: r.volatile, why: a.why } : r;
  },
};

export const forget: ToolDef = {
  spec: {
    type: 'function', name: 'forget',
    description: '归档一条记忆：默认回想里不再出现，但不删除，recall 带 include_archived 还能找回。长期没用、已经不成立、或用户说过没用的，可以归档。',
    inputSchema: obj({ id: str('记忆 id'), why: str('为什么归档') }, ['id', 'why']),
  },
  handle(a, ctx) {
    return ctx.memory.forget(a.id, a.why, ctx.now());
  },
};

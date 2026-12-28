import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Memory } from '../src/daemon/memory.ts';
import { dispatchToolCall, CHIEF_TOOL_SPECS } from '../src/daemon/tools/index.ts';
import type { ToolContext } from '../src/daemon/tools/types.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { DEFAULT_GUARD, type MemoryEntry } from '../src/shared/types.ts';
import { getTextContent } from './support/tool-response.ts';

function setup() {
  const dir = tmp('mem');
  const store = new Store(join(dir, 'store.sqlite'));
  const memory = new Memory(store, dir);
  const ctx: ToolContext = {
    store, memory, guard: { ...DEFAULT_GUARD, maxToolCallsPerWake: 10 }, wakeId: 'wake-t', now: () => new Date('2026-10-27T10:00:00Z'),
    workspace: new Workspace([dir]), terminalAttached: false, toolCallCount: 0, asleep: false,
  };
  return { dir, store, memory, ctx };
}
const call = (ctx: ToolContext, tool: string, args: unknown) => dispatchToolCall({ threadId: 't', turnId: 'u', callId: 'c', namespace: null, tool, arguments: args as any }, ctx);
const parse = async (p: ReturnType<typeof call>) => JSON.parse(getTextContent((await p).contentItems));

test('remember：缺来源按推断、可信度封顶 0.7；越界可信度不拒但离群字段忽略；取代不覆盖；recall 中文全文能命中', async () => {
  const { memory, store } = setup();
  // 2026-11-16：来源与可信度不再拒（B 组：模型常忘，拒了只是白费一轮）
  const unsourced = memory.remember({ layer: 'fact', text: 'x', confidence: 0.9 }, 'chief');
  assert.ok(unsourced.ok, '缺来源按推断处理');
  const m0 = store.getMemory((unsourced as { id: string }).id)!;
  assert.equal(m0.sourceType, 'inferred');
  assert.equal(m0.confidence, 0.7, '缺来源时可信度封顶 0.7');
  const badType = memory.remember({ layer: 'fact', text: 'x', source: { type: 'rumor' as any }, confidence: 0.5 }, 'chief');
  assert.ok(badType.ok, '不认识的来源类型当推断，不拒');
  const over = memory.remember({ layer: 'fact', text: 'x2', source: { type: 'web' }, confidence: 1.5 }, 'chief');
  assert.ok(over.ok, '越界的可信度不拒');
  assert.equal(store.getMemory((over as { id: string }).id)!.confidence, 0.6, '越界按默认 0.6');
  const a = memory.remember({ layer: 'fact', text: '用户在做 antevoro，一个常驻 Mac 的主动 agent', source: { type: 'observed', ref: 'hand-1' }, confidence: 0.8, tags: ['项目'] }, 'chief');
  assert.ok(a.ok);
  const b = memory.remember({ layer: 'fact', text: '用户在做 antevoro，代码在 ~/work/mad/antevoro，主分支 main', source: { type: 'user_said' }, confidence: 0.9, supersedes: a.ok ? a.id : '' }, 'chief');
  assert.ok(b.ok && b.superseded === (a.ok ? a.id : null));
  assert.equal(store.getMemory(a.ok ? a.id : '')!.status, 'superseded');
  const hits = memory.recall({ query: '主动 agent' });
  assert.equal(hits.length, 0, '被取代的默认不返回');
  const hits2 = memory.recall({ query: '主动 agent', includeSuperseded: true });
  assert.equal(hits2.length, 1);
  const hits3 = memory.recall({ query: 'antevoro' });
  assert.equal(hits3.length, 1);
  assert.equal(hits3[0]!.source?.type, 'user_said');
  assert.equal(store.getMemory(hits3[0]!.id)!.recallCount, 1, 'recall 计数');
  assert.equal(memory.recall({ query: 'antevoro 主分支 main' }).length, 1, '一串关键词按词匹配，不当整句短语');
  assert.equal(memory.recall({ query: '主分支 不存在的词' }).length, 1, '全部命中不了就退到任一命中');
  assert.equal(memory.recall({ query: '代码 main' }).length, 1, '短于 3 字的词走 LIKE，和长词取交');
  assert.equal(memory.recall({ query: '代码 不存在的词' }).length, 1, '短词 LIKE 与长词取并');
  assert.equal(memory.recall({ query: '粒度 不满' }).length, 0, '都是短词：LIKE 没有就是没有');
  const again = memory.remember({ layer: 'fact', text: 'y', source: { type: 'web' }, confidence: 0.3, supersedes: a.ok ? a.id : '' }, 'chief');
  assert.equal(again.ok, false, '已被取代的不能再被取代');
});

test('forget：归档不删；短查询退回 LIKE；经历层可按时间段列', () => {
  const { memory, store } = setup();
  const a = memory.remember({ layer: 'experience', text: '早上 9 点前别用第 3 档', source: { type: 'user_reacted' }, confidence: 0.7 }, 'chief');
  assert.ok(a.ok);
  assert.equal(memory.forget(a.ok ? a.id : '', '用户改主意了').ok, true);
  assert.equal(memory.recall({ query: '第 3 档' }).length, 0);
  assert.equal(memory.recall({ query: '第 3 档', includeArchived: true }).length, 1);
  assert.equal(memory.recall({ query: '档', includeArchived: true }).length, 1, '两字以内走 LIKE');
  store.appendEpisode({ ts: '2026-10-26T01:00:00Z', kind: 'signal', refId: null, text: '用户说：看看依赖', meta: {} });
  store.appendEpisode({ ts: '2026-10-27T01:00:00Z', kind: 'wake', refId: 'w1', text: '唤醒：派了一只手', meta: {} });
  const eps = memory.recall({ layers: ['episode'], since: '2026-10-27T00:00:00Z' });
  assert.equal(eps.length, 1);
  assert.equal(eps[0]!.kind, 'wake');
});

test('视图：渲染、用户改动被检测并记为经历、未收下前不覆盖', () => {
  const { memory, store, dir } = setup();
  memory.remember({ layer: 'fact', text: '用户的工作区在 ~/work', source: { type: 'observed' }, confidence: 0.8, tags: ['环境'] }, 'chief');
  assert.deepEqual(memory.renderViews(), ['world.md', 'known.md']);
  const world = readFileSync(join(dir, 'world.md'), 'utf8');
  assert.match(world, /## 环境/);
  assert.match(world, /工作区在 ~\/work ⚑/);
  assert.deepEqual(memory.renderViews(), [], '没变不重写');
  writeFileSync(join(dir, 'world.md'), world + '\n- 我其实已经换到 ~/code 了\n');
  const edits = memory.detectUserEdits();
  assert.equal(edits.length, 1);
  assert.match(edits[0]!.diff, /\+ - 我其实已经换到 ~\/code 了/);
  assert.equal(memory.detectUserEdits().length, 0, '同一版改动只记一次');
  assert.equal(store.getEpisode(edits[0]!.episodeId)!.kind, 'edit');
  memory.remember({ layer: 'fact', text: '用户换到 ~/code 了', source: { type: 'user_edited', ref: edits[0]!.episodeId }, confidence: 0.9, tags: ['环境'] }, 'chief');
  assert.deepEqual(memory.renderViews(), [], '用户改过的 world.md 在收下前不覆盖；known.md 没变不重写；两条还没到建主题页的阈值');
  memory.ackUserEdits();
  assert.deepEqual(memory.renderViews(), ['world.md']);
  assert.match(readFileSync(join(dir, 'world.md'), 'utf8'), /换到 ~\/code/);
});

test('recall：顺着标签带出相关条目（带 via），近乎重复的只留一条', () => {
  const { memory } = setup();
  const a = memory.remember({ layer: 'fact', text: 'antevoro 用 pnpm 管理依赖', source: { type: 'observed' }, confidence: 0.8, tags: ['antevoro', '工具'] }, 'chief');
  assert.ok(a.ok);
  memory.remember({ layer: 'fact', text: 'antevoro 的测试命令是 node --test', source: { type: 'observed' }, confidence: 0.7, tags: ['antevoro', '工具'] }, 'chief');
  memory.remember({ layer: 'experience', text: 'antevoro 早上别派重活', source: { type: 'user_reacted' }, confidence: 0.6, tags: ['antevoro', '时机'] }, 'chief');
  const hits = memory.recall({ query: 'pnpm', limit: 10 });
  assert.equal(hits[0]!.text, 'antevoro 用 pnpm 管理依赖');
  assert.ok(hits.some((h) => h.via === hits[0]!.id && /测试命令/.test(h.text)), '同标签的事实被带出来');
  assert.ok(hits.some((h) => h.via === hits[0]!.id && /早上别派重活/.test(h.text)), '同标签的经验也被带出来');
  memory.remember({ layer: 'fact', text: 'antevoro 用 pnpm 管理依赖', source: { type: 'web' }, confidence: 0.5, tags: ['antevoro'] }, 'chief');
  const dup = memory.recall({ query: 'pnpm', limit: 10 }).filter((h) => /pnpm 管理依赖/.test(h.text));
  assert.equal(dup.length, 1, '近乎重复的只留分数高的那条');
});

test('recall：整句中文没有字面命中时退到二字片段兜底，不引入 embedding', () => {
  const { memory } = setup();
  memory.remember({ layer: 'fact', text: '用户要求始终用中文交流', source: { type: 'user_said' }, confidence: 0.9, tags: ['偏好'] }, 'chief');
  memory.remember({ layer: 'fact', text: '毕业设计 docx 定稿在 ~/Desktop', source: { type: 'observed' }, confidence: 0.8, tags: ['毕业设计'] }, 'chief');
  assert.ok(memory.recall({ query: '他要求我用哪种语言回话' }).some((h) => /中文交流/.test(h.text)), '「要求」片段带出偏好');
  assert.ok(memory.recall({ query: '论文定稿放在哪' }).some((h) => /定稿/.test(h.text)), '「定稿」片段带出毕设');
  assert.equal(memory.recall({ query: '火星天气怎么样' }).length, 0, '完全无关的还是空');
});

test('recall：按状态、层、时间段先筛再取前几名，够格的不会被不够格的挤掉', () => {
  const { store, memory } = setup();
  const at = (i: number) => new Date(Date.UTC(2026, 9, 1) + i * 60_000);
  const put = (i: number, over: Partial<MemoryEntry>) => store.insertMemory({ id: `m-${i}`, layer: 'fact', text: `部署脚本第 ${i} 版`, sourceType: 'observed', sourceRef: null, confidence: 0.8, by: 'chief', goalId: null, tags: [], status: 'active', supersedes: null, supersededBy: null, createdAt: at(i).toISOString(), archivedAt: null, archivedWhy: null, recallCount: 0, lastRecalledAt: null, ...over });
  put(0, { text: '部署脚本现在放在 tools 目录，跑之前要先登录' });
  put(1, { text: '部署脚本出错时他想先看日志再决定', layer: 'experience' });
  for (let i = 2; i < 40; i++) put(i, { status: 'superseded' });
  const now = at(100);
  const ids = (q: Parameters<typeof memory.recall>[0]) => memory.recall({ limit: 2, ...q }, now, { touch: false }).map((h) => h.id).sort();
  assert.deepEqual(ids({ query: '部署脚本' }), ['m-0', 'm-1'], '三十几个旧版本排在前面，也找得到还有效的');
  assert.deepEqual(ids({ query: '部署脚本', layers: ['experience'], includeSuperseded: true }), ['m-1']);
  assert.deepEqual(ids({ query: '部署脚本', until: at(0).toISOString(), includeSuperseded: true }), ['m-0']);
  assert.deepEqual(ids({ until: at(1).toISOString(), includeSuperseded: true }), ['m-0', 'm-1'], '不带关键词、只按时间段也一样');

  for (let i = 0; i < 40; i++) store.appendEpisode({ id: `ep-${i}`, ts: at(i).toISOString(), kind: 'system', refId: null, text: i < 38 ? '部署脚本跑过' : `这次在新机器上又把部署脚本从头到尾跑了一遍，第 ${i} 次`, meta: {} });
  assert.deepEqual(ids({ query: '部署脚本', layers: ['episode'], since: at(38).toISOString() }), ['ep-38', 'ep-39']);
  store.close();
});

test('verify_memory：核对过仍成立的记下时刻；归档的不能核对；工具进清单', async () => {
  const { ctx, store, memory } = setup();
  const a = memory.remember({ layer: 'fact', text: '依赖是 pnpm 9', source: { type: 'observed' }, confidence: 0.7, volatile: true }, 'chief');
  assert.ok(a.ok);
  const m = store.getMemory((a as { id: string }).id)!;
  assert.equal(m.volatile, true);
  assert.equal(m.verifiedAt, null);
  const r = await parse(call(ctx, 'verify_memory', { id: m.id, how: '重读 package.json 的 packageManager 字段' }));
  assert.equal(r.ok, true);
  assert.equal(store.getMemory(m.id)!.verifiedAt, '2026-10-27T10:00:00.000Z');
  memory.forget(m.id, '不需要了');
  const bad = await parse(call(ctx, 'verify_memory', { id: m.id, how: 'x' }));
  assert.equal(bad.ok, false); assert.match(bad.rejected, /不能核对/);
  assert.ok(CHIEF_TOOL_SPECS.some((s) => s.name === 'verify_memory'));
});

test('工具分发：schema 校验、未知工具、sleep 后拒绝、上限、审计', async () => {
  const { ctx, store } = setup();
  assert.equal(CHIEF_TOOL_SPECS.length, 33);
  let r = await parse(call(ctx, 'remember', { layer: 'fact', text: 'x', source: { type: 'web' } }));
  assert.equal(r.ok, true, '缺 confidence 不拒：按 0.6 记');
  assert.equal(store.getMemory((r as { id: string }).id)!.confidence, 0.6);
  r = await parse(call(ctx, 'nonexistent', {}));
  assert.equal(r.ok, false);
  r = await parse(call(ctx, 'recall', { query: 'x', since: null, limit: null }));
  assert.equal(r.ok, true, '可选参数传 null 不算不合规');
  const g = await parse(call(ctx, 'update_goal', { id: 'nope', patch: { state: null, priority: 1 }, why: 'w' }));
  assert.match(g.rejected, /不存在/, '可选枚举传 null 也过 schema，落到业务校验');
  r = await parse(call(ctx, 'remember', { layer: 'fact', text: '用户喜欢短回复', source: { type: 'user_said' }, confidence: 0.9 }));
  assert.equal(r.ok, true);
  r = await parse(call(ctx, 'recall', { query: '短回复' }));
  assert.equal(r.count, 1);
  r = await parse(call(ctx, 'sleep', { why: '没事了' }));
  assert.equal(r.ok, true); assert.equal(ctx.asleep, true);
  r = await parse(call(ctx, 'recall', { query: 'x' }));
  assert.equal(r.ok, false); assert.match(r.rejected, /sleep/);
  const calls = store.listToolCalls('wake-t');
  assert.equal(calls.length, 8);
  assert.deepEqual(calls.map((c) => c.outcome), ['accepted', 'rejected', 'accepted', 'rejected', 'accepted', 'accepted', 'accepted', 'rejected']);
  const { ctx: c2 } = setup();
  c2.toolCallCount = 10;
  r = await parse(call(c2, 'recall', { query: 'x' }));
  assert.match(r.rejected, /上限/);
});

test('工具：没接上的部件被拒绝而不是崩', async () => {
  const { ctx } = setup();
  const r = await parse(call(ctx, 'dispatch_hand', { what: 'x', why: 'y', isolation: 'read_only' }));
  assert.equal(r.ok, false); assert.match(r.rejected, /没接上/);
  const g = await parse(call(ctx, 'request_guard_change', { key: 'nope', value: '1', why: 'z' }));
  assert.match(g.rejected, /没有叫/);
});

test('视图：用户改过的 world.md 在 detectUserEdits 收下之前不会被 renderViews 覆盖', () => {
  const { dir, store, memory } = setup();
  store.insertMemory({ id: 'm1', layer: 'fact', text: '事实一', sourceType: 'user_said', sourceRef: null, confidence: 0.9, by: 'chief', goalId: null, tags: ['偏好'], status: 'active', supersedes: null, supersededBy: null, createdAt: '2026-10-28T00:00:00Z', archivedAt: null, archivedWhy: null, recallCount: 0, lastRecalledAt: null });
  memory.renderViews();
  const path = join(dir, 'world.md');
  const edited = readFileSync(path, 'utf8').replace('事实一', '事实一（我改的）');
  writeFileSync(path, edited);
  const edits = memory.detectUserEdits();
  assert.equal(edits.length, 1);
  assert.match(edits[0]!.diff, /我改的/);
  memory.renderViews();
  assert.match(readFileSync(path, 'utf8'), /我改的/, '收下之后、心智处理之前不覆盖');
  memory.ackUserEdits();
  memory.renderViews();
  assert.doesNotMatch(readFileSync(path, 'utf8'), /我改的/, '心智处理过一次之后按库重新渲染');
  store.close();
});

test('视图：主题长大后 world.md 只留核心与几条，完整内容进 pages/，带相关主题和目标的链接', () => {
  const { memory, store, dir } = setup();
  const now = new Date('2026-10-27T10:00:00Z');
  store.insertGoal({
    id: 'goal-1', kind: 'small', by: 'chief', statement: '把依赖保持在最新', hypothesis: 'h', serves: [], tags: [], dependsOn: [], roots: [],
    state: 'trial', priority: 50, budgetTokens: 1, authority: {} as never, record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 },
    history: [], createdAt: now.toISOString(), trialUntil: null, lastReportAt: null, lastAcceptedAt: null, note: null,
  });
  for (let i = 0; i < 6; i++) {
    memory.remember({ layer: 'fact', text: `项目事实 ${i}`, source: { type: 'observed', ref: 'hand-1' }, confidence: 0.5 + i * 0.05, tags: ['项目', i % 2 ? '环境' : '依赖'], goalId: 'goal-1' }, 'chief', now);
  }
  memory.remember({ layer: 'fact', text: '用户要求测试永远绿', source: { type: 'user_said' }, confidence: 0.9, tags: ['偏好'] }, 'chief', now);
  memory.renderViews();
  const world = readFileSync(join(dir, 'world.md'), 'utf8');
  assert.match(world, /## 核心\n\n- 用户要求测试永远绿/);
  assert.match(world, /### \[项目\]\(pages\/项目\.md\)（6 条）/);
  assert.match(world, /…还有 3 条/);
  assert.equal((world.match(/项目事实/g) ?? []).length, 3, '索引里只留三条，完整在页面里');
  const page = readFileSync(join(dir, 'pages', '项目.md'), 'utf8');
  for (let i = 0; i < 6; i++) assert.match(page, new RegExp(`项目事实 ${i}`));
  assert.match(page, /## 相关主题\n\n- \[环境\]\(pages\/环境\.md\)（一起出现 3 次）/);
  assert.match(page, /## 相关目标\n\n- goal-1 \[small, trial, by chief\] 把依赖保持在最新/);
  store.close();
});

test('视图：主题页也能改，收下前不覆盖；主题没了页面会删', () => {
  const { memory, store, dir } = setup();
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    const r = memory.remember({ layer: 'fact', text: `事实 ${i}`, source: { type: 'observed' }, confidence: 0.6, tags: ['项目'] }, 'chief');
    if (r.ok) ids.push(r.id);
  }
  memory.renderViews();
  const pagePath = join(dir, 'pages', '项目.md');
  assert.ok(existsSync(pagePath));
  writeFileSync(pagePath, readFileSync(pagePath, 'utf8') + '\n- 用户手写的一条\n');
  const edits = memory.detectUserEdits();
  assert.equal(edits.length, 1);
  assert.equal(edits[0]!.file, 'pages/项目.md');
  memory.renderViews();
  assert.match(readFileSync(pagePath, 'utf8'), /用户手写的一条/, '收下前不覆盖');
  memory.ackUserEdits();
  memory.renderViews();
  assert.doesNotMatch(readFileSync(pagePath, 'utf8'), /用户手写的一条/, '收下后按库重渲染');
  for (const id of ids) memory.forget(id, '不需要了');
  memory.renderViews();
  assert.equal(existsSync(pagePath), false, '主题没了，页面删掉');
  store.close();
});

test('update_memory：给存量事实补标易过期，也能取消；归档的不能改', async () => {
  const { ctx, store, memory } = setup();
  const a = memory.remember({ layer: 'fact', text: '打包产物当前是 13.0', source: { type: 'observed' }, confidence: 0.8 }, 'chief');
  assert.ok(a.ok);
  const id = (a as { id: string }).id;
  const r = await parse(call(ctx, 'update_memory', { id, volatile: true, why: '版本会变' }));
  assert.equal(r.ok, true);
  assert.equal(store.getMemory(id)!.volatile, true);
  assert.ok(CHIEF_TOOL_SPECS.some((s) => s.name === 'update_memory'));
  const off = await parse(call(ctx, 'update_memory', { id, volatile: false, why: '其实是稳定事实' }));
  assert.equal(off.ok, true);
  assert.equal(store.getMemory(id)!.volatile, false);
  memory.forget(id, '不需要');
  const bad = await parse(call(ctx, 'update_memory', { id, volatile: true, why: 'x' }));
  assert.equal(bad.ok, false); assert.match(bad.rejected, /不能改标记/);
  store.close();
});

test('预取：只按醒来的原因里少见的标签和英文标识符匹配，常见标签不占注意力', () => {
  const { memory } = setup();
  memory.remember({ layer: 'fact', text: '周报每周五截止', source: { type: 'observed' }, confidence: 0.8, tags: ['周报', '飞书'] }, 'chief');
  memory.remember({ layer: 'fact', text: 'llama.cpp PR #33440 已提交', source: { type: 'observed' }, confidence: 0.8, tags: ['llama.cpp'] }, 'chief');
  for (let i = 0; i < 20; i++) memory.remember({ layer: 'fact', text: `用户偏好 ${i}`, source: { type: 'user_said' }, confidence: 0.9, tags: ['用户'] }, 'chief');
  const weekly = memory.prefetch(['周报提醒：周五前填完']);
  assert.deepEqual(weekly.map((m) => m.tags[0]), ['周报']);
  const cruise = memory.prefetch(['巡航：距上次醒 20 分钟，用户此刻在专注']);
  assert.equal(cruise.length, 0, '出现二十多次的"用户"标签没有指向性');
  const pr = memory.prefetch(['检查 llama.cpp 的 PR']);
  assert.equal(pr.length, 1); assert.match(pr[0]!.text, /llama\.cpp/);
});

test('world.md 列出所有主题页的入口，不再只列前 24 个', () => {
  const { memory, dir } = setup();
  for (let t = 0; t < 26; t++) {
    for (let i = 0; i < 3; i++) memory.remember({ layer: 'fact', text: `主题 ${t} 的事实 ${i}`, source: { type: 'observed' }, confidence: 0.6, tags: [`主题${t}`, '公共'] }, 'chief');
  }
  memory.renderViews();
  const world = readFileSync(join(dir, 'world.md'), 'utf8');
  for (let t = 0; t < 26; t++) assert.ok(world.includes(`[主题${t}](pages/主题${t}.md)`), `主题${t} 有入口`);
});

test('主题页有机械上限：普通主题最多 40 条，交接这类日志只留最近 12 条', () => {
  const { memory, dir } = setup();
  const base = new Date('2026-10-27T10:00:00Z');
  for (let i = 0; i < 45; i++) memory.remember({ layer: 'fact', text: `项目事实 ${i}`, source: { type: 'observed' }, confidence: 0.6, tags: ['项目'] }, 'chief', new Date(base.getTime() + i * 60_000));
  memory.renderViews();
  const page = readFileSync(join(dir, 'pages', '项目.md'), 'utf8');
  assert.equal((page.match(/项目事实 \d+/g) ?? []).length, 40);
  assert.match(page, /还有 5 条没列出/);
  for (let i = 0; i < 20; i++) memory.remember({ layer: 'fact', text: `交接 ${i}`, source: { type: 'observed' }, confidence: 0.6, tags: ['交接'] }, 'chief', new Date(base.getTime() + i * 60_000));
  memory.renderViews();
  const log = readFileSync(join(dir, 'pages', '交接.md'), 'utf8');
  assert.match(log, /交接 19 ⚑ （/);
  assert.doesNotMatch(log, /交接 7 ⚑ （/);
  assert.match(log, /还有 8 条没列出/);
  assert.match(log, /日志只留最近 12 条/);
});

test('remember 工具：没给来源的推断可信度封顶 0.7，给了来源的照写', async () => {
  const { ctx, store } = setup();
  const conf = async (args: Record<string, unknown>) => { const r = await parse(call(ctx, 'remember', { layer: 'fact', text: 'x', confidence: 0.95, ...args })); assert.ok(r.ok, r.rejected); const m = store.getMemory(r.id)!; return [m.sourceType, m.confidence]; };
  assert.deepEqual(await conf({}), ['inferred', 0.7]);
  assert.deepEqual(await conf({ source: null }), ['inferred', 0.7]);
  assert.deepEqual(await conf({ source: { type: 'user_said', ref: null } }), ['user_said', 0.95]);
  store.close();
});

test('视图：只差大小写的标签各有各的页（macOS 的文件名不分大小写），不互相覆盖，也不误报用户改过', () => {
  const { memory, store, dir } = setup();
  const add = (tag: string, n: number) => { for (let i = 0; i < n; i++) memory.remember({ layer: 'fact', text: `${tag} 的事实 ${i}`, source: { type: 'observed' }, confidence: 0.6, tags: [tag] }, 'chief'); };
  add('API', 6); add('api', 6); add('Api', 6);
  memory.renderViews();
  assert.deepEqual(memory.detectUserEdits(), [], '没人改过，不该报');
  const pages = JSON.parse(store.getChief('view_pages')!) as string[];
  assert.equal(new Set(pages.map((p) => p.toLowerCase())).size, 3);
  for (const tag of ['API', 'api', 'Api']) {
    const page = readFileSync(join(dir, 'world.md'), 'utf8').match(new RegExp(`\\[${tag}\\]\\((pages/[^)]+)\\)`))![1]!;
    assert.match(readFileSync(join(dir, page), 'utf8'), new RegExp(`${tag} 的事实 5`));
  }
  store.close();
});

test('视图：同一个主题只是换了大小写，清旧页时不会把刚写好的新页删掉', () => {
  const { memory, store, dir } = setup();
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) { const r = memory.remember({ layer: 'fact', text: `旧 ${i}`, source: { type: 'observed' }, confidence: 0.6, tags: ['API'] }, 'chief'); if (r.ok) ids.push(r.id); }
  memory.renderViews();
  for (const id of ids) memory.forget(id, '换个写法');
  for (let i = 0; i < 6; i++) memory.remember({ layer: 'fact', text: `新 ${i}`, source: { type: 'observed' }, confidence: 0.6, tags: ['api'] }, 'chief');
  memory.renderViews();
  assert.match(readFileSync(join(dir, 'pages', 'api.md'), 'utf8'), /新 5/);
  assert.deepEqual(memory.detectUserEdits(), []);
  store.close();
});

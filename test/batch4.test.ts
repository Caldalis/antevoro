import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { SocketServer, socketPath } from '../src/daemon/socket.ts';
import { request, signal, ping } from '../src/cli/client.ts';
import { parseRequest, parseSignal } from '../src/daemon/sources/spool.ts';
import { validateAgent } from '../src/daemon/landing/agent.ts';
import { parseRecipe, describeRecipe, defaultRLevel, recipeCapability, executeRecipe } from '../src/daemon/landing/index.ts';
import { renderConfirm } from '../src/cli/confirm.ts';
import { failedTwinOf } from '../src/daemon/inbox.ts';
import type { InboxItem } from '../src/shared/types.ts';

// 第四批（后置项）：unix socket 接口、agent 配方、辅助功能层

test('socket：请求同步拿回执、信号进总线、ping；坏 JSON 与未知方法有错误码；daemon 不在时客户端退回 spool', async () => {
  const home = tmp('sock');
  const seen: unknown[] = []; const signals: unknown[] = [];
  const srv = new SocketServer({ home, log: () => {}, parseRequest, parseSignal, onRequest: async (r) => { seen.push(r); return { ok: true, echo: r.kind }; }, onSignal: (s) => { signals.push(s); return { ok: true, id: 'sig-1' }; } });
  srv.start();
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(existsSync(socketPath(home)));
  assert.ok((await ping(home))?.pid === process.pid);
  const r = await request<{ ok: boolean; echo: string }>(home, { kind: 'resume' }, 5_000);
  assert.equal(r.via, 'socket'); assert.equal(r.reply?.echo, 'resume');
  assert.equal((seen[0] as { kind: string }).kind, 'resume');
  assert.equal(await signal(home, { source: 'user', type: 'user.told', summary: '嗨', salience: 3 }), 'socket');
  assert.equal((signals[0] as { summary: string }).summary, '嗨');
  const bad = await request(home, { kind: 'nope' } as never, 3_000);
  assert.equal(bad.reply, null); assert.match(bad.why ?? '', /无法处理的请求/);
  srv.stop();
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!existsSync(socketPath(home)));
  const off = await request(home, { kind: 'resume' }, 1_200);
  assert.equal(off.via, 'spool'); assert.equal(off.reply, null);
  assert.ok(existsSync(join(home, 'spool')), 'daemon 不在：写进 spool 等它起来');
  assert.equal(await signal(home, { source: 'user', type: 'user.told', summary: 'x', salience: 3 }), 'spool');
});

test('agent 配方：要 app、task、expect；应用要在 allowed_apps；要辅助功能权限；R3、desktop_gui、无撤销；解析与渲染', async () => {
  const resolve = (s: string) => (s === 'com.apple.calculator' || s === '计算器' ? { bundle: 'com.apple.calculator', name: '计算器' } : null);
  const base = { app: '计算器', task: '算 12 乘 3', expect: '36', expect_role: 'AXStaticText' };
  assert.match((validateAgent([], true, base, resolve) as { why: string }).why, /allowed_apps 为空/);
  assert.match((validateAgent(['com.apple.calculator'], false, base, resolve) as { why: string }).why, /辅助功能权限/);
  assert.match((validateAgent(['com.apple.calculator'], true, { ...base, task: '' }, resolve) as { why: string }).why, /task/);
  assert.match((validateAgent(['com.apple.calculator'], true, { ...base, expect: '' }, resolve) as { why: string }).why, /expect/);
  assert.match((validateAgent(['com.apple.TextEdit'], true, base, resolve) as { why: string }).why, /不在允许的应用名单/);
  assert.match((validateAgent(['com.apple.calculator'], true, { ...base, app: 'Nope' }, resolve) as { why: string }).why, /找不到应用/);
  const ok = validateAgent(['com.apple.calculator'], true, { ...base, max_steps: 500 }, resolve);
  assert.ok(ok.ok);
  assert.equal(ok.recipe.app, 'com.apple.calculator'); assert.equal(ok.recipe.maxSteps, 80, '步数封顶');
  assert.equal(defaultRLevel(ok.recipe), 'R3'); assert.equal(recipeCapability(ok.recipe), 'desktop_gui');
  const round = parseRecipe(JSON.stringify(ok.recipe));
  assert.deepEqual(round, ok.recipe);
  assert.match(describeRecipe(ok.recipe), /In 计算器 \(com\.apple\.calculator\) via Accessibility: 算 12 乘 3.*36.*irreversible/s);
  assert.match(describeRecipe(ok.recipe, 'zh'), /在 计算器（com\.apple\.calculator）里经辅助功能做：算 12 乘 3.*含「36」.*无撤销/s);
  const noRunner = await executeRecipe(ok.recipe, { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }) }, 'x');
  assert.ok(!noRunner.ok && /执行器还没接上/.test(noRunner.why));
  const ran = await executeRecipe(ok.recipe, { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }), agent: async (r) => ({ ok: true, detail: `did ${r.task}`, undo: null, postcondition: 'saw 36' }) }, 'x');
  assert.ok(ran.ok && ran.undo === null && /saw 36/.test(ran.postcondition));
  const item: InboxItem = { id: 'i', type: 'decide', goalId: null, reportId: null, handId: null, status: 'published', title: 't', detail: null, source: null, badges: ['R3', '桌面'], rLevel: 'R3', capability: 'desktop_gui', options: null, whyNow: 'w', nudge: 1, landing: JSON.stringify(ok.recipe), undo: null, createdAt: '', publishedAt: '', reaction: null, reactedAt: null, undoneAt: null, adversary: null };
  assert.match(renderConfirm(item), /## Desktop operation\nApp: 计算器.*Clicks cannot be undone/s);
  assert.match(renderConfirm(item, 'zh'), /## 桌面操作\n应用：计算器.*点过的东西收不回/s);
  const failed = { ...item, id: 'f', badges: ['落地失败'] };
  assert.equal(failedTwinOf([failed], ok.recipe)?.id, 'f', '同一个应用的 agent 算同类动作');
  assert.equal(failedTwinOf([failed], { ...ok.recipe, app: 'com.apple.TextEdit' }), null);
});

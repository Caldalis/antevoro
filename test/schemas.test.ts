import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';

const load = (name: string) => JSON.parse(readFileSync(new URL(`../src/codex/schemas/${name}`, import.meta.url), 'utf8'));
const ajv = new Ajv({ allErrors: true, strict: true });
const decisionSet = ajv.compile(load('decision-set.schema.json'));
const handReport = ajv.compile(load('hand-report.schema.json'));
const verdict = ajv.compile(load('verdict.schema.json'));

test('DecisionSet：合规样例通过', () => {
  const ok = decisionSet({
    selfNote: '等 zgate 的手回报',
    decisions: [
      { kind: 'noop', why: '没有值得做的事' },
      { kind: 'sleep', until: null, why: '只等触发器' },
      { kind: 'goal.dispatch', goalId: 'g1', assignment: '读项目目录', mode: 'explore', budgetTokens: 20000, deadline: null, network: false, speculateN: null, why: '冷启动' },
      { kind: 'trigger.create', trigger: { goalId: 'g1', why: '每周看依赖', when: { every: '7d', anchor: null }, deliver: 'chief', coalesceMs: 60000, cooldownMs: 900000, maxFires: null, expiresAt: null, tokensPerFire: null } },
      { kind: 'trigger.create', trigger: { goalId: null, why: 'CI 红了叫我', when: { signal: { source: 'ci', type: 'ci.failed', filter: [{ path: 'workflow', op: 'equals', value: 'CI' }], minSalience: 2 } }, deliver: 'chief', coalesceMs: 60000, cooldownMs: 900000, maxFires: null, expiresAt: '2026-11-30T00:00:00+08:00', tokensPerFire: null } },
      { kind: 'inbox.publish', itemId: 'i1', whyNow: '你今天下午要发版', round: 'now', nudge: 2 },
      { kind: 'ask.user', goalId: 'g2', question: '这句话指哪个？', options: ['~/work/rome', '~/work/zgate'], blocking: true, deliver: 'terminal', why: '定向' },
      { kind: 'memory.patch', file: 'world.md', section: '项目/rome', text: 'fork，只向上游提 PR', why: '用户说的' },
      { kind: 'guard.request', key: 'quietHours', value: '[{"from":"00:00","to":"08:00"}]', why: '你从不在夜里看收件箱' },
    ],
  });
  assert.equal(ok, true, JSON.stringify(decisionSet.errors));
});

test('DecisionSet：缺 why、未知 kind、多余字段都被拒', () => {
  assert.equal(decisionSet({ selfNote: '', decisions: [{ kind: 'noop' }] }), false);
  assert.equal(decisionSet({ selfNote: '', decisions: [{ kind: 'goal.decompose', why: 'x' }] }), false);
  assert.equal(decisionSet({ selfNote: '', decisions: [{ kind: 'noop', why: 'x', extra: 1 }] }), false);
  assert.equal(decisionSet({ decisions: [] }), false);
});

test('HandReport：sidecar 风格的空动作报告通过，坏配方被拒', () => {
  const base = {
    status: 'done', summary: '跑了测试', findings: [{ title: 't', summary: 's', source: 'cmd', confidence: 0.8, category: 'test' }],
    preparedActions: [], questions: [], candidateGoals: [], worldNotes: [], nextWake: null,
  };
  assert.equal(handReport(base), true, JSON.stringify(handReport.errors));
  const withAction = {
    ...base,
    preparedActions: [{
      id: 'a1', description: 'zod 4.6.1 → 4.6.7', capability: 'files_code', rLevel: 'R1',
      artifacts: { worktree: '/w', branch: 'antevoro/deps', draft: null, files: ['package.json', 'bun.lock'] },
      evidence: { diffStat: '2 files', tests: { cmd: 'bun test', passed: true, output: '1237 pass' }, postconditions: [{ kind: 'shell', cmd: 'bun test', cwd: '/z', expectExit: 0, expectStdout: null }] },
      landing: { kind: 'fs.apply', from: '/w', to: '/z', files: ['package.json', 'bun.lock'] },
      undo: { kind: 'fs.apply', from: '/snap', to: '/z', files: ['package.json', 'bun.lock'] },
    }],
  };
  assert.equal(handReport(withAction), true, JSON.stringify(handReport.errors));
  const badRecipe = { ...withAction, preparedActions: [{ ...withAction.preparedActions[0], landing: { kind: 'deploy.prod', target: 'x' } }] };
  assert.equal(handReport(badRecipe), false);
});

test('Verdict', () => {
  assert.equal(verdict({ verdict: 'reject', reasons: ['测试没覆盖 i18n'], checked: ['diff', 'tests'], unverifiable: [] }), true);
  assert.equal(verdict({ verdict: 'maybe', reasons: [], checked: [], unverifiable: [] }), false);
});

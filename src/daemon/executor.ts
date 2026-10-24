import { Store } from '../store/repo.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Decision, DecisionSet, Trigger, Goal } from '../shared/types.ts';

export interface ExecutionResult {
  executed: string[];
  rejected: Array<{ kind: string; why: string }>;
}

export async function executeDecisions(
  store: Store,
  decisionSet: DecisionSet,
  memoryDir: string
): Promise<ExecutionResult> {
  const executed: string[] = [];
  const rejected: Array<{ kind: string; why: string }> = [];

  for (const dec of decisionSet.decisions) {
    try {
      const result = await executeDecision(store, dec, memoryDir);
      if (result.rejected) {
        rejected.push({ kind: dec.kind, why: result.reason });
        console.log(`[executor] rejected ${dec.kind}: ${result.reason}`);
      } else {
        executed.push(dec.kind);
        console.log(`[executor] executed ${dec.kind}`);
      }
    } catch (e) {
      rejected.push({ kind: dec.kind, why: `exception: ${e}` });
      console.error(`[executor] failed to execute ${dec.kind}:`, e);
    }
  }

  return { executed, rejected };
}

async function executeDecision(
  store: Store,
  dec: Decision,
  memoryDir: string
): Promise<{ rejected: boolean; reason: string }> {
  switch (dec.kind) {
    case 'memory.patch':
      return executeMemoryPatch(dec, memoryDir);

    case 'trigger.create':
      return executeTriggerCreate(store, dec);

    case 'trigger.update':
      return executeTriggerUpdate(store, dec);

    case 'trigger.delete':
      return executeTriggerDelete(store, dec);

    case 'goal.propose':
      return executeGoalPropose(store, dec);

    case 'goal.derive':
      return executeGoalDerive(store, dec);

    case 'goal.update':
      return executeGoalUpdate(store, dec);

    case 'inbox.hold':
      return executeInboxHold(store, dec);

    case 'inbox.drop':
      return executeInboxDrop(store, dec);

    case 'sleep':
      // sleep 是控制流，不是动作
      return { rejected: false, reason: '' };

    case 'noop':
      // noop 不做任何事
      return { rejected: false, reason: '' };

    // 有副作用的决定，需要生成收件箱条目，暂不实现
    case 'goal.dispatch':
    case 'inbox.publish':
    case 'inbox.alert':
    case 'authority.propose':
    case 'ask.user':
    case 'guard.request':
    case 'goal.retarget':
    case 'goal.merge':
    case 'goal.steer':
    case 'goal.stop':
      return { rejected: true, reason: `${dec.kind} requires inbox flow (not yet implemented)` };

    default:
      return { rejected: true, reason: `unknown decision kind` };
  }
}

// ---- memory.patch ----

function executeMemoryPatch(
  dec: Extract<Decision, { kind: 'memory.patch' }>,
  memoryDir: string
): { rejected: boolean; reason: string } {
  const filePath = join(memoryDir, dec.file);

  try {
    let content = readFileSync(filePath, 'utf8');

    // 找到目标 section
    const sectionRegex = new RegExp(`^##\\s+${escapeRegex(dec.section)}\\s*$`, 'im');
    const match = sectionRegex.exec(content);

    if (!match) {
      return { rejected: true, reason: `section "${dec.section}" not found in ${dec.file}` };
    }

    const sectionStart = match.index;
    // 找到下一个 ## 或文件末尾
    const nextSectionRegex = /^##\s+/im;
    const restContent = content.slice(sectionStart + match[0].length);
    const nextMatch = nextSectionRegex.exec(restContent);
    const sectionEnd = nextMatch
      ? sectionStart + match[0].length + nextMatch.index
      : content.length;

    // 替换 section 内容
    const before = content.slice(0, sectionStart + match[0].length);
    const after = content.slice(sectionEnd);
    const newContent = before + '\n\n' + dec.text.trim() + '\n\n' + after;

    writeFileSync(filePath, newContent, 'utf8');
    return { rejected: false, reason: '' };
  } catch (e) {
    return { rejected: true, reason: `failed to patch ${dec.file}: ${e}` };
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---- trigger.create ----

function executeTriggerCreate(
  store: Store,
  dec: Extract<Decision, { kind: 'trigger.create' }>
): { rejected: boolean; reason: string } {
  const t = dec.trigger;

  // 校验 cooldownMs >= 15 分钟
  const MIN_COOLDOWN_MS = 15 * 60_000;
  if (t.cooldownMs < MIN_COOLDOWN_MS) {
    return { rejected: true, reason: `cooldownMs ${t.cooldownMs} < ${MIN_COOLDOWN_MS}` };
  }

  // 校验 expiresAt 或 maxFires 存在（触发器必须有出口）
  if (!t.expiresAt && !t.maxFires && !t.goalId) {
    return { rejected: true, reason: 'trigger must have expiresAt, maxFires, or goalId' };
  }

  const trigger: Trigger = {
    id: `tr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    by: 'chief',
    goalId: t.goalId ?? null,
    why: t.why,
    when: t.when,
    deliver: t.deliver,
    coalesceMs: t.coalesceMs,
    cooldownMs: t.cooldownMs,
    maxFires: t.maxFires ?? null,
    expiresAt: t.expiresAt ?? null,
    tokensPerFire: t.tokensPerFire ?? null,
    state: 'active',
    fires: 0,
    failures: 0,
    createdAt: new Date().toISOString(),
    lastFiredAt: null,
  };

  store.insertTrigger(trigger);
  return { rejected: false, reason: '' };
}

// ---- trigger.update ----

function executeTriggerUpdate(
  store: Store,
  dec: Extract<Decision, { kind: 'trigger.update' }>
): { rejected: boolean; reason: string } {
  const existing = store.listTriggers().find(t => t.id === dec.id);
  if (!existing) {
    return { rejected: true, reason: `trigger ${dec.id} not found` };
  }

  const patch: Partial<Trigger> = {};
  if (dec.patch.why !== null) patch.why = dec.patch.why;
  if (dec.patch.when !== null) patch.when = dec.patch.when;
  if (dec.patch.deliver !== null) patch.deliver = dec.patch.deliver;
  if (dec.patch.coalesceMs !== null) patch.coalesceMs = dec.patch.coalesceMs;
  if (dec.patch.cooldownMs !== null) {
    const MIN_COOLDOWN_MS = 15 * 60_000;
    if (dec.patch.cooldownMs < MIN_COOLDOWN_MS) {
      return { rejected: true, reason: `cooldownMs ${dec.patch.cooldownMs} < ${MIN_COOLDOWN_MS}` };
    }
    patch.cooldownMs = dec.patch.cooldownMs;
  }
  if (dec.patch.maxFires !== null) patch.maxFires = dec.patch.maxFires;
  if (dec.patch.expiresAt !== null) patch.expiresAt = dec.patch.expiresAt;
  if (dec.patch.state !== null) patch.state = dec.patch.state;

  store.updateTrigger(dec.id, patch);
  return { rejected: false, reason: '' };
}

// ---- trigger.delete ----

function executeTriggerDelete(
  store: Store,
  dec: Extract<Decision, { kind: 'trigger.delete' }>
): { rejected: boolean; reason: string } {
  const existing = store.listTriggers().find(t => t.id === dec.id);
  if (!existing) {
    return { rejected: true, reason: `trigger ${dec.id} not found` };
  }

  store.deleteTrigger(dec.id);
  return { rejected: false, reason: '' };
}

// ---- goal.propose ----

function executeGoalPropose(
  store: Store,
  dec: Extract<Decision, { kind: 'goal.propose' }>
): { rejected: boolean; reason: string } {
  const goal: Goal = {
    id: `goal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'top',
    by: 'chief',
    statement: dec.statement,
    hypothesis: null,
    serves: [],
    tags: dec.tags,
    dependsOn: dec.dependsOn ?? [],
    roots: [],
    state: 'orienting',
    priority: 99,
    budgetTokens: 1_000_000,
    authority: {
      files_code: 'L0',
      git: 'L0',
      terminal: 'L0',
      browser: 'L0',
      messaging: 'L0',
      calendar: 'L0',
      desktop_gui: 'L0',
      payments_publishing: 'L0',
    },
    record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 },
    threadId: null,
    worktree: null,
    createdAt: new Date().toISOString(),
    trialUntil: null,
    lastReportAt: null,
    lastAcceptedAt: null,
    note: null,
  };

  store.insertGoal(goal);
  return { rejected: false, reason: '' };
}

// ---- goal.derive ----

function executeGoalDerive(
  store: Store,
  dec: Extract<Decision, { kind: 'goal.derive' }>
): { rejected: boolean; reason: string } {
  // 校验 serves 中的目标存在
  for (const parentId of dec.serves) {
    const parent = store.getGoal(parentId);
    if (!parent) {
      return { rejected: true, reason: `parent goal ${parentId} not found` };
    }
  }

  const goal: Goal = {
    id: `goal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'small',
    by: 'chief',
    statement: dec.statement,
    hypothesis: dec.hypothesis,
    serves: dec.serves,
    tags: dec.tags,
    dependsOn: dec.dependsOn ?? [],
    roots: dec.roots ?? [],
    state: 'trial',
    priority: 99,
    budgetTokens: 500_000,
    authority: {
      files_code: 'L0',
      git: 'L0',
      terminal: 'L0',
      browser: 'L0',
      messaging: 'L0',
      calendar: 'L0',
      desktop_gui: 'L0',
      payments_publishing: 'L0',
    },
    record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 },
    threadId: null,
    worktree: null,
    createdAt: new Date().toISOString(),
    trialUntil: new Date(Date.now() + 7 * 86400_000).toISOString(), // 7 天试用期
    lastReportAt: null,
    lastAcceptedAt: null,
    note: null,
  };

  store.insertGoal(goal);
  return { rejected: false, reason: '' };
}

// ---- goal.update ----

function executeGoalUpdate(
  store: Store,
  dec: Extract<Decision, { kind: 'goal.update' }>
): { rejected: boolean; reason: string } {
  const existing = store.getGoal(dec.goalId);
  if (!existing) {
    return { rejected: true, reason: `goal ${dec.goalId} not found` };
  }

  const patch: Partial<Goal> = {};
  if (dec.patch.state !== null) patch.state = dec.patch.state;
  if (dec.patch.priority !== null) patch.priority = dec.patch.priority;
  if (dec.patch.tags !== null) patch.tags = dec.patch.tags;
  if (dec.patch.dependsOn !== null) patch.dependsOn = dec.patch.dependsOn;
  if (dec.patch.roots !== null) patch.roots = dec.patch.roots;

  store.updateGoal(dec.goalId, patch);
  return { rejected: false, reason: '' };
}

// ---- inbox.hold ----

function executeInboxHold(
  store: Store,
  dec: Extract<Decision, { kind: 'inbox.hold' }>
): { rejected: boolean; reason: string } {
  const item = store.listItems().find(i => i.id === dec.itemId);
  if (!item) {
    return { rejected: true, reason: `item ${dec.itemId} not found` };
  }

  store.updateItem(dec.itemId, { status: 'held' });
  return { rejected: false, reason: '' };
}

// ---- inbox.drop ----

function executeInboxDrop(
  store: Store,
  dec: Extract<Decision, { kind: 'inbox.drop' }>
): { rejected: boolean; reason: string } {
  const item = store.listItems().find(i => i.id === dec.itemId);
  if (!item) {
    return { rejected: true, reason: `item ${dec.itemId} not found` };
  }

  store.updateItem(dec.itemId, { status: 'dropped' });
  return { rejected: false, reason: '' };
}

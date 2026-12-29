import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname } from 'node:path';
import type { Store } from '../store/repo.ts';
import type { Trigger } from '../shared/types.ts';
import { permissionFlags } from '../codex/permissions.ts';
import { ENV_EXCLUDE, handEnv, secretPaths } from './worktree.ts';
import { isLive, parseDuration } from './triggers.ts';
import { codexBin } from '../shared/codex-bin.ts';

const execFileP = promisify(execFile);

// 触发器的谓词脚本（architecture-v3 §4.5）：心智写一段代码，daemon 落到 ~/.antevoro/triggers/<id>.ts，
// 在只读、无网、带超时的沙箱里跑，输出固定为 stdout 一行 JSON {fire, salience, note}。
// 脚本只能产信号不能产动作：沙箱本身就不许写、不许联网，chief 也没有能执行动作的路径。

export interface ScriptResult { fire: boolean; salience: 0 | 1 | 2 | 3; note: string }
export type ScriptOutcome = { ok: true; result: ScriptResult } | { ok: false; why: string };

const MAX_FAILURES = 3;

export interface ScriptTriggersDeps {
  store: Store;
  codexHome: string;
  repos: () => string[];
  log: (line: string) => void;
  run?: (path: string, codexHome: string, repos: string[]) => Promise<ScriptOutcome>;   // 测试替换
}

// 脚本触发器的求值：到点的在后台跑，不阻塞主循环，跑完的结果下一拍参与匹配。
// 响不了的（禁用、过期、次数用完）不跑；连续失败三次自动禁用并在收件箱留一条状态
export class ScriptTriggers {
  private d: ScriptTriggersDeps;
  private runs = new Map<string, { at: number; result: ScriptResult | null }>();
  private running = new Set<string>();
  constructor(deps: ScriptTriggersDeps) { this.d = deps; }

  // 最近一次求值成功的结果；失败的那次不算，等下一次
  results(): Map<string, ScriptResult> {
    const out = new Map<string, ScriptResult>();
    for (const [id, r] of this.runs) if (r.result) out.set(id, r.result);
    return out;
  }

  kick(triggers: Trigger[], now: Date): Promise<void>[] {
    const started: Promise<void>[] = [];
    for (const t of triggers) {
      if (!('script' in t.when) || !isLive(t, now.getTime())) continue;
      const every = parseDuration(t.when.script.every) ?? 15 * 60_000;
      const prev = this.runs.get(t.id);
      if (this.running.has(t.id) || (prev && now.getTime() - prev.at < every)) continue;
      this.running.add(t.id);
      const path = t.when.script.path;
      const startedAt = Date.now();
      started.push((async () => {
        let outcome: ScriptOutcome;
        try {
          outcome = await (this.d.run ?? runTriggerScript)(path, this.d.codexHome, this.d.repos());
        } catch (e) {
          const msg = errMsg(e);
          this.d.log(`[daemon] trigger script ${t.id} crashed: ${msg}`);
          outcome = { ok: false, why: `脚本执行异常：${msg}` };
        } finally {
          this.running.delete(t.id);
        }
        const finishedAt = now.getTime() + Math.max(0, Date.now() - startedAt);
        this.runs.set(t.id, { at: finishedAt, result: outcome.ok ? outcome.result : null });
        try {
          const cur = this.d.store.listTriggers().find((x) => x.id === t.id);
          if (!cur || cur.state !== 'active') { this.runs.delete(t.id); return; }
          if (outcome.ok) {
            if (cur.failures > 0) this.d.store.updateTrigger(t.id, { failures: 0 });
            return;
          }
          this.failed(cur, path, outcome.why);
        } catch (e) {
          this.d.log(`[daemon] trigger script ${t.id} state update failed: ${errMsg(e)}`);
        }
      })());
    }
    return started;
  }

  private failed(t: Trigger, path: string, why: string): void {
    const { store } = this.d;
    const failures = t.failures + 1;
    this.d.log(`[daemon] trigger script ${t.id} failed (${failures}): ${why.split('\n')[0]!.slice(0, 200)}`);
    if (failures < MAX_FAILURES) { store.updateTrigger(t.id, { failures }); return; }
    const ts = new Date().toISOString();
    store.updateTrigger(t.id, { state: 'disabled', failures });
    store.appendEpisode({ ts, kind: 'system', refId: t.id, text: `触发器 ${t.id} 的脚本连续失败三次，已自动禁用：${why.slice(0, 300)}`, meta: {} });
    store.insertItem({
      id: `item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId: t.goalId, reportId: null, handId: null, status: 'published',
      title: `触发器 ${t.id} 的脚本连续失败三次，已自动禁用`,
      detail: `它原本要在「${t.why}」时叫醒心智。最后一次的错误：\n${why.slice(0, 1500)}\n\n脚本在 ${path}。还要接着盯，对心智说一声（antevoro tell "…"），它按现在的情况重写一份。`,
      source: 'daemon', badges: [], rLevel: null, capability: null, options: null, whyNow: '一个说好要替你看的东西悄悄坏了，得让你知道', nudge: 1,
      landing: null, undo: null, createdAt: ts, publishedAt: ts, reaction: null, reactedAt: null, undoneAt: null, adversary: null,
    });
  }
}

export async function runTriggerScript(path: string, codexHome: string, repos: string[]): Promise<ScriptOutcome> {
  const perms = { base: ':read-only' as const, writeRoots: [], denyPaths: secretPaths(repos), network: false, envExclude: [...ENV_EXCLUDE] };
  const args = ['sandbox', '-C', dirname(path), ...permissionFlags(perms), '-P', 'hand', '--', process.execPath, '--experimental-strip-types', path];
  let stdout = '';
  try {
    const r = await execFileP(codexBin(), args, { cwd: dirname(path), env: { ...process.env, ...handEnv(), CODEX_HOME: codexHome }, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
    stdout = r.stdout;
  } catch (e) {
    const err = e as { killed?: boolean; stdout?: string; stderr?: string; message?: string };
    if (err.killed) return { ok: false, why: '脚本超过 60 秒没跑完，杀掉了' };
    stdout = String(err.stdout ?? '');
    if (!stdout.trim()) return { ok: false, why: errorFirst(err.stderr || err.message || '脚本没输出') };
  }
  return parseScriptOutput(stdout);
}

export function parseScriptOutput(stdout: string): ScriptOutcome {
  const line = stdout.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return { ok: false, why: `输出的最后一行不是 JSON：「${line.slice(0, 200)}」` }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, why: '输出要像 {"fire": true, "salience": 1, "note": "…"}（fire 必填）' };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.fire !== 'boolean') return { ok: false, why: '输出要像 {"fire": true, "salience": 1, "note": "…"}（fire 必填）' };
  const rawSal = obj.salience;
  const sal = typeof rawSal === 'number' ? rawSal : (typeof rawSal === 'string' && rawSal.trim() !== '' ? Number(rawSal) : 1);
  const salience = (sal === 0 ? 0 : sal === 1 || sal === 2 || sal === 3 ? sal : 1) as 0 | 1 | 2 | 3;
  const rawNote = obj.note;
  const note = rawNote == null ? '' : typeof rawNote === 'string' ? rawNote : typeof rawNote === 'object' ? JSON.stringify(rawNote) : String(rawNote);
  return { ok: true, result: { fire: obj.fire, salience, note } };
}

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  try { return String(e); } catch { return Object.prototype.toString.call(e); }
}

// node 的 stderr 先打出错位置的源码，真正的 Error 那行在后面：提到最前，日志和收件箱第一眼就看得到
export function errorFirst(stderr: string): string {
  const line = stderr.split('\n').map((l) => l.trim()).find((l) => /^\w*(Error|Exception)\b[^:]*:/.test(l));
  return (line ? `${line}\n${stderr}` : stderr).slice(0, 1500);
}

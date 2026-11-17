import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname } from 'node:path';
import { permissionFlags } from '../codex/permissions.ts';
import { ENV_EXCLUDE, handEnv, secretPaths } from './worktree.ts';

const execFileP = promisify(execFile);

// 触发器的谓词脚本（architecture-v3 §4.5）：心智写一段代码，daemon 落到 ~/.antevoro/triggers/<id>.ts，
// 在只读、无网、带超时的沙箱里跑，输出固定为 stdout 一行 JSON {fire, salience, note}。
// 脚本只能产信号不能产动作：沙箱本身就不许写、不许联网，chief 也没有能执行动作的路径。

export interface ScriptResult { fire: boolean; salience: 0 | 1 | 2 | 3; note: string }

export async function runTriggerScript(path: string, codexHome: string, repos: string[]): Promise<{ ok: true; result: ScriptResult } | { ok: false; why: string }> {
  const perms = { base: ':read-only' as const, writeRoots: [], denyPaths: secretPaths(repos), network: false, envExclude: [...ENV_EXCLUDE] };
  const args = ['sandbox', '-C', dirname(path), ...permissionFlags(perms), '-P', 'hand', '--', process.execPath, '--experimental-strip-types', path];
  let stdout = '';
  try {
    const r = await execFileP('codex', args, { cwd: dirname(path), env: { ...process.env, ...handEnv(), CODEX_HOME: codexHome }, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
    stdout = r.stdout;
  } catch (e) {
    const err = e as { killed?: boolean; stdout?: string; stderr?: string; message?: string };
    if (err.killed) return { ok: false, why: '脚本超过 60 秒没跑完，杀掉了' };
    stdout = err.stdout ?? '';
    if (!stdout.trim()) return { ok: false, why: (err.stderr ?? err.message ?? '脚本没输出').slice(-1500) };
  }
  const line = stdout.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return { ok: false, why: `输出的最后一行不是 JSON：「${line.slice(0, 200)}」` }; }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.fire !== 'boolean') return { ok: false, why: '输出要像 {"fire": true, "salience": 1, "note": "…"}（fire 必填）' };
  const sal = Number(obj.salience ?? 1);
  const salience = ([0, 1, 2, 3].includes(sal) ? sal : 1) as 0 | 1 | 2 | 3;
  return { ok: true, result: { fire: obj.fire, salience, note: String(obj.note ?? '') } };
}

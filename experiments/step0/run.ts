// 第 0 步实验（a）：对每份 digest 用 codex exec 跑 chief。
// 两种模式：fresh（每份一个 ephemeral 会话）、persistent（同一会话连跑）。
// 跨唤醒的连续性是真实链出来的：上一份输出的 selfNote 与被拒决定进入下一份摘要。
// 用法：node experiments/step0/run.ts [--mode fresh|persistent|both] [--only 03,05] [--model X] [--label name]
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, cpSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { homedir } from 'node:os';
import { renderPrompt, materializeCwd, loadDigestFile } from './lib/render.ts';
import { validateDecisionSet, type ValidationResult } from './lib/validate.ts';
import type { DigestFile } from '../../src/shared/types-step0.ts';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);
const STEP0 = join(ROOT, 'experiments', 'step0');
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i]!;
  if (a.startsWith('--')) { args.set(a.slice(2), process.argv[i + 1] && !process.argv[i + 1]!.startsWith('--') ? process.argv[++i]! : 'true'); }
}
const MODE = args.get('mode') ?? 'both';
const MODEL = args.get('model') ?? 'deepseek-v4.1-flash-mb';
const PROVIDER = args.get('provider') ?? 'modelbest';
const ONLY = args.get('only')?.split(',').map((x) => x.trim()).filter(Boolean) ?? null;
const LABEL = args.get('label') ?? new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const WAKE_TIMEOUT_MS = Number(args.get('timeout') ?? 15 * 60_000);

function readKey(): string {
  const p = join(ROOT, 'codex-key.md');
  if (!existsSync(p)) throw new Error('缺 codex-key.md（网关 key，不入库）');
  const m = /^key:\s*(\S+)/m.exec(readFileSync(p, 'utf8'));
  if (!m) throw new Error('codex-key.md 里没有 key: 行');
  return m[1]!;
}

function composeCharter(): string {
  const charter = readFileSync(join(ROOT, 'charter', 'charter.md'), 'utf8');
  const schema = readFileSync(join(ROOT, 'src', 'codex', 'schemas', 'decision-set.schema.json'), 'utf8');
  return `${charter}\n\n## 附录 A：DecisionSet JSON Schema\n\n最终回复必须是严格符合下面 schema 的一个 JSON 对象。\n\n\`\`\`json\n${schema}\n\`\`\`\n`;
}

function writeCodexHome(dir: string, charter: string): void {
  mkdirSync(dir, { recursive: true });
  const toml = `# 由 experiments/step0/run.ts 生成。密钥来自环境变量，不在此文件。
model = "${MODEL}"
model_provider = "${PROVIDER}"
model_reasoning_effort = "high"
sandbox_mode = "read-only"
approval_policy = "never"
developer_instructions = '''
${charter.replace(/'''/g, "''\\'")}
'''

[features]
hooks = false

[model_providers.modelbest]
name = "ModelBest LLM Center"
base_url = "https://llm-center.modelbest.co/v1"
env_key = "ANTEVORO_MODELBEST_API_KEY"
wire_api = "responses"
`;
  writeFileSync(join(dir, 'config.toml'), toml);
}

interface ExecResult { code: number | null; threadId: string | null; usage: Record<string, number> | null; errors: string[]; durationMs: number; timedOut: boolean }

function codexExec(cmdArgs: string[], prompt: string, env: NodeJS.ProcessEnv, eventsPath: string): Promise<ExecResult> {
  return new Promise((resolveP) => {
    const started = Date.now();
    const child = spawn('codex', cmdArgs, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const events: string[] = [];
    let threadId: string | null = null; let usage: Record<string, number> | null = null; const errors: string[] = [];
    let buf = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, WAKE_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        events.push(line);
        try {
          const ev = JSON.parse(line) as { type?: string; thread_id?: string; usage?: Record<string, number>; message?: string; item?: { type?: string; message?: string } };
          if (ev.type === 'thread.started' && ev.thread_id) threadId = ev.thread_id;
          if (ev.type === 'turn.completed' && ev.usage) usage = ev.usage;
          if (ev.type === 'error' && ev.message) errors.push(ev.message);
          if (ev.item?.type === 'error' && ev.item.message && !/Model metadata/.test(ev.item.message)) errors.push(ev.item.message);
        } catch { /* ignore */ }
      }
    });
    const stderr: string[] = [];
    child.stderr.on('data', (c: Buffer) => stderr.push(c.toString()));
    child.on('close', (code) => {
      clearTimeout(timer);
      writeFileSync(eventsPath, events.join('\n') + '\n');
      writeFileSync(eventsPath.replace(/events\.jsonl$/, 'stderr.log'), stderr.join('').replace(/sk-[A-Za-z0-9_-]+/g, 'sk-***'));
      resolveP({ code, threadId, usage, errors, durationMs: Date.now() - started, timedOut: Date.now() - started >= WAKE_TIMEOUT_MS });
    });
    child.stdin.end(prompt);
  });
}

async function runMode(mode: 'fresh' | 'persistent', files: string[], key: string): Promise<void> {
  const runDir = join(STEP0, 'runs', LABEL, mode);
  const outDir = join(STEP0, 'decisions', mode);
  mkdirSync(runDir, { recursive: true }); mkdirSync(outDir, { recursive: true });
  const charter = composeCharter();
  const codexHome = join(runDir, 'codex-home');
  writeCodexHome(codexHome, charter);
  const env = { ...process.env, CODEX_HOME: codexHome, ANTEVORO_MODELBEST_API_KEY: key };
  const selfNotes: Array<{ wakeId: string; ts: string; note: string }> = [];
  let rejected: Array<{ kind: string; why: string }> = [];
  let threadId: string | null = null;
  const persistentCwd = join(runDir, 'cwd');
  const summary: unknown[] = [];

  for (const path of files) {
    const nn = basename(path).slice(0, 2);
    const file: DigestFile = loadDigestFile(path);
    const wakeDir = join(runDir, nn); mkdirSync(wakeDir, { recursive: true });
    const cwd = mode === 'fresh' ? join(wakeDir, 'cwd') : persistentCwd;
    materializeCwd(cwd, file, charter);
    const prompt = renderPrompt(file, selfNotes.slice(-10), rejected);
    writeFileSync(join(wakeDir, 'prompt.md'), prompt);
    const outPath = join(wakeDir, 'out.json');
    const base = ['--json', '--skip-git-repo-check', '-o', outPath];
    let cmd: string[];
    if (mode === 'fresh') cmd = ['exec', ...base, '--ephemeral', '-C', cwd, '-'];
    else if (!threadId) cmd = ['exec', ...base, '-C', cwd, '-'];
    else cmd = ['exec', 'resume', threadId, ...base, '-'];
    process.stdout.write(`[${mode}] ${nn} ${file.digest.wakeId} … `);
    const r = await codexExec(cmd, prompt, env, join(wakeDir, 'events.jsonl'));
    if (mode === 'persistent' && !threadId && r.threadId) threadId = r.threadId;
    const raw = existsSync(outPath) ? readFileSync(outPath, 'utf8') : '';
    const v: ValidationResult = raw ? validateDecisionSet(raw, file.digest, file.snapshot) : { parsed: false, schemaOk: false, schemaErrors: ['没有输出'], decisions: [], selfNote: '', accepted: 0, rejected: 0 };
    let parsedSet: unknown = null;
    try { parsedSet = JSON.parse(raw.trim().replace(/^```(?:json)?/, '').replace(/```$/, '')); } catch { parsedSet = null; }
    const record = {
      wakeId: file.digest.wakeId, now: file.digest.now, mode, model: MODEL, provider: PROVIDER, label: LABEL, threadId: r.threadId,
      durationMs: r.durationMs, usage: r.usage, exitCode: r.code, timedOut: r.timedOut, errors: r.errors,
      validation: v, decisionSet: parsedSet, rawOutput: parsedSet ? undefined : raw,
      scenario: file.scenario, reason: file.digest.reason.triggers.map((t) => t.id),
    };
    writeFileSync(join(outDir, `${nn}.json`), JSON.stringify(record, null, 2) + '\n');
    summary.push({ nn, wakeId: file.digest.wakeId, ok: v.parsed && v.schemaOk, accepted: v.accepted, rejected: v.rejected, durationMs: r.durationMs, tokens: r.usage?.input_tokens ?? null, errors: r.errors.length });
    console.log(`${v.parsed ? (v.schemaOk ? 'ok' : 'schema✗') : 'parse✗'} 决定 ${v.accepted}+${v.rejected}拒 ${Math.round(r.durationMs / 1000)}s in=${r.usage?.input_tokens ?? '?'} out=${r.usage?.output_tokens ?? '?'}${r.errors.length ? ` errors=${r.errors.length}` : ''}`);
    if (v.selfNote) selfNotes.push({ wakeId: file.digest.wakeId, ts: file.digest.now, note: v.selfNote });
    rejected = v.decisions.filter((d) => !d.accepted).map((d) => ({ kind: d.kind, why: d.reason ?? '' }));
  }
  writeFileSync(join(runDir, 'summary.json'), JSON.stringify({ label: LABEL, mode, model: MODEL, wakes: summary }, null, 2) + '\n');
  cpSync(join(runDir, 'summary.json'), join(outDir, '_summary.json'));
}

async function main(): Promise<void> {
  const key = readKey();
  const digestDir = join(STEP0, 'digests');
  let files = readdirSync(digestDir).filter((f) => f.endsWith('.json')).sort().map((f) => join(digestDir, f));
  if (ONLY) files = files.filter((f) => ONLY.includes(basename(f).slice(0, 2)));
  if (!files.length) throw new Error('没有 digest 文件，先跑 pnpm step0:dataset');
  console.log(`模型 ${PROVIDER}/${MODEL}，${files.length} 份摘要，模式 ${MODE}，标签 ${LABEL}，CODEX_HOME 在 runs/ 下（不碰 ~/.codex）`);
  if (MODE === 'fresh' || MODE === 'both') await runMode('fresh', files, key);
  if (MODE === 'persistent' || MODE === 'both') await runMode('persistent', files, key);
}

main().catch((e) => { console.error(e); process.exit(1); });

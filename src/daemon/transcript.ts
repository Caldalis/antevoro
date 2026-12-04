import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { redactSecrets } from './scrub.ts';
import { textSimilarity } from '../shared/similarity.ts';

// 第 0 层（components-of-agent-memory）：每次唤醒的可核转录。不是完整上下文回放，是"原话和当时看到的东西"——
// 消息、工具调用与结果、沙箱里的命令，按 wake id 存在 wakes/<id>/transcript.jsonl，供整理时对照原文纠错、出问题时可查。
// 单条和整份都有上限；保留 60 天；密钥在写入前洗掉。

export const TRANSCRIPT_FILE = 'transcript.jsonl';
export const TRANSCRIPT_RETENTION_DAYS = 60;
const MAX_FIELD = 4000;
const MAX_TOTAL = 60_000;

export type TranscriptKind = 'wake' | 'input' | 'assistant' | 'tool' | 'command' | 'end' | 'truncated';

export interface TranscriptRecord {
  ts: string;
  kind: TranscriptKind;
  text?: string;
  reasons?: string[];
  flags?: Record<string, unknown>;
  tool?: string;
  args?: unknown;
  outcome?: string;
  command?: string;
  cwd?: string;
  exitCode?: number | null;
  output?: string | null;
  endedWith?: string;
}

const clip = (s: string, n = MAX_FIELD): string => {
  const t = redactSecrets(String(s ?? ''));
  return [...t].length > n ? `${[...t].slice(0, n).join('')}…（截断）` : t;
};

export function transcriptPath(wakesDir: string, wakeId: string): string {
  return join(wakesDir, wakeId, TRANSCRIPT_FILE);
}

export class WakeTranscript {
  private chars = 0;
  private full = false;
  private wakesDir: string;
  private wakeId: string;
  private now: () => Date;
  constructor(wakesDir: string, wakeId: string, now: () => Date = () => new Date()) {
    this.wakesDir = wakesDir; this.wakeId = wakeId; this.now = now;
  }

  start(input: { reasons: string[]; flags: Record<string, unknown> }): void {
    this.append({ ts: this.now().toISOString(), kind: 'wake', reasons: input.reasons.map((r) => clip(r, 1000)), flags: input.flags });
  }

  input(reasons: string[]): void {
    this.append({ ts: this.now().toISOString(), kind: 'input', reasons: reasons.map((r) => clip(r, 1000)) });
  }

  assistant(text: string): void {
    this.append({ ts: this.now().toISOString(), kind: 'assistant', text: clip(text) });
  }

  tool(tool: string, args: unknown, outcome: string, result: string): void {
    this.append({ ts: this.now().toISOString(), kind: 'tool', tool, args: clip(JSON.stringify(args ?? null), 1000), outcome, text: clip(result) });
  }

  command(c: { command: string; cwd: string; exitCode: number | null; output: string | null }): void {
    this.append({ ts: this.now().toISOString(), kind: 'command', command: clip(c.command, 1000), cwd: c.cwd, exitCode: c.exitCode, output: clip(c.output ?? '') });
  }

  end(endedWith: string, outcome: string): void {
    this.append({ ts: this.now().toISOString(), kind: 'end', endedWith, text: clip(outcome) });
  }

  private append(rec: TranscriptRecord): void {
    if (this.full) return;
    const line = JSON.stringify(rec);
    if (this.chars + line.length > MAX_TOTAL) {
      this.full = true;
      try {
        mkdirSync(join(this.wakesDir, this.wakeId), { recursive: true });
        appendFileSync(transcriptPath(this.wakesDir, this.wakeId), JSON.stringify({ ts: this.now().toISOString(), kind: 'truncated', text: `已达单次唤醒上限 ${MAX_TOTAL} 字符，后面的不再记` }) + '\n');
      } catch { /* 转录不能影响唤醒 */ }
      return;
    }
    try {
      mkdirSync(join(this.wakesDir, this.wakeId), { recursive: true });
      appendFileSync(transcriptPath(this.wakesDir, this.wakeId), line + '\n');
      this.chars += line.length;
    } catch { /* 转录不能影响唤醒 */ }
  }
}

export function readTranscript(wakesDir: string, wakeId: string): TranscriptRecord[] {
  const p = transcriptPath(wakesDir, wakeId);
  if (!existsSync(p)) return [];
  try {
    return readFileSync(p, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line) as TranscriptRecord]; } catch { return []; }
    });
  } catch { return []; }
}

const recordText = (r: TranscriptRecord): string => {
  const args = typeof r.args === 'string' ? r.args : '';
  return [r.text ?? '', r.output ?? '', r.command ?? '', (r.reasons ?? []).join('\n'), args].filter(Boolean).join('\n');
};

// 在转录里找和这条记忆最像的一段：整理时拿它对照原文，而不是只看唤醒结局
export function transcriptExcerpt(wakesDir: string, wakeId: string, needle: string, min = 0.15): string | null {
  let best: { text: string; score: number } | null = null;
  for (const r of readTranscript(wakesDir, wakeId)) {
    const text = recordText(r);
    if (!text.trim()) continue;
    const score = textSimilarity(needle, text);
    if (!best || score > best.score) best = { text, score };
  }
  return best && best.score >= min ? best.text.slice(0, 500) : null;
}

// 只删转录文件，不动唤醒目录里的摘要与回放产物
export function pruneTranscripts(wakesDir: string, now: Date, days = TRANSCRIPT_RETENTION_DAYS): number {
  if (!existsSync(wakesDir)) return 0;
  const cutoff = now.getTime() - days * 86_400_000;
  let removed = 0;
  for (const id of readdirSync(wakesDir)) {
    const p = transcriptPath(wakesDir, id);
    try {
      if (existsSync(p) && statSync(p).mtimeMs < cutoff) { unlinkSync(p); removed++; }
    } catch { /* 下次再删 */ }
  }
  return removed;
}

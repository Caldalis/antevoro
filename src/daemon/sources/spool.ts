import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SignalBus } from '../bus.ts';
import type { Salience, Signal } from '../../shared/types.ts';

// 外部进程（CLI、shell 钩子）投递信号的落点：它们只写文件，daemon 每拍收走送进总线，仍是唯一写库者。
// unix socket 接口做出来之前先用这个。

const SOURCES: ReadonlyArray<Signal['source']> = [
  'clock', 'fs', 'git', 'ci', 'user', 'hand', 'codex', 'perception', 'script', 'system',
];
let spoolSigSeq = 0;

export type SpoolSignal = Pick<Signal, 'source' | 'type' | 'summary' | 'salience'> & { key?: string };

// 用户对收件箱条目的反应。CLI 只负责把序号换成条目 id；校验和执行全在 daemon。
export interface ReactRequest {
  kind: 'react';
  id: string;
  picks: Array<{ itemId: string; reaction: string; text?: string }>;
  note: string;
}

// 用户立目标：一句话就是确认
export interface GoalAddRequest { kind: 'goal_add'; id: string; statement: string }

// 用户撤销一次已落地的决定；itemId 不给就是最近一次
export interface UndoRequest { kind: 'undo'; id: string; itemId: string | null; note: string }

// 用户直接改目标账本：权威等级、状态
export interface GoalPatchRequest { kind: 'goal_patch'; id: string; goalId: string; authority: Record<string, string> | null; scope?: { capability: string; scope: Record<string, unknown> } | null; state: string | null; note: string }

// R3 的单独确认：CLI 打印完配方、改动与对手意见、再读到一次 Y 之后才写
export interface ConfirmRequest { kind: 'confirm'; id: string; itemId: string; now?: boolean }

// 用户直接改守卫值（权威上限、安静时段这类）：键名按 GuardValues，值是 JSON
export interface GuardSetRequest { kind: 'guard_set'; id: string; values: Record<string, unknown>; note: string }

// 回放一次唤醒（§11）：同一份摘要在临时线程重跑，工具 dry-run；可换章程、换模型
export interface ReplayRequest { kind: 'replay'; id: string; wakeId: string; charterPath: string | null; model: string | null; seed: 'fork' | 'fresh' | null }

export interface PerceptionGrantRequest { kind: 'perception_grant'; id: string; what?: 'browser' | 'accessibility' }
// 紧急停止与解除（architecture §11）：停全部手、打断心智、不再唤醒，直到 resume
export interface HaltRequest { kind: 'halt'; id: string; why: string }
export interface ResumeRequest { kind: 'resume'; id: string }

// 用户说一句并等这次唤醒的结果（D75）；wait 为 false 就只投递
export interface TellRequest { kind: 'tell'; id: string; text: string; wait: boolean }

export type SpoolRequest = ReactRequest | GoalAddRequest | UndoRequest | GoalPatchRequest | ConfirmRequest | ReplayRequest | GuardSetRequest | PerceptionGrantRequest | HaltRequest | ResumeRequest | TellRequest;

// 只能在 daemon 在线时经 socket 同步执行的请求，禁止离线写入或从 spool 执行
export const LIVE_ONLY_REQUEST_KINDS: ReadonlySet<SpoolRequest['kind']> = new Set([
  'confirm', 'resume', 'perception_grant', 'undo', 'replay', 'tell',
]);

// 先写临时文件再改名，读的一方不会读到半截
export function writeAtomic(path: string, body: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, body);
  renameSync(tmp, path);
}

function spoolName(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function writeSpool(dir: string, s: SpoolSignal): string {
  mkdirSync(dir, { recursive: true });
  const name = spoolName();
  writeAtomic(join(dir, `${name}.json`), JSON.stringify(s));
  return name;
}

export function writeSpoolRequest(dir: string, req: Omit<ReactRequest, 'id'> | Omit<GoalAddRequest, 'id'> | Omit<UndoRequest, 'id'> | Omit<GoalPatchRequest, 'id'> | Omit<ConfirmRequest, 'id'> | Omit<ReplayRequest, 'id'> | Omit<GuardSetRequest, 'id'> | Omit<PerceptionGrantRequest, 'id'> | Omit<HaltRequest, 'id'> | Omit<ResumeRequest, 'id'> | Omit<TellRequest, 'id'>): string {
  if (LIVE_ONLY_REQUEST_KINDS.has(req.kind)) {
    throw new Error(`Request kind "${req.kind}" requires a live daemon and cannot be queued in spool/`);
  }
  mkdirSync(dir, { recursive: true });
  const id = spoolName();
  writeAtomic(join(dir, `${id}.json`), JSON.stringify({ ...req, id }));
  return id;
}

// daemon 对请求的回执放这里，CLI 读完即删
export const repliesDir = (spoolDir: string): string => join(spoolDir, 'replies');

export class SpoolSource {
  private dir: string;
  private bus: SignalBus;
  private onRequest: ((r: SpoolRequest) => void) | null;

  constructor(dir: string, bus: SignalBus, onRequest: ((r: SpoolRequest) => void) | null = null) {
    this.dir = dir;
    this.bus = bus;
    this.onRequest = onRequest;
    mkdirSync(repliesDir(dir), { recursive: true });
  }

  poll(): number {
    let n = 0;
    for (const f of readdirSync(this.dir).filter(f => f.endsWith('.json')).sort()) {
      const path = join(this.dir, f);
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
        if (raw && typeof raw.kind === 'string' && raw.kind in PARSERS) {
          const kind = raw.kind as SpoolRequest['kind'];
          if (LIVE_ONLY_REQUEST_KINDS.has(kind)) {
            console.warn(`[spool] 拒绝从离线队列执行仅在线请求 ${kind} (${f})`);
            continue;
          }
          const req = PARSERS[kind]!(raw);
          if (req && this.onRequest) this.onRequest(req);
          else console.warn(`[spool] 丢弃无法处理的请求 ${f}`);
          n++;
          continue;
        }
        const sig = toSignal(raw, f);
        if (sig) {
          this.bus.emit(sig);
          n++;
        } else {
          console.warn(`[spool] 丢弃格式不对的信号 ${f}`);
        }
      } catch (e) {
        console.warn(`[spool] 读取 ${f} 失败：`, e);
      } finally {
        rmSync(path, { force: true });
      }
    }
    return n;
  }
}

// socket 与 spool 共用同一套解析：socket 来的请求也要过这一道
export function parseRequest(raw: Record<string, unknown>): SpoolRequest | null {
  if (typeof raw.kind !== 'string' || !(raw.kind in PARSERS)) return null;
  return PARSERS[raw.kind as keyof typeof PARSERS]!(raw);
}
export function parseSignal(raw: unknown): SpoolSignal | null {
  const s = toSignal(raw, 'sock');
  return s ? { source: s.source, type: s.type, summary: s.summary, salience: s.salience, ...(s.key ? { key: s.key } : {}) } : null;
}

const PARSERS: Record<SpoolRequest['kind'], (r: Record<string, unknown>) => SpoolRequest | null> = {
  react: toReactRequest, goal_add: toGoalAddRequest, undo: toUndoRequest, goal_patch: toGoalPatchRequest, confirm: toConfirmRequest, replay: toReplayRequest, guard_set: toGuardSetRequest,
  perception_grant: (r) => (typeof r.id === 'string' && /^[\w-]+$/.test(r.id) ? { kind: 'perception_grant', id: r.id, what: r.what === 'accessibility' ? 'accessibility' : 'browser' } : null),
  halt: (r) => (typeof r.id === 'string' && /^[\w-]+$/.test(r.id) ? { kind: 'halt', id: r.id, why: typeof r.why === 'string' ? r.why.slice(0, 500) : '' } : null),
  resume: (r) => (typeof r.id === 'string' && /^[\w-]+$/.test(r.id) ? { kind: 'resume', id: r.id } : null),
  tell: (r) => (typeof r.id === 'string' && /^[\w-]+$/.test(r.id) && typeof r.text === 'string' && r.text.trim() ? { kind: 'tell', id: r.id, text: r.text.trim().slice(0, 2000), wait: r.wait !== false } : null),
};

function toReactRequest(r: Record<string, unknown>): ReactRequest | null {
  if (typeof r.id !== 'string' || !/^[\w-]+$/.test(r.id) || !Array.isArray(r.picks)) return null;
  const picks: ReactRequest['picks'] = [];
  for (const p of r.picks as unknown[]) {
    const x = p as Record<string, unknown>;
    if (!x || typeof x.itemId !== 'string' || typeof x.reaction !== 'string') return null;
    picks.push({
      itemId: x.itemId,
      reaction: x.reaction.slice(0, 8),
      ...(typeof x.text === 'string' ? { text: x.text.slice(0, 2000) } : {}),
    });
  }
  return { kind: 'react', id: r.id, picks, note: typeof r.note === 'string' ? r.note.slice(0, 2000) : '' };
}

function toGoalAddRequest(r: Record<string, unknown>): GoalAddRequest | null {
  if (typeof r.id !== 'string' || !/^[\w-]+$/.test(r.id) || typeof r.statement !== 'string' || !r.statement.trim()) return null;
  return { kind: 'goal_add', id: r.id, statement: r.statement.trim().slice(0, 500) };
}

function toUndoRequest(r: Record<string, unknown>): UndoRequest | null {
  if (typeof r.id !== 'string' || !/^[\w-]+$/.test(r.id)) return null;
  return { kind: 'undo', id: r.id, itemId: typeof r.itemId === 'string' && r.itemId ? r.itemId.slice(0, 80) : null, note: typeof r.note === 'string' ? r.note.slice(0, 2000) : '' };
}

function toGoalPatchRequest(r: Record<string, unknown>): GoalPatchRequest | null {
  if (typeof r.id !== 'string' || !/^[\w-]+$/.test(r.id) || typeof r.goalId !== 'string') return null;
  const authority = r.authority && typeof r.authority === 'object' ? Object.fromEntries(Object.entries(r.authority as Record<string, unknown>).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k.slice(0, 40), String(v).slice(0, 4)])) : null;
  const sc = r.scope && typeof r.scope === 'object' && typeof (r.scope as Record<string, unknown>).capability === 'string' && (r.scope as Record<string, unknown>).scope && typeof (r.scope as Record<string, unknown>).scope === 'object'
    ? { capability: String((r.scope as Record<string, unknown>).capability).slice(0, 40), scope: (r.scope as Record<string, unknown>).scope as Record<string, unknown> } : null;
  return { kind: 'goal_patch', id: r.id, goalId: r.goalId.slice(0, 80), authority, scope: sc, state: typeof r.state === 'string' ? r.state.slice(0, 20) : null, note: typeof r.note === 'string' ? r.note.slice(0, 2000) : '' };
}

function toConfirmRequest(r: Record<string, unknown>): ConfirmRequest | null {
  if (typeof r.id !== 'string' || !/^[\w-]+$/.test(r.id) || typeof r.itemId !== 'string' || !r.itemId) return null;
  return { kind: 'confirm', id: r.id, itemId: r.itemId.slice(0, 80), now: r.now === true };
}

function toSignal(raw: unknown, file: string): Signal | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.source !== 'string' || !SOURCES.includes(r.source as Signal['source'])) return null;
  if (typeof r.type !== 'string' || typeof r.summary !== 'string' || !r.summary.trim()) return null;
  const sal = Number(r.salience);
  if (![0, 1, 2, 3].includes(sal)) return null;
  return {
    id: `spool-${file.replace(/\.json$/, '')}-${Date.now().toString(36)}-${spoolSigSeq++}`,
    ts: new Date().toISOString(),
    source: r.source as Signal['source'],
    type: r.type,
    ...(typeof r.key === 'string' ? { key: r.key } : {}),
    summary: r.summary.slice(0, 2000),
    salience: sal as Salience,
  };
}

function toReplayRequest(r: Record<string, unknown>): ReplayRequest | null {
  if (typeof r.id !== 'string' || !/^[\w-]+$/.test(r.id) || typeof r.wakeId !== 'string' || !/^wake-[\w-]+$/.test(r.wakeId)) return null;
  return { kind: 'replay', id: r.id, wakeId: r.wakeId, charterPath: typeof r.charterPath === 'string' && r.charterPath ? r.charterPath.slice(0, 1000) : null, model: typeof r.model === 'string' && r.model ? r.model.slice(0, 100) : null, seed: r.seed === 'fork' || r.seed === 'fresh' ? r.seed : null };
}

function toGuardSetRequest(r: Record<string, unknown>): GuardSetRequest | null {
  if (typeof r.id !== 'string' || !/^[\w-]+$/.test(r.id) || !r.values || typeof r.values !== 'object' || Array.isArray(r.values)) return null;
  const values = Object.fromEntries(Object.entries(r.values as Record<string, unknown>).filter(([k]) => /^[a-zA-Z]\w{0,40}$/.test(k)));
  if (!Object.keys(values).length) return null;
  return { kind: 'guard_set', id: r.id, values, note: typeof r.note === 'string' ? r.note.slice(0, 2000) : '' };
}

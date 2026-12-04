import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import type { Store } from '../store/repo.ts';
import type { MemoryEntry } from '../shared/types.ts';
import { textSimilarity } from '../shared/similarity.ts';
import { statusAsOf } from './memory.ts';
import { transcriptExcerpt } from './transcript.ts';

// 记忆的账（product-design §3.5 记忆清洁）：身体只算事实，不归档、不改可信度，归档与取代是心智整理时的判断。
// 六件：久没回想且可信度低的；来源引用已不存在的；同一标签下疑似矛盾的候选对；取代链；易过期却久没核对的；体积。
// 另附证据摘录：带来源引用的记忆配上它引用的那条记录的原文，整理时拿笔记对照原文纠错（dreaming 的核心动作）。

export interface MemoryReview {
  stale: Array<{ id: string; layer: MemoryEntry['layer']; confidence: number; idleDays: number }>;
  dangling: Array<{ id: string; ref: string; why: string }>;
  conflicts: Array<{ tag: string; a: string; b: string; why: string }>;
  chains: Array<{ id: string; versions: number; since: string }>;
  volatile: Array<{ id: string; text: string; days: number; verifiedAt: string | null }>;
  volatileCandidates: Array<{ id: string; text: string; why: string }>;
  unsupportedUserSaid: Array<{ id: string; text: string; sourceType: string; createdAt: string }>;
  evidence: Array<{ id: string; ref: string; note: string; source: string }>;
  volume: { facts: number; experiences: number; superseded: number; archived: number; neverRecalled: number; episodes: number; signals: number; toolCalls: number; activityMinutes: number; dbMb: number };
  lines: string[];
}

const STALE_DAYS = 30;
const STALE_CONFIDENCE = 0.7;
const VOLATILE_DAYS = 14;
const EVIDENCE_CAP = 12;
const VOLATILE_SIGNALS: Array<{ re: RegExp; weight: number }> = [
  { re: /(还没|尚未|待定|预计|截止|deadline|下周[一二三四五六日天]?|下个?月|本月|这个月|月底|年底|临时结论)/gi, weight: 2 },
  { re: /(额度|预算|剩余|余额)/g, weight: 2 },
  { re: /(?:^|[^0-9A-Za-z])v?\d+\.\d+(?:\.\d+)?(?:[^0-9A-Za-z]|$)/g, weight: 1 },
  { re: /\bPR\s*#?\d+|\bissue\s*#?\d+/gi, weight: 1 },
];
const USER_SIGNAL_TYPES = new Set(['user.told', 'user.reacted']);
const ID_RE = /\b(mem|hand|item|ep|wake|goal|trg)-[a-z0-9]+(?:-[a-z0-9]+)?\b/g;
const PATH_RE = /(?:^|[\s,，、;；(（「"'`])((?:~|\/|\.{1,2}\/)?[\w.@-]+(?:\/[\w.@-]+)+)/g;
const NEGATION = /(不再|没有|并非|不是|无法|未|没|非|不)/g;

// asOf：回放时按原唤醒那一刻看（之后记的不出现，之后才被取代或归档的还活着）
export function reviewMemory(store: Store, now: Date, roots: string[] = [], asOf: string | null = null, wakesDir: string | null = null): MemoryReview {
  const nowMs = now.getTime();
  const all = store.listMemory({ status: ['active', 'superseded', 'archived'] }).map((m) => (asOf ? { m, st: statusAsOf(store, m, asOf) } : { m, st: m.status })).filter((x) => x.st !== null);
  const active = all.filter((x) => x.st === 'active').map((x) => x.m);
  const superseded = all.filter((x) => x.st === 'superseded').map((x) => x.m);
  const archived = all.filter((x) => x.st === 'archived').map((x) => x.m);

  const stale: MemoryReview['stale'] = [];
  for (const m of active) {
    const idleDays = (nowMs - new Date(m.lastRecalledAt ?? m.createdAt).getTime()) / 86_400_000;
    if (m.volatile) continue;   // 易过期的另有一条账，不混进"久没回想"
    if (idleDays >= STALE_DAYS && m.confidence < STALE_CONFIDENCE) stale.push({ id: m.id, layer: m.layer, confidence: m.confidence, idleDays: Math.floor(idleDays) });
  }
  stale.sort((a, b) => b.idleDays - a.idleDays);

  const volatile: MemoryReview['volatile'] = [];
  for (const m of active) {
    if (!m.volatile) continue;
    const days = Math.floor((nowMs - new Date(m.verifiedAt ?? m.createdAt).getTime()) / 86_400_000);
    if (days < VOLATILE_DAYS) continue;
    volatile.push({ id: m.id, text: m.text.slice(0, 160), days, verifiedAt: m.verifiedAt ?? null });
  }
  volatile.sort((a, b) => b.days - a.days);

  // 存量回填：只给高置信的候选（时间词、预算词、版本号、PR 号打分），标不标仍是心智的判断
  const volatileCandidates: MemoryReview['volatileCandidates'] = active
    .filter((m) => !m.volatile)
    .map((m) => ({ m, v: volatileScore(m.text) }))
    .filter((x) => x.v.score >= 3)
    .sort((a, b) => b.v.score - a.v.score || b.m.createdAt.localeCompare(a.m.createdAt))
    .map((x) => ({ id: x.m.id, text: x.m.text.slice(0, 160), why: [...new Set(x.v.hits)].slice(0, 3).join('/').slice(0, 24) }));

  // 信任审计：声称 user_said，但创建前后 24 小时找不到用户说过话或做过反应的记录。只列，不拦截
  const since30 = new Date(nowMs - 30 * 86_400_000).toISOString();
  const eps = store.listEpisodes({ since: since30, until: asOf ?? undefined, kinds: ['signal', 'edit', 'reaction'], limit: 5000 });
  const userEps = eps.filter((e) => (e.kind === 'signal' && USER_SIGNAL_TYPES.has(String(e.meta?.type ?? ''))) || e.kind === 'edit' || e.kind === 'reaction');
  const userTimes = userEps.map((e) => Date.parse(e.ts)).filter((x) => Number.isFinite(x));
  const userIds = new Set(userEps.map((e) => e.id));
  const unsupportedUserSaid: MemoryReview['unsupportedUserSaid'] = [];
  for (const m of active) {
    if (m.sourceType !== 'user_said' && m.sourceType !== 'user_edited') continue;
    const created = Date.parse(m.createdAt);
    if (!Number.isFinite(created) || created < nowMs - 30 * 86_400_000) continue;   // 更早的没法用近 30 天的记录核
    if ((m.sourceRef?.match(ID_RE) ?? []).some((id) => userIds.has(id))) continue;
    if (userTimes.some((t) => t >= created - 86_400_000 && t <= created + 2 * 3_600_000)) continue;
    unsupportedUserSaid.push({ id: m.id, text: m.text.slice(0, 160), sourceType: m.sourceType, createdAt: m.createdAt });
  }
  unsupportedUserSaid.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const dangling: MemoryReview['dangling'] = [];
  for (const m of active) for (const d of checkRef(store, m, roots)) dangling.push({ id: m.id, ref: d.ref, why: d.why });

  const conflicts = findConflicts(active);

  // 证据摘录：带库内引用的记忆配上原记录，整理时对照原文纠错。只给还没核对过的，给过的不再重复
  const evidence: MemoryReview['evidence'] = [];
  for (const m of active) {
    if (evidence.length >= EVIDENCE_CAP) break;
    if (!m.sourceRef?.trim()) continue;
    if (m.verifiedAt && nowMs - new Date(m.verifiedAt).getTime() < 30 * 86_400_000) continue;   // 近一个月核对过的不再重复
    const hit = noteEvidence(store, m.sourceRef, m.text, wakesDir);
    if (hit) evidence.push({ id: m.id, ref: hit.id, note: hit.text.slice(0, 300), source: m.sourceRef.slice(0, 120) });
  }

  const chains: MemoryReview['chains'] = [];
  for (const m of active) {
    if (!m.supersedes) continue;
    let versions = 1; let since = m.createdAt; let cur: string | null = m.supersedes; const seen = new Set<string>([m.id]);
    while (cur && !seen.has(cur)) { seen.add(cur); const o = store.getMemory(cur); if (!o) break; versions++; since = o.createdAt; cur = o.supersedes; }
    chains.push({ id: m.id, versions, since });
  }
  chains.sort((a, b) => b.versions - a.versions);

  const volume: MemoryReview['volume'] = {
    facts: active.filter((m) => m.layer === 'fact').length, experiences: active.filter((m) => m.layer === 'experience').length,
    superseded: superseded.length, archived: archived.length, neverRecalled: active.filter((m) => m.recallCount === 0).length,
    episodes: store.countRows('episodes'), signals: store.countRows('signals'), toolCalls: store.countRows('tool_calls'), activityMinutes: store.countRows('activity'),
    dbMb: Math.round((store.dbSizeBytes() / 1_048_576) * 10) / 10,
  };

  const lines: string[] = [];
  if (volatile.length) lines.push(`易过期、久没核对：${volatile.slice(0, 8).map((v) => `${v.id}（上次核对 ${v.verifiedAt ? `${v.days} 天前` : '从没核对过'}）「${v.text.slice(0, 60)}」`).join('；')}${volatile.length > 8 ? ` …共 ${volatile.length} 条` : ''}。这些会随时间变：拿证据重核，仍成立就 verify_memory，变了就 remember(supersedes)`);
  if (stale.length) lines.push(`久没回想：${stale.length} 条超过 ${STALE_DAYS} 天没被回想且可信度低于 ${STALE_CONFIDENCE}：${stale.slice(0, 8).map((s) => `${s.id}（${s.layer} ${s.confidence}，${s.idleDays} 天）`).join('、')}${stale.length > 8 ? ' …' : ''}。还成立就降可信度，不成立就 forget`);
  if (dangling.length) lines.push(`来源失效：${dangling.slice(0, 8).map((d) => `${d.id} 的来源 ${d.ref}（${d.why}）`).join('；')}${dangling.length > 8 ? ` …共 ${dangling.length} 处` : ''}。证据没了不等于事实错了：能重新核实就核实并换来源，不能就降可信度`);
  if (conflicts.length) lines.push(`疑似矛盾（同一标签下文字相近但有否定或数字不同，是候选不是结论）：${conflicts.slice(0, 6).map((c) => `「${c.tag}」${c.a} 与 ${c.b}（${c.why}）`).join('；')}。取代一条、都保留并说清条件、或问用户`);
  if (chains.length) lines.push(`取代链：${chains.slice(0, 5).map((c) => `${c.id} 已是第 ${c.versions} 版（最早 ${c.since.slice(0, 10)}）`).join('、')}${chains.length > 5 ? ` …共 ${chains.length} 条` : ''}。改过多次的事实看最新一版是否仍成立`);
  if (evidence.length) lines.push(`证据摘录（对照原文，别只凭笔记；来源对不上就是笔记该改）：${evidence.slice(0, 6).map((e) => `${e.id} 引自 ${e.ref}：「${e.note.replace(/\s+/g, ' ').slice(0, 120)}」`).join('；')}${evidence.length > 6 ? ` …共 ${evidence.length} 条` : ''}`);
  if (unsupportedUserSaid.length) lines.push(`没有佐证的"你说"：${unsupportedUserSaid.slice(0, 6).map((u) => `${u.id}（${u.sourceType}）「${u.text.slice(0, 50)}」`).join('；')}${unsupportedUserSaid.length > 6 ? ` …共 ${unsupportedUserSaid.length} 条` : ''}。这些声称是用户亲口说的，但创建前后 24 小时没有终端/飞书消息、反应或编辑记录：可能是把邮件、网页或转述记成了用户的话。核对来源，说不清就 remember(supersedes) 改成 observed/web 并写清出处`);
  if (volatileCandidates.length) lines.push(`高置信的易过期候选（样本，深整理仍要逐主题扫）：${volatileCandidates.slice(0, 6).map((v) => `${v.id}（${v.why}）「${v.text.slice(0, 50)}」`).join('；')}${volatileCandidates.length > 6 ? ` …共 ${volatileCandidates.length} 条` : ''}。真会随时间变的用 update_memory 标上，确认稳定的不动`);
  if (!volatile.length && !volatileCandidates.length && !stale.length && !dangling.length && !conflicts.length && !unsupportedUserSaid.length) lines.push('没有易过期的、没有久没回想的、没有失效的来源、没有疑似矛盾的候选对、没有无佐证的"你说"');
  lines.push(`体积：事实 ${volume.facts}、经验 ${volume.experiences}、被取代 ${volume.superseded}、归档 ${volume.archived}，从没被回想过的 ${volume.neverRecalled}；经历 ${volume.episodes} 条、信号 ${volume.signals}、工具调用 ${volume.toolCalls}、活动账 ${volume.activityMinutes} 分钟；库 ${volume.dbMb} MB`);
  return { stale, dangling, conflicts, chains, volatile, volatileCandidates, unsupportedUserSaid, evidence, volume, lines };
}

// 易过期打分：只看前 200 字，避免长文尾部的版本号/日期把稳定笔记误判成候选
function volatileScore(text: string): { score: number; hits: string[] } {
  const head = [...text].slice(0, 200).join('');
  let score = 0;
  const hits: string[] = [];
  for (const { re, weight } of VOLATILE_SIGNALS) {
    const found = [...head.matchAll(re)].map((m) => m[0].trim()).filter(Boolean);
    if (!found.length) continue;
    score += Math.min(2, found.length) * weight;
    hits.push(...found);
  }
  return { score, hits };
}

// 来源引用是自由文本：从里面挑出能机械核对的东西（库里的 id、文件路径），其余（URL、一句话）不判
function checkRef(store: Store, m: MemoryEntry, roots: string[]): Array<{ ref: string; why: string }> {
  const ref = m.sourceRef ?? '';
  if (!ref.trim()) return [];
  const out: Array<{ ref: string; why: string }> = [];
  for (const id of new Set(ref.match(ID_RE) ?? [])) {
    if (id === m.supersedes || id === m.id) continue;   // 引用自己取代的那条是版本链，不是失效
    const why = idStatus(store, id);
    if (why) out.push({ ref: id, why });
  }
  for (const match of ref.matchAll(PATH_RE)) {
    const p = match[1]!;
    if (/^(https?|file):/.test(ref.slice(Math.max(0, match.index - 8), match.index + 8))) continue;
    if (!looksLikeFile(p)) continue;
    if (!pathExists(p, roots)) out.push({ ref: p, why: isAbsolute(expand(p)) ? '文件不在了' : '工作区里找不到' });
  }
  return out;
}

// 来源引用里第一个能在库里找到的记录：用来给整理附上原文。URL 和自由文本不判。
// wake 引用先到那次唤醒的转录里找和笔记最像的一段（原话/当时看到的东西），找不到再退回唤醒结局
const EVIDENCE_KINDS = new Set(['ep', 'hand', 'item', 'wake', 'mem']);
function noteEvidence(store: Store, ref: string, needle = '', wakesDir: string | null = null): { id: string; text: string } | null {
  for (const m of ref.match(ID_RE) ?? []) {
    if (!EVIDENCE_KINDS.has(m.split('-')[0]!)) continue;
    const kind = m.split('-')[0];
    if (kind === 'wake' && wakesDir) {
      const quote = transcriptExcerpt(wakesDir, m, needle);
      if (quote?.trim()) return { id: m, text: quote };
    }
    const text = kind === 'ep' ? store.getEpisode(m)?.text
      : kind === 'hand' ? store.getHand(m)?.report
        : kind === 'item' ? store.getItem(m)?.detail
          : kind === 'wake' ? store.getWake(m)?.outcome
            : store.getMemory(m)?.text;
    if (text?.trim()) return { id: m, text };
  }
  return null;
}

function idStatus(store: Store, id: string): string | null {
  const kind = id.split('-')[0];
  if (kind === 'mem') { const o = store.getMemory(id); return !o ? '记忆不存在' : o.status === 'active' ? null : `来源记忆已${o.status === 'superseded' ? '被取代' : '归档'}`; }
  if (kind === 'item') { const o = store.getItem(id); return !o ? '条目不存在' : o.status === 'dropped' ? '来源条目已撤' : null; }
  if (kind === 'hand') return store.getHand(id) ? null : '手的记录不存在';
  if (kind === 'ep') return store.getEpisode(id) ? null : '经历不存在';
  if (kind === 'wake') return store.getWake(id) ? null : '唤醒记录不存在';
  if (kind === 'goal') return store.getGoal(id) ? null : '目标不存在';
  if (kind === 'trg') return store.listTriggers().some((t) => t.id === id) ? null : '触发器不存在';
  return null;
}

const expand = (p: string) => p.replace(/^~(?=$|\/)/, homedir());
// "status/diff" 这类两段无后缀的词组不当路径：只认绝对路径、点开头、三段以上或末段带后缀的
function looksLikeFile(p: string): boolean {
  if (/^(~|\/|\.)/.test(p)) return true;
  const segs = p.split('/');
  return segs.length >= 3 || /\.\w{1,8}$/.test(segs.at(-1) ?? '');
}
// 相对路径按工作区根找；"corporate-web/CLAUDE.md" 这种带着根目录名的也认
function pathExists(p: string, roots: string[]): boolean {
  const e = expand(p);
  if (isAbsolute(e)) return existsSync(e);
  return roots.some((r) => existsSync(join(r, e)) || (e.startsWith(basename(r) + '/') && existsSync(join(dirname(r), e))));
}

// 同一标签下两两比：三元组 Jaccard 够高，且否定词数或数字不同（或相似到几乎重复）。只给候选，判断是心智的
function findConflicts(active: MemoryEntry[]): MemoryReview['conflicts'] {  const byTag = new Map<string, MemoryEntry[]>();
  for (const m of active) for (const t of m.tags) { if (!byTag.has(t)) byTag.set(t, []); byTag.get(t)!.push(m); }
  const out: MemoryReview['conflicts'] = [];
  const seen = new Set<string>();
  for (const [tag, ms] of byTag) {
    const group = ms.slice(0, 60);
    for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
      const a = group[i]!, b = group[j]!;
      const key = [a.id, b.id].sort().join('|');
      if (seen.has(key)) continue;
      const sim = textSimilarity(a.text, b.text);
      if (sim < 0.3) continue;
      const negA = (a.text.match(NEGATION) ?? []).length, negB = (b.text.match(NEGATION) ?? []).length;
      const numA = new Set(a.text.match(/\d+(?:\.\d+)*/g) ?? []), numB = new Set(b.text.match(/\d+(?:\.\d+)*/g) ?? []);
      const numbersDiffer = numA.size > 0 && numB.size > 0 && ([...numA].some((n) => !numB.has(n)) || [...numB].some((n) => !numA.has(n)));
      const why = negA !== negB ? '一条多了否定' : numbersDiffer ? '数字不同' : sim >= 0.6 ? '几乎重复' : null;
      if (!why) continue;
      seen.add(key);
      out.push({ tag, a: a.id, b: b.id, why });
    }
  }
  return out;
}


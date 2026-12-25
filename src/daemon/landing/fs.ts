import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FsApplyRecipe, FsRestoreUndo, LandResult, UndoResult } from './types.ts';
import { sha256File } from '../copydir.ts';

// fs.apply（architecture-v3 §7.3）：把手在副本里改好的文件搬回原目录。R1。
// 校验：原目录里要动的文件和建副本时一样（用户没碰过）；落地前把要覆盖、要删的文件快照到 snapshotDir，撤销即还原；后置条件是搬过去的文件哈希一致。
// 每个文件落地后该是什么样记在撤销说明里，不往快照目录写：那里放的是用户的文件，什么名字都可能撞；同一只手分几批交付也共用那个目录。

type Entry = FsRestoreUndo['files'][number];
// 旧版把落地后的哈希记在快照目录的这个文件里
const OLD_RECORD = 'applied.json';
type OldRecord = { applied?: Record<string, string>; deleted?: string[] } | null;

// 这个位置现在是什么：文件的哈希；没有是 null；读不了（成了目录、没权限）是空串，和谁都对不上
const stateOf = (p: string): string | null => { if (!existsSync(p)) return null; try { return sha256File(p); } catch { return ''; } };
const put = (src: string, dst: string): void => { mkdirSync(dirname(dst), { recursive: true }); copyFileSync(src, dst); };
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function landFsApply(r: FsApplyRecipe): LandResult {
  if (!existsSync(r.from)) return { ok: false, why: `副本 ${r.from} 不在了` };
  if (!existsSync(r.to)) return { ok: false, why: `目标目录 ${r.to} 不在了` };
  const replaced = [...r.modified, ...r.deleted];
  const total = replaced.length + r.created.length;
  if (!total) return { ok: false, why: '没有要搬的文件' };
  // 用户动过的文件不覆盖：和建副本时的哈希比
  const changedByUser = replaced.filter((f) => stateOf(join(r.to, f)) !== r.base[f]);
  const createdMeanwhile = r.created.filter((f) => existsSync(join(r.to, f)));
  if (changedByUser.length || createdMeanwhile.length) {
    return { ok: false, why: `原目录在准备之后被动过：${[...changedByUser.map((f) => `${f} 改了或没了`), ...createdMeanwhile.map((f) => `${f} 已经有了`)].join('、')}；用 E 接手，或者 N 掉让它重做` };
  }
  const undo: FsRestoreUndo = { kind: 'fs.restore', dir: r.to, snapshotDir: r.snapshotDir, files: [] };
  try {
    const goal = (f: string): string => sha256File(join(r.from, f));
    undo.files = [
      ...r.modified.map((path): Entry => ({ path, was: 'present', after: goal(path) })),
      ...r.deleted.map((path): Entry => ({ path, was: 'present', after: null })),
      ...r.created.map((path): Entry => ({ path, was: 'absent', after: goal(path) })),
    ];
    for (const f of replaced) {
      const saved = join(r.snapshotDir, f);
      rmSync(saved, { force: true });   // 上次落地失败留下的；只读文件的快照也是只读的，直接盖盖不上
      put(join(r.to, f), saved);
    }
  } catch (e) {
    return { ok: false, why: `落地前的快照没做成，原目录没动：${message(e)}` };
  }
  // 从这里开始动原目录，哪一步不对都还原
  try {
    for (const f of [...r.modified, ...r.created]) put(join(r.from, f), join(r.to, f));
    for (const f of r.deleted) rmSync(join(r.to, f), { force: true });
  } catch (e) {
    return rollback(undo, `搬文件失败：${message(e)}`);
  }
  const bad = undo.files.find((f) => stateOf(join(r.to, f.path)) !== f.after);
  if (bad) return rollback(undo, `后置条件不过：${bad.path} 搬过去之后和副本不一致`);
  return { ok: true, detail: `${r.to}：改 ${r.modified.length}、新增 ${r.created.length}、删 ${r.deleted.length} 个文件`, undo, postcondition: `${total} 个文件和副本一致` };
}

function rollback(undo: FsRestoreUndo, why: string): LandResult {
  const u = restore(undo);
  return { ok: false, why: `${why}；${u.ok ? `已还原（${u.detail}）` : `还原也失败了：${u.why}`}`, undone: u.ok };
}

// 快照里的文件放回去，当时没有的删掉。一个失败不耽误别的；本来就是原样的不碰（只读文件写不进去，可它也没被改过）
function restore(u: FsRestoreUndo): UndoResult {
  let restored = 0, removed = 0;
  const failed: string[] = [];
  for (const f of u.files) {
    const p = join(u.dir, f.path), saved = join(u.snapshotDir, f.path);
    try {
      if (f.was === 'present') { if (stateOf(p) !== sha256File(saved)) put(saved, p); restored++; }
      else { if (existsSync(p)) rmSync(p); removed++; }
    } catch (e) { failed.push(`${f.path}（${message(e)}）`); }
  }
  if (failed.length) return { ok: false, why: `${failed.join('、')} 没还原成；快照在 ${u.snapshotDir}` };
  return { ok: true, detail: `${u.dir}：还原 ${restored} 个文件，删掉 ${removed} 个新增的` };
}

// 撤销：落地之后又变过的、核对不了的，一个文件都不动，报出来
export function undoFs(u: FsRestoreUndo): UndoResult {
  if (!existsSync(u.dir)) return { ok: false, why: `目录 ${u.dir} 不在了` };
  const old = u.files.some((f) => f.after === undefined);
  const edited: string[] = [], reborn: string[] = [], unsure: string[] = [], lost: string[] = [];
  for (const f of old ? withOldRecord(u) : u.files) {
    const now = stateOf(join(u.dir, f.path)), before = f.was === 'present' ? stateOf(join(u.snapshotDir, f.path)) : null;
    // 旧版的记录会盖掉用户同名文件的快照，那份不能还原
    if (f.was === 'present' && (!before || (old && f.path === OLD_RECORD))) lost.push(f.path);
    else if (now === null || now === f.after || now === before) continue;   // 没了、还是落地时那样、或已经是原样：动了不伤人
    else (f.after === undefined ? unsure : f.after === null ? reborn : edited).push(f.path);
  }
  const why = [
    edited.length ? `落地之后你又改过 ${edited.join('、')}` : '',
    reborn.length ? `落地时删掉的 ${reborn.join('、')} 后来又有了` : '',
    unsure.length ? `没有 ${unsure.join('、')} 落地时的记录，不知道之后改没改过` : '',
    lost.length ? `${lost.join('、')} 的快照没了或读不了` : '',
  ].filter(Boolean).join('；');
  return why ? { ok: false, why: `${why}。不敢自动还原，什么都没动；请手动处理` } : restore(u);
}

// 旧条目的哈希从 OLD_RECORD 里查；分批交付时后一批会把前一批的盖掉，盖掉的就查不到
function withOldRecord(u: FsRestoreUndo): Entry[] {
  let old: OldRecord = null;
  try { old = JSON.parse(readFileSync(join(u.snapshotDir, OLD_RECORD), 'utf8')) as OldRecord; } catch { /* 没有就都算查不到 */ }
  const deleted = Array.isArray(old?.deleted) ? old.deleted : [];
  return u.files.map((f) => ({ ...f, after: deleted.includes(f.path) ? null : old?.applied?.[f.path] }));
}

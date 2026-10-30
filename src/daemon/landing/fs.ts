import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FsApplyRecipe, FsRestoreUndo, LandResult, UndoResult } from './types.ts';
import { sha256File } from '../copydir.ts';

// fs.apply（architecture-v3 §7.3）：把手在副本里改好的文件搬回原目录。R1。
// 校验：原目录里要动的文件和建副本时一样（用户没碰过）；落地前把要覆盖、要删的文件快照到 snapshotDir，撤销即还原；后置条件是搬过去的文件哈希一致。

export function landFsApply(r: FsApplyRecipe): LandResult {
  if (!existsSync(r.from)) return { ok: false, why: `副本 ${r.from} 不在了` };
  if (!existsSync(r.to)) return { ok: false, why: `目标目录 ${r.to} 不在了` };
  const touched = [...r.modified, ...r.created, ...r.deleted];
  if (!touched.length) return { ok: false, why: '没有要搬的文件' };
  // 用户动过的文件不覆盖：和建副本时的哈希比
  const changedByUser = [...r.modified, ...r.deleted].filter((f) => { const p = join(r.to, f); return !existsSync(p) || sha256File(p) !== r.base[f]; });
  const createdMeanwhile = r.created.filter((f) => existsSync(join(r.to, f)));
  if (changedByUser.length || createdMeanwhile.length) {
    return { ok: false, why: `原目录在准备之后被动过：${[...changedByUser.map((f) => `${f} 改了或没了`), ...createdMeanwhile.map((f) => `${f} 已经有了`)].join('、')}；用 E 接手，或者 N 掉让它重做` };
  }
  mkdirSync(r.snapshotDir, { recursive: true });
  const snapshot: FsRestoreUndo['files'] = [];
  for (const f of [...r.modified, ...r.deleted]) {
    const src = join(r.to, f), dst = join(r.snapshotDir, f);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    snapshot.push({ path: f, was: 'present' });
  }
  for (const f of r.created) snapshot.push({ path: f, was: 'absent' });
  try {
    for (const f of [...r.modified, ...r.created]) { const dst = join(r.to, f); mkdirSync(dirname(dst), { recursive: true }); copyFileSync(join(r.from, f), dst); }
    for (const f of r.deleted) rmSync(join(r.to, f), { force: true });
  } catch (e) {
    const u = undoFs({ kind: 'fs.restore', dir: r.to, snapshotDir: r.snapshotDir, files: snapshot });
    return { ok: false, why: `搬文件失败：${e instanceof Error ? e.message : String(e)}；${u.ok ? '已还原' : `还原也失败了：${u.why}`}`, undone: u.ok };
  }
  const undo: FsRestoreUndo = { kind: 'fs.restore', dir: r.to, snapshotDir: r.snapshotDir, files: snapshot };
  const bad = [...r.modified, ...r.created].find((f) => sha256File(join(r.to, f)) !== sha256File(join(r.from, f))) ?? r.deleted.find((f) => existsSync(join(r.to, f)));
  if (bad) {
    const u = undoFs(undo);
    return { ok: false, why: `后置条件不过：${bad} 搬过去之后和副本不一致；${u.ok ? `已自动撤销（${u.detail}）` : `自动撤销也失败了：${u.why}`}`, undone: u.ok };
  }
  const applied: Record<string, string> = {};
  for (const f of [...r.modified, ...r.created]) applied[f] = sha256File(join(r.to, f));
  writeFileSync(join(r.snapshotDir, 'applied.json'), JSON.stringify({ from: r.from, to: r.to, modified: r.modified, created: r.created, deleted: r.deleted, applied, at: new Date().toISOString() }));
  return { ok: true, detail: `${r.to}：改 ${r.modified.length}、新增 ${r.created.length}、删 ${r.deleted.length} 个文件`, undo, postcondition: `${touched.length} 个文件和副本一致` };
}

// 撤销：快照里的文件放回去，当时没有的删掉。落地之后用户又改过的文件不动，报出来
export function undoFs(u: FsRestoreUndo): UndoResult {
  if (!existsSync(u.dir)) return { ok: false, why: `目录 ${u.dir} 不在了` };
  const applied = (() => { try { return (JSON.parse(readFileSync(join(u.snapshotDir, 'applied.json'), 'utf8')) as { applied?: Record<string, string> }).applied ?? {}; } catch { return {} as Record<string, string>; } })();
  const touchedSince: string[] = [];
  for (const f of u.files) {
    const p = join(u.dir, f.path);
    // 落地时记下了搬过去的哈希：现在不一样就是用户之后又改过
    if (applied[f.path] && existsSync(p) && sha256File(p) !== applied[f.path]) touchedSince.push(f.path);
  }
  if (touchedSince.length) return { ok: false, why: `落地之后你又改过 ${touchedSince.join('、')}，不敢自动还原；请手动处理` };
  let restored = 0, removed = 0;
  for (const f of u.files) {
    const p = join(u.dir, f.path);
    if (f.was === 'present') { mkdirSync(dirname(p), { recursive: true }); copyFileSync(join(u.snapshotDir, f.path), p); restored++; }
    else { rmSync(p, { force: true }); removed++; }
  }
  return { ok: true, detail: `${u.dir}：还原 ${restored} 个文件，删掉 ${removed} 个新增的` };
}

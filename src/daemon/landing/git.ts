import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { GitMergeRecipe, BranchDeleteRecipe, GitPushRecipe, GitResetUndo, BranchRestoreUndo, RemoteResetUndo, LandResult, UndoResult } from './types.ts';

// git 类配方（architecture-v3 §7.3）：快进合并、删分支、推送。校验、执行、后置条件、撤销都在这里，不调模型。

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const tryGit = (cwd: string, ...args: string[]): string | null => {
  try { return git(cwd, ...args); } catch { return null; }
};

const errText = (e: unknown): string => {
  const x = e as { stderr?: string; message?: string };
  return (x.stderr || x.message || String(e)).toString().trim().split('\n').slice(-3).join(' ');
};

// 某分支当前在哪个工作树里被 checkout（没有则 null）
function checkedOutAt(repo: string, branch: string): string | null {
  const out = tryGit(repo, 'worktree', 'list', '--porcelain') ?? '';
  for (const block of out.split('\n\n')) {
    const lines = block.split('\n');
    const wt = lines.find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
    const br = lines.find((l) => l.startsWith('branch '))?.slice('branch '.length);
    if (wt && br === `refs/heads/${branch}`) return wt;
  }
  return null;
}

export function land(l: GitMergeRecipe): LandResult {
  const to = tryGit(l.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${l.branch}`);
  if (!to) return { ok: false, why: `工作分支 ${l.branch} 不存在了` };
  const from = tryGit(l.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${l.into}`);
  if (!from) return { ok: false, why: `目标分支 ${l.into} 不存在` };

  // 手留下了没提交的改动：落地的只会是已提交的部分，和用户看到的不一致，不做
  if (existsSync(l.worktree)) {
    const dirty = tryGit(l.worktree, 'status', '--porcelain');
    if (dirty === null || dirty !== '') return { ok: false, why: 'worktree 里还有没提交的改动，用 E 接手处理' };
  }

  if (from !== to && tryGit(l.repo, 'merge-base', '--is-ancestor', from, to) === null) {
    return { ok: false, why: `${l.into} 在准备之后又前进了，不能快进合并；用 E 接手，或者 N 掉让它重做` };
  }

  const at = from !== to ? checkedOutAt(l.repo, l.into) : null;
  if (from !== to) {
    if (at) {
      // 目标分支正被用户 checkout：只在已跟踪文件干净时快进，不碰用户正在编辑的文件
      const dirty = tryGit(at, 'status', '--porcelain', '--untracked-files=no');
      if (dirty === null || dirty !== '') return { ok: false, why: `${at} 有没提交的改动，为了不碰你正在编辑的文件，这次不落地` };
      try { git(at, 'merge', '--ff-only', l.branch); } catch (e) { return { ok: false, why: `快进合并失败：${errText(e)}` }; }
    } else {
      // 没人 checkout：带旧值做比较交换，期间有人动过就失败
      try { git(l.repo, 'update-ref', `refs/heads/${l.into}`, to, from); } catch (e) { return { ok: false, why: `更新 ${l.into} 失败：${errText(e)}` }; }
    }
  }

  const undo: GitResetUndo = { kind: 'git.reset', repo: l.repo, branch: l.into, to: from, from: to, workBranch: l.branch };
  // 后置条件：分支确实指到了手的提交；用户 checkout 着的话，工作树的 HEAD 也跟上了且没有留下冲突
  const post = mergePostcondition(l, to, at);
  if (!post.ok) {
    const u = undoGit(undo);
    return { ok: false, why: `后置条件不过：${post.why}；${u.ok ? `已自动撤销（${u.detail}）` : `自动撤销也失败了：${u.why}`}`, undone: u.ok };
  }

  discard(l.repo, l.worktree, l.branch);
  return {
    ok: true,
    detail: from === to ? `${l.into} 已经包含这些提交` : `${l.into}：${from.slice(0, 7)} → ${to.slice(0, 7)}`,
    undo,
    postcondition: post.detail,
  };
}

function mergePostcondition(l: GitMergeRecipe, to: string, at: string | null): { ok: true; detail: string } | { ok: false; why: string } {
  const now = tryGit(l.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${l.into}`);
  if (now !== to) return { ok: false, why: `${l.into} 现在在 ${(now ?? '?').slice(0, 7)}，不是 ${to.slice(0, 7)}` };
  if (at) {
    if (tryGit(at, 'rev-parse', 'HEAD') !== to) return { ok: false, why: `${at} 的 HEAD 没有跟上` };
    const dirty = tryGit(at, 'status', '--porcelain', '--untracked-files=no');
    if (dirty === null || dirty !== '') return { ok: false, why: `${at} 合并后留下了未提交的改动` };
  }
  return { ok: true, detail: `${l.into} 指向 ${to.slice(0, 7)}${at ? `，${at} 的工作树已跟上` : ''}` };
}

// 撤销（§7.3 表）。git.reset：把分支拨回合并前，手的提交留在一条 work/ 分支上，不丢；分支被 checkout 时只在已跟踪文件干净时动
export function undoGit(u: GitResetUndo | BranchRestoreUndo | RemoteResetUndo): UndoResult {
  if (u.kind === 'git.remote.reset') return undoPush(u);
  if (u.kind === 'git.branch.restore') {
    if (tryGit(u.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${u.branch}`)) return { ok: false, why: `分支 ${u.branch} 已经存在` };
    try { git(u.repo, 'branch', u.branch, u.sha); } catch (e) { return { ok: false, why: `恢复失败：${errText(e)}` }; }
    return { ok: true, detail: `分支 ${u.branch} 已恢复到 ${u.sha.slice(0, 7)}` };
  }
  const cur = tryGit(u.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${u.branch}`);
  if (!cur) return { ok: false, why: `分支 ${u.branch} 不存在了` };
  if (cur !== u.from) return { ok: false, why: `${u.branch} 在落地之后又动过（现在 ${cur.slice(0, 7)}，落地后是 ${u.from.slice(0, 7)}），不敢自动拨回；请手动处理` };
  const at = checkedOutAt(u.repo, u.branch);
  if (at) {
    const dirty = tryGit(at, 'status', '--porcelain', '--untracked-files=no');
    if (dirty === null || dirty !== '') return { ok: false, why: `${at} 有没提交的改动，为了不碰你正在编辑的文件，没有撤销` };
    try { git(at, 'reset', '--hard', u.to); } catch (e) { return { ok: false, why: `reset 失败：${errText(e)}` }; }
  } else {
    try { git(u.repo, 'update-ref', `refs/heads/${u.branch}`, u.to, u.from); } catch (e) { return { ok: false, why: `拨回 ${u.branch} 失败：${errText(e)}` }; }
  }
  let kept = '';
  if (u.workBranch && !tryGit(u.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${u.workBranch}`)) {
    if (tryGit(u.repo, 'branch', u.workBranch, u.from) !== null) kept = `，那些提交留在分支 ${u.workBranch}`;
  }
  // 这些提交已经推到远端的话，本地现在落后了：如实说，用户自己决定要不要也拨远端
  const pushedTo = (tryGit(u.repo, 'branch', '-r', '--contains', u.from) ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const warn = pushedTo.length ? `。注意：${pushedTo.join('、')} 仍包含这些提交，本地 ${u.branch} 现在落后远端` : '';
  return { ok: true, detail: `${u.branch}：${u.from.slice(0, 7)} → ${u.to.slice(0, 7)}${kept}${warn}` };
}

// 准备时核对过的分支：删之前再核一次它没动过、没被 checkout
export function validateBranchDelete(repo: string, branch: string, currentBranch: string | null): { ok: true; sha: string } | { ok: false; why: string } {
  if (!branch || /^(main|master)$/.test(branch) || branch === currentBranch) return { ok: false, why: `不能删 ${branch || '空分支名'}：是主分支或当前分支` };
  if (/^work\//.test(branch)) return { ok: false, why: `${branch} 是手的工作分支，由手的条目处理` };
  const sha = tryGit(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
  if (!sha) return { ok: false, why: `分支 ${branch} 不存在` };
  if (checkedOutAt(repo, branch)) return { ok: false, why: `分支 ${branch} 正被某个工作树 checkout` };
  return { ok: true, sha };
}

export function landBranchDelete(l: BranchDeleteRecipe): LandResult {
  const cur = tryGit(l.repo, 'symbolic-ref', '--short', 'HEAD');
  const v = validateBranchDelete(l.repo, l.branch, cur);
  if (!v.ok) return v;
  if (v.sha !== l.sha) return { ok: false, why: `分支 ${l.branch} 在准备之后动过（${l.sha.slice(0, 7)} → ${v.sha.slice(0, 7)}），不删；让心智重新核对` };
  try { git(l.repo, 'branch', '-D', l.branch); } catch (e) { return { ok: false, why: `删除失败：${errText(e)}` }; }
  if (tryGit(l.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${l.branch}`)) return { ok: false, why: '后置条件不过：分支还在' };
  return { ok: true, detail: `已删分支 ${l.branch}（原在 ${l.sha.slice(0, 7)}，可撤销）`, undo: { kind: 'git.branch.restore', repo: l.repo, branch: l.branch, sha: l.sha }, postcondition: `分支 ${l.branch} 已不存在` };
}

// N 或落地完成后：删 worktree 和工作分支。都是幂等的，已经没了也不报错。
export function discard(repo: string, worktree: string, branch: string): void {
  if (existsSync(worktree)) tryGit(repo, 'worktree', 'remove', '--force', worktree);
  tryGit(repo, 'worktree', 'prune');
  tryGit(repo, 'branch', '-D', branch);
}

// ---- 推送 ----

// 准备时核对：remote 在仓库里、分支存在；远端有没有这条分支、它是不是本地的祖先。共享 = 主分支，或远端有本地没有的提交（推上去就是改写别人的）
export function validatePush(repo: string, remote: string | null | undefined, branch: string | null | undefined): { ok: true; recipe: GitPushRecipe } | { ok: false; why: string } {
  const rem = (remote ?? 'origin').trim();
  const br = (branch ?? '').trim();
  if (!br) return { ok: false, why: '要推哪条分支' };
  const remotes = (tryGit(repo, 'remote') ?? '').split('\n').filter(Boolean);
  if (!remotes.includes(rem)) return { ok: false, why: `仓库里没有叫 ${rem} 的 remote（有：${remotes.join('、') || '无'}）` };
  const localSha = tryGit(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${br}`);
  if (!localSha) return { ok: false, why: `本地没有分支 ${br}` };
  const ls = tryGit(repo, 'ls-remote', '--heads', rem, br);
  if (ls === null) return { ok: false, why: `连不上 ${rem}` };
  const remoteSha = ls.split('\t')[0]?.trim() || null;
  if (remoteSha === localSha) return { ok: false, why: `${rem}/${br} 已经在 ${localSha.slice(0, 7)}，没什么可推` };
  const protectedBranch = /^(main|master|develop|release\/.*)$/.test(br);
  let shared = protectedBranch;
  if (remoteSha) {
    const have = tryGit(repo, 'cat-file', '-e', `${remoteSha}^{commit}`);
    if (have === null) shared = true;   // 远端有本地不认识的提交
    else if (tryGit(repo, 'merge-base', '--is-ancestor', remoteSha, localSha) === null) shared = true;   // 不是快进
  }
  return { ok: true, recipe: { kind: 'git.push', repo, remote: rem, branch: br, localSha, remoteSha, shared } };
}

export function landPush(r: GitPushRecipe): LandResult {
  const localNow = tryGit(r.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${r.branch}`);
  if (localNow !== r.localSha) return { ok: false, why: `本地 ${r.branch} 在准备之后动过（${r.localSha.slice(0, 7)} → ${(localNow ?? '?').slice(0, 7)}），不推；让心智重新核对` };
  const ls = tryGit(r.repo, 'ls-remote', '--heads', r.remote, r.branch);
  if (ls === null) return { ok: false, why: `连不上 ${r.remote}` };
  const remoteNow = ls.split('\t')[0]?.trim() || null;
  if (remoteNow !== r.remoteSha) return { ok: false, why: `${r.remote}/${r.branch} 在准备之后动过（${(r.remoteSha ?? '无').slice(0, 7)} → ${(remoteNow ?? '无').slice(0, 7)}），不推` };
  const lease = r.remoteSha ? `--force-with-lease=refs/heads/${r.branch}:${r.remoteSha}` : `--force-with-lease=refs/heads/${r.branch}:`;
  try { git(r.repo, 'push', lease, r.remote, `${r.branch}:refs/heads/${r.branch}`); } catch (e) { return { ok: false, why: `推送失败：${errText(e)}` }; }
  const after = (tryGit(r.repo, 'ls-remote', '--heads', r.remote, r.branch) ?? '').split('\t')[0]?.trim() || null;
  if (after !== r.localSha) return { ok: false, why: `后置条件不过：推完远端在 ${(after ?? '无').slice(0, 7)}，不是 ${r.localSha.slice(0, 7)}` };
  return {
    ok: true, detail: `${r.remote}/${r.branch}：${r.remoteSha ? r.remoteSha.slice(0, 7) : '（无）'} → ${r.localSha.slice(0, 7)}`,
    undo: r.shared ? null : { kind: 'git.remote.reset', repo: r.repo, remote: r.remote, branch: r.branch, to: r.remoteSha, from: r.localSha },
    postcondition: `${r.remote}/${r.branch} 指向 ${r.localSha.slice(0, 7)}`,
  };
}

// 无人共享的分支才有撤销：远端原本没有就删掉，原本在 X 就拨回 X；远端又动过就不敢动
function undoPush(u: RemoteResetUndo): UndoResult {
  const now = (tryGit(u.repo, 'ls-remote', '--heads', u.remote, u.branch) ?? '').split('\t')[0]?.trim() || null;
  if (now !== u.from) return { ok: false, why: `${u.remote}/${u.branch} 在推送之后又动过（现在 ${(now ?? '无').slice(0, 7)}），不敢自动拨回` };
  try {
    if (u.to) git(u.repo, 'push', `--force-with-lease=refs/heads/${u.branch}:${u.from}`, u.remote, `${u.to}:refs/heads/${u.branch}`);
    else git(u.repo, 'push', u.remote, `:refs/heads/${u.branch}`);
  } catch (e) { return { ok: false, why: `拨回失败：${errText(e)}` }; }
  return { ok: true, detail: u.to ? `${u.remote}/${u.branch}：${u.from.slice(0, 7)} → ${u.to.slice(0, 7)}` : `已删掉 ${u.remote}/${u.branch}（推送前它不存在）` };
}

// confirm 预览用：这次推送会带上哪些提交
export function pushPreview(r: GitPushRecipe): string {
  // 远端还没有这条分支：要推的是远端任何分支都没有的提交
  const log = (r.remoteSha ? tryGit(r.repo, 'log', '--format=%h %s', '--max-count=30', `${r.remoteSha}..${r.localSha}`) : tryGit(r.repo, 'log', '--format=%h %s', '--max-count=30', r.localSha, '--not', `--remotes=${r.remote}`)) ?? '';
  const stat = r.remoteSha ? tryGit(r.repo, 'diff', '--stat', r.remoteSha, r.localSha) ?? '' : '';
  return [`提交（${log.split('\n').filter(Boolean).length} 个）：`, log || '（无）', stat ? `\n${stat}` : ''].join('\n').trim();
}

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

// 落地：用户对 'decide' 条目点 Y 之后 daemon 做的确定性动作。不调模型。
// 现在只有一种：把手的工作分支快进合并到它出发的分支。不能快进就不落地，交回给用户。

export interface GitLanding { kind: 'git.merge'; repo: string; worktree: string; branch: string; into: string }
export interface GitUndo { kind: 'git.reset'; repo: string; branch: string; to: string; from: string }
// 第二种配方：删工作区仓库里的一条分支。可撤销：记下 sha，git branch <名> <sha> 就回来
export interface BranchDeleteLanding { kind: 'git.branch.delete'; repo: string; branch: string; sha: string }
export interface BranchRestoreUndo { kind: 'git.branch.restore'; repo: string; branch: string; sha: string }

export type LandResult = { ok: true; detail: string; undo: GitUndo | BranchRestoreUndo } | { ok: false; why: string };

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const tryGit = (cwd: string, ...args: string[]): string | null => {
  try { return git(cwd, ...args); } catch { return null; }
};

const errText = (e: unknown): string => {
  const x = e as { stderr?: string; message?: string };
  return (x.stderr || x.message || String(e)).toString().trim().split('\n').slice(-3).join(' ');
};

export function parseLanding(raw: string | null | undefined): GitLanding | null {
  if (!raw) return null;
  try {
    const l = JSON.parse(raw) as Partial<GitLanding>;
    if (l.kind === 'git.merge' && typeof l.repo === 'string' && typeof l.worktree === 'string'
      && typeof l.branch === 'string' && typeof l.into === 'string') {
      return l as GitLanding;
    }
  } catch { /* 坏 JSON 当作没有落地说明 */ }
  return null;
}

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

export function land(l: GitLanding): LandResult {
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

  if (from !== to) {
    const at = checkedOutAt(l.repo, l.into);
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

  discard(l.repo, l.worktree, l.branch);
  return {
    ok: true,
    detail: from === to ? `${l.into} 已经包含这些提交` : `${l.into}：${from.slice(0, 7)} → ${to.slice(0, 7)}`,
    undo: { kind: 'git.reset', repo: l.repo, branch: l.into, to: from, from: to },
  };
}

export function parseBranchDelete(raw: string | null | undefined): BranchDeleteLanding | null {
  if (!raw) return null;
  try {
    const l = JSON.parse(raw) as Partial<BranchDeleteLanding>;
    if (l.kind === 'git.branch.delete' && typeof l.repo === 'string' && typeof l.branch === 'string' && typeof l.sha === 'string') return l as BranchDeleteLanding;
  } catch { /* 坏 JSON */ }
  return null;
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

export function landBranchDelete(l: BranchDeleteLanding): LandResult {
  const cur = tryGit(l.repo, 'symbolic-ref', '--short', 'HEAD');
  const v = validateBranchDelete(l.repo, l.branch, cur);
  if (!v.ok) return v;
  if (v.sha !== l.sha) return { ok: false, why: `分支 ${l.branch} 在准备之后动过（${l.sha.slice(0, 7)} → ${v.sha.slice(0, 7)}），不删；让心智重新核对` };
  try { git(l.repo, 'branch', '-D', l.branch); } catch (e) { return { ok: false, why: `删除失败：${errText(e)}` }; }
  return { ok: true, detail: `已删分支 ${l.branch}（原在 ${l.sha.slice(0, 7)}，可恢复）`, undo: { kind: 'git.branch.restore', repo: l.repo, branch: l.branch, sha: l.sha } };
}

// N 或落地完成后：删 worktree 和工作分支。都是幂等的，已经没了也不报错。
export function discard(repo: string, worktree: string, branch: string): void {
  if (existsSync(worktree)) tryGit(repo, 'worktree', 'remove', '--force', worktree);
  tryGit(repo, 'worktree', 'prune');
  tryGit(repo, 'branch', '-D', branch);
}

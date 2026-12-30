import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { GitMergeRecipe, BranchDeleteRecipe, GitPushRecipe, GitResetUndo, BranchRestoreUndo, RemoteResetUndo, LandResult, UndoResult } from './types.ts';

// git 类配方（architecture-v3 §7.3）：快进合并、删分支、推送。校验、执行、后置条件、撤销都在这里，不调模型。

// 出错信息按英文解析（"would be overwritten"、"not uptodate"），所以固定 git 的语言
const gitEnv = (): NodeJS.ProcessEnv => ({ ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' });
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv() }).trim();

const tryGit = (cwd: string, ...args: string[]): string | null => {
  try { return git(cwd, ...args); } catch { return null; }
};

const errText = (e: unknown): string => {
  const x = e as { stderr?: string; message?: string };
  return (x.stderr || x.message || String(e)).toString().trim().split('\n').slice(-3).join(' ');
};

// git 因为"会覆盖你没提交的改动"而拒绝时，点名的那些文件（合并列在制表符开头的行里，reset 说 Entry '…' not uptodate）
function overlapFiles(e: unknown): string[] {
  const stderr = String((e as { stderr?: string }).stderr ?? '');
  const listed = stderr.split('\n').filter((l) => l.startsWith('\t')).map((l) => l.trim());
  const entries = [...stderr.matchAll(/Entry '([^']+)' (?:not uptodate|would be overwritten)/g)].map((m) => m[1]!);
  return [...new Set([...listed, ...entries])];
}
const dirtyOf = (cwd: string): string | null => tryGit(cwd, 'status', '--porcelain', '--untracked-files=no');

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
    return { ok: false, why: `${l.into} 在准备之后又前进了，不能快进合并；用 E 接手，或者 N 掉让它重做` };   // 正常走不到：落地前已经跟过基线（refresh.ts）
  }

  const at = from !== to ? checkedOutAt(l.repo, l.into) : null;
  const before = at ? dirtyOf(at) : null;
  if (from !== to) {
    if (at) {
      // 目标分支正被用户 checkout：照常快进。用户没提交的改动只要和这次改动不碰同一个文件就原样留着；
      // 碰了，git 自己会拒绝、什么都不动（D72：之前只要工作树不干净就一律不落地，而用户干活的仓库几乎总是不干净的）
      if (before === null) return { ok: false, why: `${at} 的状态读不出来，这次不落地` };
      try { git(at, 'merge', '--ff-only', l.branch); } catch (e) {
        const files = overlapFiles(e);
        return { ok: false, why: files.length ? `你在 ${at} 里没提交的改动和这次改动碰了同一批文件（${files.slice(0, 6).join('、')}${files.length > 6 ? ' 等' : ''}），为了不覆盖你正在写的东西，这次不落地；提交或 stash 之后再 Y` : `快进合并失败：${errText(e)}` };
      }
    } else {
      // 没人 checkout：带旧值做比较交换，期间有人动过就失败
      try { git(l.repo, 'update-ref', `refs/heads/${l.into}`, to, from); } catch (e) { return { ok: false, why: `更新 ${l.into} 失败：${errText(e)}` }; }
    }
  }

  const undo: GitResetUndo = { kind: 'git.reset', repo: l.repo, branch: l.into, to: from, from: to, workBranch: l.branch };
  // 后置条件：分支确实指到了手的提交；用户 checkout 着的话，工作树的 HEAD 也跟上了且没有留下冲突
  const post = mergePostcondition(l, to, at, before);
  if (!post.ok) {
    const u = undoGit(undo);
    return { ok: false, why: `后置条件不过：${post.why}；${u.ok ? `已自动撤销（${u.detail}）` : `自动撤销也失败了：${u.why}`}`, undone: u.ok };
  }

  discard(l.repo, l.worktree, l.branch);
  return {
    ok: true,
    detail: from === to ? `${l.into} 已经包含这些提交` : `${l.into}：${from.slice(0, 7)} → ${to.slice(0, 7)}${before ? `，你没提交的 ${before.split('\n').length} 个文件原样留着` : ''}`,
    undo,
    postcondition: post.detail,
  };
}

// before：合并前用户工作树里没提交的改动（status 的原样输出）。合并后必须一模一样：不多不少
function mergePostcondition(l: GitMergeRecipe, to: string, at: string | null, before: string | null): { ok: true; detail: string } | { ok: false; why: string } {
  const now = tryGit(l.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${l.into}`);
  if (now !== to) return { ok: false, why: `${l.into} 现在在 ${(now ?? '?').slice(0, 7)}，不是 ${to.slice(0, 7)}` };
  if (at) {
    if (tryGit(at, 'rev-parse', 'HEAD') !== to) return { ok: false, why: `${at} 的 HEAD 没有跟上` };
    if (dirtyOf(at) !== before) return { ok: false, why: `${at} 里没提交的改动在合并前后不一样了` };
  }
  return { ok: true, detail: `${l.into} 指向 ${to.slice(0, 7)}${at ? `，${at} 的工作树已跟上` : ''}` };
}

// 撤销（§7.3 表）。git.reset：把分支拨回合并前，手的提交留在一条 work/ 分支上，不丢；分支被 checkout 时用 reset --keep：
// 用户没提交的改动留着，和要撤回的改动碰了同一个文件就整个不动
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
  let unstaged = '';
  if (at) {
    const staged = tryGit(at, 'diff', '--cached', '--name-only');
    try { git(at, 'reset', '--keep', u.to); } catch (e) {
      const files = overlapFiles(e);
      return { ok: false, why: files.length ? `你在 ${at} 里没提交的改动和要撤回的改动碰了同一批文件（${files.slice(0, 6).join('、')}），为了不覆盖你正在写的东西，没有撤销；提交或 stash 之后再 undo` : `reset 失败：${errText(e)}` };
    }
    if (staged) unstaged = '；你暂存区里的改动变回了未暂存（内容没动，要的话重新 git add）';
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
  return { ok: true, detail: `${u.branch}：${u.from.slice(0, 7)} → ${u.to.slice(0, 7)}${kept}${unstaged}${warn}` };
}

// 跟上基线（D72）：目标分支在准备之后前进了，把手的提交变基到新的目标分支上，落地才仍然是快进。
// 在手自己的 worktree 里做，不碰用户的工作树；冲突就整个放弃（rebase --abort），分支回到原样
export type RebaseResult =
  | { ok: true; moved: false }
  | { ok: true; moved: true; base: string; was: string; head: string }
  | { ok: false; conflict: boolean; files: string[]; why: string };

export const branchHead = (repo: string, branch: string): string | null => tryGit(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);

export function rebaseOnto(l: GitMergeRecipe): RebaseResult {
  const was = tryGit(l.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${l.branch}`);
  const base = tryGit(l.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${l.into}`);
  if (!was || !base) return { ok: true, moved: false };   // 分支不在了：留给 land 去说
  if (tryGit(l.repo, 'merge-base', '--is-ancestor', base, was) !== null) return { ok: true, moved: false };
  const fail = (why: string, files: string[] = []): RebaseResult => ({ ok: false, conflict: files.length > 0, files, why });
  if (!existsSync(l.worktree)) return fail(`${l.into} 在准备之后前进了，但手的 worktree 已经不在，没法把改动跟上去`);
  const dirty = tryGit(l.worktree, 'status', '--porcelain');
  if (dirty === null || dirty !== '') return fail('worktree 里还有没提交的改动，没法跟上基线');
  // 变基会重写提交：不签名、不跑钩子、不弹编辑器；机器上没配过 git 身份时用 antevoro 当提交者（作者不变）
  const who = tryGit(l.worktree, 'config', 'user.name') ? [] : ['-c', 'user.name=antevoro', '-c', 'user.email=antevoro@localhost'];
  try {
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'rebase.autoStash=false', ...who, 'rebase', l.into], { cwd: l.worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...gitEnv(), GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' } });
  } catch (e) {
    const files = (tryGit(l.worktree, 'diff', '--name-only', '--diff-filter=U') ?? '').split('\n').filter(Boolean);
    tryGit(l.worktree, 'rebase', '--abort');
    if (tryGit(l.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${l.branch}`) !== was) tryGit(l.worktree, 'reset', '--hard', was);
    return files.length
      ? fail(`${l.into} 在准备之后前进了，把改动跟上去时和新提交冲突（${files.slice(0, 6).join('、')}${files.length > 6 ? ' 等' : ''}）`, files)
      : fail(`${l.into} 在准备之后前进了，跟上去失败：${errText(e)}`);
  }
  const head = tryGit(l.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${l.branch}`);
  if (!head) return fail('变基之后工作分支读不出来');
  return { ok: true, moved: true, base, was, head };
}

// 变基后重跑验证没过：把手的 worktree 和分支拨回变基前的提交，避免下次落地误把失败代码快进合入
export function resetRebase(l: GitMergeRecipe, to: string, expectedHead: string): boolean {
  const cur = branchHead(l.repo, l.branch);
  if (cur === to) return true;
  if (!cur || cur !== expectedHead) return false;
  if (!existsSync(l.worktree)) return false;
  if (tryGit(l.worktree, 'symbolic-ref', '--quiet', 'HEAD') !== `refs/heads/${l.branch}`) return false;
  if (tryGit(l.worktree, '-c', 'core.hooksPath=/dev/null', 'reset', '--hard', to) === null) return false;
  return branchHead(l.repo, l.branch) === to;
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

// 按完整 refs/heads/<branch> 查远端 SHA，避免裸分支名误匹配 backup/<branch> 等后缀相同的分支
function remoteBranchSha(repo: string, remote: string, branch: string): { ok: true; sha: string | null } | { ok: false; why: string } {
  const ref = `refs/heads/${branch}`;
  const ls = tryGit(repo, 'ls-remote', '--heads', '--', remote, ref);
  if (ls === null) return { ok: false, why: `连不上 ${remote}` };
  for (const line of ls.split('\n')) {
    if (!line) continue;
    const [sha, name] = line.split('\t');
    if (name?.trim() === ref && sha?.trim()) return { ok: true, sha: sha.trim() };
  }
  return { ok: true, sha: null };
}

// 准备时核对：remote 在仓库里、分支存在；远端有没有这条分支、它是不是本地的祖先。共享 = 主分支，或远端有本地没有的提交（推上去就是改写别人的）
export function validatePush(repo: string, remote: string | null | undefined, branch: string | null | undefined): { ok: true; recipe: GitPushRecipe } | { ok: false; why: string } {
  const rem = (remote ?? 'origin').trim();
  const br = (branch ?? '').trim();
  if (!br) return { ok: false, why: '要推哪条分支' };
  const remotes = (tryGit(repo, 'remote') ?? '').split('\n').filter(Boolean);
  if (!remotes.includes(rem)) return { ok: false, why: `仓库里没有叫 ${rem} 的 remote（有：${remotes.join('、') || '无'}）` };
  const localSha = tryGit(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${br}`);
  if (!localSha) return { ok: false, why: `本地没有分支 ${br}` };
  const remoteRef = remoteBranchSha(repo, rem, br);
  if (!remoteRef.ok) return remoteRef;
  const remoteSha = remoteRef.sha;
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
  const remoteRef = remoteBranchSha(r.repo, r.remote, r.branch);
  if (!remoteRef.ok) return remoteRef;
  if (remoteRef.sha !== r.remoteSha) return { ok: false, why: `${r.remote}/${r.branch} 在准备之后动过（${(r.remoteSha ?? '无').slice(0, 7)} → ${(remoteRef.sha ?? '无').slice(0, 7)}），不推` };
  const lease = r.remoteSha ? `--force-with-lease=refs/heads/${r.branch}:${r.remoteSha}` : `--force-with-lease=refs/heads/${r.branch}:`;
  try { git(r.repo, 'push', lease, '--', r.remote, `${r.localSha}:refs/heads/${r.branch}`); } catch (e) { return { ok: false, why: `推送失败：${errText(e)}` }; }
  const after = remoteBranchSha(r.repo, r.remote, r.branch);
  if (!after.ok) return { ok: false, why: `后置条件核对失败：${after.why}` };
  if (after.sha !== r.localSha) return { ok: false, why: `后置条件不过：推完远端在 ${(after.sha ?? '无').slice(0, 7)}，不是 ${r.localSha.slice(0, 7)}` };
  return {
    ok: true, detail: `${r.remote}/${r.branch}：${r.remoteSha ? r.remoteSha.slice(0, 7) : '（无）'} → ${r.localSha.slice(0, 7)}`,
    undo: r.shared ? null : { kind: 'git.remote.reset', repo: r.repo, remote: r.remote, branch: r.branch, to: r.remoteSha, from: r.localSha },
    postcondition: `${r.remote}/${r.branch} 指向 ${r.localSha.slice(0, 7)}`,
  };
}

// 无人共享的分支才有撤销：远端原本没有就删掉，原本在 X 就拨回 X；远端又动过就不敢动
function undoPush(u: RemoteResetUndo): UndoResult {
  const cur = remoteBranchSha(u.repo, u.remote, u.branch);
  if (!cur.ok) return cur;
  if (cur.sha !== u.from) return { ok: false, why: `${u.remote}/${u.branch} 在推送之后又动过（现在 ${(cur.sha ?? '无').slice(0, 7)}），不敢自动拨回` };
  const lease = `--force-with-lease=refs/heads/${u.branch}:${u.from}`;
  try {
    const refspec = u.to ? `${u.to}:refs/heads/${u.branch}` : `:refs/heads/${u.branch}`;
    git(u.repo, 'push', lease, '--', u.remote, refspec);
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

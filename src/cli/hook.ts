import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 梯子第 2 档（architecture-v3 §8.4）：zsh 的 precmd 钩子。只读 line.txt，不连 daemon，提示符延迟为零。
// line.txt 只在有"投到了第 2 档以上、用户还没看过"的条目时才有内容（D70）；之前读的是 badge.txt，收件箱里有任何东西都会一直打。
// 新开 shell、或距上次提示超过 N 分钟时打一行；同时往 spool 投一个 shell.opened 信号（注意状态 gap 的依据）。

export function zshHook(home: string): string {
  return `# antevoro 梯子第 2 档：空档一行。加到 ~/.zshrc：eval "$(antevoro hook zsh)"
zmodload -F zsh/datetime p:EPOCHSECONDS 2>/dev/null
_antevoro_last_prompt=0
_antevoro_precmd() {
  local now=$EPOCHSECONDS
  local gap=$(( now - _antevoro_last_prompt ))
  _antevoro_last_prompt=$now
  if (( gap < 600 )) && [[ -n "$_antevoro_seen" ]]; then return; fi
  _antevoro_seen=1
  local line="${home}/state/line.txt"
  if [[ -s "$line" ]]; then
    print -P "%F{244}$(<"$line")%f"
  fi
  local spool="${home}/spool"
  if [[ -d "$spool" ]]; then
    local f="$spool/$now-shell.json"
    print -r -- '{"source":"user","type":"shell.opened","summary":"用户开了一个新 shell 或空档回来","salience":0}' > "$f.tmp" && mv "$f.tmp" "$f"
  fi
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd _antevoro_precmd
`;
}

// 钩子文件是生成物：模板变了就重写（daemon 启动时调）。用户没装过钩子就不动
export function refreshHook(home: string): boolean {
  const path = join(home, 'hook.zsh');
  if (!existsSync(path)) return false;
  const want = zshHook(home);
  if (readFileSync(path, 'utf8') === want) return false;
  writeFileSync(path, want);
  return true;
}

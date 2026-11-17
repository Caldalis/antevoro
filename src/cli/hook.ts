// 梯子第 2 档（architecture-v3 §8.4）：zsh 的 precmd 钩子。只读 badge.txt，不连 daemon，提示符延迟为零。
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
  local badge="${home}/state/badge.txt"
  if [[ -s "$badge" ]]; then
    print -P "%F{244}$(<"$badge")%f"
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

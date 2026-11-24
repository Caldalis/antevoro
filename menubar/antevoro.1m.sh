#!/bin/bash
# <swiftbar.refreshOnOpen>true</swiftbar.refreshOnOpen>
# SwiftBar/xbar 插件（architecture-v3 §8.4，D71）：菜单是 daemon 渲染好的 state/menubar.txt，这里只做三件事：
# cat 它；看心跳（daemon 死了要说出来，并收起能点的反应）；用户点开菜单时往 spool 记一次"看到了"。
set -u
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

root="$(cd "$(dirname "$0")/.." && pwd)"
cli="$root/bin/antevoro"
home="${ANTEVORO_HOME:-$HOME/.antevoro}"
menu="$home/state/menubar.txt"
alive="$home/state/alive"

# 还没渲染过菜单的 daemon（旧版本）：退回只读 badge.txt 的样子
if [[ ! -r "$menu" ]]; then
  line=""
  [[ -r "$home/state/badge.txt" ]] && line="$(<"$home/state/badge.txt")"
  count=0
  if [[ "$line" == *"收件箱："* ]]; then
    while read -r n; do count=$((count + n)); done < <(printf '%s' "$line" | sed 's/.*收件箱：//' | grep -oE '[0-9]+')
  fi
  mark="$(/usr/bin/base64 -i "$root/assets/menubar.png")"
  if [[ "$line" == *"紧急停止"* ]]; then echo "停 | sfimage=pause.circle.fill sfcolor=red"
  elif (( count > 0 )); then echo "$count | templateImage=$mark"
  else echo "| templateImage=$mark"; fi
  echo "---"
  echo "${line:-收件箱空，没什么等你}"
  echo "---"
  echo "打开收件箱 | bash=\"$cli\" param1=desktop param2=inbox terminal=false"
  echo "状态 | bash=\"$cli\" param1=desktop param2=overview terminal=false"
  if [[ "$line" == *"紧急停止"* ]]; then echo "解除停止 | bash=\"$cli\" param1=resume param2=--notify terminal=false refresh=true"
  else echo "紧急停止 | bash=\"$cli\" param1=stop param2=--notify terminal=false refresh=true"; fi
  exit 0
fi

now=$(date +%s)
age=999999
[[ -e "$alive" ]] && age=$(( now - $(stat -f %m "$alive") ))

if (( age > 180 )); then
  echo "! | sfimage=exclamationmark.triangle.fill sfcolor=orange"
  echo "---"
  echo "antevoro 没在跑：$(( age / 60 )) 分钟没有心跳。下面是它停下前的收件箱，现在点头没人执行 | color=orange"
  echo "体检 | bash=\"$cli\" param1=desktop param2=settings/service terminal=false"
  echo "重新拉起 | bash=\"$cli\" param1=service param2=restart param3=--notify terminal=false refresh=true"
  echo "---"
  sed -n '3,$p' "$menu" | grep -v -E 'param1="(react|confirm|answer)"|param2="inbox/[^"]*/(confirm|answer)"'
  exit 0
fi

# 点开菜单 = 看到了菜单里列出来的条目（定时刷新不算）
if [[ "${SWIFTBAR_PLUGIN_REFRESH_REASON:-}" == "MenuOpen" && -d "$home/spool" ]]; then
  f="$home/spool/$now-menu.json"
  printf '%s' '{"source":"user","type":"inbox.read","key":"menubar","summary":"用户点开了菜单栏","salience":0}' > "$f.tmp" && mv "$f.tmp" "$f"
fi
cat "$menu"

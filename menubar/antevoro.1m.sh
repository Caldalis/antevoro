#!/bin/bash
# <swiftbar.refreshOnOpen>true</swiftbar.refreshOnOpen>
# SwiftBar/xbar plugin (architecture-v3 §8.4, D71): renders daemon-generated state/menubar.txt,
# checks heartbeat freshness, and writes an inbox.read signal when the user opens the menu.
set -u
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

root="$(cd "$(dirname "$0")/.." && pwd)"
cli="$root/bin/antevoro"
home="${ANTEVORO_HOME:-$HOME/.antevoro}"
menu="$home/state/menubar.txt"
alive="$home/state/alive"

lang="${ANTEVORO_LANG:-}"
if [[ -z "$lang" && -r "$home/language" ]]; then
  lang="$(tr -d '[:space:]' < "$home/language")"
fi
lang="$(printf '%s' "$lang" | tr '[:upper:]' '[:lower:]')"
if [[ "$lang" == zh* ]]; then lang="zh"; else lang="en"; fi

# Fallback for older daemons that haven't rendered menubar.txt yet
if [[ ! -r "$menu" ]]; then
  line=""
  [[ -r "$home/state/badge.txt" ]] && line="$(<"$home/state/badge.txt")"
  count=0
  if [[ "$line" == *"Inbox:"* ]]; then
    while read -r n; do count=$((count + n)); done < <(printf '%s' "$line" | sed 's/.*Inbox://' | grep -oE '[0-9]+')
  elif [[ "$line" == *"收件箱："* ]]; then
    while read -r n; do count=$((count + n)); done < <(printf '%s' "$line" | sed 's/.*收件箱：//' | grep -oE '[0-9]+')
  fi
  mark="$(/usr/bin/base64 -i "$root/assets/menubar.png")"
  halted=0
  if [[ "$line" == *"halted"* || "$line" == *"紧急停止"* ]]; then halted=1; fi
  if (( halted == 1 )); then
    if [[ "$lang" == "zh" ]]; then echo "停 | sfimage=pause.circle.fill sfcolor=red"; else echo "Paused | sfimage=pause.circle.fill sfcolor=red"; fi
  elif (( count > 0 )); then echo "$count | templateImage=$mark"
  else echo "| templateImage=$mark"; fi
  echo "---"
  if [[ "$lang" == "zh" ]]; then
    echo "${line:-收件箱空，没什么等你}"
    echo "---"
    echo "打开收件箱 | bash=\"$cli\" param1=desktop param2=inbox terminal=false"
    echo "状态 | bash=\"$cli\" param1=desktop param2=overview terminal=false"
    if (( halted == 1 )); then echo "解除停止 | bash=\"$cli\" param1=resume param2=--notify terminal=false refresh=true"
    else echo "紧急停止 | bash=\"$cli\" param1=stop param2=--notify terminal=false refresh=true"; fi
  else
    echo "${line:-Inbox empty — nothing waiting}"
    echo "---"
    echo "Open Inbox | bash=\"$cli\" param1=desktop param2=inbox terminal=false"
    echo "Overview | bash=\"$cli\" param1=desktop param2=overview terminal=false"
    if (( halted == 1 )); then echo "Resume | bash=\"$cli\" param1=resume param2=--notify terminal=false refresh=true"
    else echo "Emergency Stop | bash=\"$cli\" param1=stop param2=--notify terminal=false refresh=true"; fi
  fi
  exit 0
fi

now=$(date +%s)
age=999999
[[ -e "$alive" ]] && age=$(( now - $(stat -f %m "$alive") ))

if (( age > 180 )); then
  echo "! | sfimage=exclamationmark.triangle.fill sfcolor=orange"
  echo "---"
  if [[ "$lang" == "zh" ]]; then
    echo "antevoro 没在跑：$(( age / 60 )) 分钟没有心跳。下面是它停下前的收件箱，现在点头没人执行 | color=orange"
    echo "体检 | bash=\"$cli\" param1=desktop param2=settings/service terminal=false"
    echo "重新拉起 | bash=\"$cli\" param1=service param2=restart param3=--notify terminal=false refresh=true"
  else
    echo "antevoro is not running: no heartbeat for $(( age / 60 )) min. Below is the last inbox snapshot; actions won't execute until restarted | color=orange"
    echo "Diagnostics | bash=\"$cli\" param1=desktop param2=settings/service terminal=false"
    echo "Restart service | bash=\"$cli\" param1=service param2=restart param3=--notify terminal=false refresh=true"
  fi
  echo "---"
  sed -n '3,$p' "$menu" | grep -v -E 'param1="(react|confirm|answer)"|param2="inbox/[^"]*/(confirm|answer)"'
  exit 0
fi

# Opening the menu counts as seeing the items listed in it (periodic refreshes do not)
if [[ "${SWIFTBAR_PLUGIN_REFRESH_REASON:-}" == "MenuOpen" && -d "$home/spool" ]]; then
  f="$home/spool/$now-menu.json"
  printf '%s' '{"source":"user","type":"inbox.read","key":"menubar","summary":"User opened menubar","salience":0}' > "$f.tmp" && mv "$f.tmp" "$f"
fi
cat "$menu"

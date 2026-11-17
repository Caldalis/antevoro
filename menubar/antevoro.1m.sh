#!/bin/bash
# SwiftBar/xbar 插件（architecture-v3 §8.4，梯子第 1 档）：菜单栏读 badge.txt，点开看收件箱、紧急停止。
set -u
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

root="$(cd "$(dirname "$0")/.." && pwd)"
cli="$root/bin/antevoro"
badge="$HOME/.antevoro/state/badge.txt"

line=""
[[ -r "$badge" ]] && line="$(<"$badge")"

count=0
if [[ "$line" == *"收件箱："* ]]; then
  while read -r n; do count=$((count + n)); done < <(printf '%s' "$line" | sed 's/.*收件箱：//' | grep -oE '[0-9]+')
fi

if [[ "$line" == *"紧急停止"* ]]; then
  echo "停 | sfimage=pause.circle.fill sfcolor=red"
elif (( count > 0 )); then
  echo "$count | sfimage=tray.full.fill"
else
  echo "✓ | sfimage=tray sfcolor=gray"
fi
echo "---"
echo "${line:-收件箱空，没什么等你}"
echo "---"
echo "打开收件箱 | bash=$cli param1=inbox terminal=true"
echo "状态 | bash=$cli param1=status terminal=true"
if [[ "$line" == *"紧急停止"* ]]; then
  echo "解除停止 | bash=$cli param1=resume terminal=true"
else
  echo "紧急停止 | bash=$cli param1=stop terminal=true"
fi

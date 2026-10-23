#!/usr/bin/env bash
# 第 0 步实验（a）入口。见 experiments/step0/README.md。
# 用法：experiments/step0/run.sh [--mode fresh|persistent|both] [--only 01,05] [--model deepseek-v4.1-flash-mb] [--label 名字]
set -euo pipefail
cd "$(dirname "$0")/../.."
command -v codex >/dev/null || { echo "需要 codex-cli（brew install codex 或 npm i -g @openai/codex）"; exit 1; }
[ -f codex-key.md ] || { echo "缺 codex-key.md：两行，'网关: <url>' 与 'key: <key>'。此文件在 .gitignore 里。"; exit 1; }
ls experiments/step0/digests/*.json >/dev/null 2>&1 || node experiments/step0/dataset/build.ts
exec node experiments/step0/run.ts "$@"

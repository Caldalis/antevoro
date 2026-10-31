#!/bin/sh
# 刷新 src/codex/tlds.ts：从 IANA 拉顶级域全表
set -e
cd "$(dirname "$0")/.."
curl -sS -m 60 https://data.iana.org/TLD/tlds-alpha-by-domain.txt -o /tmp/antevoro-tlds.txt
python3 - <<'PY'
tlds=[l.strip().lower() for l in open('/tmp/antevoro-tlds.txt',encoding='utf8') if l.strip() and not l.startswith('#')]
ver=[l for l in open('/tmp/antevoro-tlds.txt',encoding='utf8') if l.startswith('#')][0].strip('# \n')
body=',\n'.join('  '+', '.join(f"'{t}'" for t in tlds[i:i+24]) for i in range(0,len(tlds),24))
open('src/codex/tlds.ts','w',encoding='utf8').write(f"""// IANA 顶级域全表（{ver}；来源 https://data.iana.org/TLD/tlds-alpha-by-domain.txt）。
// 手的网络经 codex 的代理放行"任何公网域名"：代理不认全局通配，只认 *.tld 与 **.tld，所以要把全部顶级域列出来。更新：bash scripts/update-tlds.sh
export const TLDS: readonly string[] = [
{body},
];
""")
print('updated', len(tlds))
PY

// 按 worktree 里实际改了什么评估风险（architecture-v3 §6.3）。手用散文报告，所以只看文件，不看自述。

export interface Changes { modified: string[]; created: string[]; deleted: string[]; commits: Array<{ hash: string; message: string }> }

export interface RiskAssessment {
  level: 'none' | 'safe' | 'reversible' | 'dangerous';
  decision: 'nothing' | 'publish' | 'reject';
  explanation: string;
  files: number;
}

const DOC = /\.(md|txt|json|toml|ya?ml|lock)$|(^|\/)(README|CHANGELOG|LICENSE)/i;
const SENSITIVE = /(^|\/)(\.env|\.npmrc|\.netrc|id_rsa|.*\.pem|.*\.key|credentials.*|.*secret.*)$/i;
const CI_OR_HOOKS = /^\.github\/|^\.git\/|(^|\/)\.husky\//;
const JUNK = /(^|\/)(node_modules|\.pnpm-store|dist|build)(\/|$)/;

export function assessRisk(c: Changes): RiskAssessment {
  const all = [...c.modified, ...c.created, ...c.deleted];
  if (!all.length && !c.commits.length) return { level: 'none', decision: 'nothing', explanation: '没有改动', files: 0 };
  const reasons: string[] = [];
  let level: RiskAssessment['level'] = 'safe';
  if (all.some((f) => JUNK.test(f))) { level = 'dangerous'; reasons.push('改动里有依赖或构建产物目录'); }
  if (all.some((f) => SENSITIVE.test(f))) { level = 'dangerous'; reasons.push('碰到了像凭据的文件'); }
  if (level !== 'dangerous') {
    if (all.some((f) => CI_OR_HOOKS.test(f))) { level = 'reversible'; reasons.push('改了 CI 或 git 钩子配置'); }
    if (c.deleted.length) { level = 'reversible'; reasons.push(`删了 ${c.deleted.length} 个文件`); }
    if (all.some((f) => !DOC.test(f))) { level = 'reversible'; reasons.push('改了代码或配置'); }
    if (level === 'safe') reasons.push('只改了文档类文件');
  }
  return {
    level,
    decision: level === 'dangerous' ? 'reject' : 'publish',
    explanation: `${reasons.join('；')}；${all.length} 个文件，${c.commits.length} 个提交，在 git 控制下，落地是快进合并，可撤销`,
    files: all.length,
  };
}

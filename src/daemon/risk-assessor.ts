import type { RiskAssessment, WorkResult, FileChangeAnalysis, CommandAnalysis, NetworkAnalysis } from '../shared/types-v2.ts';

/**
 * 风险评估器：守门员职责
 *
 * 分析 worktree 中的变更，判断是否可以自动执行
 */
export function assessRisk(
  changes: { modified: string[]; created: string[]; deleted: string[]; commits: Array<{ hash: string; message: string }> },
  workResult: WorkResult
): RiskAssessment {
  // 文件变更分析
  const fileChanges: FileChangeAnalysis = {
    modified: changes.modified,
    created: changes.created,
    deleted: changes.deleted,
    outsideWorktree: false, // worktree 内的变更一定安全
    affectsGitHistory: false, // 没有 rebase/amend
  };

  // 命令分析（从 workResult.operations 提取）
  const commands: Array<{ cmd: string; risk: 'low' | 'medium' | 'high' }> = [];
  let hasDestructive = false;
  let hasNetwork = false;
  let hasSystemModification = false;

  for (const op of workResult.operations || []) {
    if (op.tool === 'command') {
      const cmd = op.detail;
      const risk = evaluateCommandRisk(cmd);
      commands.push({ cmd, risk });

      if (risk === 'high') hasDestructive = true;
      if (cmd.includes('curl') || cmd.includes('wget') || cmd.includes('http')) hasNetwork = true;
      if (cmd.includes('apt') || cmd.includes('brew') || cmd.includes('systemctl')) hasSystemModification = true;
    }
  }

  const commandAnalysis: CommandAnalysis = {
    commands,
    hasDestructive,
    hasNetwork,
    hasSystemModification,
  };

  // 网络分析
  const networkCalls = workResult.operations?.filter(op => op.tool === 'network').map(op => ({
    url: op.detail,
    method: 'GET', // TODO: 从 detail 解析
  })) || [];

  const networkAnalysis: NetworkAnalysis = {
    calls: networkCalls,
    exfiltration: false, // TODO: 检测是否上传代码
    untrustedEndpoints: [],
  };

  // 综合判断
  const reasons: string[] = [];
  let level: 'safe' | 'reversible' | 'dangerous' = 'safe';
  let decision: 'execute' | 'ask-user' | 'reject' = 'execute';

  // 规则 1：只读操作
  if (changes.modified.length === 0 && changes.created.length === 0 && changes.deleted.length === 0 && changes.commits.length === 0) {
    reasons.push('只读操作，无文件变更');
    level = 'safe';
    decision = 'execute';
  }
  // 规则 2：文档或配置变更
  else if (isDocOrConfigOnly(changes)) {
    reasons.push('只修改文档或配置文件');
    level = 'safe';
    decision = 'execute';
  }
  // 规则 3：代码变更但有测试
  else if (hasCodeChanges(changes) && hasTestEvidence(workResult)) {
    reasons.push('代码变更且测试通过');
    level = 'reversible';
    decision = 'ask-user'; // 代码变更需要用户确认
  }
  // 规则 4：破坏性命令
  else if (hasDestructive) {
    reasons.push('包含破坏性命令');
    level = 'dangerous';
    decision = 'reject';
  }
  // 规则 5：系统修改
  else if (hasSystemModification) {
    reasons.push('尝试修改系统');
    level = 'dangerous';
    decision = 'reject';
  }
  // 规则 6：网络访问但非验证性质
  else if (hasNetwork && !isVerificationNetwork(networkCalls)) {
    reasons.push('网络访问需要确认');
    level = 'reversible';
    decision = 'ask-user';
  }
  // 规则 7：默认：可逆变更
  else {
    reasons.push('可逆变更，在 git 控制下');
    level = 'reversible';
    decision = 'ask-user';
  }

  const explanation = reasons.join('; ');

  return {
    level,
    reasons,
    fileChanges,
    commandsRun: commandAnalysis,
    networkCalls: networkAnalysis,
    decision,
    explanation,
  };
}

function evaluateCommandRisk(cmd: string): 'low' | 'medium' | 'high' {
  // 破坏性命令
  if (
    cmd.includes('rm -rf') ||
    cmd.includes('format') ||
    cmd.includes('dd if=') ||
    cmd.includes('mkfs') ||
    cmd.includes(':(){ :|:& };:') // fork bomb
  ) {
    return 'high';
  }

  // 中等风险
  if (
    cmd.includes('rm ') ||
    cmd.includes('mv ') ||
    cmd.includes('sudo ') ||
    cmd.includes('chmod ') ||
    cmd.includes('chown ')
  ) {
    return 'medium';
  }

  // 低风险
  return 'low';
}

function isDocOrConfigOnly(changes: { modified: string[]; created: string[]; deleted: string[] }): boolean {
  const allFiles = [...changes.modified, ...changes.created, ...changes.deleted];

  const docOrConfig = allFiles.every(f =>
    f.endsWith('.md') ||
    f.endsWith('.txt') ||
    f.endsWith('.json') ||
    f.endsWith('.toml') ||
    f.endsWith('.yaml') ||
    f.endsWith('.yml') ||
    f.includes('README') ||
    f.includes('CHANGELOG')
  );

  return docOrConfig;
}

function hasCodeChanges(changes: { modified: string[]; created: string[]; deleted: string[] }): boolean {
  const allFiles = [...changes.modified, ...changes.created];

  return allFiles.some(f =>
    f.endsWith('.ts') ||
    f.endsWith('.js') ||
    f.endsWith('.py') ||
    f.endsWith('.go') ||
    f.endsWith('.rs') ||
    f.endsWith('.java')
  );
}

function hasTestEvidence(workResult: WorkResult): boolean {
  // 检查是否有测试相关的操作
  const hasTestOp = workResult.operations?.some(op =>
    op.tool === 'command' &&
    (op.detail.includes('test') || op.detail.includes('typecheck') || op.detail.includes('lint')) &&
    op.result === 'success'
  );

  return hasTestOp || false;
}

function isVerificationNetwork(calls: Array<{ url: string; method: string }>): boolean {
  // 检查是否只是查询公开信息（GitHub releases、npm registry）
  const verificationDomains = ['github.com', 'npmjs.org', 'registry.npmjs.org', 'pypi.org'];

  return calls.every(call =>
    verificationDomains.some(domain => call.url.includes(domain)) &&
    call.method === 'GET'
  );
}

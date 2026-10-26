import { mkdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// 不依赖启动时的 cwd：章程永远从代码仓库里取
const SOURCE_CHARTER = fileURLToPath(new URL('../../charter/charter-v2.md', import.meta.url));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const ANTEVORO_HOME = join(homedir(), '.antevoro');

export function ensureInitialized(): void {
  console.log('[init] 检查 ~/.antevoro 目录结构');

  // 创建主目录
  mkdirSync(ANTEVORO_HOME, { recursive: true });

  // 创建 codex 子目录（CODEX_HOME）
  const codexHome = join(ANTEVORO_HOME, 'codex');
  mkdirSync(codexHome, { recursive: true });

  // 创建 memory 目录
  const memoryDir = join(ANTEVORO_HOME, 'memory');
  mkdirSync(memoryDir, { recursive: true });

  // 创建 state 目录
  const stateDir = join(ANTEVORO_HOME, 'state');
  mkdirSync(stateDir, { recursive: true });

  // 创建其他必要目录
  mkdirSync(join(ANTEVORO_HOME, 'worktrees'), { recursive: true });
  mkdirSync(join(ANTEVORO_HOME, 'drafts'), { recursive: true });
  mkdirSync(join(ANTEVORO_HOME, 'rounds'), { recursive: true });
  mkdirSync(join(ANTEVORO_HOME, 'wakes'), { recursive: true });

  // 初始化 config.toml（如果不存在）
  const configPath = join(ANTEVORO_HOME, 'config.toml');
  if (!existsSync(configPath)) {
    console.log('[init] 创建 config.toml');
    const config = `# antevoro 配置

[models]
# Chief 模型配置
[models.chief]
model = "deepseek-v4.1-flash-mb"
provider = "modelbest"
effort = "medium"

# Hand 模型配置
[models.hand]
model = "deepseek-v4.1-flash-mb"
provider = "modelbest"

# Adversary 模型配置
[models.adversary]
model = "glm-5.3-mb"
provider = "modelbest"

[workspaces]
# 工作区根目录列表
roots = [
  "~/work",
]

# 排除的应用
excluded_apps = [
  "1Password",
  "Bitwarden",
]

[guard]
max_chief_wakes_per_hour = 4
daily_tokens = 3_000_000
monthly_tokens = 60_000_000
`;
    writeFileSync(configPath, config);
  }

  // 初始化 memory 文件（如果不存在）
  const worldPath = join(memoryDir, 'world.md');
  if (!existsSync(worldPath)) {
    console.log('[init] 创建 memory/world.md');
    const world = `# world.md

## 项目

（待 bootstrap 填充）

## 环境

macOS，工作区在 ~/work。

## 节奏

（待观察）

## 承诺

（待建立）

## 死路

（从失败中学习）

## 工具

git、gh、node、pnpm、codex。
`;
    writeFileSync(worldPath, world);
  }

  const knownPath = join(memoryDir, 'known.md');
  if (!existsSync(knownPath)) {
    console.log('[init] 创建 memory/known.md');
    const known = `# known.md

## Y（接受）

（用户接受的发现和建议）

## N（不要）

（用户明确拒绝的方向）

## E（改天）

（延后执行的事项）

## A/B/C/D（不在这里记，只在注意力账本里）

## =2、=3（要更多同类）
`;
    writeFileSync(knownPath, known);
  }

  syncCharter(memoryDir);

  console.log('[init] ✓ 初始化完成');
}

// memory/charter.md 跟着仓库里的章程走。没被手改过才覆盖：.charter-installed 记着上次装进去的版本
function syncCharter(memoryDir: string): void {
  const target = join(memoryDir, 'charter.md');
  const stamp = join(memoryDir, '.charter-installed');
  if (!existsSync(SOURCE_CHARTER)) {
    console.warn(`[init] 警告：找不到 ${SOURCE_CHARTER}`);
    if (!existsSync(target)) writeFileSync(target, '# Chief 章程\n\n（待填充）\n');
    return;
  }
  const source = readFileSync(SOURCE_CHARTER, 'utf8');
  if (!existsSync(target)) {
    console.log('[init] 创建 memory/charter.md');
  } else {
    const current = readFileSync(target, 'utf8');
    if (current === source) {
      writeFileSync(stamp, sha(source));
      return;
    }
    const installed = existsSync(stamp) ? readFileSync(stamp, 'utf8').trim() : null;
    if (installed !== sha(current)) {
      console.warn('[init] memory/charter.md 被手动改过，没有覆盖。仓库里的章程更新了，需要的话自己合并');
      return;
    }
    console.log('[init] 更新 memory/charter.md 到仓库里的新版本');
  }
  writeFileSync(target, source);
  writeFileSync(stamp, sha(source));
}

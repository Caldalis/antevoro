import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 跑 codex 用哪个二进制：打包后的应用自带一份（bin/codex，装机后不依赖系统里的 codex），
// 否则用 PATH 里的；ANTEVORO_CODEX 可以显式指定
const BUNDLED = fileURLToPath(new URL('../../bin/codex', import.meta.url));

export function codexBin(env: NodeJS.ProcessEnv = process.env, bundled: string = BUNDLED): string {
  return env.ANTEVORO_CODEX || (existsSync(bundled) ? bundled : 'codex');
}

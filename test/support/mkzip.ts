import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// 按 {路径: 内容} 在 dir 下造一个 zip：办公文件的样本都用它（docx、xlsx、pptx 本质就是 zip）
export function mkzip(dir: string, name: string, files: Record<string, string>): string {
  const src = join(dir, `${name}.src`);
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(src, p)), { recursive: true });
    writeFileSync(join(src, p), c);
  }
  const out = join(dir, name);
  execFileSync('zip', ['-q', '-r', out, '.'], { cwd: src });
  return out;
}

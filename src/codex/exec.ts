import { spawn } from 'node:child_process';
import { readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export interface ExecOptions {
  model: string;
  modelProvider: string;
  cwd: string;
  sandbox: 'read-only' | 'workspace-write';
  addDirs?: string[];
  approvalPolicy: 'never' | 'ask';
  developerInstructions: string;
  codexHome: string;
}

export interface ExecResult {
  output: string;
  usage?: {
    totalTokens: number;
  };
  errors: string[];
}

export async function execCodex(prompt: string, opts: ExecOptions): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    // Temporary output file
    const outPath = join(opts.codexHome, '.tmp', `out-${Date.now()}.json`);
    mkdirSync(join(opts.codexHome, '.tmp'), { recursive: true });

    const args = [
      'exec',
      '-',
      '--json',
      '--skip-git-repo-check',
      '-o', outPath,
      '--ephemeral',
      '-C', opts.cwd,
      '-s', opts.sandbox,
      ...(opts.addDirs ?? []).flatMap(d => ['--add-dir', d]),
    ];

    const env = {
      ...process.env,
      CODEX_HOME: opts.codexHome,
    };

    const proc = spawn('codex', args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let usage: any = null;
    const errors: string[] = [];
    let buf = '';

    proc.stdin.end(opts.developerInstructions + '\n\n' + prompt);

    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;

        try {
          const ev = JSON.parse(line) as {
            type?: string;
            usage?: Record<string, number>;
            message?: string;
            item?: { type?: string; message?: string };
          };

          if (ev.type === 'turn.completed' && ev.usage) {
            usage = ev.usage;
          }
          if (ev.type === 'error' && ev.message) {
            errors.push(ev.message);
          }
          if (ev.item?.type === 'error' && ev.item.message && !/Model metadata/.test(ev.item.message)) {
            errors.push(ev.item.message);
          }
        } catch (e) {
          // Skip non-JSON lines
        }
      }
    });

    const stderr: string[] = [];
    proc.stderr.on('data', (chunk) => {
      stderr.push(chunk.toString());
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn codex: ${err.message}`));
    });

    proc.on('exit', (code) => {
      if (code === 0) {
        try {
          const output = readFileSync(outPath, 'utf8');
          rmSync(outPath, { force: true });

          resolve({
            output,
            usage: usage ? { totalTokens: usage.input_tokens + usage.output_tokens } : undefined,
            errors,
          });
        } catch (e) {
          reject(new Error(`Failed to read codex output from ${outPath}: ${e}`));
        }
      } else {
        rmSync(outPath, { force: true });
        reject(new Error(`codex exec exited with code ${code}\nstderr: ${stderr.join('')}\nerrors: ${errors.join(', ')}`));
      }
    });
  });
}

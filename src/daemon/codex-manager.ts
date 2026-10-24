import { spawn, ChildProcess } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export class CodexManager {
  private proc: ChildProcess | null = null;
  private socketPath: string | null = null;
  private codexHome: string;

  constructor(codexHome: string) {
    this.codexHome = codexHome;
  }

  async start(): Promise<void> {
    console.log('[codex] starting app-server daemon');

    // 启动 daemon 并获取 socketPath
    const socketPath = await new Promise<string>((resolve, reject) => {
      const proc = spawn('codex', ['app-server', 'daemon', 'start'], {
        env: { ...process.env, CODEX_HOME: this.codexHome },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';

      proc.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });

      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });

      proc.on('error', (err) => {
        reject(new Error(`Failed to start codex app-server: ${err.message}`));
      });

      proc.on('exit', (code) => {
        if (code === 0) {
          try {
            const lines = stdout.split('\n');
            for (const line of lines) {
              if (line.includes('"status":"started"')) {
                const status = JSON.parse(line);
                if (status.socketPath) {
                  resolve(status.socketPath);
                  return;
                }
              }
            }
            reject(new Error('Failed to parse socketPath from codex output'));
          } catch (e) {
            reject(new Error(`Failed to parse codex output: ${e}`));
          }
        } else {
          reject(new Error(`codex app-server exited with code ${code}\nstderr: ${stderr}`));
        }
      });
    });

    this.socketPath = socketPath;
    console.log(`[codex] daemon started, socket: ${socketPath}`);

    // 等待 socket 可连接（daemon 进程启动需要时间）
    console.log('[codex] waiting for socket to accept connections...');
    const { Socket } = await import('node:net');

    for (let i = 0; i < 50; i++) {
      try {
        await new Promise<void>((resolve, reject) => {
          const testSocket = new Socket();
          const timeout = setTimeout(() => {
            testSocket.destroy();
            reject(new Error('timeout'));
          }, 200);

          testSocket.connect(socketPath, () => {
            clearTimeout(timeout);
            testSocket.end();
            resolve();
          });

          testSocket.on('error', (err) => {
            clearTimeout(timeout);
            reject(err);
          });
        });

        console.log(`[codex] socket ready after ${(i + 1) * 200}ms`);
        return;
      } catch (e) {
        await new Promise(r => setTimeout(r, 200));
      }
    }

    throw new Error(`Socket ${socketPath} not accepting connections after 10s`);
  }

  stop(): void {
    console.log('[codex] stopping app-server');
    // codex daemon 自己管理子进程，只需要发送 stop 命令
    const proc = spawn('codex', ['app-server', 'daemon', 'stop'], {
      env: { ...process.env, CODEX_HOME: this.codexHome },
      stdio: 'inherit',
    });
    proc.on('exit', () => {
      this.socketPath = null;
    });
  }

  getSocketPath(): string {
    if (!this.socketPath) {
      throw new Error('codex app-server not started or socketPath unknown');
    }
    return this.socketPath;
  }

  isRunning(): boolean {
    return this.socketPath !== null && existsSync(this.socketPath);
  }
}

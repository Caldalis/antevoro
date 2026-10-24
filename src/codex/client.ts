import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface CodexClient {
  request(method: string, params: any): Promise<any>;
  close(): void;
}

export function createClient(codexHome: string): CodexClient {
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  const proc = spawn('codex', ['app-server', 'daemon', 'start'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, CODEX_HOME: codexHome },
  });

  const rl = createInterface({ input: proc.stdout });

  rl.on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      if ('id' in msg && typeof msg.id === 'number') {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          if ('error' in msg) {
            p.reject(new Error(msg.error.message ?? 'RPC error'));
          } else {
            p.resolve(msg.result);
          }
        }
      } else if (msg.method) {
        // Notification - handle separately if needed
      }
    } catch (e) {
      console.error('Failed to parse Codex response:', line, e);
    }
  });

  proc.on('exit', (code) => {
    console.error(`Codex app-server exited with code ${code}`);
    for (const p of pending.values()) {
      p.reject(new Error('Codex process exited'));
    }
    pending.clear();
  });

  return {
    request(method: string, params: any): Promise<any> {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        const req = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
        proc.stdin.write(req, (err) => {
          if (err) {
            pending.delete(id);
            reject(err);
          }
        });
      });
    },
    close() {
      proc.kill();
    },
  };
}

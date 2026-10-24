import { Socket } from 'node:net';

export interface CodexClient {
  request(method: string, params: any): Promise<any>;
  close(): void;
}

type NotificationHandler = (method: string, params: any) => void;

export function createClient(socketPath: string, onNotification?: NotificationHandler): Promise<CodexClient> {
  return new Promise((resolveClient, rejectClient) => {
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

    const socket = new Socket();
    let buf = '';
    let connected = false;

    const client: CodexClient = {
      request(method: string, params: any): Promise<any> {
        if (!connected) {
          return Promise.reject(new Error('Socket not connected'));
        }

        return new Promise((resolve, reject) => {
          const id = nextId++;
          pending.set(id, { resolve, reject });
          const req = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
          socket.write(req, (err) => {
            if (err) {
              pending.delete(id);
              reject(err);
            }
          });
        });
      },

      close() {
        socket.end();
      },
    };

    socket.connect(socketPath);

    socket.on('connect', () => {
      connected = true;
      resolveClient(client);
    });

    socket.on('data', (chunk) => {
      buf += chunk.toString();
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;

      try {
        const msg = JSON.parse(line);

        // Response to a request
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
        }
        // Notification (server-initiated event)
        else if (msg.method) {
          if (onNotification) {
            onNotification(msg.method, msg.params ?? {});
          } else {
            console.log('[codex-client] notification:', msg.method);
          }
        }
      } catch (e) {
        console.error('[codex-client] failed to parse line:', line, e);
      }
    }
  });

  socket.on('error', (err) => {
    console.error('[codex-client] socket error:', err);
    if (!connected) {
      rejectClient(err);
    }
    for (const p of pending.values()) {
      p.reject(err);
    }
    pending.clear();
  });

  socket.on('close', () => {
    for (const p of pending.values()) {
      p.reject(new Error('Socket closed'));
    }
    pending.clear();
  });
  });
}

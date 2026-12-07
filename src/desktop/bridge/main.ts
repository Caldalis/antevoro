import { createInterface } from 'node:readline';
import { ANTEVORO_HOME } from '../../shared/config.ts';
import { subscribe } from '../../cli/client.ts';
import { EVENT_KINDS } from '../../daemon/events.ts';
import { createHandlers, type Handlers } from './handlers.ts';
import type { BridgeEvent } from '../api.ts';

// 桌面壳的桥接进程：壳（Electron）跑不了这份代码（TypeScript、原生 sqlite 模块），所以由它拉起一个普通的 node 进程，
// 两边用标准输入输出传一行一个 JSON：{id, method, params} → {id, ok, result | error}；daemon 的推送作为 {event} 转给界面。
// 和 CLI 一样是 daemon 的无逻辑客户端：读库只读，写只经 socket。

console.log = (...args: unknown[]) => console.error(...args);   // 标准输出只走协议
const out = (m: unknown): void => { process.stdout.write(`${JSON.stringify(m)}\n`); };
const emit = (e: BridgeEvent): void => out({ event: e });

const handlers = createHandlers(ANTEVORO_HOME);

createInterface({ input: process.stdin }).on('line', (line) => {
  let msg: { id?: unknown; method?: unknown; params?: unknown };
  try { msg = JSON.parse(line) as typeof msg; } catch { return; }
  const { id, method } = msg;
  const fn = typeof method === 'string' ? (handlers as Record<string, Handlers[keyof Handlers] | undefined>)[method] : undefined;
  if (!fn) { out({ id, ok: false, error: `Unknown method: ${String(method)}` }); return; }
  Promise.resolve().then(() => (fn as (p: unknown) => unknown)(msg.params ?? null))
    .then((result) => {
      if (method === 'language.set' && result && typeof (result as { language?: unknown }).language === 'string') {
        process.env.ANTEVORO_LANG = (result as { language: string }).language;
      }
      out({ id, ok: true, result });
    }, (e: unknown) => out({ id, ok: false, error: e instanceof Error ? e.message : String(e) }));
}).on('close', () => process.exit(0));   // 壳退出了

// 订阅 daemon 的推送；它没在跑或断了就隔几秒再连，连接状态的变化也告诉界面
let up: boolean | null = null;
let retrying = false;
const setUp = (v: boolean): void => { if (up !== v) { up = v; emit({ kind: 'daemon', ts: new Date().toISOString(), data: { up: v } }); } };
const retry = (): void => { if (retrying) return; retrying = true; setTimeout(() => { retrying = false; void listen(); }, 3000); };

async function listen(): Promise<void> {
  const sub = await subscribe(ANTEVORO_HOME, [...EVENT_KINDS], (e) => emit(e as BridgeEvent), () => { setUp(false); retry(); });
  if (!sub) { setUp(false); retry(); return; }
  setUp(true);
}
void listen();

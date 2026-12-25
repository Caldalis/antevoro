import { createInterface } from 'node:readline';
import { larkQuery } from './cli.ts';
import { Lanes } from './lanes.ts';
import { runQuery, type Reply } from './queries.ts';
import { Tells, larkConsume } from './tell.ts';

// 飞书插件：日程、会议、@ 你三路只读感知，加回头查上下文的只读查询。协议见 src/daemon/plugins/protocol.ts

const out = (o: Record<string, unknown>): void => { process.stdout.write(`${JSON.stringify(o)}\n`); };
const query = larkQuery();
let lanes: Lanes | null = null;
let tells: Tells | null = null;
let exclude: string[] = [];

out({ t: 'hello', protocol: 1, version: '1' });

async function onLine(line: string): Promise<void> {
  const m = JSON.parse(line) as Record<string, unknown>;
  if (m.t === 'init') {
    exclude = Array.isArray(m.exclude) ? m.exclude.filter((x): x is string => typeof x === 'string') : [];
    const config = (m.config ?? {}) as Record<string, unknown>;
    tells = new Tells({ config, query, consume: larkConsume(), out, log: (s) => process.stderr.write(`${s}\n`) });
    lanes = new Lanes({ config, exclude, query, out, extra: () => tells?.describe() ?? null });
  } else if (m.t === 'tick') {
    if (typeof m.now === 'string') await Promise.all([lanes?.poll(new Date(m.now)), tells?.tick(Date.now())]);
  } else if (m.t === 'query') {
    const id = String(m.id);
    // 抛了异常也要答，不然宿主白等到超时
    const r = await runQuery(query, exclude, String(m.op), (m.params ?? {}) as Record<string, unknown>).catch((e: unknown): Reply => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    out(r.ok ? { t: 'result', id, ok: true, data: r.data } : { t: 'result', id, ok: false, error: r.error });
  } else if (m.t === 'reply') {
    if (typeof m.id === 'string' && typeof m.text === 'string') await tells?.reply(m.id, m.text);
  } else if (m.t === 'stop') {
    tells?.stop();
    process.exit(0);
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  onLine(line).catch((e: unknown) => process.stderr.write(`${e instanceof Error ? e.message : e}\n`));
}).on('close', () => process.exit(0));

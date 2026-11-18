import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { SocketServer } from '../src/daemon/socket.ts';
import { Events } from '../src/daemon/events.ts';
import { parseRequest, parseSignal, type SpoolSignal } from '../src/daemon/sources/spool.ts';

// antevoro tell 这条命令本身（D75）：真的起一个 CLI 进程，对着一个假的 daemon socket。
// 三种 daemon：新的（有回音）、旧的（不认识 tell 请求：真实机器上 daemon 重启之前就是这样）、没在跑。

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function cli(home: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', join(ROOT, 'src/cli/index.ts'), ...args], { cwd: ROOT, env: { ...process.env, ANTEVORO_HOME: home }, timeout: 30_000 },
      (err, stdout) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout }));
  });
}

function daemon(home: string, onTell: ((text: string) => unknown) | null) {
  const signals: SpoolSignal[] = [];
  const srv = new SocketServer({
    home, log: () => {}, parseSignal, events: new Events(), status: () => ({ chief: { awake: false, trouble: null } }),
    parseRequest: (raw) => (raw.kind === 'tell' && !onTell ? null : parseRequest(raw)),
    onRequest: async (r) => (r.kind === 'tell' && onTell ? onTell(r.text) : { ok: true }),
    onSignal: (s) => { signals.push(s); return { ok: true, id: 's' }; },
  });
  srv.start();
  return { srv, signals };
}

test('tell：等到这次唤醒的结果，打印它做了什么、说了什么、放进收件箱的条目；列出来的那几条记为看到', async () => {
  const home = tmp('tellcli');
  const store = new Store(join(home, 'store.sqlite'));
  const now = new Date().toISOString();
  const item = (id: string, title: string) => store.insertItem({ id, type: 'decide', goalId: null, reportId: null, handId: null, status: 'published', title, detail: null, source: 'chief', badges: ['R1', '机器✓'], rLevel: 'R1', capability: 'files_code', options: null, whyNow: '你点名要的', nudge: 1, landing: null, undo: null, createdAt: now, publishedAt: now, reaction: null, reactedAt: null, undoneAt: null });
  item('item-old', '早先的一条'); item('item-new', 'README 改好了');
  store.close();
  const heard: string[] = [];
  const { srv, signals } = daemon(home, (text) => {
    heard.push(text);
    return { state: 'done', wakeId: 'wake-1', seconds: 12, did: ['派了一只手（hand-1）：改 README'], said: '听懂了：只动安装一节，做好放收件箱', items: [{ id: 'item-new', type: 'decide', title: 'README 改好了', whyNow: '你点名要的', options: null, rLevel: 'R1', badges: ['R1'] }] };
  });
  await wait(150);
  const r = await cli(home, ['tell', '把', 'README', '的安装一节补上']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(heard, ['把 README 的安装一节补上']);
  assert.match(r.out, /心智醒了 12 秒（wake-1），它做了：\n {2}· 派了一只手（hand-1）：改 README\n它说：听懂了：只动安装一节，做好放收件箱/);
  assert.match(r.out, /这次放进收件箱、等你的 1 条：\n 2\. \[要你决定 Y\/N\/E\/L\] \[R1\] \[机器✓\] README 改好了/, '序号和 antevoro inbox 的一致');
  assert.ok(!/早先的一条/.test(r.out), '只列这次放进去的');
  assert.match(r.out, /反应：antevoro react "2Y"/);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'cli', 'last-inbox.json'), 'utf8')), ['item-old', 'item-new'], '接着就能用序号反应');
  const read = signals.find((s) => s.type === 'inbox.read');
  assert.equal(read?.key, 'ids:item-new', '只把列出来的记为看到');
  // 失败的回执：说清错在哪、这句话排到了什么时候；退出码非零
  srv.stop();
  await wait(100);
  const d2 = daemon(home, () => ({ state: 'failed', wakeId: 'wake-2', error: 'turn interrupted；最后的错误：被打断：模型网关 gw:443 连不上，引擎一直在重连', retryAt: new Date(Date.now() + 600_000).toISOString(), offline: true, did: [] }));
  await wait(150);
  const f = await cli(home, ['tell', '在吗']);
  assert.equal(f.code, 1);
  assert.match(f.out, /✗ 心智这次没醒成：turn interrupted/);
  assert.match(f.out, /你这句话没有丢：已排队，模型网关一连上就补/);
  d2.srv.stop();
});

test('tell 对着旧版本的 daemon（不认识 tell 请求）退回只投递；--no-wait 只投递；daemon 没在跑就留在 spool', async () => {
  const home = tmp('tellcli');
  const { srv, signals } = daemon(home, null);
  await wait(150);
  const old = await cli(home, ['tell', '看看依赖有没有过期']);
  assert.equal(old.code, 0, old.out);
  assert.match(old.out, /已交给 daemon，这一拍就叫醒心智（这个 daemon 是旧版本，不会回话/);
  assert.deepEqual(signals.map((s) => [s.type, s.summary, s.salience]), [['user.told', '看看依赖有没有过期', 3]], '话没有丢，也没有重复投');
  const nw = await cli(home, ['tell', '--no-wait', '第二句']);
  assert.match(nw.out, /^已交给 daemon，这一拍就叫醒心智\n$/);
  assert.equal(signals.at(-1)?.summary, '第二句');
  srv.stop();
  await wait(100);
  const off = await cli(home, ['tell', '第三句']);
  assert.match(off.out, /daemon 没在跑：留在 spool\/ 里/);
  const files = readdirSync(join(home, 'spool')).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  assert.equal(JSON.parse(readFileSync(join(home, 'spool', files[0]!), 'utf8')).summary, '第三句');
  const usage = await cli(home, ['tell', '--no-wait']);
  assert.equal(usage.code, 1); assert.match(usage.out, /用法：antevoro tell/);
});

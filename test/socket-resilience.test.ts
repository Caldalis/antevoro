import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import { tmp } from './support/tmp.ts';
import { SocketServer, socketPath } from '../src/daemon/socket.ts';
import { ping, request, subscribe } from '../src/cli/client.ts';
import { Events } from '../src/daemon/events.ts';
import { parseRequest, parseSignal } from '../src/daemon/sources/spool.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('socket 服务端：客户端发完 ping 立刻断连触发 EPIPE，不会变成未捕获异常，后续请求仍正常', async () => {
  const home = tmp('sock-epipe');
  const events = new Events();
  const srv = new SocketServer({
    home, log: () => {}, parseRequest, parseSignal, events,
    onRequest: async (r) => ({ ok: true, echo: r.kind }),
    onSignal: () => ({ ok: true, id: 's' }),
    status: () => ({ ok: true }),
  });
  srv.start();
  await sleep(120);

  const uncaught: Error[] = [];
  const onUncaught = (e: Error) => { uncaught.push(e); };
  process.on('uncaughtException', onUncaught);
  try {
    // 复现真实崩溃：客户端写入 ping 后立刻销毁连接，并阻塞一拍让服务端在读到 ping 时对端已关闭
    await new Promise<void>((resolve, reject) => {
      const c = connect(socketPath(home), () => {
        c.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }) + '\n');
        c.destroy();
        const end = Date.now() + 80;
        while (Date.now() < end) { /* 模拟同步摘要阻塞 */ }
        resolve();
      });
      c.on('error', reject);
    });
    await sleep(120);
    assert.equal(uncaught.length, 0, `不应出现未捕获异常：${uncaught[0]?.message ?? ''}`);

    // 服务端必须依然存活且响应正常
    assert.equal((await ping(home))?.pid, process.pid);
    const r = await request<{ ok: boolean; echo: string }>(home, { kind: 'resume' }, 3_000);
    assert.equal(r.via, 'socket');
    assert.equal(r.reply?.echo, 'resume');
  } finally {
    process.off('uncaughtException', onUncaught);
    srv.stop();
  }
});

test('subscribe：握手未完成时对端断连或超时都立刻返回 null，不再永久挂死；已打开后断连 onClose 只调一次', async () => {
  // 1) 握手阶段服务端收到连接就立刻关（模拟 daemon 崩溃）
  const homeClose = tmp('sub-close');
  const rawClose = createServer((sock) => { sock.end(); });
  await new Promise<void>((res) => rawClose.listen(socketPath(homeClose), res));
  try {
    const t0 = Date.now();
    const sub = await subscribe(homeClose, ['inbox'], () => {}, undefined, 2_000);
    assert.equal(sub, null, '握手前断连应返回 null');
    assert.ok(Date.now() - t0 < 1_000, '应在 close 时立刻返回，而不是傻等超时');
  } finally {
    rawClose.close();
  }

  // 2) 握手阶段服务端卡死不回包：超时返回 null
  const homeHang = tmp('sub-hang');
  const held: Array<{ destroy(): void }> = [];
  const rawHang = createServer((sock) => { held.push(sock); });
  await new Promise<void>((res) => rawHang.listen(socketPath(homeHang), res));
  try {
    const t0 = Date.now();
    const sub = await subscribe(homeHang, ['inbox'], () => {}, undefined, 150);
    assert.equal(sub, null, '握手超时应返回 null');
    assert.ok(Date.now() - t0 < 1_000, '握手超时应尽快返回');
  } finally {
    for (const s of held) s.destroy();
    rawHang.close();
  }

  // 3) 正常建立订阅后，daemon 停掉时 onClose 只回调一次
  const homeLive = tmp('sub-live');
  const events = new Events();
  const srv = new SocketServer({
    home: homeLive, log: () => {}, parseRequest, parseSignal, events,
    onRequest: async () => ({ ok: true }),
    onSignal: () => ({ ok: true, id: 's' }),
    status: () => ({ ok: true }),
  });
  srv.start();
  await sleep(120);
  let closed = 0;
  const sub = await subscribe(homeLive, ['inbox'], () => {}, () => { closed++; }, 2_000);
  assert.ok(sub);
  srv.stop();
  await sleep(120);
  assert.equal(closed, 1, '断连后 onClose 只应触发一次');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readdirSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmp } from './support/tmp.ts';

// 菜单栏插件（D71）：只 cat daemon 渲染好的菜单；daemon 死了要说出来、收起能点的反应；点开菜单记一次"看到了"。

const PLUGIN = fileURLToPath(new URL('../menubar/antevoro.1m.sh', import.meta.url));
const MENU = [
  '2 | templateImage=iVBORw0KGgo=', '---',
  '[要你决定] 合并限流改动',
  '--同意 | bash="/x/antevoro" param1="react" param2="--id" param3="item-a" param4="Y" param5="--notify" terminal=false refresh=true',
  '--确认执行 | bash="/x/antevoro" param1="desktop" param2="inbox/item-b/confirm" terminal=false',
  '--我自己说 | bash="/x/antevoro" param1="desktop" param2="inbox/item-q/answer" terminal=false',
  '--看细节 | bash="/x/antevoro" param1="desktop" param2="inbox/item-a" terminal=false',
  '---', '打开收件箱 | bash="/x/antevoro" param1="desktop" param2="inbox" terminal=false', '',
].join('\n');

function home(): string {
  const h = tmp('menubar');
  mkdirSync(join(h, 'state'));
  mkdirSync(join(h, 'spool'));
  return h;
}
const run = (h: string, env: Record<string, string> = {}): string => execFileSync('bash', [PLUGIN], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: h, ANTEVORO_HOME: h, ...env } });

test('菜单栏插件：daemon 活着就原样给出渲染好的菜单；定时刷新不算看到，点开才算', () => {
  const h = home();
  writeFileSync(join(h, 'state', 'menubar.txt'), MENU);
  writeFileSync(join(h, 'state', 'alive'), 'now\n');
  assert.equal(run(h, { SWIFTBAR_PLUGIN_REFRESH_REASON: 'Schedule' }), MENU);
  assert.equal(readdirSync(join(h, 'spool')).length, 0);
  assert.equal(run(h, { SWIFTBAR_PLUGIN_REFRESH_REASON: 'MenuOpen' }), MENU);
  const files = readdirSync(join(h, 'spool'));
  assert.equal(files.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(h, 'spool', files[0]!), 'utf8')), { source: 'user', type: 'inbox.read', key: 'menubar', summary: 'User opened menubar', salience: 0 });
});

test('菜单栏插件：心跳停了就亮警告、收起能点的反应、不记"看到了"；看细节这类只读的留着', () => {
  const h = home();
  writeFileSync(join(h, 'state', 'menubar.txt'), MENU);
  writeFileSync(join(h, 'state', 'alive'), 'old\n');
  const old = new Date(Date.now() - 20 * 60_000);
  utimesSync(join(h, 'state', 'alive'), old, old);
  const out = run(h, { SWIFTBAR_PLUGIN_REFRESH_REASON: 'MenuOpen' });
  assert.match(out, /^! \| sfimage=exclamationmark\.triangle\.fill sfcolor=orange\n---\nantevoro is not running: no heartbeat for (19|20) min/);
  assert.match(out, /Diagnostics \| bash=".*bin\/antevoro" param1=desktop param2=settings\/service terminal=false/);
  assert.match(out, /Restart service \| bash=".*bin\/antevoro" param1=service param2=restart param3=--notify terminal=false refresh=true/);
  assert.ok(!/param1="react"|\/confirm"|\/answer"/.test(out), '停着的时候点头、确认、回答没人执行，不给点');
  assert.ok(!out.includes('terminal=true'), '停着时也不弹终端');
  assert.match(out, /\[要你决定\] 合并限流改动\n--看细节/);
  assert.equal(readdirSync(join(h, 'spool')).length, 0);
  // Chinese mode
  const zhOut = run(h, { SWIFTBAR_PLUGIN_REFRESH_REASON: 'MenuOpen', ANTEVORO_LANG: 'zh' });
  assert.match(zhOut, /antevoro 没在跑：(19|20) 分钟没有心跳/);
  assert.match(zhOut, /体检 \| bash=/);
});

test('菜单栏插件：旧 daemon 没有渲染菜单时退回只读 badge.txt', () => {
  const h = home();
  writeFileSync(join(h, 'state', 'badge.txt'), 'antevoro Inbox: 1 decision, 2 findings (antevoro inbox)\n');
  const out = run(h);
  const mark = readFileSync(new URL('../assets/menubar.png', import.meta.url)).toString('base64');
  assert.ok(out.startsWith(`3 | templateImage=${mark}\n---\nantevoro Inbox: 1 decision, 2 findings`), out.slice(0, 120));
  assert.match(out, /Open Inbox \| bash=".*bin\/antevoro" param1=desktop param2=inbox terminal=false/);
  assert.ok(!out.includes('terminal=true'));
  writeFileSync(join(h, 'state', 'badge.txt'), '');
  assert.ok(run(h).startsWith(`| templateImage=${mark}\n---\nInbox empty — nothing waiting`), '没东西等的时候只有标志，不带数');
  // Legacy Chinese badge still parsed cleanly
  writeFileSync(join(h, 'state', 'badge.txt'), 'antevoro 收件箱：1 要你决定，2 发现（antevoro inbox）\n');
  const zhOut = run(h, { ANTEVORO_LANG: 'zh' });
  assert.ok(zhOut.startsWith(`3 | templateImage=${mark}\n---\nantevoro 收件箱：1 要你决定，2 发现`), zhOut.slice(0, 120));
  assert.match(zhOut, /打开收件箱 \| bash=/);
});

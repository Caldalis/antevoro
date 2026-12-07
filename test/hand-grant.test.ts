import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseGrants, applyGrants } from '../src/daemon/grants.ts';
import { requestHandGrant } from '../src/daemon/tools/grant.ts';
import { parseRecipe, defaultRLevel, describeRecipe, recipeCapability } from '../src/daemon/landing/index.ts';
import type { Hand } from '../src/shared/types.ts';

// 一次放行：放行项的校验与叠加、hand.grant 配方的分档、心智申请放行的工具

const SECRETS = ['/tmp/zz-home/.ssh', '/tmp/zz-home/.lark-cli'];
const parsed = (raw: unknown) => { const r = parseGrants(raw, SECRETS); if (!r.ok) throw new Error(r.why); return r; };
const whyNot = (raw: unknown): string => { const r = parseGrants(raw, SECRETS); assert.equal(r.ok, false); return r.ok ? '' : r.why; };

test('parseGrants：普通放行不算凭据；碰到凭据目录（含它的上级）算凭据；网络只记一次', () => {
  const plain = parsed([{ mode: 'write', path: '/tmp/zz-out' }, { mode: 'network' }, { mode: 'network' }]);
  assert.equal(plain.credential, false);
  assert.deepEqual(plain.grants, [{ mode: 'write', path: '/tmp/zz-out' }, { mode: 'network' }]);
  assert.equal(parsed([{ mode: 'unlock', path: '/tmp/zz-home/.lark-cli' }]).credential, true);
  assert.equal(parsed([{ mode: 'unlock', path: '/tmp/zz-home/.lark-cli/config.json' }]).credential, true, '禁读目录里面的具体文件也是凭据');
  assert.equal(parsed([{ mode: 'write', path: '/tmp/zz-home' }]).credential, true, '放开上级目录的写，等于碰到它下面的凭据目录');
});

test('parseGrants：不合规的都拒绝并说明原因', () => {
  assert.match(whyNot([]), /至少给一项/);
  assert.match(whyNot(null), /至少给一项/);
  assert.match(whyNot(new Array(9).fill({ mode: 'network' })), /最多放行 8 项/);
  assert.match(whyNot([{ mode: 'exec', path: '/tmp/a' }]), /mode 只能是/);
  assert.match(whyNot([{ mode: 'write', path: 'relative/dir' }]), /绝对路径/);
  assert.match(whyNot([{ mode: 'write', path: '/tmp/a/../b' }]), /绝对路径/);
  assert.match(whyNot([{ mode: 'write', path: '/' }]), /太宽/);
  assert.match(whyNot([{ mode: 'write', path: homedir() }]), /太宽/);
  assert.match(whyNot([{ mode: 'write', path: '/tmp/zz-home/.lark-cli/sub' }]), /写不能放进凭据目录里/);
  assert.match(whyNot([{ mode: 'unlock', path: '/tmp/zz-other' }]), /本来就能读/);
});

test('applyGrants：可写加进 writeRoots，unlock 只摘掉对应的禁读，network 开网；没有放行原样返回', () => {
  const base = { base: ':workspace' as const, writeRoots: ['/w'], denyPaths: [...SECRETS], network: false, envExclude: ['*_TOKEN'] };
  assert.equal(applyGrants(base, null), base);
  assert.equal(applyGrants(base, []), base);
  const w = applyGrants(base, [{ mode: 'write', path: '/tmp/zz-out' }]);
  assert.deepEqual(w.writeRoots, ['/w', '/tmp/zz-out']);
  assert.deepEqual(w.denyPaths, SECRETS);
  const u = applyGrants(base, [{ mode: 'unlock', path: '/tmp/zz-home/.lark-cli' }]);
  assert.deepEqual(u.denyPaths, ['/tmp/zz-home/.ssh']);
  assert.equal(u.network, false);
  const f = applyGrants(base, [{ mode: 'unlock', path: '/tmp/zz-home/.lark-cli/config.json' }]);
  assert.deepEqual(f.denyPaths, SECRETS, '父目录仍禁读');
  assert.deepEqual(f.readAllow, ['/tmp/zz-home/.lark-cli/config.json'], '只放开那个文件');
  assert.equal(applyGrants(base, [{ mode: 'network' }]).network, true);
  assert.deepEqual(base.denyPaths, SECRETS, '不改原来的档');
});

test('hand.grant 配方：凭据类 R3、其余 R1；缺 credential 按最严算；不占能力；不认识的项丢掉', () => {
  const mk = (credential: unknown) => parseRecipe(JSON.stringify({ kind: 'hand.grant', handId: 'hand-a-1', grants: [{ mode: 'write', path: '/tmp/zz-out' }, { mode: 'network' }, { mode: 'bogus' }], ...(credential === undefined ? {} : { credential }) }));
  const loose = mk(false)!, strict = mk(true)!, absent = mk(undefined)!;
  assert.equal(loose.kind, 'hand.grant');
  assert.equal(defaultRLevel(loose), 'R1');
  assert.equal(defaultRLevel(strict), 'R3');
  assert.equal(defaultRLevel(absent), 'R3', '缺 credential 不能当成 R1');
  assert.equal(recipeCapability(loose), null);
  assert.equal((loose as { grants: unknown[] }).grants.length, 2);
  assert.ok(describeRecipe(loose).includes('hand-a-1') && describeRecipe(loose).includes('write /tmp/zz-out'));
  assert.ok(describeRecipe(loose, 'zh').includes('hand-a-1') && describeRecipe(loose, 'zh').includes('可写 /tmp/zz-out'));
  assert.ok(describeRecipe(strict).includes('R3'));
  assert.equal(parseRecipe(JSON.stringify({ kind: 'hand.grant', handId: 'hand-a-1', grants: [{ mode: 'bogus' }] })), null);
  assert.equal(parseRecipe(JSON.stringify({ kind: 'hand.grant', grants: [{ mode: 'network' }] })), null);
});

const hand = (over: Partial<Hand> = {}): Hand => ({
  id: 'hand-t-1', goalId: null, threadId: 't', state: 'finished', what: '读飞书纪要', why: 'y', isolation: 'scratch', network: true, worktree: null, branch: null, baseBranch: null,
  budgetTokens: null, tokensUsed: 0, startedAt: null, finishedAt: null, report: '权限没开：读不到 lark-cli 的配置', risk: null, changes: null, turnId: null, wakeId: null, disposed: false,
  repo: null, dir: null, verification: null, origin: 'user', ...over,
});

function rig(h: Hand) {
  const published: Array<Record<string, unknown>> = [];
  const ctx = {
    inbox: { publish: async (i: Record<string, unknown>) => { published.push(i); return { ok: true, itemId: 'item-1' }; } },
    store: { getHand: (id: string) => (id === h.id ? h : null) }, workspace: { repos: () => [] },
  } as never;
  return { ctx, published };
}
const ask = (ctx: never, grants: unknown) => requestHandGrant.handle({ hand_id: 'hand-t-1', grants, why: '读纪要要用 lark-cli' }, ctx);
async function refused(h: Hand, grants: unknown): Promise<string> {
  const a = rig(h);
  const r = (await ask(a.ctx, grants)) as { ok: boolean; rejected?: string };
  assert.equal(r.ok, false);
  assert.equal(a.published.length, 0, '被拒的不发条目');
  return String(r.rejected);
}

test('request_hand_grant：用户主动派的、已停的手才能申请；普通放行附 credential=false，凭据类附 true', async () => {
  const a = rig(hand());
  const r = await ask(a.ctx, [{ mode: 'write', path: join(tmpdir(), 'zz-out') }]);
  assert.equal(r.ok, true);
  const item = a.published[0]!;
  const landing = JSON.parse(String(item.landing));
  assert.equal(item.type, 'decide');
  assert.equal(item.handId, null, '放行条目不挂手的改动，不走 fs.apply');
  assert.equal(landing.kind, 'hand.grant');
  assert.equal(landing.handId, 'hand-t-1');
  assert.equal(landing.credential, false);
  const b = rig(hand());
  await ask(b.ctx, [{ mode: 'unlock', path: join(homedir(), '.lark-cli') }]);
  assert.equal(JSON.parse(String(b.published[0]!.landing)).credential, true);
});

test('request_hand_grant：项目主动的手、没停的手、旁路手、不合规的放行都被拒，不发条目', async () => {
  const ok = [{ mode: 'write', path: join(tmpdir(), 'zz-out') }];
  assert.match(await refused(hand({ origin: 'self' }), ok), /不是用户主动/);
  assert.match(await refused(hand({ origin: null }), ok), /不是用户主动/);
  assert.match(await refused(hand({ state: 'working' }), ok), /还在跑/);
  assert.match(await refused(hand({ state: 'queued' }), ok), /还在跑/);
  assert.match(await refused(hand({ isolation: 'sidecar' }), ok), /旁路/);
  assert.match(await refused(hand(), []), /至少给一项/);
  assert.match(await refused(hand(), [{ mode: 'unlock', path: join(tmpdir(), 'zz-open') }]), /本来就能读/);
});

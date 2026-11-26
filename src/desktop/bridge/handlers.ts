import { ping, signal } from '../../cli/client.ts';
import { Queries } from './queries.ts';
import { Actions } from './actions.ts';
import { ensureInitialized } from '../../daemon/init.ts';
import { readConfig, writeConfig } from './configfile.ts';
import type { Methods, MethodName } from '../api.ts';

// 方法表：界面能调的就是这些。类型按 api.ts 的约定核对，少一个、形状不对都编译不过。

export type Handlers = { [M in MethodName]: (params: Methods[M]['params']) => Promise<Methods[M]['result']> | Methods[M]['result'] };

export function createHandlers(home: string): Handlers {
  const q = new Queries(home);
  const a = new Actions(home);
  return {
    'overview': async () => { const p = await ping(home); return q.overview({ up: !!p, pid: p?.pid ?? null }); },
    'inbox.list': () => q.inbox(),
    // 用户确实看到了这几条：记给投递的账（和 antevoro inbox 一样）
    'inbox.seen': async ({ ids }) => { if (ids.length) await signal(home, { source: 'user', type: 'inbox.read', key: `ids:${ids.join(',')}`, summary: `用户在桌面端看到了 ${ids.length} 条`, salience: 0 }); return null; },
    'inbox.diff': ({ itemId }) => q.diff(itemId),
    'inbox.react': (p) => a.react(p),
    'inbox.confirm': ({ itemId, now }) => a.confirm(itemId, now),
    'inbox.undo': ({ itemId, note }) => a.undo(itemId, note),
    'tell': ({ text }) => a.tell(text),
    'goals.list': () => q.goals(),
    'goals.add': ({ statement }) => a.goalAdd(statement),
    'goals.patch': (p) => a.goalPatch(p),
    'activity': () => q.activity(),
    'wakes.get': ({ id }) => q.wake(id),
    'memory.list': ({ query, layer, includeInactive }) => q.memory(query, layer, includeInactive),
    'memory.get': ({ id }) => q.memoryDetail(id),
    'memory.review': () => q.memoryReview(),
    'metrics': ({ days }) => q.metrics(days),
    'guard.get': () => q.guard(),
    'guard.set': ({ values, note }) => a.guardSet(values, note),
    'halt': ({ why }) => a.halt(why),
    'resume': () => a.resume(),
    'config.get': () => readConfig(home),
    // 第一次用还没有配置文件：和 CLI 一样先把数据目录和默认配置建出来，再改
    'config.set': ({ changes }) => { ensureInitialized(home); writeConfig(home, changes); return readConfig(home); },
    'secrets.list': () => q.secrets(),
    'secrets.set': ({ name, value }) => { a.secretSet(name, value); return q.secrets(); },
    'service.get': () => q.service(),
    'service.do': ({ action }) => a.service(action, q.config().workspaces.roots),
    'doctor': () => q.doctor(),
    'perception.get': () => q.perception(),
    'perception.grant': ({ what }) => a.perceptionGrant(what),
    'lark.get': () => q.lark(),
    'plugins.get': () => q.plugins(),
    'web.get': () => q.web(),
    'apps.running': () => q.runningApps(),
    'web.show': ({ id }) => q.webCall(id),
    'lark.grant': () => a.larkGrant(),
  };
}

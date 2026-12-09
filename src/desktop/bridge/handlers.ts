import { existsSync } from 'node:fs';
import { ping, signal } from '../../cli/client.ts';
import { Queries } from './queries.ts';
import { Actions, type ActionDeps } from './actions.ts';
import { ensureInitialized } from '../../daemon/init.ts';
import { readConfig, writeConfig } from './configfile.ts';
import { languageFile, normalizeLang, readLanguage, writeLanguage, type Lang } from '../../shared/locale.ts';
import type { Methods, MethodName } from '../api.ts';

export type Handlers = { [M in MethodName]: (params: Methods[M]['params']) => Promise<Methods[M]['result']> | Methods[M]['result'] };

export function createHandlers(home: string, initialLang?: Lang, actionDeps?: ActionDeps): Handlers {
  let lang: Lang = initialLang ?? readLanguage(home);
  const getLang = () => lang;
  const q = new Queries(home, getLang);
  const a = new Actions(home, getLang, actionDeps);
  return {
    'overview': async () => { const p = await ping(home); return q.overview({ up: !!p, pid: p?.pid ?? null, version: typeof p?.version === 'string' ? p.version : null }); },
    'inbox.list': () => q.inbox(),
    'inbox.seen': async ({ ids }) => { if (ids.length) await signal(home, { source: 'user', type: 'inbox.read', key: `ids:${ids.join(',')}`, summary: lang === 'zh' ? `用户在桌面端看到了 ${ids.length} 条` : `User viewed ${ids.length} inbox items in desktop app`, salience: 0 }); return null; },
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
    'config.set': ({ changes }) => {
      ensureInitialized(home, lang);
      if (!existsSync(languageFile(home))) writeLanguage(home, lang);
      writeConfig(home, changes, lang);
      return readConfig(home);
    },
    'secrets.list': () => q.secrets(),
    'secrets.set': ({ name, value }) => { a.secretSet(name, value); return q.secrets(); },
    'service.get': () => q.service(),
    'service.do': ({ action }) => a.service(action, q.config().workspaces.roots),
    'service.stopAll': () => a.stopAll(),
    'tray.state': async () => { const p = await ping(home); return q.trayState(!!p); },
    'tray.opened': async () => {
      if (await ping(home)) {
        await signal(home, { source: 'user', type: 'inbox.read', key: 'menubar', summary: 'User opened menubar', salience: 0 });
      }
      return null;
    },
    'doctor': () => q.doctor(),
    'perception.get': () => q.perception(),
    'perception.grant': ({ what }) => a.perceptionGrant(what),
    'lark.get': () => q.lark(),
    'plugins.get': () => q.plugins(),
    'web.get': () => q.web(),
    'apps.running': () => q.runningApps(),
    'web.show': ({ id }) => q.webCall(id),
    'lark.grant': () => a.larkGrant(),
    'language.set': ({ language }) => {
      lang = normalizeLang(language);
      if (existsSync(home)) writeLanguage(home, lang);
      return { language: lang };
    },
  };
}

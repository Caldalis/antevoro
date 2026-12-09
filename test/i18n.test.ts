import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { DEFAULT_LANG, normalizeLang, pick } from '../src/shared/lang.ts';
import { readLanguage, writeLanguage, languageFile } from '../src/shared/locale.ts';
import { charterSource, ensureInitialized, ensureStoreDefaults, languageDirective, syncCharter, DEFAULT_GOAL_ID, CONSOLIDATION_TRIGGER_ID } from '../src/daemon/init.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { createHandlers } from '../src/desktop/bridge/handlers.ts';
import { EN_CORE } from '../src/desktop/ui/i18n/en-core.ts';
import { EN_SETTINGS } from '../src/desktop/ui/i18n/en-settings.ts';
import { ZH_CORE } from '../src/desktop/ui/i18n/zh-core.ts';
import { ZH_SETTINGS } from '../src/desktop/ui/i18n/zh-settings.ts';

test('i18n: default language is en, normalization and file persistence work', () => {
  assert.equal(DEFAULT_LANG, 'en');
  assert.equal(normalizeLang(undefined), 'en');
  assert.equal(normalizeLang('en-US'), 'en');
  assert.equal(normalizeLang('zh-CN'), 'zh');
  assert.equal(normalizeLang('zh'), 'zh');
  assert.equal(normalizeLang('fr'), 'en');
  assert.equal(pick('en', 'Hello', '你好'), 'Hello');
  assert.equal(pick('zh', 'Hello', '你好'), '你好');

  const home = tmp('i18n-locale');
  const prev = process.env.ANTEVORO_LANG;
  delete process.env.ANTEVORO_LANG;
  try {
    assert.equal(readLanguage(home), 'en', 'defaults to en when language file does not exist');
    writeLanguage(home, 'zh');
    assert.equal(readLanguage(home), 'zh');
    assert.equal(readFileSync(languageFile(home), 'utf8').trim(), 'zh');
    process.env.ANTEVORO_LANG = 'en';
    assert.equal(readLanguage(home), 'en', 'ANTEVORO_LANG overrides persisted file');
  } finally {
    if (prev === undefined) delete process.env.ANTEVORO_LANG;
    else process.env.ANTEVORO_LANG = prev;
  }
});

test('i18n: charters default to English, switch to Chinese, and respect manual edits', () => {
  for (const role of ['chief', 'hand', 'adversary', 'desktop'] as const) {
    const enPath = charterSource(role, 'en');
    const zhPath = charterSource(role, 'zh');
    assert.ok(existsSync(enPath), `${role} en charter exists`);
    assert.ok(existsSync(zhPath), `${role} zh charter exists`);
    assert.ok(enPath.endsWith('.en.md'));
    assert.ok(!zhPath.endsWith('.en.md'));
  }
  assert.match(languageDirective('en'), /English/);
  assert.match(languageDirective('zh'), /简体中文/);

  const memDir = join(tmp('i18n-charter'), 'memory');
  mkdirSync(memDir, { recursive: true });
  syncCharter(memDir, 'en');
  assert.match(readFileSync(join(memDir, 'charter.md'), 'utf8'), /^# Chief Charter v3/);
  syncCharter(memDir, 'zh');
  assert.match(readFileSync(join(memDir, 'charter.md'), 'utf8'), /^# Chief 章程 v3/);
  syncCharter(memDir, 'en');
  assert.match(readFileSync(join(memDir, 'charter.md'), 'utf8'), /^# Chief Charter v3/);

  // User manual edit is never overwritten when switching language
  writeFileSync(join(memDir, 'charter.md'), '# My custom charter\n');
  syncCharter(memDir, 'zh');
  assert.equal(readFileSync(join(memDir, 'charter.md'), 'utf8'), '# My custom charter\n');
});

test('i18n: desktop bridge language.set switches live between English (default) and Chinese', async () => {
  // Uninitialized home should not be created by language.set alone
  const blankHome = join(tmp('i18n-blank'), 'not-yet');
  const blankH = createHandlers(blankHome);
  const res = await blankH['language.set']({ language: 'zh' });
  assert.deepEqual(res, { language: 'zh' });
  assert.equal(existsSync(blankHome), false, 'does not create uninitialized home directory');
  assert.match((await blankH['lark.get'](null)).lines[0] ?? '', /飞书插件没在跑/);
  await blankH['language.set']({ language: 'en' });
  assert.match((await blankH['lark.get'](null)).lines[0] ?? '', /Lark plugin is not running/);

  // Initialized home persists language and updates goals/triggers/validation live
  const home = tmp('i18n-bridge');
  ensureInitialized(home, 'en');
  const store = new Store(join(home, 'store.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date(), 'en');
  store.close();

  const h = createHandlers(home);
  assert.equal((await h['goals.list'](null)).goals.find((g) => g.id === DEFAULT_GOAL_ID)?.statement, 'Help me');
  assert.match((await h.activity(null)).triggers.find((t) => t.trigger.id === CONSOLIDATION_TRIGGER_ID)?.trigger.why ?? '', /Daily consolidation/);
  await assert.rejects(async () => h['config.set']({ changes: [{ section: 'guard', key: 'daily_tokens', value: 1 }] }), /not editable from Settings/);

  await h['language.set']({ language: 'zh' });
  assert.equal(readLanguage(home), 'zh');
  assert.equal((await h['goals.list'](null)).goals.find((g) => g.id === DEFAULT_GOAL_ID)?.statement, '帮助我');
  assert.match((await h.activity(null)).triggers.find((t) => t.trigger.id === CONSOLIDATION_TRIGGER_ID)?.trigger.why ?? '', /每日整理/);
  await assert.rejects(async () => h['config.set']({ changes: [{ section: 'guard', key: 'daily_tokens', value: 1 }] }), /不是界面能改的配置项/);

  await h['language.set']({ language: 'en' });
  assert.equal(readLanguage(home), 'en');
  assert.equal((await h['goals.list'](null)).goals.find((g) => g.id === DEFAULT_GOAL_ID)?.statement, 'Help me');

  // lark.get plain() should replace standalone "daemon" without mangling "daemon.log"
  await h['language.set']({ language: 'zh' });
  mkdirSync(join(home, 'state'), { recursive: true });
  writeFileSync(join(home, 'state', 'plugins.json'), JSON.stringify({
    plugins: [{
      name: 'lark', label: '飞书', about: '飞书说明', enabled: true, alive: false,
      health: 'error', detail: 'daemon 里插件退出了', hint: '看 daemon.log 里 [plugin:lark] 的行',
      line: '', lastSignalAt: null, sentThisHour: 0, droppedThisHour: 0, focused: false, queries: [], actions: [],
    }],
  }));
  const larkOut = (await h['lark.get'](null)).lines.join('\n');
  assert.match(larkOut, /antevoro 里插件退出了/);
  assert.match(larkOut, /看 daemon\.log 里 \[plugin:lark\] 的行/);
});

test('i18n: desktop UI dictionaries have matching structure for en and zh', () => {
  const en = { ...EN_CORE, ...EN_SETTINGS };
  const zh = { ...ZH_CORE, ...ZH_SETTINGS };
  const keys = (obj: Record<string, unknown>, prefix = ''): string[] =>
    Object.entries(obj).flatMap(([k, v]) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? keys(v as Record<string, unknown>, prefix ? `${prefix}.${k}` : k)
        : [prefix ? `${prefix}.${k}` : k],
    ).sort();
  assert.deepEqual(keys(en as unknown as Record<string, unknown>), keys(zh as unknown as Record<string, unknown>));
  assert.equal(en.appearance.languageTitle, 'Language');
  assert.equal(zh.appearance.languageTitle, '语言');
});

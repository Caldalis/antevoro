import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_LANG, normalizeLang, pick, type Lang } from './lang.ts';

export { DEFAULT_LANG, normalizeLang, pick, type Lang };

export const languageFile = (home: string): string => join(home, 'language');

export function readLanguage(home?: string): Lang {
  const env = process.env.ANTEVORO_LANG;
  if (env) return normalizeLang(env);
  if (home) {
    const file = languageFile(home);
    if (existsSync(file)) {
      try { return normalizeLang(readFileSync(file, 'utf8')); } catch { /* fall through */ }
    }
  }
  return DEFAULT_LANG;
}

export function writeLanguage(home: string, lang: Lang): void {
  const target = languageFile(home);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, `${normalizeLang(lang)}\n`);
  renameSync(tmp, target);
}

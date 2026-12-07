import { usePrefs, getLang } from '../appearance.ts';
import type { Lang } from '../../../shared/lang.ts';
import { EN_CORE } from './en-core.ts';
import { EN_SETTINGS } from './en-settings.ts';
import { ZH_CORE } from './zh-core.ts';
import { ZH_SETTINGS } from './zh-settings.ts';
import type { Messages } from './types.ts';

export type { Lang, Messages };
export { getLang };

const MESSAGES: Record<Lang, Messages> = {
  en: { ...EN_CORE, ...EN_SETTINGS },
  zh: { ...ZH_CORE, ...ZH_SETTINGS },
};

export const getT = (lang: Lang = getLang()): Messages => MESSAGES[lang] ?? MESSAGES.en;
export const useLang = (): Lang => usePrefs().language;
export const useT = (): Messages => getT(useLang());

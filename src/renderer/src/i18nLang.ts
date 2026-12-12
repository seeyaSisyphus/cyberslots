import { useSyncExternalStore } from 'react';

export type I18nLang = 'zh' | 'en';

/** settings 未就绪（init 返回前 / 设置读取失败）时的首帧兜底：
 *  与主进程 DEFAULTS.language 同口径（全新安装默认英文），避免首帧闪中文。 */
let activeLang: I18nLang = 'en';
const listeners = new Set<() => void>();

export function getI18nLang(): I18nLang {
  return activeLang;
}

export function setI18nLang(next: I18nLang | undefined): void {
  const normalized: I18nLang = next === 'en' ? 'en' : 'zh';
  if (normalized === activeLang) return;
  activeLang = normalized;
  for (const listener of listeners) listener();
}

function subscribeI18nLang(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useI18nLang(): I18nLang {
  return useSyncExternalStore(subscribeI18nLang, getI18nLang, getI18nLang);
}

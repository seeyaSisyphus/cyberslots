import { useSyncExternalStore } from 'react';

export type I18nLang = 'zh' | 'en';

let activeLang: I18nLang = 'zh';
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

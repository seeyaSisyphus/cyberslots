import { useCallback } from 'react';
import { create } from 'zustand';
import { zh } from './zh';
import { en } from './en';
import type { MobileLocale, MobileMsgKey } from './types';

export * from './types';

const STORAGE_KEY = 'cs_mobile_locale';

function getInitialLocale(): MobileLocale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') return saved;
  } catch {
    // localStorage disabled/unavailable
  }
  const nav = typeof navigator !== 'undefined' ? navigator.language.toLowerCase() : 'zh';
  return nav.startsWith('en') ? 'en' : 'zh';
}

interface I18nState {
  locale: MobileLocale;
  setLocale: (locale: MobileLocale) => void;
}

export const useI18nStore = create<I18nState>((set) => ({
  locale: getInitialLocale(),
  setLocale: (locale: MobileLocale) => {
    try {
      localStorage.setItem(STORAGE_KEY, locale);
    } catch {
      // ignore
    }
    set({ locale });
  },
}));

const DICTIONARIES = { zh, en };

export function translate(key: MobileMsgKey, params?: Record<string, string | number>, locale?: MobileLocale): string {
  const activeLocale = locale ?? useI18nStore.getState().locale;
  const dict = DICTIONARIES[activeLocale] ?? zh;
  let str: string = dict[key] ?? zh[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      str = str.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
    }
  }
  return str;
}

export const t = translate;

export function useT(): (key: MobileMsgKey, params?: Record<string, string | number>) => string {
  const locale = useI18nStore((s) => s.locale);
  // 引用稳定：全移动端大量 useMemo/useCallback 把 t 放依赖数组；若每次渲染新建
  // 箭头函数，这些 memo 会静默失效（契约 315 的流渲染 ctx 稳定化首当其冲）。
  return useCallback(
    (key: MobileMsgKey, params?: Record<string, string | number>) => translate(key, params, locale),
    [locale],
  );
}

export function useLocale(): [MobileLocale, (locale: MobileLocale) => void] {
  const locale = useI18nStore((s) => s.locale);
  const setLocale = useI18nStore((s) => s.setLocale);
  return [locale, setLocale];
}

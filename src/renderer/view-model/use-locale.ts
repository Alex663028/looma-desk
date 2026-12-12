import { useSyncExternalStore } from 'react';
import {
  getLocale, readStoredLocale, setLocale, storeLocale, subscribeLocale,
  type Locale,
} from './i18n.ts';

export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}

/** Called before the first render so neither surface flashes the default language. */
export function initializeLocale(storage: { getItem(k: string): string | null } | null): Locale {
  const locale = readStoredLocale(storage);
  setLocale(locale);
  applyDocumentLocale(locale);
  return locale;
}

export function changeLocale(
  locale: Locale,
  storage: { setItem(k: string, v: string): void } | null,
): void {
  setLocale(locale);
  storeLocale(storage, locale);
  applyDocumentLocale(locale);
}

function applyDocumentLocale(locale: Locale): void {
  if (typeof document !== 'undefined') document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
}

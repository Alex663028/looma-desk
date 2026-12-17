// Interface text — dictionaries and translation runtime.
//
// Chinese is the default because that is the product's language; English stays
// available so the code reads naturally for anyone who prefers it and so a missing
// translation is obvious rather than silently blank.
//
// Keys are flat and dotted. Values may contain `{name}` placeholders. A key missing
// from the active locale falls back to Chinese and then to the key itself, which makes
// an untranslated string visible instead of rendering nothing.
import { zh as shellZh, en as shellEn } from './shell.ts';
import { zh as agentsZh, en as agentsEn } from './agents.ts';
import { zh as conversationZh, en as conversationEn } from './conversation.ts';
import { zh as modelsZh, en as modelsEn } from './models.ts';
import { zh as toolsZh, en as toolsEn } from './tools.ts';
import { zh as remoteZh, en as remoteEn } from './remote.ts';
import { zh as settingsZh, en as settingsEn } from './settings.ts';

export type Locale = 'zh' | 'en';

export const LOCALE_STORAGE_KEY = 'looma.locale';
export const DEFAULT_LOCALE: Locale = 'zh';

export const zh = { ...shellZh, ...agentsZh, ...conversationZh, ...modelsZh, ...toolsZh, ...remoteZh, ...settingsZh } as const;
export const en: Record<keyof typeof zh, string> = {
  ...shellEn,
  ...agentsEn,
  ...conversationEn,
  ...modelsEn,
  ...toolsEn,
  ...remoteEn,
  ...settingsEn,
};

/** Every key defined by the source dictionary; useful for callers that key tables. */
export type TranslationKey = keyof typeof zh;

/**
 * The lookup takes a plain string on purpose: some call sites build keys from a
 * template (`tasks.status.${status}`), and the runtime contract for an unknown key is
 * to fall back to the key itself rather than throw. The exported `TranslationKey`
 * union still gives editors completion for the literal keys.
 */
const DICTIONARIES: Record<Locale, Record<string, string>> = { zh, en };

let current: Locale = DEFAULT_LOCALE;
const listeners = new Set<() => void>();

export function normalizeLocale(value: unknown): Locale {
  return value === 'en' || value === 'zh' ? value : DEFAULT_LOCALE;
}

export function getLocale(): Locale {
  return current;
}

/** `useSyncExternalStore` subscribes to locale changes; changing it must rerender text. */
export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setLocale(locale: Locale): void {
  const next = normalizeLocale(locale);
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

/** Reads a stored locale, tolerating storage being unavailable. */
export function readStoredLocale(storage: { getItem(k: string): string | null } | null): Locale {
  try {
    return normalizeLocale(storage?.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return DEFAULT_LOCALE;
  }
}

export function storeLocale(
  storage: { setItem(k: string, v: string): void } | null,
  locale: Locale,
): void {
  try {
    storage?.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // A blocked storage must not break the app.
  }
}

/** Replaces `{name}` placeholders. Unknown placeholders are left alone. */
export function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    const value = vars[key];
    return value === undefined ? match : String(value);
  });
}

/**
 * Translates a key for the active locale.
 *
 * Fallback order: active locale → Chinese → the key itself. The key showing up means
 * a translation is missing, which is preferable to rendering an empty string.
 */
export function t(key: string, vars?: Record<string, string | number>, locale: Locale = current): string {
  const table = DICTIONARIES[locale] ?? (zh as Record<string, string>);
  const template = table[key] ?? (zh as Record<string, string>)[key] ?? key;
  return interpolate(template, vars);
}

/** Every key the interface can ask for; used to prove the tables stay in sync. */
export function allKeys(): string[] {
  return [...new Set([...Object.keys(zh), ...Object.keys(en)])].sort();
}

export function missingKeys(locale: Locale): string[] {
  const table = DICTIONARIES[locale];
  return Object.keys(zh).filter((key) => table[key] === undefined).sort();
}

// Theme resolution. The three states are `system`, `light` and `dark`; `system`
// defers to the OS and is the default, because a harness should look native until
// the person says otherwise.

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'looma.theme';

export function normalizePreference(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

export function resolveTheme(preference: ThemePreference, systemPrefersDark: boolean): ResolvedTheme {
  if (preference === 'light') return 'light';
  if (preference === 'dark') return 'dark';
  return systemPrefersDark ? 'dark' : 'light';
}

/** The next preference when the toggle is pressed. Cycles system → dark → light. */
export function nextPreference(current: ThemePreference): ThemePreference {
  if (current === 'system') return 'dark';
  if (current === 'dark') return 'light';
  return 'system';
}

export function preferenceLabel(preference: ThemePreference): string {
  return preference === 'system' ? 'Auto' : preference === 'dark' ? 'Dark' : 'Light';
}

/** Applies the resolved theme to the document and returns what was applied. */
export function applyTheme(
  doc: { documentElement: { dataset: Record<string, string | undefined>; removeAttribute?(name: string): void } },
  preference: ThemePreference,
  systemPrefersDark: boolean,
): ResolvedTheme {
  const resolved = resolveTheme(preference, systemPrefersDark);
  // `system` sets no attribute so the CSS media query can take over. Assigning
  // `undefined` would be stringified to "undefined" by a real DOMStringMap, so
  // the attribute has to be removed instead.
  if (preference === 'system') {
    if (typeof doc.documentElement.removeAttribute === 'function') {
      doc.documentElement.removeAttribute('data-theme');
    } else {
      delete doc.documentElement.dataset['theme'];
    }
  } else {
    doc.documentElement.dataset['theme'] = resolved;
  }
  return resolved;
}

/** Reads a stored preference, tolerating storage being unavailable. */
export function readStoredPreference(storage: { getItem(k: string): string | null } | null): ThemePreference {
  try {
    return normalizePreference(storage?.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

export function storePreference(
  storage: { setItem(k: string, v: string): void } | null,
  preference: ThemePreference,
): void {
  try {
    storage?.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // A blocked storage must not break the app; the choice simply is not remembered.
  }
}

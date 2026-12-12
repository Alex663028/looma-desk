// Reading window.localStorage can itself throw when a browser blocks storage for the
// document. Preferences must degrade to defaults, not prevent the renderer mounting.
export function browserStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

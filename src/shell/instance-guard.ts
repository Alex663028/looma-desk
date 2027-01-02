// Desktop single-instance file lock shared with the headless server.
//
// Electron's `requestSingleInstanceLock()` only covers the Electron userData
// directory and never talks to a `serve.ts` process started against the same
// database. Taking the data-directory file lock (`instance.lock`) in the desktop
// shell as well prevents the two entry points from writing one SQLite file at
// once, and keeps protecting the directory even when Electron's own lock throws.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { acquireInstanceLock, type InstanceLock, type InstanceLockOptions } from '../host/instance-lock.ts';

/** Resolves the exact data directory `startServices()` uses for `state.sqlite`. */
export function resolveDesktopDataDir(envDataDir: string | undefined, userData: () => string): string {
  if (typeof envDataDir === 'string' && envDataDir.trim().length > 0) return envDataDir;
  return userData();
}

/** Creates (and parent-creates) the desktop data directory and locks it. */
export function acquireDesktopDataLock(
  envDataDir: string | undefined,
  userData: () => string,
  options: InstanceLockOptions = {},
): InstanceLock {
  const dataDir = resolveDesktopDataDir(envDataDir, userData);
  mkdirSync(dataDir, { recursive: true });
  return acquireInstanceLock(dataDir, options);
}

export { type InstanceLock } from '../host/instance-lock.ts';

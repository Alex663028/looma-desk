// Binary integrity pins for external processes (plugins and MCP servers).
//
// Installing a plugin or MCP server records the SHA-256 of the executable the
// person approved. Before every spawn the file is checked against that pin: if
// the binary at the approved path was replaced — by an update, by another
// program, by anything — the spawn is refused instead of silently running code
// nobody reviewed. Re-approving is deliberate: remove and reinstall, which
// records the new hash.
//
// The pin covers the executable itself, not files it loads (a `node server.mjs`
// manifest pins node, not server.mjs). That limit is stated where pins are
// shown; hashing argument files would break manifests whose args are flags,
// directories or data.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type { CommandPin } from '../contracts/domain.ts';

/** Hashes the executable at `command`, or returns null when it cannot be read. */
export function pinCommand(command: string): CommandPin | null {
  try {
    const stat = statSync(command);
    if (!stat.isFile()) return null;
    const sha256 = createHash('sha256').update(readFileSync(command)).digest('hex');
    return { sha256, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

/** Validates a stored pin; anything malformed is treated as no pin. */
export function storedCommandPin(value: unknown): CommandPin | null {
  if (typeof value !== 'object' || value === null) return null;
  const pin = value as Partial<CommandPin>;
  if (typeof pin.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(pin.sha256)) return null;
  if (typeof pin.size !== 'number' || !Number.isFinite(pin.size) || pin.size < 0) return null;
  if (typeof pin.mtimeMs !== 'number' || !Number.isFinite(pin.mtimeMs)) return null;
  return { sha256: pin.sha256, size: pin.size, mtimeMs: pin.mtimeMs };
}

export type CommandPinVerdict = 'ok' | 'changed' | 'missing' | 'unpinned';

/**
 * Checks the executable against its pin.
 *
 * Size and mtime are the fast path: hashing a large interpreter on every tool
 * call would tax each turn for a check that almost always passes. When either
 * differs the file is hashed, so a touched-but-identical binary (a reinstall of
 * the same build) still passes, and only different bytes are refused.
 */
export function verifyCommandPin(command: string, pin: CommandPin | null): CommandPinVerdict {
  if (!pin) return 'unpinned';
  let stat;
  try {
    stat = statSync(command);
  } catch {
    return 'missing';
  }
  if (!stat.isFile()) return 'missing';
  if (stat.size === pin.size && stat.mtimeMs === pin.mtimeMs) return 'ok';
  const current = pinCommand(command);
  if (!current) return 'missing';
  return current.sha256 === pin.sha256 ? 'ok' : 'changed';
}

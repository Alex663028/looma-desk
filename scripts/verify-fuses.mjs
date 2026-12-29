// Reads the Electron fuse wire out of a packaged executable and asserts the
// launch-hijacking fuses are off. Config in electron-builder.yml is intent;
// this is evidence from the shipped bytes (a double-clicked exe must not run
// as plain Node because ELECTRON_RUN_AS_NODE is set machine-wide).
//
// Fuse wire format (@electron/fuses): sentinel string, then 1 byte version,
// 1 byte wire length, then one ASCII byte per fuse: '0' disabled, '1' enabled,
// 'r' removed. V1 order: RunAsNode, EnableCookieEncryption,
// EnableNodeOptionsEnvironmentVariable, EnableNodeCliInspectArguments,
// EnableEmbeddedAsarIntegrityValidation, OnlyLoadAppFromAsar,
// LoadBrowserProcessSpecificV8Snapshot, GrantFileProtocolExtraPrivileges.
import { readFileSync } from 'node:fs';

export const FUSE_SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
export const FUSE_V1_NAMES = [
  'RunAsNode',
  'EnableCookieEncryption',
  'EnableNodeOptionsEnvironmentVariable',
  'EnableNodeCliInspectArguments',
  'EnableEmbeddedAsarIntegrityValidation',
  'OnlyLoadAppFromAsar',
  'LoadBrowserProcessSpecificV8Snapshot',
  'GrantFileProtocolExtraPrivileges',
];
/** Fuses that must be disabled in every shipped build. */
export const REQUIRED_DISABLED = [
  'RunAsNode',
  'EnableNodeOptionsEnvironmentVariable',
  'EnableNodeCliInspectArguments',
];

export function readFuseWire(buffer) {
  const at = buffer.indexOf(FUSE_SENTINEL);
  if (at < 0) return null;
  const start = at + FUSE_SENTINEL.length;
  const version = buffer[start];
  const length = buffer[start + 1];
  const wire = {};
  for (let i = 0; i < length && i < FUSE_V1_NAMES.length; i += 1) {
    wire[FUSE_V1_NAMES[i]] = String.fromCharCode(buffer[start + 2 + i]);
  }
  return { version, length, wire };
}

export function checkFuses(exePath) {
  const parsed = readFuseWire(readFileSync(exePath));
  if (!parsed) return { ok: false, detail: 'fuse sentinel not found in executable' };
  const bad = REQUIRED_DISABLED.filter((name) => parsed.wire[name] !== '0');
  return {
    ok: bad.length === 0,
    detail: bad.length
      ? `fuses not disabled: ${bad.map((n) => `${n}=${parsed.wire[n]}`).join(', ')}`
      : `fuse wire v${parsed.version}: ${REQUIRED_DISABLED.map((n) => `${n}=0`).join(', ')}`,
    wire: parsed.wire,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const exe = process.argv[2];
  if (!exe) { console.error('usage: node scripts/verify-fuses.mjs <exe>'); process.exit(2); }
  const result = checkFuses(exe);
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  electron fuses — ${result.detail}`);
  process.exit(result.ok ? 0 : 1);
}

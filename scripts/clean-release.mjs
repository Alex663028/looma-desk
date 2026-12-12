// Removes runtime leftovers from the packaged tree before it is turned into a
// distributable.
//
// Running the packaged executable from `release/win-unpacked` writes the Chromium
// profile and a `startup.log` beside the executable. electron-builder zips that
// directory as it finds it, which is how the published v0.5.0 archive came to contain
// a developer's local paths and a cached browser profile. This is the removal step;
// `verify-desktop-bundle.mjs` fails when the leftovers are still there.
import { existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packaged = join(root, 'release', 'win-unpacked');

/** Paths a run of the packaged application can create in its own directory. */
const LEFTOVERS = [
  'startup.log',
  'data',
  'renderer-sandbox-unavailable',
  'startup-in-progress',
];

if (!existsSync(packaged)) {
  console.log('nothing to clean: release/win-unpacked does not exist');
  process.exit(0);
}

let removed = 0;
for (const name of LEFTOVERS) {
  const target = join(packaged, name);
  if (!existsSync(target)) continue;
  rmSync(target, { recursive: true, force: true });
  console.log(`removed release/win-unpacked/${name}`);
  removed += 1;
}
console.log(removed === 0 ? 'packaged tree already clean' : `removed ${removed} leftover(s)`);

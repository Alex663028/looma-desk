// Removes runtime leftovers and stale updater metadata before a release build.
//
// Running the packaged executable from `release/win-unpacked` writes the Chromium
// profile and a `startup.log` beside the executable. electron-builder zips that
// directory as it finds it, which is how the published v0.5.0 archive came to contain
// a developer's local paths and a cached browser profile. This is the removal step;
// `verify-desktop-bundle.mjs` fails when the leftovers are still there.
//
// It also removes a stale electron-updater `latest.yml` / `*.blockmap` left by older
// builds: the project has no updater client, and packaging is configured (`publish:
// null`, `nsis.differentialPackage: false`) not to recreate them.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packaged = join(root, 'release', 'win-unpacked');
const releaseDir = join(root, 'release');

/** Paths a run of the packaged application can create in its own directory. */
const LEFTOVERS = [
  'startup.log',
  'data',
  'renderer-sandbox-unavailable',
  'startup-in-progress',
];

let removed = 0;

// The project has no electron-updater client. Older builds auto-detected the
// GitHub repository and wrote a mismatched `latest.yml` plus a `*.blockmap`
// beside the real artifacts; remove them so the release folder holds only the
// three distributables the workflow publishes.
if (existsSync(releaseDir)) {
  for (const name of readdirSync(releaseDir)) {
    if (!/^latest(?:-[A-Za-z0-9_-]+)?\.ya?ml$/i.test(name) && !name.toLowerCase().endsWith('.blockmap')) continue;
    rmSync(join(releaseDir, name), { recursive: true, force: true });
    console.log(`removed release/${name}`);
    removed += 1;
  }
}

if (!existsSync(packaged)) {
  console.log(removed === 0 ? 'nothing to clean: release/win-unpacked does not exist' : 'nothing else to clean: release/win-unpacked does not exist');
  process.exit(0);
}

for (const name of LEFTOVERS) {
  const target = join(packaged, name);
  if (!existsSync(target)) continue;
  rmSync(target, { recursive: true, force: true });
  console.log(`removed release/win-unpacked/${name}`);
  removed += 1;
}
console.log(removed === 0 ? 'packaged tree already clean' : `removed ${removed} leftover(s)`);

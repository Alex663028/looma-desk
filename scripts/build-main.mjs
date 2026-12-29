// Builds the Electron main process as a single CommonJS bundle.
//
// Two reasons for bundling rather than emitting tsc output:
//   1. Electron's ESM loader does not expose main-process classes as named
//      exports, so the entry must be CommonJS.
//   2. A single self-contained file means the packaged app needs no node_modules
//      layout at all, which removes a whole class of packaging problems.
//
// `electron` stays external: it is provided by the runtime.
import { build } from 'esbuild';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { writeBuildInfo } from './build-info.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const outDir = join(root, 'dist', 'electron');
const outFile = join(outDir, 'main.cjs');

mkdirSync(outDir, { recursive: true });

console.log('bundling main process…');
const result = await build({
  entryPoints: [join(root, 'src', 'shell', 'main.ts')],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  // The Electron runtime supplies these; bundling them would break the app.
  external: ['electron'],
  sourcemap: false,
  minify: false,
  logLevel: 'warning',
  // Keep `pg`-style optional requires from failing the build.
  logOverride: { 'unsupported-dynamic-import': 'silent' },
  // First bytes of the bundle: leave a launch trace in %TEMP% before any import
  // runs, so "double-click did nothing" is distinguishable from "main never
  // ran". Presence flags only, never values.
  banner: { js: [
    "try{var fs=require('node:fs'),os=require('node:os'),path=require('node:path');",
    "fs.appendFileSync(path.join(os.tmpdir(),'looma-desk-launch.log'),",
    "new Date().toISOString()+' main bundle entered argv='+process.argv.slice(1).join(' ')",
    "+' ELECTRON_RUN_AS_NODE='+(process.env.ELECTRON_RUN_AS_NODE?'set':'unset')",
    "+' NODE_EXTRA_CA_CERTS='+(process.env.NODE_EXTRA_CA_CERTS?'set':'unset')+'\\n')}catch(e){}",
  ].join('') },
});

if (result.errors.length > 0) {
  console.error('bundle failed');
  process.exit(1);
}
if (!existsSync(outFile)) {
  console.error(`expected ${outFile} was not produced`);
  process.exit(1);
}

// `main.cjs` is unambiguous, but a marker keeps any stray .js in this directory on
// the CommonJS loader too.
writeFileSync(join(outDir, 'package.json'), JSON.stringify({ type: 'commonjs' }, null, 2) + '\n', 'utf8');

// Provenance is written in the same step as the bundle, so the two can never
// describe different builds. A release build (--require-clean) refuses to proceed
// from a dirty tree; a source build records `dirty: true` for the verifier.
const requireClean = process.argv.includes('--require-clean');
const buildInfo = writeBuildInfo({ root, requireClean });
const commit = buildInfo.info.commit ? buildInfo.info.commit.slice(0, 12) : 'unknown';
const dirty = buildInfo.info.dirty === null ? 'unknown' : buildInfo.info.dirty;
console.log(`build info: dist/build-info.json (commit ${commit}, dirty ${dirty})`);

const { statSync } = await import('node:fs');
console.log(`main process bundled: dist/electron/main.cjs (${Math.round(statSync(outFile).size / 1024)} KB)`);

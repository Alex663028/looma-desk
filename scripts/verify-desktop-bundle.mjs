// Verifies the desktop build and the packaged application.
//
// Set LOOMA_VERIFY_RUN_PACKAGED=1 to also launch the packaged executable's own
// self-check, which proves the installed app boots its backend. That run passes
// --no-sandbox because a confined session cannot start Chromium's sandbox; a normal
// desktop does not need the flag.
import { readFileSync, existsSync, statSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { checkFuses } from './verify-fuses.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(join(root, 'package.json'));

let failures = 0;
// `dist:dir` produces only win-unpacked. Its absence is a SKIP for a source run, but
// a release run must demand the full tree as well as all three distributables.
const requireDistributables = process.env['LOOMA_VERIFY_REQUIRE_DISTRIBUTABLES'] === '1'
  || process.argv.includes('--require-distributables');
const requirePackagedTree = requireDistributables;
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

// --- 1. compiled main bundle -------------------------------------------------
const mainBundle = join(root, 'dist', 'electron', 'main.cjs');
check('main bundle exists', existsSync(mainBundle),
  existsSync(mainBundle) ? `${Math.round(statSync(mainBundle).size / 1024)} KB` : 'run `pnpm run build:main`');

if (existsSync(mainBundle)) {
  const source = readFileSync(mainBundle, 'utf8');
  check('main bundle is CommonJS', /require\("electron"\)/.test(source) && !/^\s*import\s/m.test(source));
  check('electron stays external', /require\("electron"\)/.test(source));
  // Everything else must be inlined: no relative requires escaping the bundle.
  const relativeRequires = [...source.matchAll(/require\("(\.[^"]+)"\)/g)].map((m) => m[1]);
  check('main bundle is self-contained', relativeRequires.length === 0,
    relativeRequires.length ? relativeRequires.slice(0, 5).join(', ') : 'no relative requires');
}

// --- 1b. build provenance ----------------------------------------------------
// The release gate compares this document with git HEAD. It must exist even for a
// source build, or an artifact could ship with no way to say which tree made it.
const buildInfoPath = join(root, 'dist', 'build-info.json');
check('build info exists', existsSync(buildInfoPath),
  existsSync(buildInfoPath) ? 'dist/build-info.json' : 'run `pnpm run build:main`');
if (existsSync(buildInfoPath)) {
  try {
    const info = JSON.parse(readFileSync(buildInfoPath, 'utf8'));
    const pkgVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
    check('build info is well formed',
      info.schema === 1 && typeof info.commit === 'string' && typeof info.tree === 'string'
        && typeof info.dirty === 'boolean' && info.version === pkgVersion,
      `commit ${String(info.commit).slice(0, 12)}, dirty ${info.dirty}`);
  } catch (error) {
    check('build info is well formed', false, error instanceof Error ? error.message : String(error));
  }
}

// --- 2. renderer bundle ------------------------------------------------------
const rendererIndex = join(root, 'dist', 'renderer', 'index.html');
check('renderer index exists', existsSync(rendererIndex));
if (existsSync(rendererIndex)) {
  const html = readFileSync(rendererIndex, 'utf8');
  const asset = html.match(/src="([^"]+\.js)"/);
  check('renderer references a bundle', !!asset);
  if (asset) {
    const bundlePath = join(root, 'dist', 'renderer', asset[1].replace(/^\.\//, ''));
    const assetsDir = join(root, 'dist', 'renderer', 'assets');
    const jsFiles = existsSync(assetsDir) ? readdirSync(assetsDir).filter((f) => f.endsWith('.js')) : [];
    const total = jsFiles.reduce((sum, f) => sum + statSync(join(assetsDir, f)).size, 0);
    check('renderer entry bundle exists', existsSync(bundlePath), asset[1]);
    check('renderer bundle is substantial', total > 50_000,
      total ? `${jsFiles.length} chunks, ${Math.round(total / 1024)} KB` : 'missing');
  }
}

// --- 3. electron-builder output ---------------------------------------------
const packagedDir = join(root, 'release', 'win-unpacked');
const exe = join(packagedDir, 'Looma Desk.exe');
const asar = join(packagedDir, 'resources', 'app.asar');
const packagedRenderer = join(packagedDir, 'resources', 'renderer', 'index.html');

if (!existsSync(packagedDir) && !requirePackagedTree) {
  // Same policy as the distributables below: an unrun `dist:dir` is not a defect.
  console.log('SKIP  packaged executable — not built (run `pnpm run dist:dir`)');
  console.log('SKIP  app.asar — packaged tree not present');
  console.log('SKIP  renderer shipped beside the asar — packaged tree not present');
} else {
  check('packaged executable exists', existsSync(exe),
    existsSync(exe) ? `${Math.round(statSync(exe).size / 1024 / 1024)} MB` : 'run `pnpm run dist:dir`');
  check('app.asar exists', existsSync(asar),
    existsSync(asar) ? `${Math.round(statSync(asar).size / 1024)} KB` : '');
  check('renderer shipped beside the asar', existsSync(packagedRenderer));
  // Evidence, not intent: read the fuse wire out of the shipped exe. A build
  // where RunAsNode stayed on would exit silently on machines with
  // ELECTRON_RUN_AS_NODE set, however correct electron-builder.yml looks.
  if (existsSync(exe)) {
    const fuses = checkFuses(exe);
    check('packaged exe fuses disable RunAsNode/NODE_OPTIONS/inspect', fuses.ok, fuses.detail);
  }

  // A run performed inside win-unpacked leaves the Chromium profile and the startup
  // log behind, and electron-builder zips the directory as it finds it. The published
  // v0.5.0 archive carried exactly these, including a developer's local paths.
  const strays = ['startup.log', 'data', 'renderer-sandbox-unavailable', 'startup-in-progress']
    .filter((name) => existsSync(join(packagedDir, name)));
  check('packaged tree carries no runtime state', strays.length === 0,
    strays.length ? `stray: ${strays.join(', ')} — run \`pnpm run clean:release\` before packaging` : '');
}

// --- 4. asar payload --------------------------------------------------------
if (existsSync(asar)) {
  // An unreadable or empty asar is a failure, not a reason to skip every payload
  // check. Otherwise a corrupt archive can still produce a green bundle gate.
  let entries = [];
  let asarError = '';
  try {
    // Resolve through electron-builder, the package that actually creates the
    // archive, instead of relying on an undeclared top-level hoisted dependency.
    const electronBuilderRequire = createRequire(require_.resolve('electron-builder/package.json'));
    const asarReader = electronBuilderRequire('@electron/asar');
    entries = asarReader.listPackage(asar).map((f) => f.split('\\').filter(Boolean).join('/'));
  } catch (error) {
    asarError = error instanceof Error ? error.message : String(error);
  }
  if (!asarError) {
    check('asar contains the main bundle', entries.includes('dist/electron/main.cjs'));
    check('asar contains build info', entries.includes('dist/build-info.json'));
    check('asar contains the renderer', entries.includes('dist/renderer/index.html'));
    check('asar carries the notices',
      ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md'].every((f) => entries.includes(f)));
    check('asar ships no node_modules', !entries.some((f) => f.startsWith('node_modules')));
    check('asar stays small (everything bundled)', statSync(asar).size < 5 * 1024 * 1024,
      `${Math.round(statSync(asar).size / 1024)} KB`);
  } else {
    check('asar archive is readable', false, asarError);
  }
}

// --- 5. distributable artifacts ---------------------------------------------
//
// A distributable that was never built is not a defect: `dist` and `dist:dir` are
// separate commands, and an unbuilt optional artifact used to fail the whole gate,
// which made `pnpm run verify` red on a clean checkout. The distinction that matters
// is between "not built" (SKIP) and "built but wrong" (FAIL). Set
// LOOMA_VERIFY_REQUIRE_DISTRIBUTABLES=1 on a release machine to demand they exist.
const releaseDir = join(root, 'release');
const releaseFiles = existsSync(releaseDir) ? readdirSync(releaseDir) : [];
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const zipArtifact = releaseFiles.find((f) => f === `Looma Desk-${version}-x64.zip`);
const portableArtifact = releaseFiles.find((f) => f === `Looma Desk-${version}-portable.exe`);
const nsisArtifact = releaseFiles.find((f) => f === `Looma Desk-${version}-x64.exe`);
// No electron-updater client exists, so latest*.yml and *.blockmap are stale build
// leftovers (the auto-detected GitHub publish target emits them). They are not
// uploaded or checksummed; reject them so a config regression is visible.
const updaterMetadata = releaseFiles.filter(
  (f) => /^latest(?:-[A-Za-z0-9_-]+)?\.ya?ml$/i.test(f) || f.toLowerCase().endsWith('.blockmap'),
);
check('release carries no unused updater metadata', updaterMetadata.length === 0,
  updaterMetadata.length ? `stray: ${updaterMetadata.join(', ')} — run \`pnpm run dist:release\`` : '');

if (zipArtifact) {
  const size = statSync(join(releaseDir, zipArtifact)).size;
  check('zip distributable', size > 20 * 1024 * 1024, `${zipArtifact} — ${Math.round(size / 1024 / 1024)} MB`);
  // electron-builder zips the unpacked tree as it finds it. Inspect the actual
  // archive as well as the directory: an old or contaminated zip is not evidence
  // that this build packaged the renderer and notices.
  let entries = [];
  let zipError = '';
  try {
    const { readZipEntryNames } = await import('./zip-entries.mjs');
    entries = readZipEntryNames(join(releaseDir, zipArtifact));
  } catch (error) {
    zipError = error instanceof Error ? error.message : String(error);
  }
  if (!zipError) {
    check('zip contains the renderer', entries.includes('resources/renderer/index.html'));
    // electron-builder places package notices inside app.asar, not beside it in the
    // archive root. The asar payload checks above are the source of truth for them;
    // the zip must carry that same archive rather than duplicating the files.
    check('zip contains the packaged app', entries.includes('resources/app.asar'));
    check('zip carries no runtime state',
      !entries.some((name) => /^(data\/|startup\.log$|renderer-sandbox-unavailable|startup-in-progress)/.test(name)));
  } else {
    check('zip archive is readable', false, zipError);
  }
} else if (requireDistributables) {
  check('zip distributable', false, 'required, but missing — run `pnpm run dist`');
} else {
  console.log('SKIP  zip distributable — not built (run `pnpm run dist`)');
}
// The portable target compresses the whole app into one executable, which is slow on
// a confined filesystem. Treat it as optional unless a release machine asks for it.
if (portableArtifact) {
  const size = statSync(join(releaseDir, portableArtifact)).size;
  check('portable distributable', size > 20 * 1024 * 1024,
    `${portableArtifact} — ${Math.round(size / 1024 / 1024)} MB`);
} else if (process.env['LOOMA_VERIFY_REQUIRE_PORTABLE'] === '1' || requireDistributables) {
  check('portable distributable', false, 'required, but missing — run `pnpm run dist`');
} else {
  console.log('SKIP  portable distributable — not built (single-file compression; run `pnpm run dist`)');
}

// NSIS is built by running the generated installer once, which needs an interactive
// desktop. That was verified as available on 2026-12-09, so the artifact is now
// produced for real — but it still only exists when `dist:nsis` was run from an
// ASCII-only output path (see docs/SIGNING.md). Absence stays a note unless asked for.
if (nsisArtifact) {
  const size = statSync(join(releaseDir, nsisArtifact)).size;
  // A truncated NSIS stub is a few hundred KB: that is the failure signature when the
  // output path has non-ASCII characters, and it must not pass as a real installer.
  check('nsis installer', size > 50 * 1024 * 1024,
    `${nsisArtifact} — ${Math.round(size / 1024 / 1024)} MB`);
} else if (process.env['LOOMA_VERIFY_REQUIRE_NSIS'] === '1' || requireDistributables) {
  check('nsis installer', false,
    'required, but missing — run `pnpm run dist:nsis` from an ASCII output path (see docs/SIGNING.md)');
} else {
  console.log('SKIP  nsis installer — not built (run `pnpm run dist:nsis`; see docs/SIGNING.md)');
}

// --- 6. optional: boot the packaged application -----------------------------
if (process.env['LOOMA_VERIFY_RUN_PACKAGED'] === '1' && existsSync(exe)) {
  const { spawnSync } = await import('node:child_process');
  const smokeDir = join(root, '.smoke');
  mkdirSync(smokeDir, { recursive: true });
  const reportPath = join(smokeDir, 'verify-packaged.txt');

  const env = { ...process.env, LOOMA_SMOKE: '1', LOOMA_SMOKE_REPORT: reportPath, LOOMA_DATA_DIR: join(smokeDir, 'verify-data') };
  delete env['ELECTRON_RUN_AS_NODE'];
  delete env['NODE_EXTRA_CA_CERTS'];

  const result = spawnSync(exe, ['--no-sandbox', '--disable-gpu'], {
    cwd: root,
    env,
    timeout: 120_000,
    encoding: 'utf8',
  });
  const report = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : '';
  const backendLine = report.split('\n').find((l) => l.startsWith('backend')) ?? '';
  check('packaged app boots its backend', report.includes('SMOKE PASS'),
    report ? backendLine : `no report (status ${result.status}, signal ${result.signal ?? 'none'})`);
  if (report) {
    for (const line of report.split('\n').filter((l) => l.startsWith('packaged') || l.startsWith('remote gateway'))) {
      console.log(`      ${line}`);
    }
  }
}

console.log(`\n${failures === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);

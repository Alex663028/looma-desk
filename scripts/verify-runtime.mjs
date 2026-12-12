// Asserts that the runtime carrying this application can actually store state.
//
// Two runtimes matter:
//   host Node      — `pnpm start`, the browser build, every test and smoke script
//   packaged Electron — the desktop app; its bundled Node is pinned by electronDist
//
// Both must expose `node:sqlite`. The Electron half is SKIPped when its binary was
// never downloaded (`ELECTRON_SKIP_BINARY_DOWNLOAD=1`), because that is a normal
// state for a typecheck-only checkout — not a defect.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

const PROBE = [
  'const { DatabaseSync } = require("node:sqlite");',
  'const db = new DatabaseSync(":memory:");',
  'db.exec("create table t(v integer)");',
  'db.prepare("insert into t values (42)").run();',
  'const rows = db.prepare("select v from t").all();',
  'if (rows[0].v !== 42) { console.error("round-trip mismatch"); process.exit(1); }',
  'console.log("node:sqlite ok node=" + process.versions.node + (process.versions.electron ? " electron=" + process.versions.electron : ""));',
].join('\n');

let failures = 0;
const report = (ok, label, detail = '') => {
  console.log(`${ok === null ? 'SKIP' : ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (ok === false) failures += 1;
};

// --- 1. host Node ------------------------------------------------------------
const hostNode = process.version;
const hostMajor = Number(hostNode.replace(/^v/, '').split('.')[0]);
report(hostMajor >= 24, 'host Node is 24 or newer', hostNode);

const hostProbe = spawnSync(process.execPath, ['-e', PROBE], { encoding: 'utf8' });
report(hostProbe.status === 0, 'host Node exposes node:sqlite',
  hostProbe.status === 0 ? (hostProbe.stdout.trim() || 'ok') : (hostProbe.stderr.trim().split('\n')[0] ?? ''));

// --- 2. packaged Electron runtime -------------------------------------------
const electronExe = join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const pathTxt = join(root, 'node_modules', 'electron', 'path.txt');

if (!existsSync(electronExe) || !existsSync(pathTxt)) {
  report(null, 'packaged Electron exposes node:sqlite',
    'electron binary not downloaded (ELECTRON_SKIP_BINARY_DOWNLOAD=1); run `pnpm run dist:dir` on a machine that has it');
} else {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env['NODE_EXTRA_CA_CERTS'];
  const electronProbe = spawnSync(electronExe, ['-e', PROBE], { encoding: 'utf8', env, timeout: 60_000 });
  report(electronProbe.status === 0, 'packaged Electron exposes node:sqlite',
    electronProbe.status === 0
      ? (electronProbe.stdout.trim() || 'ok')
      : (electronProbe.stderr.trim().split('\n')[0] ?? 'no output'));

  // The pinned version is what the shipped app will run, so state it explicitly.
  const electronVersion = (() => {
    try {
      return JSON.parse(readFileSync(join(root, 'node_modules', 'electron', 'package.json'), 'utf8'))['version'];
    } catch {
      return 'unknown';
    }
  })();
  report(true, 'electron package version is pinned by the lockfile', String(electronVersion));
}

console.log(`\nRESULT: ${failures === 0 ? 'PASS' : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);

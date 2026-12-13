#!/usr/bin/env node
// Records which source tree produced a build.
//
// "The artifacts are new" and "the artifacts came from this commit" are different
// claims. Before this file existed, proving the second one meant unpacking app.asar
// and grepping for a string by hand. The document written here travels inside the
// app (asar, extraResources, and therefore the zip) and is compared with git HEAD by
// verify:release, so the claim is machine-checked instead of remembered.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync as writeText } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const BUILD_INFO_SCHEMA = 1;

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.error) return { ok: false, detail: result.error.message };
  if (result.status !== 0) return { ok: false, detail: (result.stderr || '').trim() || `exit ${result.status}` };
  return { ok: true, value: result.stdout };
}

/**
 * Collects the provenance document for the checkout at `root`.
 *
 * `requireClean` turns every uncertainty (no git, unreadable status, a dirty tree)
 * into an error. The release pipeline uses it; ordinary source builds still write a
 * document with `dirty: true` and the verifier decides whether that is publishable.
 */
export function collectBuildInfo(options = {}) {
  const root = resolve(options.root ?? join(here, '..'));
  const requireClean = options.requireClean === true;
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const head = git(['rev-parse', 'HEAD'], root);
  const tree = git(['rev-parse', 'HEAD^{tree}'], root);
  const status = git(['status', '--porcelain', '-z'], root);
  const problems = [];
  if (!head.ok) problems.push(`git rev-parse HEAD failed: ${head.detail}`);
  if (!tree.ok) problems.push(`git rev-parse HEAD^{tree} failed: ${tree.detail}`);
  if (!status.ok) problems.push(`git status failed: ${status.detail}`);
  const dirty = status.ok ? status.value.length > 0 : null;
  if (dirty === true) problems.push('working tree is dirty; commit the intended tree before building a release');
  if (requireClean && problems.length > 0) {
    throw new Error(`cannot record a release build: ${problems.join('; ')}`);
  }
  return {
    schema: BUILD_INFO_SCHEMA,
    product: pkg.name,
    version: pkg.version,
    commit: head.ok ? head.value.trim() : null,
    tree: tree.ok ? tree.value.trim() : null,
    dirty,
    statusHash: status.ok
      ? createHash('sha256').update(status.value, 'utf8').digest('hex')
      : null,
    builtAt: new Date().toISOString(),
  };
}

/** Writes the provenance document and returns its path. */
export function writeBuildInfo(options = {}) {
  const root = resolve(options.root ?? join(here, '..'));
  const out = resolve(options.out ?? join(root, 'dist', 'build-info.json'));
  const info = collectBuildInfo({ ...options, root });
  mkdirSync(dirname(out), { recursive: true });
  writeText(out, JSON.stringify(info, null, 2) + '\n', { encoding: 'utf8' });
  return { path: out, info };
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const requireClean = process.argv.includes('--require-clean');
  try {
    const { path, info } = writeBuildInfo({ requireClean });
    console.log(`build info: ${path}`);
    console.log(`  commit ${info.commit ? info.commit.slice(0, 12) : 'unknown'}  dirty ${info.dirty === null ? 'unknown' : info.dirty}`);
  } catch (error) {
    console.error(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

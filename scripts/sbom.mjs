#!/usr/bin/env node
// Generates a CycloneDX 1.5 software bill of materials from pnpm-lock.yaml.
//
// The lockfile is the source of truth for which packages the build can pull in:
// node_modules is an installation detail that may be absent or pruned. Licences are
// read from installed package.json files when they are present and declared as
// NOASSERTION otherwise, so a checkout without node_modules still yields a complete,
// honest inventory. Output is sorted and content-addressed (no timestamp) so two runs
// on the same lockfile produce byte-identical SBOMs.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const USAGE = `Looma Desk SBOM generator

Usage:
  node scripts/sbom.mjs [--out <path>] [--root <dir>]

Options:
  --out <path>   output file (default: release/sbom.cdx.json)
  --root <dir>   repository root (default: script parent)
  --help         show this text`;

/** Parses the `packages:` section of a pnpm v9 lockfile into unique name@version pairs. */
export function parseLockfilePackages(lockfileText) {
  const seen = new Set();
  const packages = [];
  let inPackages = false;
  for (const line of lockfileText.split(/\r?\n/)) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    if (/^\S/.test(line)) break;
    const match = line.match(/^  (?:'([^']+)'|([^:\s]+)):\s*$/);
    if (!match) continue;
    const key = match[1] ?? match[2];
    // Peer-dependency suffixes are part of the instance key, not the package version.
    const plain = key.replace(/\(.*$/, '');
    const at = plain.lastIndexOf('@');
    if (at <= 0) continue;
    const name = plain.slice(0, at);
    const version = plain.slice(at + 1);
    if (!name || !version) continue;
    const identity = `${name}@${version}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    packages.push({ name, version });
  }
  return packages.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
}

function licenseText(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    const parts = value.map(licenseText).filter(Boolean);
    return parts.join(' OR ');
  }
  if (value && typeof value === 'object' && typeof value.type === 'string') return value.type.trim();
  return '';
}

function licenseOfPackageJson(pkg) {
  return licenseText(pkg?.license) || licenseText(pkg?.licenses) || 'NOASSERTION';
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function pnpmDirPrefix(name) {
  return name.startsWith('@') ? name.replace('/', '+') : name;
}

function findLicense(root, name, version, pnpmEntries) {
  const top = readJson(join(root, 'node_modules', name, 'package.json'));
  if (top && top.version === version) return licenseOfPackageJson(top);

  const prefix = `${pnpmDirPrefix(name)}@${version}`;
  const entry = pnpmEntries.find((dir) => dir === prefix || dir.startsWith(`${prefix}_`) || dir.startsWith(`${prefix}(`));
  if (entry) {
    const nested = readJson(join(root, 'node_modules', '.pnpm', entry, 'node_modules', name, 'package.json'));
    if (nested) return licenseOfPackageJson(nested);
  }
  return 'NOASSERTION';
}

function purlFor(name, version) {
  const encodedName = name.startsWith('@')
    ? `%40${name.slice(1).split('/').map(encodeURIComponent).join('/')}`
    : encodeURIComponent(name);
  return `pkg:npm/${encodedName}@${encodeURIComponent(version)}`;
}

function deterministicUuid(seed) {
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function licenseChoice(value) {
  return [{ license: { name: value } }];
}

/** Builds the CycloneDX document for the repository at `root`. */
export function buildSbom(root = SCRIPT_ROOT) {
  const pkg = readJson(join(root, 'package.json'));
  if (!pkg || typeof pkg.name !== 'string' || typeof pkg.version !== 'string') {
    throw new Error(`package.json is missing or invalid at ${root}`);
  }
  const lockfilePath = join(root, 'pnpm-lock.yaml');
  if (!existsSync(lockfilePath)) throw new Error(`pnpm-lock.yaml is missing at ${root}`);
  const packages = parseLockfilePackages(readFileSync(lockfilePath, 'utf8'));

  let pnpmEntries = [];
  try {
    pnpmEntries = readdirSync(join(root, 'node_modules', '.pnpm')).sort();
  } catch {
    // No install present: every licence is reported as NOASSERTION.
  }

  const components = packages.map(({ name, version }) => ({
    type: 'library',
    'bom-ref': `${name}@${version}`,
    name,
    version,
    purl: purlFor(name, version),
    licenses: licenseChoice(findLicense(root, name, version, pnpmEntries)),
  }));

  const appRef = `${pkg.name}@${pkg.version}`;
  const seed = [appRef, ...components.map((c) => `${c['bom-ref']}|${c.licenses[0].license.name}`)].join('\n');
  return {
    $schema: 'http://cyclonedx.org/schema/bom-1.5.schema.json',
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${deterministicUuid(seed)}`,
    version: 1,
    metadata: {
      tools: [{ vendor: 'Looma Desk', name: 'looma-desk-sbom', version: pkg.version }],
      component: {
        type: 'application',
        'bom-ref': appRef,
        name: pkg.name,
        version: pkg.version,
        licenses: licenseChoice(licenseText(pkg.license) || 'NOASSERTION'),
      },
    },
    components,
    dependencies: [{ ref: appRef, dependsOn: components.map((c) => c['bom-ref']) }],
  };
}

/** Serialises an SBOM deterministically with LF endings and a final newline. */
export function renderSbom(sbom) {
  return `${JSON.stringify(sbom, null, 2)}\n`;
}

/** Writes the SBOM and returns the absolute path and component count. */
export function writeSbom(root, outPath) {
  const target = resolve(root, outPath);
  const sbom = buildSbom(root);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, renderSbom(sbom), { encoding: 'utf8' });
  return { path: target, components: sbom.components.length };
}

function parseArgs(argv) {
  const options = { out: 'release/sbom.cdx.json', root: SCRIPT_ROOT, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--out') {
      if (!argv[i + 1]) throw new Error('--out requires a path');
      options.out = argv[++i];
    } else if (arg === '--root') {
      if (!argv[i + 1]) throw new Error('--root requires a directory');
      options.root = resolve(argv[++i]);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(USAGE);
    } else {
      const result = writeSbom(options.root, options.out);
      console.log(`Wrote ${result.path} (${result.components} component(s))`);
    }
  } catch (error) {
    console.error(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

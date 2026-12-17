import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSbom, parseLockfilePackages, renderSbom, writeSbom } from '../scripts/sbom.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function sandbox(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-sbom-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

const lockfile = `lockfileVersion: '9.0'

packages:

  '@babel/core@7.29.13(supports-color@7.2.0)':
    resolution: {integrity: sha512-one}
  '@babel/core@7.29.13':
    resolution: {integrity: sha512-two}
  abbrev@4.0.0:
    resolution: {integrity: sha512-three}
  '@scope/pkg@1.2.3':
    resolution: {integrity: sha512-four}

snapshots:

  abbrev@4.0.0: {}
`;

test('sbom: lockfile packages are parsed once, peer variants collapsed and names sorted', () => {
  const packages = parseLockfilePackages(lockfile);
  assert.deepEqual(packages, [
    { name: '@babel/core', version: '7.29.13' },
    { name: '@scope/pkg', version: '1.2.3' },
    { name: 'abbrev', version: '4.0.0' },
  ]);
});

test('sbom: locked packages become a deterministic CycloneDX document with installed licences', () => {
  const { dir, cleanup } = sandbox();
  try {
    write(join(dir, 'package.json'), JSON.stringify({ name: 'demo-app', version: '1.2.3', license: 'Apache-2.0' }));
    write(join(dir, 'pnpm-lock.yaml'), lockfile);
    write(
      join(dir, 'node_modules', '.pnpm', '@babel+core@7.29.13_supports-color@7.2.0', 'node_modules', '@babel', 'core', 'package.json'),
      JSON.stringify({ name: '@babel/core', version: '7.29.13', license: 'MIT' }),
    );
    write(
      join(dir, 'node_modules', 'abbrev', 'package.json'),
      JSON.stringify({ name: 'abbrev', version: '4.0.0', license: { type: 'ISC' } }),
    );

    const sbom = buildSbom(dir);
    assert.equal(sbom.bomFormat, 'CycloneDX');
    assert.equal(sbom.specVersion, '1.5');
    assert.equal(sbom.metadata.component.name, 'demo-app');
    assert.deepEqual(sbom.metadata.component.licenses, [{ license: { name: 'Apache-2.0' } }]);
    assert.match(sbom.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(sbom.components.map((c) => c['bom-ref']), [
      '@babel/core@7.29.13',
      '@scope/pkg@1.2.3',
      'abbrev@4.0.0',
    ]);
    assert.equal(sbom.components[0]!.licenses[0]!.license.name, 'MIT');
    assert.equal(sbom.components[1]!.licenses[0]!.license.name, 'NOASSERTION', 'uninstalled packages are explicit');
    assert.equal(sbom.components[1]!.purl, 'pkg:npm/%40scope/pkg@1.2.3');
    assert.equal(sbom.components[2]!.licenses[0]!.license.name, 'ISC');
    assert.deepEqual(sbom.dependencies, [{
      ref: 'demo-app@1.2.3',
      dependsOn: ['@babel/core@7.29.13', '@scope/pkg@1.2.3', 'abbrev@4.0.0'],
    }]);

    const first = renderSbom(sbom);
    const second = renderSbom(buildSbom(dir));
    assert.equal(first, second, 'the same lockfile and tree must yield byte-identical output');
    assert.equal(first.includes('\r'), false);
    assert.ok(first.endsWith('\n'));
  } finally {
    cleanup();
  }
});

test('sbom: the CLI writes the default output path under release/ with LF and no BOM', () => {
  const { dir, cleanup } = sandbox();
  try {
    write(join(dir, 'package.json'), JSON.stringify({ name: 'demo-app', version: '1.2.3' }));
    write(join(dir, 'pnpm-lock.yaml'), lockfile);
    const script = join(dir, 'scripts', 'sbom.mjs');
    mkdirSync(dirname(script), { recursive: true });
    copyFileSync(join(root, 'scripts', 'sbom.mjs'), script);

    const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const out = join(dir, 'release', 'sbom.cdx.json');
    assert.ok(existsSync(out));
    const bytes = readFileSync(out);
    assert.equal(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, false, 'no BOM');
    assert.equal(bytes.includes(0x0d), false, 'no CR');
    assert.ok(bytes[bytes.length - 1] === 0x0a, 'final newline');
    const parsed = JSON.parse(bytes.toString('utf8')) as { components: unknown[] };
    assert.equal(parsed.components.length, 3);

    const custom = join(dir, 'out', 'custom.cdx.json');
    const written = writeSbom(dir, custom);
    assert.equal(written.path, custom);
    assert.equal(written.components, 3);
  } finally {
    cleanup();
  }
});

test('sbom: the release workflow generates and uploads the SBOM beside the checksum manifest', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts.sbom, 'node scripts/sbom.mjs');
  const workflow = readFileSync(join(root, '.github', 'workflows', 'release.yml'), 'utf8');
  const checksumGate = workflow.indexOf('verify-checksums.mjs --require-distributables');
  const sbomStep = workflow.indexOf('node scripts/sbom.mjs');
  const publish = workflow.indexOf('uses: softprops/action-gh-release@v2');
  assert.ok(checksumGate > 0 && sbomStep > checksumGate && publish > sbomStep,
    'the SBOM is generated after checksums are verified and before publishing');
  assert.match(workflow, /release\/sbom\.cdx\.json/);
  assert.doesNotMatch(workflow, /SHA256SUMS[^\n]*sbom/i, 'the checksum manifest keeps exactly three distributables');
});

test('sbom: the repository lockfile yields a complete sorted inventory', () => {
  const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');
  const expected = parseLockfilePackages(lock);
  const sbom = buildSbom(root);
  assert.ok(expected.length > 100, `expected a real dependency tree, got ${expected.length}`);
  assert.equal(sbom.components.length, expected.length);
  assert.deepEqual(sbom.components.map((c) => c.name).slice().sort(), sbom.components.map((c) => c.name));
  assert.ok(sbom.components.every((c) => c.version.length > 0 && c.purl.startsWith('pkg:npm/')));
});

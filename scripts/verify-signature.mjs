// Reports whether the Windows release executables carry a valid Authenticode
// signature. Unsigned is the expected default for this project; passing
// --require-signed (or --require-when-configured while WIN_CSC_LINK / CSC_LINK or
// SIGNPATH_ORGANIZATION_ID is set) makes a missing or untrusted signature fail the
// release gate instead.
//
// Usage: node scripts/verify-signature.mjs [--require-signed] [--require-when-configured] [--github-output]
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const args = new Set(process.argv.slice(2));
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = String(packageJson.version ?? '');

const files = [
  join(root, 'release', `Looma Desk-${version}-x64.exe`),
  join(root, 'release', `Looma Desk-${version}-portable.exe`),
];

function writeGitHubOutput(status) {
  if (!args.has('--github-output')) return;
  const target = process.env['GITHUB_OUTPUT'];
  if (target) appendFileSync(target, `status=${status}\n`);
}

const configured = Boolean(
  process.env['WIN_CSC_LINK'] || process.env['CSC_LINK'] || process.env['SIGNPATH_ORGANIZATION_ID'],
);
const requireSigned = args.has('--require-signed')
  || (args.has('--require-when-configured') && configured);

if (process.platform !== 'win32') {
  console.log('SKIP  code signature — Authenticode is only checked on Windows');
  writeGitHubOutput('unknown');
  process.exit(requireSigned ? 1 : 0);
}

const present = files.filter((file) => existsSync(file));
if (present.length === 0) {
  console.log('SKIP  code signature — no release executables found (run `pnpm run dist:release`)');
  writeGitHubOutput('unsigned');
  process.exit(requireSigned ? 1 : 0);
}

const quote = (value) => `'${value.replace(/'/g, "''")}'`;
const list = present.map(quote).join(',');
const script = [
  '$result = @()',
  `foreach ($f in @(${list})) {`,
  '  if (-not (Test-Path -LiteralPath $f)) { continue }',
  '  $sig = Get-AuthenticodeSignature -LiteralPath $f',
  "  $subject = ''",
  '  if ($sig.SignerCertificate) { $subject = [string]$sig.SignerCertificate.Subject }',
  '  $result += [pscustomobject]@{ path = $f; status = [string]$sig.Status; subject = $subject }',
  '}',
  'ConvertTo-Json -InputObject @($result) -Compress',
].join('\n');

const probe = spawnSync('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
], { encoding: 'utf8', timeout: 60_000 });

let rows = [];
if (probe.status === 0 && probe.stdout.trim()) {
  try {
    const parsed = JSON.parse(probe.stdout.trim());
    rows = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    rows = [];
  }
}

if (rows.length === 0) {
  const detail = (probe.stderr || probe.stdout || probe.error?.message || 'no output').trim().split('\n')[0];
  console.log(`FAIL  code signature could not be inspected: ${detail}`);
  writeGitHubOutput('unknown');
  process.exit(requireSigned ? 1 : 0);
}

let signed = true;
for (const row of rows) {
  const name = String(row.path).split(/[\\/]/).pop();
  if (row.status === 'Valid') {
    console.log(`SIGNED    ${name} — ${row.subject || 'valid signature'}`);
  } else {
    signed = false;
    console.log(`UNSIGNED  ${name} — ${row.status || 'NotSigned'}`);
  }
}

writeGitHubOutput(signed ? 'signed' : 'unsigned');
if (!signed && requireSigned) {
  console.log('FAIL  a valid Authenticode signature is required but the executables are unsigned or untrusted');
  process.exit(1);
}
console.log(signed ? 'PASS  release executables are code-signed' : 'PASS  release executables are unsigned (expected without a certificate)');

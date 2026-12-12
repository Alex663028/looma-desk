// Checks that release/SHA256SUMS.txt is usable by a stranger — not just correct.
//
// This exists because both failure modes below are invisible on the machine that
// produces the file, and both make the published checksums worthless:
//
//   BOM  — PowerShell 5.1 `Set-Content -Encoding utf8` writes EF BB BF. Every
//          `sha256sum` on Linux, macOS, WSL and Git Bash then reports line 1 as
//          "improperly formatted".
//   CRLF — the same writer terminates lines with CRLF, and `sha256sum -c` looks for a
//          file literally named `Looma Desk-0.5.0-x64.exe\r`.
//
// A release artefact whose hash cannot be checked is worse than no hash: it invites
// people to skip the step. The file is regenerated with LF and no BOM, then verified
// here against the bytes on disk.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sumsPath = join(root, 'release', 'SHA256SUMS.txt');
const requireDistributables = process.env['LOOMA_VERIFY_REQUIRE_DISTRIBUTABLES'] === '1';

let failures = 0;
const report = (status, label, detail = '') => {
  console.log(`${status}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (status === 'FAIL') failures += 1;
};

if (!existsSync(sumsPath)) {
  if (requireDistributables) report('FAIL', 'SHA256SUMS.txt exists', 'required, but missing — run `pnpm run dist`');
  else report('SKIP', 'SHA256SUMS.txt not present', 'built by `pnpm run dist` on a release machine');
  console.log(`\nRESULT: ${failures === 0 ? 'PASS' : `FAIL (${failures})`}`);
  process.exit(failures === 0 ? 0 : 1);
}

const bytes = readFileSync(sumsPath);
const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
report(hasBom ? 'FAIL' : 'PASS', 'no byte-order mark',
  hasBom ? 'starts with EF BB BF — `sha256sum -c` refuses line 1' : 'first byte is the hash');

const crlf = (bytes.toString('latin1').match(/\r\n/g) ?? []).length;
report(crlf === 0 ? 'PASS' : 'FAIL', 'LF line endings',
  crlf === 0 ? 'no CRLF' : `${crlf} CRLF line ending(s) — \`sha256sum -c\` reads the "\\r" as part of the file name`);

// Format is judged on normalised text: the BOM and CRLF problems are already reported
// above as their own failures, so they must not also masquerade as bad line syntax.
const text = bytes.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const lines = text.split('\n').filter((l) => l.trim().length > 0);
report(lines.length > 0 ? 'PASS' : 'FAIL', 'file is not empty', `${lines.length} entry/entries`);

// `<64 hex>  <name>` — two spaces is the format sha256sum itself emits, and the one
// its `-c` mode parses. A single space also works, but the hash is then ambiguous
// with `*`-prefixed binary mode, so both are accepted and reported as-is.
for (const line of lines) {
  const match = line.match(/^([0-9a-fA-F]{64})[ ]+\*?(.+)$/);
  if (!match) {
    report('FAIL', 'line format', `unparseable: ${JSON.stringify(line.slice(0, 40))}`);
    continue;
  }
  const [, expected, name] = match;
  const target = join(root, 'release', name);
  if (!existsSync(target)) {
    report('FAIL', `file present: ${name}`, 'listed in the sums file but not in release/');
    continue;
  }
  const actual = createHash('sha256').update(readFileSync(target)).digest('hex');
  const same = actual.toLowerCase() === expected.toLowerCase();
  const size = Math.round(statSync(target).size / 1024 / 1024);
  report(same ? 'PASS' : 'FAIL', `hash matches: ${name}`,
    same ? `${size} MB` : `expected ${expected.slice(0, 12)}… got ${actual.slice(0, 12)}…`);
}

console.log(`\nRESULT: ${failures === 0 ? 'PASS' : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);

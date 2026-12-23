// Builds the Windows AppContainer sandbox helper with the C# compiler that
// ships with .NET Framework on every Windows machine. No SDK, no downloads:
// the helper is one source file, and this script is also its compile check in
// CI. On other platforms it is a no-op, because the sandbox there needs no
// helper (bubblewrap / sandbox-exec).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'packaging', 'sandbox-helper', 'Program.cs');
const output = join(root, 'dist', 'sandbox-helper.exe');

if (process.platform !== 'win32') {
  console.log('sandbox helper: not Windows, nothing to build');
  process.exit(0);
}

const candidates = [
  join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
];
const csc = candidates.find((candidate) => existsSync(candidate));
if (!csc) {
  console.error('sandbox helper: csc.exe not found; the Windows sandbox cannot be built');
  process.exit(1);
}

mkdirSync(dirname(output), { recursive: true });
execFileSync(csc, [
  '/nologo',
  '/optimize+',
  '/target:exe',
  `/out:${output}`,
  source,
], { stdio: 'inherit' });
console.log(`sandbox helper: built ${output}`);

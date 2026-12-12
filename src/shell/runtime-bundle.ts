import { fnv1a } from '../core/util.ts';

export interface RuntimeBundleDescriptor {
  name: string;
  version: string;
  license: string;
  licenseNoticeRef: string;
  entry: string;
  checksum: string;
  platforms: string[];
}

export interface BundleValidation {
  ok: boolean;
  problems: string[];
}

const PERMISSIVE = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'MPL-2.0', 'Zlib']);

// Reserved descriptor for the optional, separately launched agent runtime.
// Its license notice must be retained in THIRD_PARTY_NOTICES.md. This descriptor is
// deliberately invalid until a real runtime is packaged; production startup must not
// substitute a version/checksum or claim readiness without a process to supervise.
export const BUNDLED_RUNTIME: RuntimeBundleDescriptor = {
  name: 'bundled-agent-runtime',
  version: '0.0.0-pinned',
  license: 'MIT',
  licenseNoticeRef: 'THIRD_PARTY_NOTICES.md#optional-external-runtimes',
  entry: 'runtime/bin/agent-runtime',
  checksum: 'pinned-at-build-time',
  platforms: ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64'],
};

export function validateBundle(d: RuntimeBundleDescriptor): BundleValidation {
  const problems: string[] = [];
  if (!PERMISSIVE.has(d.license)) problems.push(`license "${d.license}" is not on the permissive allowlist`);
  if (!d.licenseNoticeRef) problems.push('licenseNoticeRef is required so the MIT notice is retained');
  if (!d.checksum || d.checksum === 'pinned-at-build-time') problems.push('checksum must be pinned at build time');
  if (!d.entry) problems.push('entry point is required');
  if (d.platforms.length === 0) problems.push('at least one target platform is required');
  if (!/^\d+\.\d+\.\d+/.test(d.version)) problems.push('version must be pinned');
  return { ok: problems.length === 0, problems };
}

export function descriptorFingerprint(d: RuntimeBundleDescriptor): string {
  return fnv1a(`${d.name}@${d.version}:${d.entry}:${d.checksum}`);
}

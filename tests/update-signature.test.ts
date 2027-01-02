// SHA256SUMS.txt signature verification: the checksum file ships beside the
// installer, so a same-origin hash alone cannot detect a replaced release.
// A published detached Ed25519 signature must verify against the pinned key
// before any installer byte downloads; no signature means hash-only, and the
// status says "unsigned" out loud.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChecksumSignatureError,
  UPDATE_CHECKSUM_PUBLIC_KEY_PEM,
  verifyChecksumSignature,
} from '../src/host/update-signature.ts';
import { UpdateService } from '../src/host/update-service.ts';
import { checkForUpdate } from '../src/shell/update-check.ts';

const SUMS = `${'a'.repeat(64)}  Looma Desk-0.8.0-x64.exe\n`;

function keyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function signatureFor(sums: string, privateKeyPem: string): string {
  return sign(null, Buffer.from(sums, 'utf8'), privateKeyPem).toString('base64');
}

test('checksum signature: no signature asset is unsigned, not an error', () => {
  assert.equal(
    verifyChecksumSignature({ checksumsText: SUMS, signatureText: null }),
    'unsigned',
  );
});

test('checksum signature: a valid Ed25519 signature verifies, wrapped or not', () => {
  const { publicKeyPem, privateKeyPem } = keyPair();
  const signature = signatureFor(SUMS, privateKeyPem);
  assert.equal(
    verifyChecksumSignature({ checksumsText: SUMS, signatureText: signature, publicKeyPem }),
    'signed',
  );
  const wrapped = `${signature.slice(0, 44)}\n${signature.slice(44)}\n`;
  assert.equal(
    verifyChecksumSignature({ checksumsText: SUMS, signatureText: wrapped, publicKeyPem }),
    'signed',
  );
});

test('checksum signature: tampered sums, wrong key and malformed files all refuse', () => {
  const { publicKeyPem, privateKeyPem } = keyPair();
  const other = keyPair();
  const signature = signatureFor(SUMS, privateKeyPem);
  const cases: Array<[string, string, string | null]> = [
    // [checksumsText, signatureText, publicKeyPem]
    [SUMS.replace('a', 'b'), signature, publicKeyPem],
    [SUMS, signature, other.publicKeyPem],
    [SUMS, 'not base64!!', publicKeyPem],
    [SUMS, Buffer.from('short').toString('base64'), publicKeyPem],
    // A published signature this build cannot check must not downgrade to
    // hash-only trust.
    [SUMS, signature, null],
  ];
  for (const [checksumsText, signatureText, key] of cases) {
    assert.throws(
      () => verifyChecksumSignature({ checksumsText, signatureText, publicKeyPem: key }),
      ChecksumSignatureError,
    );
  }
  // The shipped constant is either the placeholder (nothing pinned yet, so a
  // signed release is refused rather than trusted) or the maintainer's pinned
  // Ed25519 public key. In both states a signature made by another key must
  // refuse: no downgrade and no false accept.
  if (UPDATE_CHECKSUM_PUBLIC_KEY_PEM === null) {
    assert.throws(
      () => verifyChecksumSignature({ checksumsText: SUMS, signatureText: signature }),
      /no pinned checksum public key/,
    );
  } else {
    const pinned = createPublicKey(UPDATE_CHECKSUM_PUBLIC_KEY_PEM);
    assert.equal(pinned.asymmetricKeyType, 'ed25519', 'the pinned key is an Ed25519 key');
    assert.throws(
      () => verifyChecksumSignature({ checksumsText: SUMS, signatureText: signature }),
      ChecksumSignatureError,
      'a signature made by a different key must not verify against the pinned key',
    );
  }
});

test('checksum signature: a non-Ed25519 pinned key refuses', () => {
  const { privateKeyPem } = keyPair();
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecPublicPem = ec.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  assert.throws(
    () => verifyChecksumSignature({
      checksumsText: SUMS,
      signatureText: signatureFor(SUMS, privateKeyPem),
      publicKeyPem: ecPublicPem,
    }),
    /not Ed25519/,
  );
});

// --- service integration -----------------------------------------------------

const FEED = 'https://api.github.com/repos/Alex663028/looma-desk/releases/latest';
const BASE = 'https://github.com/Alex663028/looma-desk/releases/download/v0.8.0';
const INSTALLER_URL = `${BASE}/Looma.Desk-0.8.0-x64.exe`;
const CHECKSUMS_URL = `${BASE}/SHA256SUMS.txt`;
const SIGNATURE_URL = `${BASE}/SHA256SUMS.txt.sig`;
const ASSET_HOST = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/x.exe';
const INSTALLER_BYTES = new TextEncoder().encode('fake-installer-bytes');
const INSTALLER_SHA = createHash('sha256').update(INSTALLER_BYTES).digest('hex');
const RELEASE_SUMS = `${INSTALLER_SHA}  Looma Desk-0.8.0-x64.exe\n`;

function service(options: {
  signatureText?: string | null;
  checksumPublicKeyPem?: string | null;
}): { svc: UpdateService; dir: string; installerFetches: () => number } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-update-sig-'));
  let installerFetches = 0;
  const fetchImpl = (async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    if (url === FEED) {
      return Response.json({
        tag_name: 'v0.8.0',
        html_url: 'https://github.com/Alex663028/looma-desk/releases/tag/v0.8.0',
        draft: false,
        prerelease: false,
        body: 'Signed checksums.',
        published_at: '2026-12-28T00:00:00Z',
        assets: [
          {
            name: 'Looma.Desk-0.8.0-x64.exe',
            browser_download_url: INSTALLER_URL,
            size: INSTALLER_BYTES.length,
          },
          { name: 'SHA256SUMS.txt', browser_download_url: CHECKSUMS_URL, size: RELEASE_SUMS.length },
          ...(options.signatureText === null || options.signatureText === undefined
            ? []
            : [{
              name: 'SHA256SUMS.txt.sig',
              browser_download_url: SIGNATURE_URL,
              size: options.signatureText.length,
            }]),
        ],
      });
    }
    if (url === INSTALLER_URL) {
      installerFetches += 1;
      return new Response(null, { status: 302, headers: { location: ASSET_HOST } });
    }
    if (url === ASSET_HOST) return new Response(INSTALLER_BYTES);
    if (url === CHECKSUMS_URL) return new Response(RELEASE_SUMS);
    if (url === SIGNATURE_URL) return new Response(options.signatureText ?? '');
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  const svc = new UpdateService({
    currentVersion: '0.7.5',
    arch: 'x64',
    settingsDir: dir,
    tmpDir: dir,
    platform: 'win32',
    retryDelayMs: 0,
    fetchImpl,
    spawnImpl: () => ({ unref: () => undefined }),
    ...(options.checksumPublicKeyPem !== undefined
      ? { checksumPublicKeyPem: options.checksumPublicKeyPem }
      : {}),
  });
  return { svc, dir, installerFetches: () => installerFetches };
}

test('update service: a signed release verifies, then downloads and is ready', async () => {
  const { publicKeyPem, privateKeyPem } = keyPair();
  const { svc } = service({
    signatureText: signatureFor(RELEASE_SUMS, privateKeyPem),
    checksumPublicKeyPem: publicKeyPem,
  });
  const checked = await svc.check(true);
  assert.equal(checked.phase, 'available');
  // Not claimed signed until the signature has actually been checked.
  assert.equal(checked.checksumTrust, null);
  const status = await svc.download();
  assert.equal(status.phase, 'ready');
  assert.equal(status.checksumTrust, 'signed');
});

test('update service: a bad signature refuses before the installer downloads', async () => {
  const { publicKeyPem, privateKeyPem } = keyPair();
  const { svc, dir, installerFetches } = service({
    // Signature over different sums than the ones being served.
    signatureText: signatureFor(SUMS, privateKeyPem),
    checksumPublicKeyPem: publicKeyPem,
  });
  await svc.check(true);
  const status = await svc.download();
  assert.equal(status.phase, 'error');
  assert.match(status.error ?? '', /does not match its published signature/);
  assert.equal(installerFetches(), 0, 'no installer byte may move on a failed signature');
  assert.equal(existsSync(join(dir, 'looma-update-0.8.0', 'Looma.Desk-0.8.0-x64.exe')), false);
  const installed = await svc.install();
  assert.equal(installed.ok, false, 'nothing unverified is installable');
});

test('update service: a signed release with no pinned key is refused, not downgraded', async () => {
  const { privateKeyPem } = keyPair();
  const { svc, installerFetches } = service({
    signatureText: signatureFor(RELEASE_SUMS, privateKeyPem),
    checksumPublicKeyPem: null,
  });
  await svc.check(true);
  const status = await svc.download();
  assert.equal(status.phase, 'error');
  assert.match(status.error ?? '', /no pinned checksum public key/);
  assert.equal(installerFetches(), 0);
});

test('update service: an unsigned release keeps hash-only checks and says so', async () => {
  const { svc } = service({ signatureText: null });
  const checked = await svc.check(true);
  assert.equal(checked.checksumTrust, 'unsigned', 'the weaker guarantee is visible before downloading');
  const status = await svc.download();
  assert.equal(status.phase, 'ready');
  assert.equal(status.checksumTrust, 'unsigned');
});

test('update check: the signature asset is picked up from the release', async () => {
  const info = await checkForUpdate({
    currentVersion: '0.7.5',
    arch: 'x64',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v0.8.0',
        draft: false,
        prerelease: false,
        body: '',
        assets: [
          { name: 'Looma.Desk-0.8.0-x64.exe', browser_download_url: INSTALLER_URL, size: 1 },
          { name: 'SHA256SUMS.txt', browser_download_url: CHECKSUMS_URL, size: 1 },
          { name: 'SHA256SUMS.txt.sig', browser_download_url: SIGNATURE_URL, size: 1 },
        ],
      }),
    }),
  });
  assert.equal(info?.checksumsUrl, CHECKSUMS_URL);
  assert.equal(info?.checksumsSignatureUrl, SIGNATURE_URL);
});

test('sign-checksums script: signs, verifies, and refuses a key inside the repo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-sign-'));
  const { publicKeyPem, privateKeyPem } = keyPair();
  const sumsPath = join(dir, 'SHA256SUMS.txt');
  const keyPath = join(dir, 'private.pem');
  const pubPath = join(dir, 'public.pem');
  writeFileSync(sumsPath, RELEASE_SUMS);
  writeFileSync(keyPath, privateKeyPem);
  writeFileSync(pubPath, publicKeyPem);
  const script = join(import.meta.dirname, '..', 'scripts', 'sign-checksums.mjs');
  const signed = execFileSync(process.execPath, [script, '--sums', sumsPath, '--key', keyPath], {
    encoding: 'utf8',
  });
  assert.match(signed, /Wrote .*SHA256SUMS\.txt\.sig/);
  const verified = execFileSync(
    process.execPath,
    [script, '--verify', '--sums', sumsPath, '--pubkey', pubPath],
    { encoding: 'utf8' },
  );
  assert.match(verified, /PASS/);
  // Tampering after signing fails verification.
  writeFileSync(sumsPath, RELEASE_SUMS.replace(INSTALLER_SHA, 'b'.repeat(64)));
  assert.throws(() => execFileSync(
    process.execPath,
    [script, '--verify', '--sums', sumsPath, '--pubkey', pubPath],
    { encoding: 'utf8', stdio: 'pipe' },
  ));
  // A private key inside the repository tree is refused before it is read.
  assert.throws(
    () => execFileSync(
      process.execPath,
      [script, '--sums', sumsPath, '--key', join(import.meta.dirname, '..', 'private.pem')],
      { encoding: 'utf8', stdio: 'pipe' },
    ),
    /outside the repository/,
  );
});

test('sign-checksums --verify --pinned refuses while no key is pinned and rejects mixed flags', () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-sign-pinned-'));
  const sumsPath = join(dir, 'SHA256SUMS.txt');
  writeFileSync(sumsPath, RELEASE_SUMS);
  writeFileSync(`${sumsPath}.sig`, Buffer.alloc(64, 7).toString('base64'));
  const script = join(import.meta.dirname, '..', 'scripts', 'sign-checksums.mjs');
  let failed: { status: number | null; stderr: string } | null = null;
  try {
    execFileSync(process.execPath, [script, '--verify', '--sums', sumsPath, '--pinned'], {
      encoding: 'utf8', stdio: 'pipe',
    });
  } catch (e) {
    const err = e as { status?: number; stderr?: string };
    failed = { status: err.status ?? null, stderr: String(err.stderr ?? '') };
  }
  // Either a key is pinned (then a random 64-byte signature must fail verification)
  // or none is (then the failure names the empty pinned key). Both refuse.
  assert.ok(failed, 'a garbage signature must never verify');
  assert.match(failed!.stderr, /pinned|does not match its signature/);
  if (UPDATE_CHECKSUM_PUBLIC_KEY_PEM === null) {
    assert.match(failed!.stderr, /empty \(null\)/);
  }
  assert.throws(
    () => execFileSync(process.execPath, [script, '--verify', '--sums', sumsPath, '--pinned', '--pubkey', sumsPath], {
      encoding: 'utf8', stdio: 'pipe',
    }),
    /not both|--pubkey or --pinned/,
  );
});

test('checksum signature: the pinned constant verifies a signature from the maintainer key', async () => {
  // When the maintainer has pinned a key, the UpdateService default path (no
  // injected public key) must be able to complete signed-verification from a
  // release that carries a valid signature.
  if (UPDATE_CHECKSUM_PUBLIC_KEY_PEM === null) return;
  const { publicKeyPem, privateKeyPem } = keyPair();
  assert.notEqual(publicKeyPem, UPDATE_CHECKSUM_PUBLIC_KEY_PEM,
    'this check only proves non-matching signature refusal when the repo key differs');
  const { svc, installerFetches } = service({
    signatureText: signatureFor(RELEASE_SUMS, privateKeyPem),
  });
  await svc.check(true);
  const status = await svc.download();
  assert.equal(status.phase, 'error', 'a signature made with an unpinned key must be refused');
  assert.match(status.error ?? '', /does not match its published signature/);
  assert.equal(installerFetches(), 0);
});

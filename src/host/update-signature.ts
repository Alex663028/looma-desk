// Offline signature verification for the release checksum file.
//
// `SHA256SUMS.txt` ships beside the installer it describes, so on its own it
// only proves the download matches whatever the release page said — whoever
// can replace the installer on the release can replace the sums too. This
// module closes that gap with a detached Ed25519 signature over the exact
// bytes of `SHA256SUMS.txt`, verified against a public key pinned in the
// application. The private key never enters the repository or CI by
// default; `docs/SIGNING.md` ("Signing SHA256SUMS.txt") is the runbook for
// generating the pair, pinning the public half below, and signing a release.
//
// The rules, enforced by `verifyChecksumSignature` and wired in
// `update-service.ts` before any installer byte is downloaded:
//
//   - A release that publishes `SHA256SUMS.txt.sig` MUST verify. A bad
//     signature, a malformed signature file, or a signature this build
//     cannot check because no public key is pinned yet all refuse the
//     download. There is no silent downgrade from signed to unsigned.
//   - A release with no signature file keeps the previous behaviour —
//     hash-only verification — and the status says so (`checksumTrust:
//     'unsigned'`, rendered as 未签名校验和 / "unsigned checksums"), so the
//     weaker guarantee is visible rather than implied away.
import { createPublicKey, verify } from 'node:crypto';

/** Release asset holding the detached signature of `SHA256SUMS.txt`. */
export const UPDATE_CHECKSUM_SIGNATURE_ASSET = 'SHA256SUMS.txt.sig';

/**
 * The pinned Ed25519 public key (SPKI PEM) for checksum signatures.
 *
 * The public half of the offline signing key whose private half never enters
 * this repository or CI (see docs/SIGNING.md, "Signing `SHA256SUMS.txt`").
 * A release that publishes `SHA256SUMS.txt.sig` is verified against this key
 * before any installer byte downloads; a bad signature — or one this build
 * cannot check because no key is pinned — refuses the update. Never put a
 * private key in this file or anywhere else in the repository.
 */
export const UPDATE_CHECKSUM_PUBLIC_KEY_PEM: string | null = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAvcMvbnL+4MVDvJ7FiJ+yJAGk7/lwRIZ2VPYqOzaV1PY=',
  '-----END PUBLIC KEY-----',
  '',
].join('\n');

/** How the checksum file behind an update was authenticated. */
export type ChecksumTrust = 'signed' | 'unsigned';

/** A signature that is present but does not verify; the update is refused. */
export class ChecksumSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChecksumSignatureError';
  }
}

/**
 * Decodes a signature file: base64 (standard or URL-safe, whitespace and
 * line wrapping ignored) of the raw 64-byte Ed25519 signature. Anything
 * else is a malformed signature file, not an unsigned release.
 */
function decodeSignature(signatureText: string): Buffer {
  const compact = signatureText.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=_-]+$/.test(compact)) {
    throw new ChecksumSignatureError(
      `${UPDATE_CHECKSUM_SIGNATURE_ASSET} is not base64; refusing the update`,
    );
  }
  const signature = Buffer.from(compact, 'base64url');
  if (signature.length !== 64) {
    throw new ChecksumSignatureError(
      `${UPDATE_CHECKSUM_SIGNATURE_ASSET} decodes to ${signature.length} bytes, not a 64-byte Ed25519 signature; refusing the update`,
    );
  }
  return signature;
}

/**
 * Verifies `SHA256SUMS.txt` against its detached signature, if it has one.
 *
 * `signatureText` is null when the release publishes no signature asset:
 * the result is `'unsigned'` and the caller proceeds on hash alone, saying
 * so in the status. When a signature is present the result is `'signed'`
 * only if it verifies against `publicKeyPem` (the pinned key by default;
 * injectable so tests and a future key rotation do not need a rebuild to
 * exercise). Every other outcome throws `ChecksumSignatureError`.
 */
export function verifyChecksumSignature(options: {
  /** Exact text of `SHA256SUMS.txt` as downloaded; signed byte for byte. */
  checksumsText: string;
  /** Text of `SHA256SUMS.txt.sig`, or null when the release has none. */
  signatureText: string | null;
  /** SPKI PEM public key; defaults to the pinned constant. */
  publicKeyPem?: string | null;
}): ChecksumTrust {
  if (options.signatureText === null) return 'unsigned';
  const publicKeyPem = options.publicKeyPem === undefined
    ? UPDATE_CHECKSUM_PUBLIC_KEY_PEM
    : options.publicKeyPem;
  if (!publicKeyPem) {
    throw new ChecksumSignatureError(
      'this release publishes a signed SHA256SUMS.txt but this build has no pinned '
      + 'checksum public key to verify it with; refusing the update rather than '
      + 'trusting it unverified',
    );
  }
  let publicKey;
  try {
    publicKey = createPublicKey(publicKeyPem);
  } catch {
    throw new ChecksumSignatureError(
      'the pinned checksum public key is not a readable PEM key; refusing the update',
    );
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    throw new ChecksumSignatureError(
      `the pinned checksum public key is ${publicKey.asymmetricKeyType ?? 'unknown'}, not Ed25519; refusing the update`,
    );
  }
  const signature = decodeSignature(options.signatureText);
  const ok = verify(
    null,
    Buffer.from(options.checksumsText, 'utf8'),
    publicKey,
    signature,
  );
  if (!ok) {
    throw new ChecksumSignatureError(
      'SHA256SUMS.txt does not match its published signature; refusing the update',
    );
  }
  return 'signed';
}

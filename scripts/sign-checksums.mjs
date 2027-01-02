#!/usr/bin/env node
// Signs (or verifies) release/SHA256SUMS.txt with an offline Ed25519 key.
//
// The signature is detached and base64-encoded in SHA256SUMS.txt.sig, over
// the exact bytes of SHA256SUMS.txt. The app verifies it against the public
// key pinned in src/host/update-signature.ts before downloading an update;
// docs/SIGNING.md ("Signing SHA256SUMS.txt") is the full runbook.
//
// The private key is read from a path OUTSIDE this repository (--key or
// LOOMA_CHECKSUM_PRIVATE_KEY naming a file). This script refuses a key file
// inside the repo tree: key material must never be one `git add .` away
// from being committed.
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const fail = (message) => {
  console.error(`FAIL  ${message}`);
  process.exit(1);
};

const sumsPath = resolve(option('--sums') ?? resolve(root, 'release', 'SHA256SUMS.txt'));
const sigPath = resolve(option('--sig') ?? `${sumsPath}.sig`);
if (!existsSync(sumsPath)) fail(`${sumsPath} does not exist — generate the checksums first`);
const sums = readFileSync(sumsPath);

if (args.includes('--verify')) {
  const pubkeyPath = option('--pubkey');
  const pinned = args.includes('--pinned');
  if (!pubkeyPath && !pinned) fail('--verify needs --pubkey <public-key.pem> or --pinned');
  if (pubkeyPath && pinned) fail('use either --pubkey or --pinned, not both');
  if (!existsSync(sigPath)) fail(`${sigPath} does not exist`);
  let publicKeyPem;
  let label;
  if (pinned) {
    const { UPDATE_CHECKSUM_PUBLIC_KEY_PEM } = await import(
      pathToFileURL(resolve(root, 'src', 'host', 'update-signature.ts')).href
    );
    if (!UPDATE_CHECKSUM_PUBLIC_KEY_PEM) {
      fail('the pinned checksum public key in src/host/update-signature.ts is empty (null); '
        + 'pin it before shipping a signed SHA256SUMS.txt, or do not publish a .sig');
    }
    publicKeyPem = UPDATE_CHECKSUM_PUBLIC_KEY_PEM;
    label = 'the pinned key in src/host/update-signature.ts';
  } else {
    publicKeyPem = readFileSync(resolve(pubkeyPath), 'utf8');
    label = pubkeyPath;
  }
  const signature = Buffer.from(readFileSync(sigPath, 'utf8').replace(/\s+/g, ''), 'base64url');
  let ok = false;
  try {
    ok = verify(null, sums, createPublicKey(publicKeyPem), signature);
  } catch (error) {
    fail(`could not verify: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!ok) fail('SHA256SUMS.txt does not match its signature');
  console.log(`PASS  ${sigPath} verifies against ${label}`);
} else {
  const keyPath = option('--key') ?? process.env['LOOMA_CHECKSUM_PRIVATE_KEY'];
  if (!keyPath) {
    fail('no signing key: pass --key <private-key.pem> or set LOOMA_CHECKSUM_PRIVATE_KEY to its path');
  }
  const resolvedKey = resolve(keyPath);
  if (resolvedKey === root || resolvedKey.startsWith(root + sep)) {
    fail('the private key must live outside the repository; refusing to read it from inside the tree');
  }
  if (!existsSync(resolvedKey)) fail(`signing key not found: ${resolvedKey}`);
  let privateKey;
  try {
    privateKey = createPrivateKey(readFileSync(resolvedKey, 'utf8'));
  } catch (error) {
    fail(`could not read the private key: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    fail(`the signing key is ${privateKey.asymmetricKeyType ?? 'unknown'}, not Ed25519`);
  }
  const signature = sign(null, sums, privateKey);
  writeFileSync(sigPath, `${signature.toString('base64')}\n`, 'utf8');
  console.log(`Wrote ${sigPath} (Ed25519, base64)`);
  console.log('Upload it beside SHA256SUMS.txt in the release; the app refuses a signed release whose signature does not verify.');
}

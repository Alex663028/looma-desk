import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MemoryCredentialStore, deriveCodec, credentialsFileStore, plaintextCodec,
  type CredentialsFile, type SecretsCodec, redactSecrets,
} from '../src/core/models/credentials.ts';
import {
  credentialKeysFromEnv, loadOrCreateKeyFile, parseCredentialKey, rotateCredentialsFile,
} from '../src/host/credentials-key.ts';
import { AppHost } from '../src/host/app-host.ts';
import { writeCredentialsFile } from '../src/host/credential-file.ts';
import { readdirSync } from 'node:fs';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-cred-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('credentials: the plain store reports itself as non-persistent', () => {
  const store = new MemoryCredentialStore();
  assert.equal(store.persistent, false);
});

test('credentials: sealed values round-trip and never contain the secret', () => {
  const codec = deriveCodec(randomBytes(32));
  const sealed = codec.seal('sk-live-abcdef123456');
  assert.ok(sealed !== null, 'a key file always seals');
  assert.ok(!sealed.includes('sk-live'), 'ciphertext must not contain the plaintext');
  assert.equal(codec.open(sealed), 'sk-live-abcdef123456');
});

test('credentials: a tampered or foreign blob reads as absent, not garbage', () => {
  const codec = deriveCodec(randomBytes(32));
  const sealed = codec.seal('sk-live-abcdef123456');
  assert.ok(sealed !== null);
  const [version, iv, tag, body] = sealed.split('.');
  // Tampering must change the *bytes*, not just the text. The last base64url character
  // of a 13-byte body carries four bits and sixteen letters decode to the same bytes, so
  // flipping it was a no-op about a quarter of the time — and a no-op tamper cannot be
  // rejected, so this test failed 1 run in 4 and every green suite was partly luck.
  // Round-tripping through the decoded bytes makes the flip unconditional.
  const bodyBytes = Buffer.from(body!, 'base64url');
  bodyBytes[0] ^= 0x01;
  const flipped = bodyBytes.toString('base64url');
  assert.notEqual(flipped, body, 'the tamper must actually change the encoded value');
  assert.equal(
    Buffer.from(flipped, 'base64url').equals(Buffer.from(body!, 'base64url')),
    false,
    'the tamper must actually change the decoded bytes',
  );
  assert.equal(codec.open([version, iv, tag, flipped].join('.')), null);
  assert.equal(codec.open('not-a-sealed-value'), null);
  assert.equal(deriveCodec(randomBytes(32)).open(sealed), null, 'a different key cannot open it');
});

test('credentials: tampering is always detected, not detected most of the time', () => {
  // The regression this exists for: the tamper used to flip the final base64url
  // character, which for a short body is sometimes a different spelling of the same
  // bytes. The assertion then graded an unchanged ciphertext, so the test failed on
  // roughly one run in four and passed the rest. A flaky security test is worse than no
  // test: it teaches the reader that a red run might be noise. Repeating the whole
  // seal/tamper/open cycle makes any aliasing show up as a failure rather than a coin
  // flip, and does so in a few milliseconds.
  const codec = deriveCodec(randomBytes(32));
  for (let i = 0; i < 200; i += 1) {
    const sealed = codec.seal('sk-liv...3456');
    assert.ok(sealed !== null);
    const [version, iv, tag, body] = sealed.split('.');
    const bytes = Buffer.from(body!, 'base64url');
    bytes[0] ^= 0x01;
    const tampered = [version, iv, tag, bytes.toString('base64url')].join('.');
    assert.equal(codec.open(tampered), null, `tamper survived on iteration ${i}`);
  }
});

test('credentials: the file store seals on write and opens on read', () => {
  const { dir, cleanup } = tempDir();
  const file = join(dir, 'credentials.json');
  let written: CredentialsFile = { version: 1, entries: {} };
  const store = credentialsFileStore(
    () => written,
    (data) => { written = data; },
    deriveCodec(randomBytes(32)),
  );
  store.set('default', 'sk-secret');
  assert.ok(!JSON.stringify(written).includes('sk-secret'), 'the file holds ciphertext only');
  assert.equal(store.get('default'), 'sk-secret');
  assert.deepEqual(store.list(), ['default']);
  store.remove('default');
  assert.equal(store.get('default'), null);
  cleanup();
});

test('credentials: an unopenable entry is skipped rather than throwing', () => {
  const opened = credentialsFileStore(
    () => ({ version: 1, entries: { good: 'keep', bad: 'unreadable' } }),
    () => {},
    {
      seal: (plain) => plain,
      open: (sealed) => (sealed === 'unreadable' ? null : sealed),
    } satisfies SecretsCodec,
  );
  assert.deepEqual(opened.list(), ['good']);
});

test('credentials: an unavailable keystore keeps the key for the session and does not lie', () => {
  // The bug this exists for: Electron's safeStorage returns false on a host with no
  // keyring. Sealing then wrote an empty string, which read back as "no credential"
  // after a restart — a silent key loss — while the store still reported
  // `persistent: true`, so the settings card promised a restart it would not survive.
  let writable: CredentialsFile = { version: 1, entries: { other: 'sealed-elsewhere' } };
  const writes: CredentialsFile[] = [];
  const codec: SecretsCodec = {
    available: () => false,
    seal: () => null,
    open: (sealed) => (sealed.startsWith('os.') ? 'restored' : null),
  };
  const store = credentialsFileStore(
    () => writable,
    (data) => { writable = data; writes.push(data); },
    codec,
  );

  assert.equal(store.persistent, false, 'a key it cannot seal is not promised to survive');
  store.set('default', 'sk-session');
  assert.equal(store.get('default'), 'sk-session', 'still usable this session');

  assert.equal(writes.length, 1);
  assert.deepEqual(
    writable.entries,
    { other: 'sealed-elsewhere' },
    'the key is not written as an unopenable blob, and existing entries are untouched',
  );

  // Reopening models a restart: the session key is gone, as the badge said it would be.
  const reopened = credentialsFileStore(() => writable, (data) => { writable = data; }, codec);
  assert.deepEqual(reopened.list(), [], 'nothing claims to be stored');
});

test('credentials: a removal still reaches the file when sealing is unavailable', () => {
  // Removal only drops bytes, so it must not be skipped along with writes: otherwise
  // a key survives on disk while its provider is gone.
  let writable: CredentialsFile = { version: 1, entries: { dead: 'os.stale', live: 'os.keep' } };
  const codec: SecretsCodec = {
    available: () => false,
    seal: () => null,
    open: (sealed) => (sealed.startsWith('os.') ? 'x' : null),
  };
  const store = credentialsFileStore(() => writable, (data) => { writable = data; }, codec);
  store.remove('dead');
  assert.deepEqual(Object.keys(writable.entries), ['live'], 'the dead entry is deleted, the rest kept');
  assert.equal(writable.entries['live'], 'os.keep', 'an entry this session cannot open is preserved verbatim');
});

test('credentials: an unavailable-then-available session does not resurrect stale entries', () => {
  let writable: CredentialsFile = { version: 1, entries: { old: 'os.old' } };
  let keyring = false;
  const codec: SecretsCodec = {
    available: () => keyring,
    seal: (plain) => (keyring ? `os.${plain}` : null),
    open: (sealed) => (sealed.startsWith('os.') ? sealed.slice(3) : null),
  };
  const store = credentialsFileStore(() => writable, (data) => { writable = data; }, codec);
  store.set('default', 'plain-in-memory');
  keyring = true;
  store.set('default', 'sealed-now');
  assert.equal(writable.entries['default'], 'os.sealed-now');
  assert.equal(writable.entries['old'], 'os.old', 'untouched entries survive a later successful write');
});

test('credentials: the host persists keys to disk when given a path and a codec', async () => {
  const { dir, cleanup } = tempDir();
  const credentialsPath = join(dir, 'credentials.json');

  const h1 = new AppHost({ dbPath: join(dir, 'state.sqlite'), credentialsPath, secretsCodec: deriveCodec(randomBytes(32)) });
  const set = await h1.dispatch(IPC_CHANNELS.credentialSet, { ref: 'default', secret: 'sk-persisted', confirm: true }) as { persistent: boolean };
  assert.equal(set.persistent, true);
  h1.close();

  // The file is ciphertext, and only the current user may read it.
  const onDisk = readFileSync(credentialsPath, 'utf8');
  assert.ok(!onDisk.includes('sk-persisted'), 'no plaintext key on disk');

  const h2 = new AppHost({ dbPath: join(dir, 'state.sqlite'), credentialsPath, secretsCodec: deriveCodec(randomBytes(32)) });
  h2.restore();
  // A fresh key cannot open the blob, so nothing is claimed to be stored.
  const status = await h2.dispatch(IPC_CHANNELS.credentialStatus, undefined) as { refs: string[] };
  assert.equal(status.refs.length, 0, 'a different key must not yield a credential');
  h2.close();
  cleanup();
});

test('credentials: a key survives a restart when the same codec is used', async () => {
  const { dir, cleanup } = tempDir();
  const credentialsPath = join(dir, 'credentials.json');
  const key = randomBytes(32);

  const h1 = new AppHost({ dbPath: join(dir, 'state.sqlite'), credentialsPath, secretsCodec: deriveCodec(key) });
  await h1.dispatch(IPC_CHANNELS.credentialSet, { ref: 'default', secret: 'sk-round-trip', confirm: true });
  h1.close();

  const h2 = new AppHost({ dbPath: join(dir, 'state.sqlite'), credentialsPath, secretsCodec: deriveCodec(key) });
  h2.restore();
  const status = await h2.dispatch(IPC_CHANNELS.credentialStatus, undefined) as { refs: string[]; persistent: boolean };
  assert.deepEqual(status.refs, ['default']);
  assert.equal(status.persistent, true);
  assert.equal(h2.credentials.get('default'), 'sk-round-trip');
  h2.close();
  cleanup();
});

test('credentials: without a path the host stays memory-only', async () => {
  const { dir, cleanup } = tempDir();
  const h = new AppHost({ dbPath: join(dir, 'state.sqlite') });
  const set = await h.dispatch(IPC_CHANNELS.credentialSet, { ref: 'k', secret: 'sk-mem', confirm: true }) as { persistent: boolean };
  assert.equal(set.persistent, false);
  assert.equal(h.credentials.get('k'), 'sk-mem', 'still usable in this session');
  h.close();
  cleanup();
});

test('credentials: a plaintext codec is an explicit choice, and the file still parses', async () => {
  const { dir, cleanup } = tempDir();
  const credentialsPath = join(dir, 'credentials.json');
  const h = new AppHost({ dbPath: join(dir, 'state.sqlite'), credentialsPath, secretsCodec: plaintextCodec });
  await h.dispatch(IPC_CHANNELS.credentialSet, { ref: 'dev', secret: 'sk-dev', confirm: true });
  h.close();
  const parsed = JSON.parse(readFileSync(credentialsPath, 'utf8')) as CredentialsFile;
  assert.deepEqual(parsed, { version: 1, entries: { dev: 'sk-dev' } });
  cleanup();
});

test('credentials: removing the last provider using a key releases it from disk', async () => {
  // The bug this exists for: deleting a provider left its API key sealed on disk with
  // nothing pointing at it, so a live credential outlived the endpoint it was for.
  const { dir, cleanup } = tempDir();
  const credentialsPath = join(dir, 'credentials.json');
  const h = new AppHost({ dbPath: join(dir, 'state.sqlite'), credentialsPath, secretsCodec: plaintextCodec });

  await h.dispatch(IPC_CHANNELS.credentialSet, { ref: 'default', secret: 'sk-orphan', confirm: true });
  const added = await h.dispatch(IPC_CHANNELS.providerAdd, {
    label: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://api.openai.com/v1', credentialRef: 'default',
  }) as { providerId: string };

  const removed = await h.dispatch(IPC_CHANNELS.providerRemove, { providerId: added.providerId }) as {
    removed: boolean; releasedCredentialRef?: string | null;
  };
  assert.equal(removed.removed, true);
  assert.equal(removed.releasedCredentialRef, 'default', 'the caller is told the key went too');
  assert.equal(h.credentials.get('default'), null);

  const onDisk = JSON.parse(readFileSync(credentialsPath, 'utf8')) as CredentialsFile;
  assert.deepEqual(onDisk.entries, {}, 'the file no longer holds the orphaned key');
  h.close();
  cleanup();
});

test('credentials: one secret cannot be attached to two providers', async () => {
  // Two providers sharing one ref means whichever key was written last is sent to
  // both endpoints. Refuse a second attachment at the host boundary.
  const { dir, cleanup } = tempDir();
  const credentialsPath = join(dir, 'credentials.json');
  const h = new AppHost({ dbPath: join(dir, 'state.sqlite'), credentialsPath, secretsCodec: plaintextCodec });
  await h.dispatch(IPC_CHANNELS.credentialSet, { ref: 'key-a', secret: 'sk-a', confirm: true });
  await h.dispatch(IPC_CHANNELS.providerAdd, {
    label: 'A', protocol: 'openai-chat', baseUrl: 'https://a.example.com/v1', credentialRef: 'key-a',
  });
  await assert.rejects(
    () => h.dispatch(IPC_CHANNELS.providerAdd, {
      label: 'B', protocol: 'openai-chat', baseUrl: 'https://b.example.com/v1', credentialRef: 'key-a',
    }),
    /already attached to another provider/,
  );
  assert.equal(h.registry.listProviders().length, 1, 'the rejected provider was not left behind');
  h.close();
  cleanup();
});

test('credentials: ambiguous legacy shared refs are detached on restore', async () => {
  const { dir, cleanup } = tempDir();
  const dbPath = join(dir, 'state.sqlite');
  const credentialsPath = join(dir, 'credentials.json');
  const first = new AppHost({ dbPath, credentialsPath, secretsCodec: plaintextCodec });
  await first.dispatch(IPC_CHANNELS.credentialSet, { ref: 'default', secret: 'sk-ambiguous', confirm: true });
  const a = await first.dispatch(IPC_CHANNELS.providerAdd, {
    label: 'A', protocol: 'openai-chat', baseUrl: 'https://a.example.com/v1', credentialRef: 'default',
  }) as { providerId: string };
  const legacyProvider = first.registry.getProvider(a.providerId);
  // Simulate a database written by the old shared-ref build, bypassing the new
  // admission check to reproduce the migration input exactly.
  first.db.put('providers', 'prov-legacy-b', {
    ...legacyProvider,
    id: 'prov-legacy-b',
    label: 'B',
    baseUrl: 'https://b.example.com/v1',
  }, { kind: 'provider' });
  first.close();

  const reopened = new AppHost({ dbPath, credentialsPath, secretsCodec: plaintextCodec });
  reopened.restore();
  const providers = reopened.registry.listProviders();
  assert.equal(providers.length, 2);
  assert.deepEqual(
    providers.map((p) => p.credentialRef).sort(),
    providers.map((p) => `provider:${p.id}`).sort(),
    'each provider gets its own ref',
  );
  assert.equal(reopened.credentials.get('default'), null, 'the ambiguous shared value is dropped');
  assert.equal(reopened.credentials.get(`provider:${providers[0]!.id}`), null, 'keys must be re-entered');
  reopened.close();
  cleanup();
});

test('credentials: the file is written with an owner-only mode where the OS honours it', () => {
  const { dir, cleanup } = tempDir();
  const file = join(dir, 'credentials.json');
  const h = new AppHost({
    dbPath: join(dir, 'state.sqlite'),
    credentialsPath: file,
    secretsCodec: plaintextCodec,
  });
  h.credentials.set('k', 'v');
  h.close();
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } else {
    // Windows ignores POSIX modes; the file must at least exist and be readable.
    assert.ok(readFileSync(file, 'utf8').includes('"k"'));
  }
  cleanup();
});

test('credentials: redactSecrets never keeps fragments of a secret', () => {
  const text = `provider said: sk-live-abcdef123456789 and Bearer abc.def-ghi api_key="another-secret"`;
  const out = redactSecrets(text, ['sk-live-abcdef123456789']);
  assert.ok(!out.includes('sk-live'));
  assert.ok(!out.includes('789'), 'no suffix of the known key');
  assert.ok(!out.includes('another-secret'));
  assert.match(out, /\[redacted\]/);
  assert.equal(redactSecrets(''), '');
  assert.equal(redactSecrets('plain text', ['plain']), '[redacted] text');
});

test('credentials: a key parses from hex or base64url and errors never echo it', () => {
  const key = randomBytes(32);
  assert.deepEqual(parseCredentialKey(key.toString('hex')), key);
  assert.deepEqual(parseCredentialKey(key.toString('base64url')), key);
  assert.deepEqual(parseCredentialKey(`  ${key.toString('base64url')}  `), key);
  const bad = 'not-a-key-but-sensitive-value';
  assert.throws(() => parseCredentialKey(bad, 'LOOMA_CREDENTIAL_KEY'), (error: Error) => {
    assert.match(error.message, /LOOMA_CREDENTIAL_KEY/);
    assert.ok(!error.message.includes(bad), 'the rejected value must not be echoed');
    return true;
  });
  assert.throws(() => parseCredentialKey(key.subarray(0, 31).toString('hex'), 'LOOMA_CREDENTIAL_KEY_PREVIOUS'));
  assert.throws(() => parseCredentialKey('', 'LOOMA_CREDENTIAL_KEY'));
});

test('credentials: key environment variables read the current and previous keys', () => {
  assert.equal(credentialKeysFromEnv({}), null);
  assert.equal(credentialKeysFromEnv({ LOOMA_CREDENTIAL_KEY: '   ' }), null);
  const current = randomBytes(32);
  const older = randomBytes(32);
  const older2 = randomBytes(32);
  const parsed = credentialKeysFromEnv({
    LOOMA_CREDENTIAL_KEY: current.toString('hex'),
    LOOMA_CREDENTIAL_KEY_PREVIOUS: `${older.toString('base64url')}, ${older2.toString('hex')}`,
  });
  assert.ok(parsed);
  assert.deepEqual(parsed.current, current);
  assert.deepEqual(parsed.previous, [older, older2]);
  assert.throws(
    () => credentialKeysFromEnv({
      LOOMA_CREDENTIAL_KEY: current.toString('hex'),
      LOOMA_CREDENTIAL_KEY_PREVIOUS: 'short',
    }),
    /LOOMA_CREDENTIAL_KEY_PREVIOUS\[0\]/,
  );
});

test('credentials: the key file is created once with 32 bytes and never clobbered', () => {
  const { dir, cleanup } = tempDir();
  const path = join(dir, 'keys', 'credentials.key');
  const created = loadOrCreateKeyFile(path);
  assert.equal(created.length, 32);
  assert.deepEqual(readFileSync(path), created);
  assert.equal(existsSync(`${path}.${process.pid}.tmp`), false, 'no temporary file is left behind');
  assert.deepEqual(loadOrCreateKeyFile(path), created, 'an existing key is reused');
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  const wrongPath = join(dir, 'wrong.key');
  writeFileSync(wrongPath, Buffer.alloc(16, 7));
  assert.throws(() => loadOrCreateKeyFile(wrongPath), /expected 32/);
  assert.equal(readFileSync(wrongPath).length, 16, 'a wrong-length key file is left untouched');
  cleanup();
});

test('credentials: previous keys open old blobs and a rotation re-seals them under the current key', () => {
  const { dir, cleanup } = tempDir();
  const file = join(dir, 'credentials.json');
  const oldKey = randomBytes(32);
  const newKey = randomBytes(32);
  const oldCodec = deriveCodec(oldKey);
  const before = { version: 1 as const, entries: {
    default: oldCodec.seal('sk-old-secret'),
    unreadable: 'v1.bogus.bogus.bogus',
  } };
  writeFileSync(file, JSON.stringify(before));

  const withoutPrevious = deriveCodec(newKey);
  assert.equal(withoutPrevious.open(before.entries.default!), null);
  const rotating = deriveCodec(newKey, [oldKey]);
  assert.equal(rotating.open(before.entries.default!), 'sk-old-secret');

  const result = rotateCredentialsFile(file, rotating);
  assert.deepEqual(result, { rotated: 1, skipped: 1 });
  const after = JSON.parse(readFileSync(file, 'utf8')) as CredentialsFile;
  assert.notEqual(after.entries['default'], before.entries.default);
  assert.equal(after.entries['unreadable'], 'v1.bogus.bogus.bogus', 'unreadable entries stay in place');
  assert.equal(deriveCodec(newKey).open(after.entries['default']!), 'sk-old-secret');
  assert.equal(deriveCodec(newKey).open(after.entries['unreadable']!), null);
  assert.equal(rotateCredentialsFile(join(dir, 'missing.json'), rotating), null);
  cleanup();
});


test('credentials: unopenable entries survive an unrelated write (0.8.10)', () => {
  let writable: CredentialsFile = { version: 1, entries: { good: 'keep', bad: 'unreadable' } };
  const store = credentialsFileStore(
    () => writable,
    (data) => { writable = data; },
    {
      seal: (plain) => plain,
      open: (sealed) => (sealed === 'unreadable' ? null : sealed),
    } satisfies SecretsCodec,
  );
  store.set('new', 'sk-new');
  assert.equal(writable.entries['bad'], 'unreadable', 'not silently destroyed');
  assert.equal(writable.entries['good'], 'keep');
  store.remove('bad');
  assert.equal(writable.entries['bad'], undefined, 'explicit removal still deletes');
});

test('credentials: read failure refuses writes instead of overwriting (0.8.10)', () => {
  let writes = 0;
  const store = credentialsFileStore(
    () => { throw new Error('corrupt JSON'); },
    () => { writes += 1; },
    plaintextCodec,
  );
  assert.equal(store.get('default'), null, 'reads report absent, no crash');
  assert.throws(() => store.set('default', 'sk-x'), /refusing to write/);
  assert.throws(() => store.remove('default'), /refusing to write/);
  assert.equal(writes, 0, 'nothing was persisted over the unreadable file');
});

test('credentials: failed write does not commit the memory cache (0.8.11)', () => {
  let failWrites = false;
  let disk: CredentialsFile = { version: 1, entries: { keep: 'sk-keep' } };
  const store = credentialsFileStore(
    () => disk,
    (data) => { if (failWrites) throw new Error('disk full'); disk = data; },
    plaintextCodec,
  );
  assert.equal(store.get('keep'), 'sk-keep');
  failWrites = true;
  assert.throws(() => store.set('new', 'sk-new'), /disk full/);
  assert.equal(store.get('new'), null, 'unwritten key is not live in this session');
  assert.throws(() => store.remove('keep'), /disk full/);
  assert.equal(store.get('keep'), 'sk-keep', 'failed removal does not resurrect-or-vanish');
  failWrites = false;
  store.remove('keep');
  assert.equal(store.get('keep'), null);
  assert.equal(disk.entries['keep'], undefined);
});

test('credentials: failed file write leaves no sealed temp behind (0.8.11)', () => {
  const { dir, cleanup } = tempDir();
  // A directory where the file should land makes rename fail after the tmp
  // was written; the tmp must be cleaned, not stranded with sealed entries.
  const target = join(dir, 'credentials.json');
  mkdirSync(target);
  assert.throws(() => writeCredentialsFile(target, { version: 1, entries: { a: 'sealed' } }));
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
  cleanup();
});

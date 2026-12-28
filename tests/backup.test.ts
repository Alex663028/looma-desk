import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildBackup, backupFilename, isEmptyBackup, redactUrl, backupProvider, BACKUP_SCHEMA,
  BACKUP_SCHEMA_VERSION, BackupError, parseBackupArchive, uniqueBackupName, type BackupInput,
} from '../src/host/backup.ts';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { CHANNEL_CAPABILITY as SECURE_CAPABILITY } from '../src/host/secure-gateway.ts';
import type { ProviderConfig } from '../src/core/models/types.ts';

// The requirement this file protects (spec F0 §4): an explicit backup and export
// path. The button used to say "nothing to export" whatever happened, so the real
// risk is not a crash — it is a backup that quietly omits data, or one that quietly
// carries an API key onto a USB stick.

function emptyInput(): BackupInput {
  return {
    appName: 'Looma Desk',
    appVersion: '0.5.0',
    at: 1_700_000_000_000,
    agents: [],
    groups: [],
    messages: {},
    skills: [],
    memories: [],
    injections: [],
    audits: [],
    devices: [],
    usage: {},
    ledgerHardStops: [],
    providers: [],
    models: [],
    bindings: {},
  };
}

function provider(over: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'prov-1',
    label: 'Gateway',
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.test/v1',
    credentialRef: 'default',
    headers: {},
    timeoutMs: 60_000,
    local: false,
    createdAt: 0,
    ...over,
  };
}

test('backup: archives are versioned and a newer schema is refused instead of half-read', () => {
  const archive = buildBackup({ ...emptyInput(), agents: [{ id: 'a' } as never] });
  assert.equal(BACKUP_SCHEMA, `looma-desk/backup@${BACKUP_SCHEMA_VERSION}`);
  const parsed = parseBackupArchive(JSON.parse(JSON.stringify(archive)));
  assert.equal(parsed.schema, BACKUP_SCHEMA);
  assert.deepEqual(parsed.data.agents, archive.data.agents);

  const newer = { ...archive, schema: `looma-desk/backup@${BACKUP_SCHEMA_VERSION + 1}` };
  assert.throws(() => parseBackupArchive(newer), (error: unknown) => {
    assert.ok(error instanceof BackupError);
    assert.match(error.message, /newer than this app supports/);
    return true;
  });
  assert.throws(() => parseBackupArchive({ ...archive, schema: 'something-else@1' }), /unsupported backup schema/);
  assert.throws(() => parseBackupArchive({ ...archive, schema: 1 }), /has no schema/);
  assert.throws(() => parseBackupArchive({ ...archive, data: { ...archive.data, agents: undefined } }), /data\.agents must be an array/);
  assert.throws(() => parseBackupArchive({ ...archive, data: { ...archive.data, messages: [] } }), /data\.messages must be an object/);
  assert.throws(() => parseBackupArchive(null), /must be a JSON object/);
});

// ---------------------------------------------------------------------------
// Redaction and file naming
// ---------------------------------------------------------------------------

test('backup: a provider header map is never exported', () => {
  // The registry documents header values as "secret refs or literals". A literal is a
  // live token, and this is the field a real backup leaks first.
  const withHeader = provider({ headers: { 'x-api-key': 'sk-live-must-not-travel' } });
  const archive = buildBackup({ ...emptyInput(), providers: [withHeader], agents: [{ id: 'a' } as never] });
  const text = JSON.stringify(archive);

  assert.equal(text.includes('sk-live-must-not-travel'), false, 'the token must not appear anywhere');
  assert.equal(text.includes('x-api-key'), false, 'the header name is not exported either');
  assert.ok(archive.redactions.some((r) => /header/i.test(r)), 'the omission is stated in the file');
  assert.equal(archive.data.providers[0]?.credentialRef, 'default', 'but the reference is kept');
});

test('backup: credentials inside a provider URL are stripped', () => {
  assert.equal(redactUrl('https://user:pass@api.example.test/v1'), 'https://api.example.test/v1');
  assert.equal(redactUrl('https://api.example.test/v1'), 'https://api.example.test/v1');
  // Not a URL: kept as-is rather than dropped, so the provider is not silently lost.
  assert.equal(redactUrl('not a url'), 'not a url');

  const archive = buildBackup({ ...emptyInput(), providers: [provider({ baseUrl: 'https://u:p@x.test/v1' })] });
  assert.equal(JSON.stringify(archive).includes('u:p@'), false);
  assert.ok(archive.redactions.some((r) => /URL/i.test(r)));
});

test('backup: no credential file or key material is reachable from the archive', () => {
  // Structural proof: the builder has no field that could carry a secret, so the
  // guarantee does not depend on someone remembering to delete a field later.
  const p = backupProvider(provider());
  assert.deepEqual(Object.keys(p).sort(), [
    'baseUrl', 'credentialRef', 'id', 'label', 'local', 'protocol', 'timeoutMs',
  ]);
});

test('backup: counts describe what was written, and empty means empty', () => {
  const empty = buildBackup(emptyInput());
  assert.equal(isEmptyBackup(empty), true);
  assert.equal(empty.schema, BACKUP_SCHEMA);

  const filled = buildBackup({
    ...emptyInput(),
    agents: [{ id: 'a1' } as never, { id: 'a2' } as never],
    groups: [{ id: 'g1' } as never],
    messages: { g1: [{ id: 'm1' } as never, { id: 'm2' } as never] },
  });
  assert.equal(isEmptyBackup(filled), false);
  assert.equal(filled.counts['agents'], 2);
  assert.equal(filled.counts['groups'], 1);
  assert.equal(filled.counts['messages'], 2, 'messages are counted across every conversation');
});

test('backup: the filename sorts chronologically and is filesystem-safe', () => {
  const a = backupFilename(new Date(2026, 0, 2, 3, 4, 5).getTime());
  const b = backupFilename(new Date(2026, 11, 31, 23, 59, 59).getTime());
  assert.equal(a, 'looma-desk-export-20260102-030405.json');
  assert.ok(a < b, 'lexical order equals chronological order');
  assert.equal(/[:*?"<>|/\\]/.test(a), false, 'no character a filesystem would reject');
});

test('backup: a second export in the same second does not replace the first', () => {
  // The filename has one-second resolution. Two presses in a second are the same
  // data, but a backup that quietly overwrites a backup is not a backup.
  const taken = new Set<string>();
  const first = uniqueBackupName('looma-desk-backup-20260101-120000.json', (n) => taken.has(n));
  taken.add(first);
  const second = uniqueBackupName('looma-desk-backup-20260101-120000.json', (n) => taken.has(n));
  assert.equal(first, 'looma-desk-backup-20260101-120000.json');
  assert.equal(second, 'looma-desk-backup-20260101-120000-2.json');
  assert.notEqual(first, second);
});

test('export: two exports in a row both land and report their own name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-backup-twice-'));
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite'), clock: () => 1_700_000_000_000 });
  try {
    await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: 'a' });
    const a = await host.dispatch(IPC_CHANNELS.backupExport, { confirm: true }) as { filename: string; path: string | null };
    const b = await host.dispatch(IPC_CHANNELS.backupExport, { confirm: true }) as { filename: string; path: string | null };
    assert.ok(a.path && b.path);
    assert.notEqual(a.path, b.path, 'the first backup must still exist');
    const base = backupFilename(1_700_000_000_000);
    assert.equal(a.filename, base);
    assert.equal(b.filename, base.replace(/\.json$/, '-2.json'), 'the reported name matches the file');
    assert.deepEqual(readdirSync(join(dir, 'backups')).sort(), [a.filename, b.filename].sort());
  } finally {
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('export: the host writes a real file and reports its path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-backup-'));
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite'), clock: () => 1_700_000_000_000 });
  try {
    await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Writer', persona: 'writes' });
    await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Critic', persona: 'critiques' });
    const agents = await host.dispatch(IPC_CHANNELS.agentList, undefined) as { id: string }[];
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, {
      title: 'Room', agentIds: agents.map((a) => a.id),
    }) as { id: string };
    await host.dispatch(IPC_CHANNELS.groupRunRound, { groupId: group.id, eventId: 'e1', body: 'Ship it' });

    const result = await host.dispatch(IPC_CHANNELS.backupExport, { confirm: true }) as {
      ok: boolean; path: string | null; document: string | null; counts: Record<string, number>;
    };

    assert.equal(result.ok, true);
    assert.ok(result.path, 'a data folder exists, so a file must be written');
    const onDisk = readFileSync(result.path!, 'utf8');
    assert.equal(onDisk, result.document, 'the reported document is what landed on disk');

    const parsed = JSON.parse(onDisk) as { schema: string; counts: Record<string, number>; data: { messages: Record<string, unknown[]> } };
    assert.equal(parsed.schema, BACKUP_SCHEMA);
    assert.equal(parsed.counts['agents'], 2);
    assert.ok((parsed.data.messages[group.id] ?? []).length >= 2, 'the conversation history is in the archive');
    assert.deepEqual(readdirSync(join(dir, 'backups')).filter((f) => f.endsWith('.part')), [], 'no partial file is left behind');
  } finally {
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('export: with an empty workspace the host refuses instead of writing an empty file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-backup-empty-'));
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite') });
  try {
    const result = await host.dispatch(IPC_CHANNELS.backupExport, { confirm: true }) as {
      ok: boolean; reason: string | null; document: string | null; path: string | null;
    };
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'empty');
    assert.equal(result.document, null);
    assert.equal(result.path, null);
    assert.equal(readdirSync(dir).includes('backups'), false, 'nothing is written for nothing');
  } finally {
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('export: with an in-memory database the archive is returned without a path', async () => {
  const host = new AppHost();
  await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Solo', persona: 'alone' });
  const result = await host.dispatch(IPC_CHANNELS.backupExport, { confirm: true }) as {
    ok: boolean; path: string | null; document: string | null;
  };
  assert.equal(result.ok, true);
  assert.equal(result.path, null, 'there is no folder to write to');
  assert.ok(result.document, 'but the caller still gets the archive');
  host.close();
});

test('export: a stored API key never appears in the archive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-backup-secret-'));
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite') });
  try {
    await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: 'a' });
    await host.dispatch(IPC_CHANNELS.credentialSet, { ref: 'default', secret: 'sk-very-secret-value', confirm: true });
    await host.dispatch(IPC_CHANNELS.providerAdd, {
      label: 'Gateway', protocol: 'openai-chat', baseUrl: 'https://api.example.test/v1', credentialRef: 'default',
    });

    const result = await host.dispatch(IPC_CHANNELS.backupExport, { confirm: true }) as { document: string | null };
    const text = result.document ?? '';
    assert.ok(text.length > 0);
    assert.equal(text.includes('sk-very-secret-value'), false);
    // The provider row is present but only its reference travelled, so a reader can
    // tell which key the backup expects without ever learning the key.
    const parsed = JSON.parse(text) as { data: { providers: { credentialRef: string | null }[] } };
    assert.equal(parsed.data.providers[0]?.credentialRef, 'default');
    assert.equal(text.includes('"headers"'), false);
  } finally {
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('export: no remote device can pull the whole dataset', () => {
  // The export carries every conversation, memory and audit record at once. Exposing
  // it to a paired phone would hand a single device more than its capabilities allow,
  // so the channel must stay off the remote surface — the omission IS the rule.
  assert.equal(SECURE_CAPABILITY[IPC_CHANNELS.backupExport], undefined);
});

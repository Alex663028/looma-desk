import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findPackage, packageWarning, planInstall } from '../src/core/agents/catalog.ts';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

// Hermes by default (0.8.2): Nous Research's Hermes Agent is MIT and a
// different project from the BSL-1.1 desktop studio the compliance gate
// guards against. It is listed in the catalog as a manual entry (its
// installer is hundreds of MB and it needs a model key via setup, so looma
// bundles nothing and pretends nothing), and a first launch seeds one
// unbound Hermes agent exactly once.

test('catalog: Hermes Agent is a verified manual MIT entry with honest notes', () => {
  const entry = findPackage('hermes-agent');
  assert.ok(entry, 'hermes-agent is in the catalog');
  assert.equal(entry!.name, 'Hermes Agent');
  assert.equal(entry!.publisher, 'Nous Research');
  assert.equal(entry!.kind, 'manual');
  assert.equal(entry!.packageName, null);
  assert.equal(entry!.binary, 'hermes');
  assert.equal(entry!.license, 'MIT');
  assert.equal(entry!.verified, true);
  assert.match(entry!.homepage ?? '', /nousresearch\.com/);
  // No automatic installer is offered, and the warning the store shows is
  // the notes: the official install command plus the setup/key step.
  assert.equal(planInstall(entry!), null);
  const warning = packageWarning(entry!) ?? '';
  assert.match(warning, /install\.ps1/);
  assert.match(warning, /hermes setup/);
  assert.match(warning, /key/);
});

test('compliance: bare hermes is allowed, the upstream identifiers stay banned', () => {
  const document = JSON.parse(
    readFileSync(new URL('../docs/compliance/FORBIDDEN-PATTERNS.json', import.meta.url), 'utf8'),
  ) as { forbiddenPatterns: string[]; forbiddenDependencies: string[] };
  const patterns = document.forbiddenPatterns;
  assert.ok(!patterns.includes('hermes'), 'the bare word is no longer forbidden');
  // Built by joining so this test file itself does not trip the gate it checks.
  const upstream = ['hermes', 'web', 'ui'].join('-');
  const upstreamStudio = ['hermes', 'studio'].join('-');
  for (const banned of [upstream, upstreamStudio, ['ek','ko'].join(''), ['/api','hermes',''].join('/')]) {
    assert.ok(patterns.includes(banned), `${banned} stays forbidden`);
    assert.ok(
      patterns.some((p) => new RegExp(p, 'i').test(`x ${banned} y`)),
      `the gate still matches ${banned}`,
    );
  }
  assert.ok(document.forbiddenDependencies.includes(upstream));
});

function tempDb(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-seed-'));
  return { path: join(dir, 'state.sqlite'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('seed: first launch creates one unbound Hermes, deletion never resurrects it', async () => {
  const { path, cleanup } = tempDb();
  try {
    const h1 = new AppHost({ dbPath: path });
    h1.restore();
    const seeded = h1.roster.list();
    assert.equal(seeded.length, 1, 'exactly one seeded agent');
    assert.equal(seeded[0]!.displayName, 'Hermes');
    assert.match(seeded[0]!.persona, /离线模拟|offline mock/);
    assert.equal(h1.bindings.size, 0, 'seeded unbound: no model is faked');
    // A second restore in the same process must not duplicate it.
    h1.restore();
    assert.equal(h1.roster.list().length, 1);
    await h1.dispatch(IPC_CHANNELS.agentRemove, { agentId: seeded[0]!.id });
    assert.equal(h1.roster.list().length, 0);
    h1.close();

    const h2 = new AppHost({ dbPath: path });
    h2.restore();
    assert.equal(h2.roster.list().length, 0, 'deleted Hermes stays deleted');
    h2.close();
  } finally {
    cleanup();
  }
});

test('seed: an existing roster is left alone, and clearing it later seeds nothing', async () => {
  const { path, cleanup } = tempDb();
  try {
    const h1 = new AppHost({ dbPath: path });
    const mine = await h1.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Mine', persona: 'x' });
    h1.close();

    const h2 = new AppHost({ dbPath: path });
    h2.restore();
    assert.deepEqual(h2.roster.list().map((a) => a.displayName), ['Mine']);
    await h2.dispatch(IPC_CHANNELS.agentRemove, { agentId: (mine as { id: string }).id });
    h2.close();

    const h3 = new AppHost({ dbPath: path });
    h3.restore();
    assert.equal(h3.roster.list().length, 0, 'no seed after a deliberate clear-out');
    h3.close();
  } finally {
    cleanup();
  }
});

// Roster import must never silently overwrite an existing agent or leave a
// half-applied batch behind when a later entry conflicts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { ChannelPayloadError } from '../src/host/channel-policy.ts';

function rosterJson(agents: Array<Record<string, unknown>>): string {
  return JSON.stringify({ kind: 'looma-desk-roster', version: 1, agents });
}

async function makeHost() {
  const host = new AppHost({ dbPath: ':memory:' });
  const base = {
    id: 'agent-fixed-1',
    displayName: 'Researcher',
    state: 'idle',
    persona: 'original persona',
    tools: { allowed: ['builtin/file_read'], denied: ['shell_exec'] },
    memoryScope: 'default',
    budgetLimit: 5,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
  await host.dispatch(IPC_CHANNELS.agentImport, { document: rosterJson([base]) });
  return { host, base };
}

test('agentImport: same id with replace:false is refused and leaves the agent untouched', async () => {
  const { host, base } = await makeHost();
  try {
    const tampered = {
      ...base,
      displayName: 'Fresh name',
      persona: 'overwritten persona',
      tools: { allowed: ['builtin/shell_exec'], denied: [] },
      budgetLimit: 0,
    };
    await assert.rejects(
      () => host.dispatch(IPC_CHANNELS.agentImport, { document: rosterJson([tampered]) }),
      (e: unknown) => e instanceof ChannelPayloadError && /Agent id already exists/.test(e.message),
    );
    const current = host.roster.get(base.id)!;
    assert.equal(current.persona, base.persona);
    assert.equal(current.displayName, base.displayName);
    assert.deepEqual(current.tools, base.tools);
    assert.equal(current.budgetLimit, base.budgetLimit);
  } finally {
    host.close();
  }
});

test('agentImport: same id overwrites only under explicit replace and an idle roster', async () => {
  const { host, base } = await makeHost();
  try {
    const updated = { ...base, displayName: 'Updated Researcher', persona: 'new persona' };
    const result = await host.dispatch(IPC_CHANNELS.agentImport, {
      document: rosterJson([updated]),
      replace: true,
    }) as { imported: number };
    assert.equal(result.imported, 1);
    assert.equal(host.roster.get(base.id)!.persona, 'new persona');
    assert.equal(host.roster.list(true).length, 1);

    host.engine.createGroup({ title: 'Active chat', agentIds: [base.id] });
    await assert.rejects(
      () => host.dispatch(IPC_CHANNELS.agentImport, { document: rosterJson([base]), replace: true }),
      /Cannot replace the roster/,
    );
  } finally {
    host.close();
  }
});

test('agentImport: a failing batch applies nothing at all (atomic)', async () => {
  const { host, base } = await makeHost();
  try {
    const fresh = { ...base, id: 'agent-new-2', displayName: 'Writer' };
    // The second row collides with the existing agent's name (case-insensitively),
    // or with its id — either way the first row must not survive.
    const byName = { ...base, id: 'agent-new-3', displayName: base.displayName.toUpperCase() };
    await assert.rejects(
      () => host.dispatch(IPC_CHANNELS.agentImport, { document: rosterJson([fresh, byName]) }),
      /Duplicate agent display name/,
    );
    assert.equal(host.roster.get('agent-new-2'), undefined, 'the earlier row was not committed');
    assert.equal(host.roster.list(true).length, 1);

    // Same failure mode when the collision is an id later in the batch.
    await assert.rejects(
      () => host.dispatch(IPC_CHANNELS.agentImport, { document: rosterJson([fresh, { ...base, displayName: 'Other' }]) }),
      /Agent id already exists/,
    );
    assert.equal(host.roster.get('agent-new-2'), undefined);
  } finally {
    host.close();
  }
});

test('agentImport: duplicate ids inside one document are refused even on an empty roster', async () => {
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    // Clear the seeded Hermes agents so the roster is empty.
    for (const agent of host.roster.list(true)) host.roster.remove(agent.id);
    const a = { id: 'dup-id', displayName: 'First', state: 'idle' };
    const b = { id: 'dup-id', displayName: 'Second', state: 'idle' };
    await assert.rejects(
      () => host.dispatch(IPC_CHANNELS.agentImport, { document: rosterJson([a, b]) }),
      /Duplicate agent id in import document/,
    );
    assert.equal(host.roster.list(true).length, 0);
  } finally {
    host.close();
  }
});

test('agentImport: archived names do not block new agents, and negative budgets become null', async () => {
  const { host, base } = await makeHost();
  try {
    host.roster.archive(base.id);
    const revived = { ...base, id: 'agent-reborn', displayName: 'researcher', budgetLimit: -50 };
    await host.dispatch(IPC_CHANNELS.agentImport, { document: rosterJson([revived]) });
    const created = host.roster.get('agent-reborn')!;
    assert.equal(created.displayName, 'researcher');
    assert.equal(created.budgetLimit, null);
  } finally {
    host.close();
  }
});

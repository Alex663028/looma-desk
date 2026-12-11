import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRoster, RosterError, LEGAL_TRANSITIONS } from '../src/core/roster/agent-roster.ts';
import type { ModelBinding } from '../src/contracts/domain.ts';

const model: ModelBinding = { provider: 'local', model: 'test-1', parameters: {} };

function makeRoster(): AgentRoster {
  return new AgentRoster();
}

test('F1: creates an agent with defaults and a unique name', () => {
  const r = makeRoster();
  const a = r.create({ displayName: 'Writer', persona: 'writes', model });
  assert.equal(a.state, 'idle');
  assert.equal(a.skills.length, 0);
  assert.equal(a.budgetLimit, null);
  assert.throws(() => r.create({ displayName: 'writer', persona: 'x', model }), RosterError);
});

test('F1: enforces legal state transitions only', () => {
  const r = makeRoster();
  const a = r.create({ displayName: 'Coder', persona: 'codes', model });
  assert.throws(() => r.transition(a.id, 'awaiting-input'), RosterError);
  const running = r.transition(a.id, 'running');
  assert.equal(running.state, 'running');
  assert.equal(r.transition(a.id, 'blocked').state, 'blocked');
  assert.equal(LEGAL_TRANSITIONS.archived.length, 0);
});

test('F1: several agents can be active concurrently', () => {
  const r = makeRoster();
  const a = r.create({ displayName: 'A', persona: 'a', model });
  const b = r.create({ displayName: 'B', persona: 'b', model });
  r.transition(a.id, 'running');
  r.transition(b.id, 'running');
  assert.equal(r.activeCount(), 2);
});

test('F1: export/import round-trips the roster', () => {
  const r = makeRoster();
  r.create({ displayName: 'A', persona: 'a', model });
  r.create({ displayName: 'B', persona: 'b', model });
  const snapshot = r.export();
  const r2 = makeRoster();
  assert.equal(r2.import(snapshot), 2);
  assert.equal(r2.list().length, 2);
});

test('F1: archiving frees the display name', () => {
  const r = makeRoster();
  const a = r.create({ displayName: 'Temp', persona: 'x', model });
  r.archive(a.id);
  assert.doesNotThrow(() => r.create({ displayName: 'Temp', persona: 'y', model }));
});

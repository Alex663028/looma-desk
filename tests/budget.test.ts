import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BudgetLedger, BudgetExceededError } from '../src/core/ledger/budget-ledger.ts';

const delta = { tokensIn: 100, tokensOut: 50, cost: 0.02 };

test('§9: a token cap is a hard stop before the breach', () => {
  const l = new BudgetLedger();
  l.setLimit('g1', { maxTokens: 200, maxCost: null, maxTurns: null });
  l.record('g1', delta);
  assert.equal(l.remainingTokens('g1'), 50);
  assert.equal(l.wouldExceed('g1', delta), true);
  assert.throws(() => l.record('g1', delta), BudgetExceededError);
  assert.equal(l.isHardStopped('g1'), true);
});

test('§9: cost cap works independently', () => {
  const l = new BudgetLedger();
  l.setLimit('g2', { maxTokens: null, maxCost: 0.03, maxTurns: null });
  assert.equal(l.wouldExceed('g2', delta), false);
  l.record('g2', delta);
  assert.equal(l.wouldExceed('g2', delta), true);
});

test('§9: reset clears usage and the hard stop', () => {
  const l = new BudgetLedger();
  l.setLimit('g3', { maxTokens: 10, maxCost: null, maxTurns: null });
  assert.throws(() => l.record('g3', delta), BudgetExceededError);
  l.reset('g3');
  assert.equal(l.isHardStopped('g3'), false);
  assert.equal(l.usageOf('g3').tokensIn, 0);
});

test('§9: summary aggregates across keys', () => {
  const l = new BudgetLedger();
  l.record('a', delta);
  l.record('b', delta);
  assert.equal(l.summary().total.tokensIn, 200);
});

test('§9: an actual overrun is fully recorded and remains a hard stop', () => {
  const l = new BudgetLedger();
  l.setLimit('g4', { maxTokens: 160, maxCost: null, maxTurns: null });
  l.record('g4', delta);
  // The provider returned more than the estimate and more than the remaining cap.
  // Dropping the excess would hide paid usage from both the ledger and restart.
  const overrun = { tokensIn: 20, tokensOut: 10, cost: 0.01 };
  assert.deepEqual(l.recordOverrun('g4', overrun), {
    tokensIn: 120, tokensOut: 60, cost: 0.03, costEstimated: false,
  });
  assert.equal(l.isHardStopped('g4'), true);
  assert.equal(l.remainingTokens('g4'), 0);
  assert.equal(l.summary().total.tokensOut, 60);
  assert.equal(l.summary().total.cost, 0.03);
});

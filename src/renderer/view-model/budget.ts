// Budget editing, modelled outside the component so the rules are testable.
//
// The composer used to say "Budget exhausted. Raise it to continue." with no way to
// raise it anywhere in the interface. These are the rules for doing that safely:
// blank means unlimited, a number must be positive, and the suggested raise is
// always above the cap that just stopped the round — otherwise the hard stop would
// survive the change and the control would look broken.
import type { GroupBudget, UsageEntry } from '../../contracts/domain.ts';

export interface BudgetFields {
  /** raw text from the token input */
  tokens: string;
  /** raw text from the cost input */
  cost: string;
  /** raw text from the per-round turn input */
  turns: string;
  /** raw text from the per-round timeout input, in milliseconds */
  timeout: string;
}

export type BudgetParse =
  | {
    ok: true;
    patch: { maxTokens: number | null; maxCost: number | null; maxTurns: number | null; timeoutMs: number | null };
  }
  | { ok: false; field: keyof BudgetFields };

/** Blank means "no limit"; anything else must be positive and safely representable. */
function parseLimit(raw: string, integer: boolean): { ok: true; value: number | null } | { ok: false } {
  const text = raw.trim();
  if (text === '') return { ok: true, value: null };
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) return { ok: false };
  // Match GroupEngine.validateBudget: fractional or unsafe counts are rejected by
  // the host, so accepting them here would produce a save button that cannot work.
  if (integer && !Number.isSafeInteger(n)) return { ok: false };
  return { ok: true, value: n };
}

export function parseBudgetFields(fields: BudgetFields): BudgetParse {
  const tokens = parseLimit(fields.tokens, true);
  if (!tokens.ok) return { ok: false, field: 'tokens' };
  const cost = parseLimit(fields.cost, false);
  if (!cost.ok) return { ok: false, field: 'cost' };
  const turns = parseLimit(fields.turns, true);
  if (!turns.ok) return { ok: false, field: 'turns' };
  const timeout = parseLimit(fields.timeout, true);
  if (!timeout.ok) return { ok: false, field: 'timeout' };
  return {
    ok: true,
    patch: {
      maxTokens: tokens.value,
      maxCost: cost.value,
      maxTurns: turns.value,
      timeoutMs: timeout.value,
    },
  };
}

/** The current caps as editable text; unlimited renders as an empty field. */
export function budgetFieldsFor(budget: GroupBudget | undefined): BudgetFields {
  return {
    tokens: budget?.maxTokens === null || budget?.maxTokens === undefined ? '' : String(budget.maxTokens),
    cost: budget?.maxCost === null || budget?.maxCost === undefined ? '' : String(budget.maxCost),
    turns: budget?.maxTurns === null || budget?.maxTurns === undefined ? '' : String(budget.maxTurns),
    timeout: budget?.timeoutMs === null || budget?.timeoutMs === undefined ? '' : String(budget.timeoutMs),
  };
}

/**
 * The same budget, with every cap increased where a safe increase exists.
 *
 * Doubling leaves headroom for another round rather than stopping again a sentence
 * later. Rounding to a readable step keeps the field something a person would type;
 * the ceiling matters more than the exact ratio. An unlimited cap stays unlimited —
 * raising it would be meaningless, and an empty field is how "no limit" is expressed.
 * At the numeric ceiling the unchanged value is used instead of an invalid Infinity.
 */
export function raiseFields(budget: GroupBudget | undefined): BudgetFields {
  // Doubling can overflow to Infinity for a huge but otherwise valid cap. Falling
  // back to the unchanged value is the only finite, host-valid suggestion available
  // at that point; it is still honest rather than producing an unsavable form.
  const raisedTokens = budget?.maxTokens;
  const tokens = raisedTokens === null || raisedTokens === undefined
    ? ''
    : safeRaise((value) => Math.ceil((value * 2) / 1000) * 1000, raisedTokens, true);
  const raisedCost = budget?.maxCost;
  const cost = raisedCost === null || raisedCost === undefined
    ? ''
    : safeRaise((value) => Math.ceil(value * 2 * 100) / 100, raisedCost, false);
  const raisedTurns = budget?.maxTurns;
  const turns = raisedTurns === null || raisedTurns === undefined
    ? ''
    : safeRaise((value) => Math.ceil(value * 2), raisedTurns, true);
  const raisedTimeout = budget?.timeoutMs;
  const timeout = raisedTimeout === null || raisedTimeout === undefined
    ? ''
    : safeRaise((value) => Math.ceil(value * 2), raisedTimeout, true);
  return { tokens, cost, turns, timeout };
}

function safeRaise(
  increase: (value: number) => number,
  current: number,
  integer: boolean,
): string {
  const raised = increase(current);
  const valid = Number.isFinite(raised) && raised > current
    && (!integer || Number.isSafeInteger(raised));
  return String(valid ? raised : current);
}

/** Token headroom is the cap minus this conversation's real ledger usage. */
export function remainingTokens(budget: GroupBudget | undefined, usage: UsageEntry | undefined): number | null {
  if (budget?.maxTokens === null || budget?.maxTokens === undefined) return null;
  const used = (usage?.tokensIn ?? 0) + (usage?.tokensOut ?? 0);
  return Math.max(0, budget.maxTokens - used);
}

/** The host's answer after a budget change: current caps and whether it is still stopped. */
export interface BudgetUpdateResult {
  maxTokens: number | null;
  maxCost: number | null;
  maxTurns: number | null;
  timeoutMs: number | null;
  blocked: boolean;
}

export interface GroupBudgetStatus {
  tokensUsed: number;
  costUsed: number;
  tokensLeft: number | null;
  /** the host restored this group's hard stop (for example after a restart) */
  restoredHardStop: boolean;
  tokensExhausted: boolean;
  costExhausted: boolean;
  /** sending must stay disabled until the caps fit the usage again */
  budgetStopped: boolean;
  lowTokens: boolean;
}

/**
 * Derives every budget badge/warning from the selected group's own ledger usage.
 *
 * A restored hard stop is meaningful even with unlimited caps and no usage in this
 * process. Cost-only caps must block too, even though they have no token headroom.
 */
export function groupBudgetStatus(input: {
  budget: GroupBudget | undefined;
  usage: UsageEntry | undefined;
  hardStopped: boolean;
}): GroupBudgetStatus {
  const tokensUsed = (input.usage?.tokensIn ?? 0) + (input.usage?.tokensOut ?? 0);
  const costUsed = input.usage?.cost ?? 0;
  const tokensLeft = remainingTokens(input.budget, input.usage);
  const tokensExhausted = tokensLeft !== null && tokensLeft <= 0;
  const costExhausted = input.budget?.maxCost !== null
    && input.budget?.maxCost !== undefined
    && costUsed >= input.budget.maxCost;
  const budgetStopped = input.hardStopped || tokensExhausted || costExhausted;
  return {
    tokensUsed,
    costUsed,
    tokensLeft,
    restoredHardStop: input.hardStopped,
    tokensExhausted,
    costExhausted,
    budgetStopped,
    lowTokens: tokensLeft !== null && tokensLeft > 0 && tokensLeft < 2000,
  };
}

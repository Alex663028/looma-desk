import type { BudgetLimit, UsageEntry } from '../../contracts/domain.ts';
import { addUsage, emptyUsage } from '../util.ts';

export class BudgetExceededError extends Error {
  key: string;
  constructor(key: string) {
    super(`Budget hard-stop reached for ${key}`);
    this.key = key;
  }
}

export class BudgetLedger {
  limits = new Map<string, BudgetLimit>();
  usage = new Map<string, UsageEntry>();
  hardStopped = new Set<string>();

  setLimit(key: string, limit: BudgetLimit): void {
    this.limits.set(key, limit);
  }

  usageOf(key: string): UsageEntry {
    return this.usage.get(key) ?? emptyUsage();
  }

  limitOf(key: string): BudgetLimit {
    return this.limits.get(key) ?? { maxTokens: null, maxCost: null, maxTurns: null };
  }

  // Pure check: does adding `delta` breach any configured cap?
  wouldExceed(key: string, delta: UsageEntry): boolean {
    if (this.hardStopped.has(key)) return true;
    const limit = this.limitOf(key);
    const projected = addUsage(this.usageOf(key), delta);
    if (limit.maxTokens !== null && projected.tokensIn + projected.tokensOut > limit.maxTokens) return true;
    if (limit.maxCost !== null && projected.cost > limit.maxCost) return true;
    return false;
  }

  isHardStopped(key: string): boolean {
    return this.hardStopped.has(key);
  }

  record(key: string, delta: UsageEntry): UsageEntry {
    if (this.wouldExceed(key, delta)) {
      this.hardStopped.add(key);
      throw new BudgetExceededError(key);
    }
    const next = addUsage(this.usageOf(key), delta);
    this.usage.set(key, next);
    return next;
  }

  /**
   * Records spend that has already happened and cannot be undone.
   *
   * Every call is preceded by a `wouldExceed` check using an *estimate*, so a real
   * reply can come back above the cap. The money is gone either way; dropping the
   * usage would make the ledger — and the usage screen — understate what was paid.
   * The hard stop is still set, because the round must not continue.
   */
  recordOverrun(key: string, delta: UsageEntry): UsageEntry {
    this.hardStopped.add(key);
    const next = addUsage(this.usageOf(key), delta);
    this.usage.set(key, next);
    return next;
  }

  remainingTokens(key: string): number | null {
    const limit = this.limitOf(key);
    if (limit.maxTokens === null) return null;
    const u = this.usageOf(key);
    return Math.max(0, limit.maxTokens - u.tokensIn - u.tokensOut);
  }

  reset(key: string): void {
    this.usage.delete(key);
    this.hardStopped.delete(key);
  }

  summary(): { total: UsageEntry; byAgent: Record<string, UsageEntry> } {
    let total = emptyUsage();
    const byAgent: Record<string, UsageEntry> = {};
    for (const [key, u] of this.usage) {
      byAgent[key] = u;
      total = addUsage(total, u);
    }
    return { total, byAgent };
  }
}

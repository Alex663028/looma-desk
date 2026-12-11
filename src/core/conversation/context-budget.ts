// Context budgeting.
//
// A conversation grows without bound; a model's context window does not. Without a
// budget the prompt eventually fails at the provider, or costs far more than the
// person expects. This selects what to send, and — importantly — reports what was
// dropped so the trade-off is visible rather than silent.
import type { Message, Identifier } from '../../contracts/domain.ts';
import { estimateTokens } from '../util.ts';

// Re-exported because callers in this module's tests import the estimator from here.
// There is one implementation in `core/util.ts`: a second copy silently drifted from
// the first one, and two estimators for the same budget is one too many.
export { estimateTokens };

export interface ContextBudgetConfig {
  /** tokens available for history, not counting the new instruction */
  maxTokens: number;
  /** always keep the most recent N messages, even if they alone exceed the budget */
  keepRecent: number;
  /** reserve tokens for the reply so the model is not truncated mid-sentence */
  reserveForReply: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudgetConfig = {
  maxTokens: 12_000,
  keepRecent: 6,
  reserveForReply: 1_000,
};

export interface ContextSelection {
  /** messages to include, oldest first */
  messages: Message[];
  /** estimated tokens of the included text */
  estimatedTokens: number;
  /** how many older messages were left out */
  dropped: number;
  /** why selection stopped */
  stopReason: 'fits' | 'budget' | 'keep-recent-floor';
  /** the text handed to the adapter */
  text: string;
}

function renderMessage(m: Message, names: Record<Identifier, string>): string {
  const who = m.author.kind === 'human'
    ? 'user'
    : m.author.kind === 'agent'
      ? names[m.author.agentId] ?? 'assistant'
      : 'system';
  return `${who}: ${m.body}`;
}

/**
 * Selects the newest messages that fit, always keeping a floor of recent turns.
 *
 * The floor means a single enormous message cannot produce an empty context: it is
 * better to send slightly more than the budget and let the provider reject it
 * clearly than to send nothing.
 */
export function selectContext(
  messages: Message[],
  names: Record<Identifier, string>,
  config: Partial<ContextBudgetConfig> = {},
): ContextSelection {
  const cfg: ContextBudgetConfig = { ...DEFAULT_CONTEXT_BUDGET, ...config };
  const available = Math.max(0, cfg.maxTokens - cfg.reserveForReply);

  if (messages.length === 0) {
    return { messages: [], estimatedTokens: 0, dropped: 0, stopReason: 'fits', text: '' };
  }

  const chosen: Message[] = [];
  let used = 0;
  let stopReason: ContextSelection['stopReason'] = 'fits';

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    const cost = estimateTokens(renderMessage(message, names));
    const mustKeep = chosen.length < cfg.keepRecent;

    if (mustKeep) {
      chosen.push(message);
      used += cost;
      continue;
    }
    if (used + cost > available) {
      stopReason = 'budget';
      break;
    }
    chosen.push(message);
    used += cost;
  }

  // If we stopped on the budget but the floor itself overflowed, say so plainly.
  if (stopReason === 'budget' && used > available) stopReason = 'keep-recent-floor';

  chosen.reverse();
  const dropped = messages.length - chosen.length;
  const text = chosen.map((m) => renderMessage(m, names)).join('\n');

  return { messages: chosen, estimatedTokens: used, dropped, stopReason, text };
}

/** Human-readable summary for the UI, so truncation is never invisible. */
export function describeSelection(selection: ContextSelection): string {
  if (selection.dropped === 0) {
    return `${selection.messages.length} messages · ~${selection.estimatedTokens} tokens`;
  }
  const why = selection.stopReason === 'keep-recent-floor'
    ? 'recent messages alone exceed the budget'
    : 'older messages trimmed to fit';
  return `${selection.messages.length} messages · ~${selection.estimatedTokens} tokens · ${selection.dropped} trimmed (${why})`;
}
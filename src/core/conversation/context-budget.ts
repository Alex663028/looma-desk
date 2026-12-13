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
  /**
   * tokens available for the digest of messages that did not fit. A digest is
   * extractive — a few truncated lines, oldest first — so compaction costs no
   * extra inference and stays deterministic.
   */
  digestMaxTokens: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudgetConfig = {
  maxTokens: 12_000,
  keepRecent: 6,
  reserveForReply: 1_000,
  digestMaxTokens: 400,
};

export interface ContextSelection {
  /** messages to include, oldest first */
  messages: Message[];
  /** estimated tokens of the included text plus any digest */
  estimatedTokens: number;
  /** how many older messages were left out of the verbatim history */
  dropped: number;
  /** why selection stopped */
  stopReason: 'fits' | 'budget' | 'keep-recent-floor';
  /** the text handed to the adapter */
  text: string;
  /** how many dropped messages were folded into the digest */
  summarized: number;
  /** estimated tokens of the digest block (already counted in estimatedTokens) */
  digestTokens: number;
}

/** Marks the block so the model can tell a summary from verbatim history. */
export const DIGEST_HEADER = '[earlier context summary]';
/** One digest line is clipped to this many characters to keep every message visible. */
const DIGEST_LINE_CHARS = 160;

function renderMessage(m: Message, names: Record<Identifier, string>): string {
  const who = m.author.kind === 'human'
    ? 'user'
    : m.author.kind === 'agent'
      ? names[m.author.agentId] ?? 'assistant'
      : 'system';
  return `${who}: ${m.body}`;
}

interface Digest {
  text: string;
  tokens: number;
  summarized: number;
}

/**
 * Extracts a deterministic summary from the messages that did not fit.
 *
 * Compaction here is deliberately extractive rather than a second model call:
 * the digest must not cost tokens, fail, or vary between identical runs. Each
 * line keeps the author and the opening of the message, which is enough for the
 * model to know what was discussed, while the newest verbatim turns carry the
 * detail that matters for the next reply.
 */
function digestMessages(
  dropped: Message[],
  names: Record<Identifier, string>,
  maxTokens: number,
): Digest {
  if (dropped.length === 0 || maxTokens <= 0) return { text: '', tokens: 0, summarized: 0 };

  const header = `${DIGEST_HEADER}\n`;
  let used = estimateTokens(DIGEST_HEADER);
  const lines: string[] = [];
  let summarized = 0;

  for (const message of dropped) {
    if (used >= maxTokens) break;
    const rendered = renderMessage(message, names).replace(/\s+/g, ' ').trim();
    const clipped = rendered.length > DIGEST_LINE_CHARS
      ? `${rendered.slice(0, DIGEST_LINE_CHARS - 1)}…`
      : rendered;
    const line = `- ${clipped}`;
    const cost = estimateTokens(line);

    if (lines.length === 0 && cost > maxTokens) {
      // Even the first line is too large: clip it by characters. estimateTokens
      // counts one token per CJK character and one per four others, so a
      // character cap equal to the token budget is a safe upper bound.
      const room = Math.max(8, maxTokens - used);
      const short = `${rendered.slice(0, room).trimEnd()}…`;
      lines.push(`- ${short}`);
      used += estimateTokens(`- ${short}`);
      summarized += 1;
      break;
    }
    if (used + cost > maxTokens) break;
    lines.push(line);
    used += cost;
    summarized += 1;
  }

  if (lines.length === 0) return { text: '', tokens: 0, summarized: 0 };

  // Say how much is still missing, but never let the footer push past the cap.
  const omitted = dropped.length - summarized;
  let footer = '';
  if (omitted > 0) {
    const candidate = `- (+${omitted} earlier messages not shown)`;
    if (used + estimateTokens(candidate) <= maxTokens) {
      footer = `\n${candidate}`;
      used += estimateTokens(candidate);
    }
  }

  return { text: `${header}${lines.join('\n')}${footer}`, tokens: used, summarized };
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
    return {
      messages: [], estimatedTokens: 0, dropped: 0, stopReason: 'fits', text: '',
      summarized: 0, digestTokens: 0,
    };
  }

  // Hold back a slice of the history budget for the digest. Without the hold-back
  // the verbatim selection would consume the whole budget and compaction would
  // have no room to describe what it removed.
  const digestReserve = Math.min(cfg.digestMaxTokens, Math.floor(available / 4));
  const verbatimAvailable = Math.max(0, available - digestReserve);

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
    if (used + cost > verbatimAvailable) {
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

  // Compaction only covers messages that were actually left out. When everything
  // fits, the text is byte-for-byte what it was before this feature existed.
  const digestAllowance = Math.min(cfg.digestMaxTokens, Math.max(0, available - used));
  const digest = digestMessages(messages.slice(0, dropped), names, digestAllowance);
  const verbatim = chosen.map((m) => renderMessage(m, names)).join('\n');
  const text = digest.text ? (verbatim ? `${digest.text}\n\n${verbatim}` : digest.text) : verbatim;

  return {
    messages: chosen,
    estimatedTokens: used + digest.tokens,
    dropped,
    stopReason,
    text,
    summarized: digest.summarized,
    digestTokens: digest.tokens,
  };
}

/** Human-readable summary for the UI, so truncation is never invisible. */
export function describeSelection(selection: ContextSelection): string {
  if (selection.dropped === 0) {
    return `${selection.messages.length} messages · ~${selection.estimatedTokens} tokens`;
  }
  const why = selection.stopReason === 'keep-recent-floor'
    ? 'recent messages alone exceed the budget'
    : 'older messages trimmed to fit';
  const digest = selection.summarized > 0
    ? `, ${selection.summarized} summarized in ~${selection.digestTokens} tokens`
    : '';
  return `${selection.messages.length} messages · ~${selection.estimatedTokens} tokens · ${selection.dropped} trimmed (${why})${digest}`;
}

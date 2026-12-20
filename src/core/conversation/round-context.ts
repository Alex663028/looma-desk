// Transcript selection for one turn: the group's context window, an optional
// resume point, and the token-budgeted selection. Pure functions over the
// transcript so they can be reasoned about (and tested) without an engine.
import type { Group, Identifier, Message } from '../../contracts/domain.ts';
import { selectContext, type ContextBudgetConfig } from './context-budget.ts';

/** What the most recent selection looked like, for the UI. */
export interface RoundContextSummary {
  dropped: number;
  estimatedTokens: number;
  stopReason: string;
  /** dropped messages folded into the digest */
  summarized: number;
  /** estimated tokens of the digest block */
  digestTokens: number;
}

export interface RoundContext {
  /** the transcript sent to the model */
  text: string;
  /** ids of the messages the selection actually contains */
  includedIds: Set<Identifier>;
  summary: RoundContextSummary;
}

/**
 * The messages eligible for a turn, after the resume point and the group window.
 *
 * `afterMessageId` is the resume point: when an adapter continues a provider
 * session, everything up to and including that message is already on the other
 * side, and sending it again would pay for the same text twice. A stale handle
 * (the transcript was replaced, or the message was pruned) must not silently
 * send an empty context: it falls back to the full window.
 */
export function contextCandidates(
  group: Pick<Group, 'contextWindow' | 'recentLimit'>,
  all: Message[],
  agentId: Identifier,
  afterMessageId: Identifier | null,
): Message[] {
  let candidates = all;
  if (afterMessageId !== null) {
    const index = all.findIndex((m) => m.id === afterMessageId);
    if (index >= 0) candidates = all.slice(index + 1);
  }
  if (group.contextWindow === 'recent') candidates = candidates.slice(-group.recentLimit);
  if (group.contextWindow === 'mentions-only') {
    candidates = candidates.filter((m) => m.mentions.includes(agentId) || m.author.kind === 'human');
  }
  return candidates;
}

/**
 * Builds the transcript for one agent's turn.
 *
 * Even after the window filter a long conversation can exceed what the model
 * accepts, so the selection is additionally capped by a token budget. What was
 * dropped is recorded so the UI can say so rather than silently losing history.
 * Remote-origin content is inert: it is included as plain text only, never parsed.
 */
export function buildRoundContext(
  group: Group,
  all: Message[],
  agentId: Identifier,
  afterMessageId: Identifier | null,
  budget: Partial<ContextBudgetConfig>,
  labelFor?: Record<string, string>,
): RoundContext {
  const candidates = contextCandidates(group, all, agentId, afterMessageId);
  const names: Record<string, string> = {};
  for (const member of group.members) names[member.agentId] = labelFor?.[member.agentId] || member.agentId;
  const selection = selectContext(candidates, names, budget);
  return {
    text: selection.text,
    includedIds: new Set(selection.messages.map((m) => m.id)),
    summary: {
      dropped: selection.dropped,
      estimatedTokens: selection.estimatedTokens,
      stopReason: selection.stopReason,
      summarized: selection.summarized,
      digestTokens: selection.digestTokens,
    },
  };
}

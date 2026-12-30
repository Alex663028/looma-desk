// Composer state machine. The UI must never lose a draft, must not send twice,
// and must surface a failure without clearing what the person typed.
import type { Identifier } from '../../contracts/domain.ts';

export type ComposerStatus = 'idle' | 'sending' | 'sent' | 'failed';

export interface ComposerState {
  text: string;
  mentions: Identifier[];
  status: ComposerStatus;
  eventId: string | null;
  error: string | null;
  lastSentEventId: string | null;
}

export const EMPTY_COMPOSER: ComposerState = {
  text: '',
  mentions: [],
  status: 'idle',
  eventId: null,
  error: null,
  lastSentEventId: null,
};

export function canSend(state: ComposerState): boolean {
  return state.status !== 'sending' && state.text.trim().length > 0;
}

let counter = 0;

/**
 * A fresh idempotency key.
 *
 * Lives beside the composer because every path that starts a round needs one, and
 * two different generators in two files would be two chances to forget the counter.
 */
export function makeEventId(prefix = 'ui'): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
}

// Generates the idempotency key once per submission attempt and keeps it stable
// across retries, so a retried send can never duplicate a message.
export function beginSend(state: ComposerState, makeEventId: () => string): ComposerState {
  if (!canSend(state)) return state;
  // Only an in-flight/failed attempt reuses its key; a NEW message after a
  // success must get a fresh key or the host dedupes it as the previous round
  // (second Enter did nothing).
  const eventId = state.eventId ?? makeEventId();
  return { ...state, status: 'sending', eventId, error: null };
}

export function sendSucceeded(state: ComposerState): ComposerState {
  return {
    ...EMPTY_COMPOSER,
    status: 'sent',
    lastSentEventId: state.eventId,
  };
}

// On failure the text is preserved and the eventId is cleared so a retry after a
// genuinely new attempt gets a fresh key while an explicit retry reuses it.
export function sendFailed(state: ComposerState, error: string): ComposerState {
  return { ...state, status: 'failed', error };
}

// Explicit retry keeps the same event id: safe if the first attempt did land.
export function retry(state: ComposerState): ComposerState {
  if (state.status !== 'failed' || state.text.trim().length === 0) return state;
  return { ...state, status: 'sending', error: null };
}

export function updateText(state: ComposerState, text: string): ComposerState {
  // Editing after a failure starts a new intent, so the old id is released.
  const resetKey = state.status === 'failed';
  return {
    ...state,
    text,
    status: 'idle',
    error: null,
    eventId: resetKey ? null : state.eventId,
  };
}

export function toggleMention(state: ComposerState, agentId: Identifier): ComposerState {
  const has = state.mentions.includes(agentId);
  return {
    ...state,
    mentions: has ? state.mentions.filter((m) => m !== agentId) : [...state.mentions, agentId],
  };
}

export function extractMentions(text: string, names: Record<Identifier, string>): Identifier[] {
  const found: Identifier[] = [];
  for (const [id, name] of Object.entries(names)) {
    const token = `@${name.toLowerCase()}`;
    if (text.toLowerCase().includes(token)) found.push(id);
  }
  return found;
}

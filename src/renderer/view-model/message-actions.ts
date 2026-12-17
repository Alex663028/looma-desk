// Per-message actions and transcript grouping.
//
// Harnesses group consecutive turns and offer a small set of actions on each
// finished message. Modelling it here keeps the component thin and the rules testable.

import type { Message, Identifier } from '../../contracts/domain.ts';
import { t } from './i18n.ts';

export type MessageAction = 'copy' | 'quote' | 'retry' | 'stop';

export interface ActionSpec {
  action: MessageAction;
  label: string;
  hint: string;
  /** destructive-ish actions ask first */
  confirm: boolean;
}

const SPECS: Record<MessageAction, ActionSpec> = {
  copy: { action: 'copy', label: 'Copy', hint: 'Copy this message as Markdown', confirm: false },
  quote: { action: 'quote', label: 'Quote', hint: 'Reply with this message quoted', confirm: false },
  retry: { action: 'retry', label: 'Retry', hint: 'Ask this agent to try again', confirm: false },
  stop: { action: 'stop', label: 'Stop', hint: 'Cancel the running turn', confirm: true },
};

export interface ActionContext {
  /** true while a round is running for the conversation */
  running: boolean;
  /** the phone/读-only case: no acting at all */
  canWrite: boolean;
  /** true when this message is the newest agent reply in the round */
  isLatestAgent: boolean;
  /** budget or device state currently permits another round */
  canRetry?: boolean;
}

/**
 * Which actions a message offers. Rationale:
 *  - copy is always safe
 *  - quote needs write access
 *  - retry only on the latest agent reply, and only when nothing is running
 *  - stop only while running
 */
export function actionsFor(message: Message, context: ActionContext): ActionSpec[] {
  const out: ActionSpec[] = [SPECS.copy];
  if (context.canWrite) {
    out.push(SPECS.quote);
    if (message.author.kind === 'agent' && context.isLatestAgent && !context.running && context.canRetry !== false) {
      out.push(SPECS.retry);
    }
  }
  if (context.running) out.push(SPECS.stop);
  return out;
}

// --- transcript grouping ------------------------------------------------------

export interface TurnGroup {
  /** index of the first message in the group */
  start: number;
  size: number;
  /** who opened the turn */
  by: 'human' | 'agent' | 'system';
  /** true when the group is a single system notice */
  notice: boolean;
}

/**
 * Groups the transcript into turns for visual rhythm: consecutive messages from
 * the same round sit close together, and a new human message starts a new turn.
 */
export function groupTurns(messages: Message[]): TurnGroup[] {
  const groups: TurnGroup[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    const last = groups[groups.length - 1];
    if (last && m.author.kind === 'agent' && last.by !== 'system') {
      last.size += 1;
      continue;
    }
    groups.push({
      start: i,
      size: 1,
      by: m.author.kind,
      notice: m.kind === 'system-event',
    });
  }
  return groups;
}

/** The newest agent reply, which is the only one that can be retried. */
export function latestAgentMessageId(messages: Message[]): Identifier | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.author.kind === 'agent') return m.id;
  }
  return null;
}

/**
 * The human message that opened the round which produced `messageId`.
 *
 * Retrying a reply means asking the same question again, so the answer has to be
 * the question that actually led to it — not simply the last human message, which
 * may belong to a later round if the person kept typing.
 */
export function triggerMessageFor(messages: Message[], messageId: Identifier): Message | null {
  const index = messages.findIndex((m) => m.id === messageId);
  if (index < 0) return null;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (messages[i]!.author.kind === 'human') return messages[i]!;
  }
  return null;
}

// --- two-step confirmation ----------------------------------------------------

export interface ConfirmGate {
  /** which control is armed, or null */
  key: string | null;
  /** when it was armed */
  at: number;
}

export const NO_CONFIRM: ConfirmGate = { key: null, at: 0 };

/**
 * Arms a control on the first press and fires it on the second press inside the
 * window. Stopping work is not destructive — already committed messages stay — but
 * it is irreversible for the turn that is running, so a stray click must not do it.
 *
 * Modelled here rather than with `window.confirm`, which blocks the window and
 * cannot be styled, and rather than leaving the decision to each caller.
 */
export function pressWithConfirm(
  gate: ConfirmGate,
  key: string,
  at: number,
  windowMs = 4000,
): { fire: boolean; gate: ConfirmGate } {
  const armed = gate.key === key && at - gate.at <= windowMs;
  if (armed) return { fire: true, gate: NO_CONFIRM };
  return { fire: false, gate: { key, at } };
}

export interface ComposerAffordances {
  /** the model that will answer, shown in the composer */
  modelLabel: string;
  /** whether the current device may send */
  canSend: boolean;
  /** translation key for why sending is unavailable, shown next to the control */
  blockedReasonKey: string | null;
  /** human-readable reason, retained for existing callers */
  blockedReason: string | null;
  /** budget headroom, null when unlimited */
  tokensLeft: number | null;
  /** translation key for a low/exhausted token warning */
  budgetWarningKey: string | null;
  /** human-readable warning, retained for existing callers */
  budgetWarning: string | null;
}

/** Composer context line: model, permission, and remaining budget in one place. */
export function composerAffordances(input: {
  modelLabel: string | null;
  canWrite: boolean;
  tokensLeft: number | null;
  agents: number;
  /** a restored, token-exhausted or cost-exhausted stop from the host ledger */
  budgetStopped?: boolean;
}): ComposerAffordances {
  const modelLabel = input.modelLabel ?? 'offline mock';
  if (!input.canWrite) {
    return {
      modelLabel,
      canSend: false,
      blockedReasonKey: 'groups.readOnly',
      blockedReason: t('groups.readOnly'),
      tokensLeft: input.tokensLeft,
      budgetWarningKey: null,
      budgetWarning: null,
    };
  }
  let budgetWarningKey: string | null = null;
  if (input.budgetStopped) {
    budgetWarningKey = 'groups.budgetWarning';
  } else if (input.tokensLeft !== null) {
    if (input.tokensLeft <= 0) budgetWarningKey = 'groups.budgetWarning';
    else if (input.tokensLeft < 2000) budgetWarningKey = 'groups.lowTokens';
  }
  const warningText = budgetWarningKey === null
    ? null
    : t(budgetWarningKey, { n: input.tokensLeft ?? 0 });
  return {
    modelLabel,
    canSend: !input.budgetStopped && (input.tokensLeft === null || input.tokensLeft > 0),
    blockedReasonKey: input.budgetStopped || (input.tokensLeft ?? 1) <= 0 ? budgetWarningKey : null,
    blockedReason: input.budgetStopped || (input.tokensLeft ?? 1) <= 0 ? warningText : null,
    tokensLeft: input.tokensLeft,
    budgetWarningKey,
    // Kept for the older UI contract; new callers render the key with `t()`.
    budgetWarning: warningText,
  };
}

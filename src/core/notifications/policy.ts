// Native notification policy.
//
// The rule is deliberately boring: announce a finished round only when the person
// cannot already see it. Notifications are also presentation-only, so every part
// of this module is pure and Electron-free — the shell supplies the OS bits.
import type { StopReason } from '../../contracts/domain.ts';

export interface NotificationState {
  /** the person has not opted out (env/config) */
  enabled: boolean;
  /** the running OS reports notification support */
  supported: boolean;
  windowVisible: boolean;
  windowFocused: boolean;
}

export interface NotificationPayload {
  groupTitle: string;
  reason: StopReason;
  /** adapter failure detail, when there is one */
  detail: string | null;
  /** the last agent reply in the round */
  lastReply: string | null;
}

export interface RoundNotice {
  title: string;
  body: string;
}

const REASON_TEXT: Record<StopReason, string> = {
  completed: 'the round finished',
  'no-speaker': 'nobody could take a turn',
  'turn-limit': 'the turn limit was reached',
  'hard-cap': 'the hard turn ceiling was reached',
  budget: 'the budget limit was reached',
  timeout: 'the round timed out',
  cancelled: 'the round was stopped',
  'adapter-blocked': 'the model provider refused the turn',
};

/**
 * Whether a round ended in a way worth interrupting the person for.
 *
 * A focused, visible window means they are already watching the conversation;
 * a notification on top of that is noise. A cancellation is an explicit user
 * action, so announcing it back to them would also be noise.
 */
export function shouldNotify(state: NotificationState, payload: NotificationPayload): boolean {
  if (!state.enabled || !state.supported) return false;
  if (state.windowVisible && state.windowFocused) return false;
  if (payload.reason === 'cancelled') return false;
  return true;
}

function oneLine(text: string | null, limit: number): string {
  if (!text) return '';
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > limit ? `${collapsed.slice(0, limit - 1)}…` : collapsed;
}

/** Stable wording for the OS notification. */
export function formatRoundNotice(payload: NotificationPayload): RoundNotice {
  const title = payload.groupTitle.trim()
    ? `${payload.groupTitle.trim()} · round ended`
    : 'Round ended';
  const detail = payload.detail ? ` (${payload.detail})` : '';
  const reason = `${REASON_TEXT[payload.reason]}${detail}`;
  const excerpt = oneLine(payload.lastReply, 140);
  return { title, body: excerpt ? `${reason}\n${excerpt}` : reason };
}

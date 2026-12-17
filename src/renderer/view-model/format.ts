// Pure formatting helpers. Machine values must look machine-made and be formatted
// consistently everywhere, so every pane routes through these functions.
import { t } from './i18n.ts';

export function formatCost(usd: number): string {
  if (!Number.isFinite(usd)) return '—';
  if (usd === 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatRelativeTime(at: number, now: number): string {
  const delta = Math.max(0, now - at);
  const s = Math.floor(delta / 1000);
  if (s < 5) return t('time.justNow');
  if (s < 60) return t('time.secondsAgo', { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('time.minutesAgo', { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return t('time.hoursAgo', { n: h });
  const d = Math.floor(h / 24);
  if (d < 30) return t('time.daysAgo', { n: d });
  return new Date(at).toISOString().slice(0, 10);
}

const STATE_KEYS: Record<string, string> = {
  idle: 'format.agentState.idle',
  running: 'format.agentState.running',
  'awaiting-input': 'format.agentState.awaiting-input',
  blocked: 'format.agentState.blocked',
  paused: 'format.agentState.paused',
  archived: 'format.agentState.archived',
};

/**
 * A future instant, as a short wait: "in 25s", "25 秒后".
 *
 * `formatRelativeTime` measures backwards. A cooling window is the one place the
 * interface has to say how long something will keep *not* happening, and rendering a
 * future time with the past-tense helper produced "-20s ago" for a window that had not
 * started. Zero or negative means it is over, not that it was long ago.
 */
export function formatUntil(at: number, now: number): string {
  const seconds = Math.ceil((at - now) / 1000);
  if (!Number.isFinite(seconds) || seconds <= 0) return t('time.now');
  if (seconds < 60) return t('time.inSeconds', { n: seconds });
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return t('time.inMinutes', { n: minutes });
  return t('time.inHours', { n: Math.ceil(minutes / 60) });
}

export function formatAgentState(state: string): string {
  const key = STATE_KEYS[state];
  return key ? t(key) : state;
}

// Semantic status vocabulary: one mapping used by badges, rows, charts and logs.
const STATE_TONE: Record<string, 'neutral' | 'active' | 'attention' | 'danger' | 'muted'> = {
  idle: 'neutral',
  running: 'active',
  'awaiting-input': 'attention',
  blocked: 'danger',
  paused: 'muted',
  archived: 'muted',
};

export function toneForAgentState(state: string): 'neutral' | 'active' | 'attention' | 'danger' | 'muted' {
  return STATE_TONE[state] ?? 'neutral';
}

const STOP_REASON_KEYS: Record<string, string> = {
  'no-speaker': 'format.stop.no-speaker',
  'turn-limit': 'format.stop.turn-limit',
  'hard-cap': 'format.stop.hard-cap',
  budget: 'format.stop.budget',
  timeout: 'format.stop.timeout',
  cancelled: 'format.stop.cancelled',
  completed: 'format.stop.completed',
  'adapter-blocked': 'format.stop.adapter-blocked',
};

export function formatStopReason(reason: string): string {
  const key = STOP_REASON_KEYS[reason];
  return key ? t(key) : reason;
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function authorLabel(author: { kind: string; agentId?: string }, agentNames: Record<string, string>): string {
  if (author.kind === 'human') return t('groups.you');
  if (author.kind === 'system') return t('groups.system');
  if (author.agentId) return agentNames[author.agentId] ?? author.agentId;
  return t('mobile.agentFallback');
}

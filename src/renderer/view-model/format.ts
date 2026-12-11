// Pure formatting helpers. Machine values must look machine-made and be formatted
// consistently everywhere, so every pane routes through these functions.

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
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(at).toISOString().slice(0, 10);
}

const STATE_LABEL: Record<string, string> = {
  idle: 'Idle',
  running: 'Running',
  'awaiting-input': 'Awaiting input',
  blocked: 'Blocked',
  paused: 'Paused',
  archived: 'Archived',
};

export function formatAgentState(state: string): string {
  return STATE_LABEL[state] ?? state;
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

export function formatStopReason(reason: string): string {
  const map: Record<string, string> = {
    'no-speaker': 'No eligible speaker',
    'turn-limit': 'Turn limit reached',
    budget: 'Budget reached',
    timeout: 'Timed out',
    cancelled: 'Cancelled',
    completed: 'Completed',
    'adapter-blocked': 'Runtime blocked',
  };
  return map[reason] ?? reason;
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function authorLabel(author: { kind: string; agentId?: string }, agentNames: Record<string, string>): string {
  if (author.kind === 'human') return 'You';
  if (author.kind === 'system') return 'System';
  if (author.agentId) return agentNames[author.agentId] ?? author.agentId;
  return 'Agent';
}

// Command palette model. Every harness has one; it is the fastest way to move
// without hunting through tabs. The model is pure so the ranking and keyboard
// behaviour can be tested without a browser.

export interface Command {
  id: string;
  title: string;
  /** extra words that should match, e.g. the pane name or a synonym */
  keywords?: string[];
  hint?: string;
  /** shown on the right of the row */
  shortcut?: string;
  group: 'Go' | 'Agent' | 'Conversation' | 'Model' | 'Remote' | 'App';
  run: () => void;
  /** false hides the command, e.g. actions that need a selected conversation */
  available?: () => boolean;
}

export interface ScoredCommand {
  command: Command;
  score: number;
  /** character indexes to highlight in the title, ascending */
  highlights: number[];
}

/**
 * Subsequence match with a bonus for word starts, so "gc" finds
 * "Go to Conversations" and "newa" finds "New agent".
 */
export function scoreMatch(query: string, command: Command): ScoredCommand | null {
  const q = query.trim().toLowerCase();
  if (q === '') return { command, score: 1, highlights: [] };

  const haystack = [command.title, ...(command.keywords ?? [])].join(' ');
  const lower = haystack.toLowerCase();

  // Fast accept: exact substring in the title earns the highest score.
  const titleLower = command.title.toLowerCase();
  const direct = titleLower.indexOf(q);
  if (direct >= 0) {
    const highlights: number[] = [];
    for (let i = 0; i < q.length; i += 1) highlights.push(direct + i);
    // Prefer a prefix match over a mid-word match.
    const score = direct === 0 ? 1000 : 800 - direct;
    return { command, score, highlights };
  }

  // Subsequence across title then keywords.
  const highlights: number[] = [];
  let cursor = 0;
  let score = 0;
  let lastIndex = -2;
  for (const ch of q) {
    const found = lower.indexOf(ch, cursor);
    if (found < 0) return null;
    if (found < command.title.length) highlights.push(found);
    // Bonus when the match starts a word.
    if (found === 0 || /[\s\-_/]/.test(lower[found - 1] ?? '')) score += 12;
    // Bonus for adjacency, which keeps "newa" ahead of scattered matches.
    if (found === lastIndex + 1) score += 8;
    score += 1;
    lastIndex = found;
    cursor = found + 1;
  }
  // Shorter titles rank higher for the same query.
  score += Math.max(0, 40 - command.title.length);
  return { command, score, highlights };
}

export function searchCommands(query: string, commands: Command[]): ScoredCommand[] {
  const available = commands.filter((c) => c.available?.() !== false);
  const scored: ScoredCommand[] = [];
  for (const command of available) {
    const hit = scoreMatch(query, command);
    if (hit) scored.push(hit);
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.command.title.localeCompare(b.command.title);
  });
  return scored;
}

export function groupCommands(results: ScoredCommand[]): { group: string; results: ScoredCommand[] }[] {
  const order: Command['group'][] = ['Go', 'Conversation', 'Agent', 'Model', 'Remote', 'App'];
  const buckets = new Map<string, ScoredCommand[]>();
  for (const r of results) {
    const list = buckets.get(r.command.group) ?? [];
    list.push(r);
    buckets.set(r.command.group, list);
  }
  return order
    .filter((g) => buckets.has(g))
    .map((g) => ({ group: g, results: buckets.get(g)! }));
}

/**
 * The order the palette is actually rendered in, flattened back to indexes.
 * Rendering groups the scored list, which reorders it; selection and Enter must
 * use this order, never the raw score order, or they run a different command
 * than the row they point at.
 */
export function visibleCommands(results: ScoredCommand[]): ScoredCommand[] {
  return groupCommands(results).flatMap((group) => group.results);
}

export type PaletteKey = 'up' | 'down' | 'enter' | 'escape' | 'tab';

export interface PaletteState {
  query: string;
  activeIndex: number;
}

export const EMPTY_PALETTE: PaletteState = { query: '', activeIndex: 0 };

/** Moves the selection with wraparound so the list never traps the cursor. */
export function moveSelection(state: PaletteState, delta: number, total: number): PaletteState {
  if (total <= 0) return { ...state, activeIndex: 0 };
  const next = (state.activeIndex + delta % total + total) % total;
  return { ...state, activeIndex: next };
}

export function setQuery(state: PaletteState, query: string): PaletteState {
  // Typing resets to the top of the new result set.
  return { query, activeIndex: 0 };
}

export function clampSelection(state: PaletteState, total: number): PaletteState {
  if (total <= 0) return { ...state, activeIndex: 0 };
  if (state.activeIndex < total) return state;
  return { ...state, activeIndex: total - 1 };
}

// --- keyboard -----------------------------------------------------------------

export interface KeyChord {
  key: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
}

/**
 * Platform-aware shortcut matcher. `meta` is Command on macOS and Control
 * elsewhere, which is what users expect from a palette chord.
 */
export function matchesChord(
  event: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean },
  chord: KeyChord,
  platform: 'mac' | 'other',
): boolean {
  const primary = platform === 'mac' ? event.metaKey : event.ctrlKey;
  const wantsPrimary = Boolean(chord.ctrl || chord.meta);
  if (wantsPrimary !== primary) return false;
  if (Boolean(chord.shift) !== event.shiftKey) return false;
  if (Boolean(chord.alt) !== event.altKey) return false;
  return event.key.toLowerCase() === chord.key.toLowerCase();
}

export function detectPlatform(userAgent: string): 'mac' | 'other' {
  return /mac|iphone|ipad|darwin/i.test(userAgent) ? 'mac' : 'other';
}

/** The label to show on a command row for the current platform. */
export function shortcutLabel(chord: KeyChord, platform: 'mac' | 'other'): string {
  const parts: string[] = [];
  if (chord.ctrl || chord.meta) parts.push(platform === 'mac' ? '⌘' : 'Ctrl');
  if (chord.alt) parts.push(platform === 'mac' ? '⌥' : 'Alt');
  if (chord.shift) parts.push(platform === 'mac' ? '⇧' : 'Shift');
  parts.push(chord.key.length === 1 ? chord.key.toUpperCase() : chord.key);
  return parts.join(platform === 'mac' ? '' : '+');
}

// Mobile view-model. Pure functions so the phone layout can be verified without a
// browser, and so the desktop and phone clients derive state the same way.
import type { Agent, Group, Message, Identifier, UsageEntry } from '../../contracts/domain.ts';
import { conversationUsageRows } from '../view-model/usage-view.ts';
import { t } from '../view-model/i18n.ts';

export type MobileTab = 'inbox' | 'agents' | 'usage' | 'settings';

export interface MobileCard {
  id: Identifier;
  title: string;
  subtitle: string;
  meta: string;
  tone: 'active' | 'attention' | 'muted' | 'neutral' | 'danger';
  badge: string | null;
}

export interface MobileScreen {
  tab: MobileTab;
  title: string;
  cards: MobileCard[];
  emptyHint: string | null;
  /** true when the phone is allowed to act, not only to read */
  canWrite: boolean;
}

const TONE_BY_STATE: Record<string, MobileCard['tone']> = {
  idle: 'neutral',
  running: 'active',
  'awaiting-input': 'attention',
  blocked: 'danger',
  paused: 'muted',
  archived: 'muted',
};

export function mobileTabs(canWrite: boolean): { id: MobileTab; label: string }[] {
  const tabs: { id: MobileTab; label: string }[] = [
    { id: 'inbox', label: t('mobile.inbox') },
    { id: 'agents', label: t('mobile.agents') },
    { id: 'usage', label: t('mobile.usage') },
    { id: 'settings', label: t('mobile.settings') },
  ];
  // Writing is a permission, not a layout choice: it never adds or removes a tab,
  // it only enables actions inside them.
  void canWrite;
  return tabs;
}

/** The phone opens on the most recently active conversation. */
export function defaultGroupFor(groups: Group[], messagesByGroup: Record<Identifier, Message[]>): Identifier | null {
  let best: { id: Identifier; at: number } | null = null;
  for (const g of groups) {
    const list = messagesByGroup[g.id] ?? [];
    const at = list.length > 0 ? list[list.length - 1]!.createdAt : g.updatedAt;
    if (!best || at > best.at) best = { id: g.id, at };
  }
  return best?.id ?? null;
}

export function buildInbox(
  groups: Group[],
  messagesByGroup: Record<Identifier, Message[]>,
  agents: Agent[],
  options: { canWrite: boolean; formatRelative: (at: number, now: number) => string; now: number },
): MobileScreen {
  const names = new Map(agents.map((a) => [a.id, a.displayName]));
  const cards: MobileCard[] = groups.map((g) => {
    const list = messagesByGroup[g.id] ?? [];
    const last = list.length > 0 ? list[list.length - 1] : undefined;
    const lastAuthor = last
      ? last.author.kind === 'human'
        ? 'You'
        : last.author.kind === 'agent'
          ? names.get(last.author.agentId) ?? 'Agent'
          : 'System'
      : null;
    return {
      id: g.id,
      title: g.title,
      subtitle: last ? `${lastAuthor}: ${last.body.slice(0, 80)}` : 'No messages yet',
      meta: last ? options.formatRelative(last.createdAt, options.now) : '',
      tone: list.length > 0 ? 'neutral' : 'muted',
      badge: list.length > 0 ? String(list.length) : null,
    };
  });
  // Newest activity first is what a phone inbox must do.
  cards.sort((a, b) => {
    const at = (id: Identifier): number => {
      const list = messagesByGroup[id] ?? [];
      return list.length > 0 ? list[list.length - 1]!.createdAt : 0;
    };
    return at(b.id) - at(a.id);
  });
  return {
    tab: 'inbox',
    title: 'Conversations',
    cards,
    emptyHint: cards.length === 0 ? 'No conversations yet. Create one on the computer.' : null,
    canWrite: options.canWrite,
  };
}

export function buildAgents(agents: Agent[], options: { canWrite: boolean; formatRelative: (at: number, now: number) => string; now: number }): MobileScreen {
  const active = agents.filter((a) => a.state !== 'archived');
  return {
    tab: 'agents',
    title: `Agents (${active.length})`,
    cards: active.map((a) => ({
      id: a.id,
      title: a.displayName,
      subtitle: a.persona || 'No persona set',
      meta: options.formatRelative(a.updatedAt, options.now),
      tone: TONE_BY_STATE[a.state] ?? 'neutral',
      badge: a.state === 'idle' ? null : a.state,
    })),
    emptyHint: active.length === 0 ? 'No agents on the computer yet.' : null,
    canWrite: options.canWrite,
  };
}

export function buildUsage(
  usage: UsageEntry,
  byGroup: Record<string, UsageEntry>,
  groups: Group[],
  options: { canWrite: boolean; formatCost: (n: number) => string; formatTokens: (n: number) => string },
): MobileScreen {
  // The ledger's `byAgent` key is actually a group id; using it as agent names
  // rendered every row as "group-xxxx". Reuse the same projection the desktop uses.
  const rows = conversationUsageRows(byGroup, groups);
  return {
    tab: 'usage',
    title: `Spend ${options.formatCost(usage.cost)}`,
    cards: rows.map((row) => ({
      id: row.id,
      title: row.label,
      subtitle: `${options.formatTokens(row.usage.tokensIn)} in · ${options.formatTokens(row.usage.tokensOut)} out`,
      meta: options.formatCost(row.usage.cost),
      tone: 'neutral',
      badge: null,
    })),
    emptyHint: rows.length === 0 ? 'No spend recorded yet.' : null,
    canWrite: options.canWrite,
  };
}

export interface MobileSettingsInput {
  serverLabel: string;
  deviceLabel: string;
  capabilities: string[];
  canWrite: boolean;
  sessionExpiresInMs: number;
}

export function buildSettings(input: MobileSettingsInput, options: { formatRelative: (at: number, now: number) => string; now: number }): MobileScreen {
  const cards: MobileCard[] = [
    {
      id: 'server',
      title: 'Computer',
      subtitle: input.serverLabel,
      meta: 'pinned',
      tone: 'active',
      badge: null,
    },
    {
      id: 'device',
      title: 'This phone',
      subtitle: input.deviceLabel,
      meta: input.capabilities.length > 0 ? input.capabilities.join(', ') : 'read only',
      tone: input.canWrite ? 'attention' : 'muted',
      badge: input.canWrite ? 'can act' : 'read only',
    },
    {
      id: 'session',
      title: 'Session',
      subtitle: input.sessionExpiresInMs > 0
        ? `expires ${options.formatRelative(options.now + input.sessionExpiresInMs, options.now)}`
        : 'no session',
      meta: '',
      tone: input.sessionExpiresInMs > 0 ? 'neutral' : 'danger',
      badge: null,
    },
  ];
  return { tab: 'settings', title: t('mobile.settings'), cards, emptyHint: null, canWrite: input.canWrite };
}

/** Picks the tab to show, falling back to the inbox for an unknown value. */
export function normaliseTab(value: string | null | undefined): MobileTab {
  const tabs: MobileTab[] = ['inbox', 'agents', 'usage', 'settings'];
  return tabs.includes(value as MobileTab) ? (value as MobileTab) : 'inbox';
}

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
        ? t('groups.you')
        : last.author.kind === 'agent'
          ? names.get(last.author.agentId) ?? t('mobile.agentFallback')
          : t('groups.system')
      : null;
    return {
      id: g.id,
      title: g.title,
      subtitle: last ? `${lastAuthor}: ${last.body.slice(0, 80)}` : t('mobile.noMessagesYet'),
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
    title: t('mobile.conversationsTitle'),
    cards,
    emptyHint: cards.length === 0 ? t('mobile.noConversationsHint') : null,
    canWrite: options.canWrite,
  };
}

export function buildAgents(agents: Agent[], options: { canWrite: boolean; formatRelative: (at: number, now: number) => string; now: number }): MobileScreen {
  const active = agents.filter((a) => a.state !== 'archived');
  return {
    tab: 'agents',
    title: t('mobile.agentsCount', { n: active.length }),
    cards: active.map((a) => ({
      id: a.id,
      title: a.displayName,
      subtitle: a.persona || t('mobile.noPersona'),
      meta: options.formatRelative(a.updatedAt, options.now),
      tone: TONE_BY_STATE[a.state] ?? 'neutral',
      badge: a.state === 'idle' ? null : t(`state.${a.state}`),
    })),
    emptyHint: active.length === 0 ? t('mobile.noAgentsHint') : null,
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
    title: t('mobile.spendTitle', { cost: options.formatCost(usage.cost) }),
    cards: rows.map((row) => ({
      id: row.id,
      title: row.label,
      subtitle: t('usage.tokensPair', { in: options.formatTokens(row.usage.tokensIn), out: options.formatTokens(row.usage.tokensOut) }),
      meta: options.formatCost(row.usage.cost),
      tone: 'neutral',
      badge: null,
    })),
    emptyHint: rows.length === 0 ? t('mobile.noUsage') : null,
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
      title: t('mobile.computer'),
      subtitle: input.serverLabel,
      meta: t('mobile.pinned'),
      tone: 'active',
      badge: null,
    },
    {
      id: 'device',
      title: t('mobile.thisPhone'),
      subtitle: input.deviceLabel,
      meta: input.capabilities.length > 0 ? input.capabilities.join(', ') : t('mobile.readOnly'),
      tone: input.canWrite ? 'attention' : 'muted',
      badge: t(input.canWrite ? 'mobile.canAct' : 'mobile.readOnly'),
    },
    {
      id: 'session',
      title: t('mobile.session'),
      subtitle: input.sessionExpiresInMs > 0
        ? t('mobile.expiresAt', { time: options.formatRelative(options.now + input.sessionExpiresInMs, options.now) })
        : t('mobile.noSession'),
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

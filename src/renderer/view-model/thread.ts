// Pure timeline projection. Turns a raw message list into render-ready rows,
// collapsing reply references and marking the active round. No React here, so it
// is fully unit-testable and shared by desktop and phone clients.
import type { Message, Identifier, Agent, Group } from '../../contracts/domain.ts';
import { t } from './i18n.ts';

export interface TimelineRow {
  id: Identifier;
  kind: 'human' | 'agent' | 'system' | 'tool';
  authorLabel: string;
  body: string;
  at: number;
  isReply: boolean;
  replyToBody: string | null;
  mentions: string[];
  usageLabel: string | null;
  inert: boolean;
}

export interface GroupSummary {
  id: Identifier;
  title: string;
  memberCount: number;
  messageCount: number;
  lastActivityAt: number | null;
  lastPreview: string;
  budgetLabel: string;
}

export function agentNameMap(agents: Agent[]): Record<Identifier, string> {
  const out: Record<Identifier, string> = {};
  for (const a of agents) out[a.id] = a.displayName;
  return out;
}

export function projectTimeline(
  messages: Message[],
  names: Record<Identifier, string>,
  options: { formatCost?: (n: number) => string; formatTokens?: (n: number) => string } = {},
): TimelineRow[] {
  const byId = new Map<Identifier, Message>();
  for (const m of messages) byId.set(m.id, m);

  return messages.map((m) => {
    const replyParent = m.replyTo ? byId.get(m.replyTo) : undefined;
    let kind: TimelineRow['kind'] = 'system';
    if (m.author.kind === 'human') kind = 'human';
    else if (m.author.kind === 'agent') kind = 'agent';
    if (m.kind === 'tool-call' || m.kind === 'tool-result') kind = 'tool';

    let author = t('groups.system');
    if (m.author.kind === 'human') author = t('groups.you');
    else if (m.author.kind === 'agent') author = names[m.author.agentId] ?? m.author.agentId;

    let usageLabel: string | null = null;
    if (m.usage) {
      const parts: string[] = [];
      if (options.formatTokens) {
        parts.push(t('thread.usageTokens', {
          tokens: `${options.formatTokens(m.usage.tokensIn)}→${options.formatTokens(m.usage.tokensOut)}`,
        }));
      }
      if (options.formatCost) parts.push(options.formatCost(m.usage.cost));
      usageLabel = parts.length ? parts.join(' · ') : null;
    }

    return {
      id: m.id,
      kind,
      authorLabel: author,
      body: m.body,
      at: m.createdAt,
      isReply: m.replyTo !== null,
      replyToBody: replyParent ? replyParent.body.slice(0, 80) : null,
      mentions: [...m.mentions],
      usageLabel,
      inert: m.inert,
    };
  });
}

export function summarizeGroup(
  group: Group,
  messages: Message[],
  formatCost: (n: number) => string,
): GroupSummary {
  const last = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const parts: string[] = [];
  if (group.budget.maxTokens !== null) parts.push(t('thread.tokenCap', { n: group.budget.maxTokens }));
  if (group.budget.maxCost !== null) parts.push(t('thread.costCap', { cost: formatCost(group.budget.maxCost) }));
  if (group.budget.maxTurns !== null) parts.push(t('thread.turnCap', { n: group.budget.maxTurns }));
  return {
    id: group.id,
    title: group.title,
    memberCount: group.members.length,
    messageCount: messages.length,
    lastActivityAt: last ? last.createdAt : null,
    lastPreview: last ? last.body.slice(0, 100) : t('groups.noMessages'),
    budgetLabel: parts.length > 0 ? parts.join(' · ') : t('thread.noBudgetCap'),
  };
}

// Groups the timeline into rounds: a human message starts a round; agent replies
// that follow belong to it. Used to draw the round strip in the UI.
export function groupIntoRounds(rows: TimelineRow[]): { startIndex: number; size: number }[] {
  const rounds: { startIndex: number; size: number }[] = [];
  let current: { startIndex: number; size: number } | null = null;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind === 'human') {
      if (current) rounds.push(current);
      current = { startIndex: i, size: 1 };
    } else if (current) {
      current.size += 1;
    }
  }
  if (current) rounds.push(current);
  return rounds;
}

export function filterTimeline(rows: TimelineRow[], query: string): TimelineRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((r) => r.body.toLowerCase().includes(q) || r.authorLabel.toLowerCase().includes(q));
}

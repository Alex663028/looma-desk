// Conversation usage projection. The ledger's legacy `byAgent` key is actually a
// group id, so it is never used as conversation data here.
import type { Group, Identifier, UsageEntry } from '../../contracts/domain.ts';

export interface ConversationUsageRow {
  id: Identifier;
  label: string;
  usage: UsageEntry;
}

/**
 * Lists real group-keyed usage, including groups whose ids are no longer present.
 * A missing id falls back to the id rather than disappearing or borrowing an agent's
 * name. Rows are ordered by cost, highest first.
 */
export function conversationUsageRows(
  byGroup: Record<Identifier, UsageEntry>,
  groups: Group[],
): ConversationUsageRow[] {
  const titles = new Map(groups.map((group) => [group.id, group.title]));
  return Object.entries(byGroup)
    .map(([id, usage]) => ({ id, label: titles.get(id) ?? id, usage }))
    .sort((a, b) => b.usage.cost - a.usage.cost);
}

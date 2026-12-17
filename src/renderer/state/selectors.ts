// Pure selectors over `AppState`.
//
// Panels should ask these functions for derived views instead of rewriting filters
// and lookups inline. Every selector is referentially transparent and accepts the
// narrowest slice of state it needs, so it is cheap to test and reusable across
// panels and store tests.
import type {
  Agent, AuditRecord, Identifier, McpServerRecord, MemoryRecord, MemoryScope, Message, TaskDispatch,
  WorkTask,
} from '../../contracts/domain.ts';
import type { AppState, ModelView, RoundOutcome } from './app-state.ts';

export interface LiveReply {
  agentId: Identifier;
  text: string;
}

export interface MemoryFilter {
  scope?: 'all' | MemoryScope;
  stateFilter?: 'all' | 'active' | 'expired';
  query?: string;
  now: number;
}

/** Agents that can still be addressed: archived agents stay in history, not in pickers. */
export function filterActiveAgents(agents: readonly Agent[]): Agent[] {
  return agents.filter((agent) => agent.state !== 'archived');
}

export function selectActiveAgents(state: Pick<AppState, 'agents'>): Agent[] {
  return filterActiveAgents(state.agents);
}

export function selectActiveAgentCount(state: Pick<AppState, 'agents'>): number {
  return filterActiveAgents(state.agents).length;
}

export function selectSelectedGroup(state: Pick<AppState, 'groups' | 'selectedGroupId'>) {
  if (state.selectedGroupId === null) return null;
  return state.groups.find((group) => group.id === state.selectedGroupId) ?? null;
}

export function selectSelectedMessages(state: Pick<AppState, 'messagesByGroup' | 'selectedGroupId'>): Message[] {
  if (state.selectedGroupId === null) return [];
  return state.messagesByGroup[state.selectedGroupId] ?? [];
}

export function selectSelectedLive(state: Pick<AppState, 'liveByGroup' | 'selectedGroupId'>): LiveReply | null {
  if (state.selectedGroupId === null) return null;
  return state.liveByGroup[state.selectedGroupId] ?? null;
}

export function selectLastRound(state: Pick<AppState, 'lastRoundByGroup'>, groupId: Identifier | null): RoundOutcome | null {
  return groupId === null ? null : state.lastRoundByGroup[groupId] ?? null;
}

export function selectSelectedLastRound(
  state: Pick<AppState, 'lastRoundByGroup' | 'selectedGroupId'>,
): RoundOutcome | null {
  return selectLastRound(state, state.selectedGroupId);
}

/** Models registered for one provider. */
export function selectModelsForProvider(models: readonly ModelView[], providerId: string): ModelView[] {
  return models.filter((model) => model.providerId === providerId);
}

export function selectProviderModels(state: Pick<AppState, 'models'>, providerId: string): ModelView[] {
  return selectModelsForProvider(state.models, providerId);
}

export function selectTasksForGroup(tasks: readonly WorkTask[], groupId: Identifier): WorkTask[] {
  return tasks.filter((task) => task.groupId === groupId);
}

export function selectGroupTasks(state: Pick<AppState, 'tasks'>, groupId: Identifier): WorkTask[] {
  return selectTasksForGroup(state.tasks, groupId);
}

export function selectTaskDispatches(state: Pick<AppState, 'taskDispatches'>, taskId: Identifier): TaskDispatch[] {
  return state.taskDispatches[taskId] ?? [];
}

/** Whether a memory record is past its expiry at the given host-aligned time. */
export function isMemoryExpired(record: Pick<MemoryRecord, 'expiresAt'>, now: number): boolean {
  return record.expiresAt !== null && record.expiresAt <= now;
}

export function selectVisibleMemories(memories: readonly MemoryRecord[], filter: MemoryFilter): MemoryRecord[] {
  const scope = filter.scope ?? 'all';
  const stateFilter = filter.stateFilter ?? 'all';
  const needle = (filter.query ?? '').trim().toLowerCase();
  return memories.filter((record) => {
    if (scope !== 'all' && record.scope !== scope) return false;
    const expired = isMemoryExpired(record, filter.now);
    if (stateFilter === 'active' && expired) return false;
    if (stateFilter === 'expired' && !expired) return false;
    if (!needle) return true;
    return record.text.toLowerCase().includes(needle)
      || record.keywords.some((keyword) => keyword.toLowerCase().includes(needle));
  });
}

export function selectMemoryScopeCounts(memories: readonly MemoryRecord[]): Record<MemoryScope, number> {
  const counts: Record<MemoryScope, number> = { session: 0, 'long-term': 0, persona: 0, shared: 0 };
  for (const record of memories) counts[record.scope] += 1;
  return counts;
}

export function selectEnabledMcpServers(state: Pick<AppState, 'mcpServers'>): McpServerRecord[] {
  return state.mcpServers.filter((server) => server.enabled);
}

/** Newest audit rows first, capped for the compact Remote panel view. */
export function selectRecentAudit(state: Pick<AppState, 'audit'>, limit = 50): AuditRecord[] {
  if (!Number.isInteger(limit) || limit <= 0) return [];
  return state.audit.slice(0, limit);
}

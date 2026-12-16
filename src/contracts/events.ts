import type { Identifier, Timestamp, AgentState, StopReason } from './domain.ts';

export type DomainEvent =
  | { type: 'agent.created'; at: Timestamp; agentId: Identifier }
  | { type: 'agent.state-changed'; at: Timestamp; agentId: Identifier; from: AgentState; to: AgentState }
  | { type: 'group.created'; at: Timestamp; groupId: Identifier }
  | { type: 'group.message'; at: Timestamp; groupId: Identifier; messageId: Identifier }
  | { type: 'group.turn-started'; at: Timestamp; groupId: Identifier; agentId: Identifier }
  | { type: 'group.budget-exceeded'; at: Timestamp; groupId: Identifier }
  | { type: 'group.round-ended'; at: Timestamp; groupId: Identifier; reason: StopReason }
  | { type: 'skill.installed'; at: Timestamp; skillId: Identifier }
  | { type: 'memory.written'; at: Timestamp; recordId: Identifier }
  | { type: 'memory.edited'; at: Timestamp; recordId: Identifier }
  | { type: 'memory.forgotten'; at: Timestamp; recordId: Identifier }
  | { type: 'memory.cleared'; at: Timestamp; removed: number }
  | { type: 'memory.expired'; at: Timestamp; removed: number }
  | { type: 'memory.injected'; at: Timestamp; targetId: Identifier; recordIds: Identifier[] }
  | { type: 'remote.paired'; at: Timestamp; deviceId: Identifier }
  | { type: 'remote.denied'; at: Timestamp; deviceId: Identifier; capability: string }
  | { type: 'remote.revoked'; at: Timestamp; deviceId: Identifier };

export interface EventSink {
  emit(event: DomainEvent): void;
}

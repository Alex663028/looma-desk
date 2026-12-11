import type { Identifier, GroupMember, TurnPolicy } from '../../contracts/domain.ts';

export interface SpeakerSelectionInput {
  policy: TurnPolicy;
  members: GroupMember[];
  turnIndex: number;
  mentions: Identifier[];
  lastSpeakerId: Identifier | null;
  relayDepth: number;
}

// Pure function. Returns the next speaker id, or null when the round should end.
export function selectNextSpeaker(input: SpeakerSelectionInput): Identifier | null {
  const { policy, members, turnIndex, mentions, lastSpeakerId, relayDepth } = input;
  const ids = members.map((m) => m.agentId);
  if (ids.length === 0) return null;

  switch (policy.kind) {
    case 'round-robin':
      if (turnIndex >= policy.maxTurnsPerRound) return null;
      return ids[turnIndex % ids.length] ?? null;

    case 'mention': {
      const target = mentions[turnIndex];
      if (target === undefined || !ids.includes(target)) return null;
      return target;
    }

    case 'host': {
      if (turnIndex >= policy.maxTurnsPerRound) return null;
      if (policy.hostAgentId && ids.includes(policy.hostAgentId)) return policy.hostAgentId;
      const host = members.find((m) => m.role === 'host');
      return host?.agentId ?? ids[0] ?? null;
    }

    case 'relay': {
      if (relayDepth >= policy.maxRelayDepth) return null;
      if (turnIndex >= policy.maxTurnsPerRound) return null;
      if (lastSpeakerId === null) return ids[0] ?? null;
      const idx = ids.indexOf(lastSpeakerId);
      if (idx < 0) return ids[0] ?? null;
      return ids[(idx + 1) % ids.length] ?? null;
    }

    default:
      return null;
  }
}

export function assertPolicy(policy: TurnPolicy): void {
  if (policy.maxTurnsPerRound < 1) throw new Error('Turn policy requires at least one turn');
  if (policy.maxRelayDepth < 0) throw new Error('Relay depth cannot be negative');
  if (policy.kind === 'host' && policy.hostAgentId === null) {
    throw new Error('Host policy requires a host agent');
  }
}

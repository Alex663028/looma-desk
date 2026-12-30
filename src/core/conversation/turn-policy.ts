import type { Identifier, GroupMember, TurnPolicy } from '../../contracts/domain.ts';
import { GroupEngineError } from './group-contract.ts';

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
      // Each member speaks at most once per round: a stale maxTurnsPerRound
      // (e.g. 10) must not make a single agent answer ten times.
      if (turnIndex >= Math.min(policy.maxTurnsPerRound, ids.length)) return null;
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
  // A non-number (or NaN) passed every `<` comparison and left the round with no
  // usable turn ceiling; require a real integer instead. GroupEngineError marks
  // these as caller mistakes, so a bad policy over the API answers 400, not 500.
  if (!Number.isSafeInteger(policy.maxTurnsPerRound) || policy.maxTurnsPerRound < 1) {
    throw new GroupEngineError('Turn policy requires at least one turn');
  }
  if (!Number.isSafeInteger(policy.maxRelayDepth) || policy.maxRelayDepth < 0) {
    throw new GroupEngineError('Relay depth cannot be negative');
  }
  if (policy.kind !== 'round-robin' && policy.kind !== 'mention' && policy.kind !== 'host' && policy.kind !== 'relay') {
    throw new GroupEngineError(`Unknown turn policy: ${String(policy.kind)}`);
  }
  if (policy.kind === 'host' && (typeof policy.hostAgentId !== 'string' || !policy.hostAgentId)) {
    throw new GroupEngineError('Host policy requires a host agent');
  }
}

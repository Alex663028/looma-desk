// Pure validation and construction helpers for group settings: creation,
// conversation-level patches, budget merging and @mention parsing.
import type {
  ContextWindow,
  Group,
  GroupBudget,
  GroupMember,
  Identifier,
  TurnPolicy,
} from '../../contracts/domain.ts';
import { newId } from '../util.ts';
import { assertPolicy } from './turn-policy.ts';
import {
  DEFAULT_BUDGET,
  DEFAULT_POLICY,
  GroupEngineError,
  validateBudget,
  type CreateGroupInput,
} from './group-contract.ts';

/** Validates creation input and builds the group with default policy and budget. */
export function buildNewGroup(input: CreateGroupInput, ts: number): Group {
  if (!input || typeof input !== 'object') throw new GroupEngineError('Group input is required');
  if (typeof input.title !== 'string') throw new GroupEngineError('Group title is required');
  const title = input.title.trim();
  if (!title) throw new GroupEngineError('Group title is required');
  if (!Array.isArray(input.agentIds) || input.agentIds.some((id) => typeof id !== 'string' || !id)) {
    throw new GroupEngineError('agentIds must be a list of agent ids');
  }
  const unique = [...new Set(input.agentIds)];
  if (unique.length < 1 || unique.length > 6) {
    throw new GroupEngineError('A conversation requires between 1 and 6 distinct agents');
  }
  if (input.contextWindow !== undefined && !['all', 'recent', 'mentions-only'].includes(input.contextWindow)) {
    throw new GroupEngineError('contextWindow must be all, recent or mentions-only');
  }
  if (input.recentLimit !== undefined && (!Number.isSafeInteger(input.recentLimit) || input.recentLimit < 1)) {
    throw new GroupEngineError('recentLimit must be a positive integer');
  }
  for (const [field, value] of [['turnPolicy', input.turnPolicy], ['budget', input.budget]] as const) {
    if (value !== undefined && (typeof value !== 'object' || value === null || Array.isArray(value))) {
      throw new GroupEngineError(`${field} must be an object`);
    }
  }
  const policyInput = input.turnPolicy ?? {};
  // By default one round lets each member speak exactly once.
  const policy: TurnPolicy = {
    ...DEFAULT_POLICY,
    maxTurnsPerRound: policyInput.maxTurnsPerRound ?? unique.length,
    ...policyInput,
  };
  // A host policy that does not name its host defaults to the first member. This
  // has to happen before assertPolicy, which refuses a host policy with no host:
  // running it afterwards made the default unreachable and rejected every
  // `{ kind: 'host' }` request.
  if (policy.kind === 'host' && policy.hostAgentId === null) {
    policy.hostAgentId = unique[0] ?? null;
  }
  assertPolicy(policy);
  const members: GroupMember[] = unique.map((agentId, i) => ({
    agentId,
    joinedAt: ts,
    role: i === 0 && policy.kind === 'host' ? 'host' : 'member',
  }));
  const budget = { ...DEFAULT_BUDGET, ...input.budget };
  validateBudget(budget);
  return {
    id: newId('group'),
    title,
    members,
    turnPolicy: policy,
    budget,
    contextWindow: input.contextWindow ?? 'all',
    recentLimit: input.recentLimit ?? 20,
    createdAt: ts,
    updatedAt: ts,
  };
}

/** Applies a conversation-level settings patch, validating before returning the next group. */
export function applyGroupPatch(
  group: Group,
  patch: {
    title?: string;
    turnPolicy?: Partial<TurnPolicy>;
    contextWindow?: ContextWindow;
    recentLimit?: number;
  },
  ts: number,
): Group {
  const title = patch.title === undefined ? group.title : patch.title.trim();
  if (!title) throw new GroupEngineError('Group title is required');
  if (patch.contextWindow !== undefined && !['all', 'recent', 'mentions-only'].includes(patch.contextWindow)) {
    throw new GroupEngineError('contextWindow must be all, recent or mentions-only');
  }
  if (patch.recentLimit !== undefined
    && (!Number.isSafeInteger(patch.recentLimit) || patch.recentLimit < 1)) {
    throw new GroupEngineError('recentLimit must be a positive integer');
  }
  const nextPolicy: TurnPolicy = {
    ...group.turnPolicy,
    ...(patch.turnPolicy ?? {}),
  };
  if (nextPolicy.kind === 'host' && !nextPolicy.hostAgentId) {
    nextPolicy.hostAgentId = group.members[0]?.agentId ?? null;
  }
  assertPolicy(nextPolicy);
  return {
    ...group,
    title,
    turnPolicy: nextPolicy,
    contextWindow: patch.contextWindow ?? group.contextWindow,
    recentLimit: patch.recentLimit ?? group.recentLimit,
    members: group.members.map((member) => ({
      ...member,
      role: nextPolicy.kind === 'host' && member.agentId === nextPolicy.hostAgentId ? 'host' : 'member',
    })),
    updatedAt: ts,
  };
}

/** Merges and validates a budget patch. */
export function mergedGroupBudget(group: Group, budget: Partial<GroupBudget>): GroupBudget {
  const merged = { ...group.budget, ...budget };
  validateBudget(merged);
  return merged;
}

/** Finds member names mentioned as `@Name` (or `@agentId`) in a message body. */
export function mentionsIn(
  body: string,
  group: Group,
  nameFor?: (agentId: Identifier) => string,
): Identifier[] {
  const hits: Identifier[] = [];
  if (!body.includes('@')) return hits;
  for (const member of group.members) {
    const labels = [nameFor?.(member.agentId) ?? member.agentId, member.agentId]
      .filter((label, index, all) => label.length > 1 && all.indexOf(label) === index);
    const matched = labels.some((label) => {
      const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`@${escaped}(?=$|[^\\p{L}\\p{N}_-])`, 'iu').test(body);
    });
    if (matched) hits.push(member.agentId);
  }
  return hits;
}

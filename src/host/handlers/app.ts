// App metadata and the agent roster.
import type { AppInfo } from '../../contracts/ipc.ts';
import { IPC_CHANNELS, IPC_CONTRACT_VERSION } from '../../contracts/ipc.ts';
import type { Agent, AgentState, ToolSet } from '../../contracts/domain.ts';
import { ChannelPayloadError } from '../channel-policy.ts';
import {
  fieldsOf, optionalBoolean, optionalNullableNumber, optionalNullableString, optionalObject,
  optionalString, requireString, requireText, stringArray,
} from './fields.ts';
import type { HandlerTable } from './registry.ts';

const DEFAULT_MODEL = { provider: 'local', model: 'bundled-runtime', parameters: {} };
const AGENT_STATES: ReadonlySet<string> = new Set(['idle', 'running', 'awaiting-input', 'blocked', 'paused', 'archived']);

function agentPatch(payload: Record<string, unknown>): {
  displayName?: string;
  persona?: string;
  avatarRef?: string | null;
  tools?: ToolSet;
  memoryScope?: string;
  budgetLimit?: number | null;
} {
  const patch: {
    displayName?: string; persona?: string; avatarRef?: string | null;
    tools?: ToolSet; memoryScope?: string; budgetLimit?: number | null;
  } = {};
  if ('displayName' in payload) patch.displayName = requireText(payload, 'displayName');
  if ('persona' in payload) patch.persona = requireString(payload, 'persona');
  if ('avatarRef' in payload) patch.avatarRef = optionalNullableString(payload, 'avatarRef') ?? null;
  if ('memoryScope' in payload) patch.memoryScope = requireText(payload, 'memoryScope');
  if ('budgetLimit' in payload) patch.budgetLimit = optionalNullableNumber(payload, 'budgetLimit') ?? null;
  if ('tools' in payload) {
    const value = optionalObject(payload, 'tools');
    if (!value) throw new ChannelPayloadError('"tools" must be an object with allowed and denied lists');
    patch.tools = {
      allowed: stringArray(value, 'allowed'),
      denied: stringArray(value, 'denied'),
    };
  }
  return patch;
}

function rosterDocument(raw: string): Agent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ChannelPayloadError('the roster document is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ChannelPayloadError('the roster document must be a JSON object');
  }
  const doc = parsed as { kind?: unknown; version?: unknown; agents?: unknown };
  if (doc.kind !== 'looma-desk-roster' || doc.version !== 1 || !Array.isArray(doc.agents)) {
    throw new ChannelPayloadError('unsupported roster document');
  }
  const agents: Agent[] = [];
  for (const item of doc.agents) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ChannelPayloadError('each imported agent must be an object');
    }
    const a = item as Partial<Agent>;
    if (typeof a.id !== 'string' || !a.id.trim() || typeof a.displayName !== 'string' || !a.displayName.trim()) {
      throw new ChannelPayloadError('each imported agent needs an id and displayName');
    }
    if (typeof a.state !== 'string' || !AGENT_STATES.has(a.state)) {
      throw new ChannelPayloadError(`agent ${a.id} has an invalid state`);
    }
    const model = a.model && typeof a.model === 'object' && !Array.isArray(a.model)
      ? a.model
      : DEFAULT_MODEL;
    const tools = a.tools && typeof a.tools === 'object'
      ? {
        allowed: Array.isArray(a.tools.allowed) ? a.tools.allowed.filter((x): x is string => typeof x === 'string') : [],
        denied: Array.isArray(a.tools.denied) ? a.tools.denied.filter((x): x is string => typeof x === 'string') : [],
      }
      : { allowed: [], denied: [] };
    const now = typeof a.createdAt === 'number' ? a.createdAt : Date.now();
    agents.push({
      id: a.id.trim(),
      displayName: a.displayName.trim(),
      avatarRef: typeof a.avatarRef === 'string' ? a.avatarRef : null,
      persona: typeof a.persona === 'string' ? a.persona : '',
      model: {
        provider: typeof model.provider === 'string' ? model.provider : DEFAULT_MODEL.provider,
        model: typeof model.model === 'string' ? model.model : DEFAULT_MODEL.model,
        parameters: model.parameters && typeof model.parameters === 'object' && !Array.isArray(model.parameters)
          ? model.parameters as Record<string, unknown>
          : {},
      },
      tools,
      skills: Array.isArray(a.skills) ? a.skills.filter((x): x is string => typeof x === 'string') : [],
      memoryScope: typeof a.memoryScope === 'string' && a.memoryScope.trim() ? a.memoryScope : 'default',
      budgetLimit: typeof a.budgetLimit === 'number' && Number.isFinite(a.budgetLimit) && a.budgetLimit >= 0
        ? a.budgetLimit
        : null,
      state: a.state as AgentState,
      createdAt: now,
      updatedAt: typeof a.updatedAt === 'number' ? a.updatedAt : now,
    });
  }
  return agents;
}

export const appHandlers: HandlerTable = {
  [IPC_CHANNELS.appInfo]: (host) => {
    const h = host;
    return {
      name: h.appName,
      version: h.appVersion,
      localOnly: true,
      remoteEnabled: h.remote.enabled,
      contractVersion: IPC_CONTRACT_VERSION,
    } satisfies AppInfo;
  },

  [IPC_CHANNELS.agentList]: (host) => host.roster.list(),

  [IPC_CHANNELS.agentActivity]: (host) => ({ active: host.activeAgentIds() }),

  [IPC_CHANNELS.agentCreate]: (host, payload) => {
    const p = fieldsOf(payload);
    return host.roster.create({
      displayName: requireText(p, 'displayName'),
      persona: optionalString(p, 'persona') ?? '',
      model: DEFAULT_MODEL,
    });
  },

  [IPC_CHANNELS.agentUpdate]: (host, payload) => {
    const p = fieldsOf(payload);
    return host.roster.update(requireText(p, 'agentId'), agentPatch(p));
  },

  [IPC_CHANNELS.agentDuplicate]: (host, payload) => {
    const p = fieldsOf(payload);
    return host.roster.duplicate(requireText(p, 'agentId'));
  },

  [IPC_CHANNELS.agentArchive]: (host, payload) => {
    const p = fieldsOf(payload);
    return host.roster.archive(requireText(p, 'agentId'));
  },

  [IPC_CHANNELS.agentRemove]: (host, payload) => {
    const h = host;
    const p = fieldsOf(payload);
    const agentId = requireText(p, 'agentId');
    h.roster.require(agentId);
    if ([...h.engine.groups.values()].some((group) => group.members.some((m) => m.agentId === agentId))) {
      throw new ChannelPayloadError('This agent is still a member of a conversation; archive it instead');
    }
    if (h.tasks.list().some((task) => task.ownerAgentId === agentId && task.status !== 'completed')) {
      throw new ChannelPayloadError('This agent still owns unfinished tasks; reassign them or archive the agent');
    }
    if (h.worktrees.list(agentId).length > 0) {
      throw new ChannelPayloadError('This agent still has worktrees; remove them before deleting the agent');
    }
    h.bindings.delete(agentId);
    h.plugins.bind(agentId, null);
    h.skills.removeOwner('agent', agentId);
    return { removed: h.roster.remove(agentId) };
  },

  [IPC_CHANNELS.agentExport]: (host) => ({
    kind: 'looma-desk-roster' as const,
    version: 1 as const,
    exportedAt: host.clock(),
    agents: host.roster.list(true),
  }),

  [IPC_CHANNELS.agentImport]: (host, payload) => {
    const h = host;
    const p = fieldsOf(payload);
    const agents = rosterDocument(requireString(p, 'document'));
    const replace = optionalBoolean(p, 'replace') === true;
    if (replace && (h.engine.groups.size > 0 || h.tasks.list().length > 0 || h.worktrees.list().length > 0)) {
      throw new ChannelPayloadError('Cannot replace the roster while conversations, tasks or worktrees exist');
    }
    // Validate the whole batch before touching the roster. Mutating row by row used
    // to leave earlier agents applied when a later row hit a duplicate name, and a
    // reused id silently overwrote an existing agent's persona, tools and budget
    // even with replace:false.
    const existingById = new Map(h.roster.list(true).map((agent) => [agent.id, agent]));
    const nextAgents: Map<string, Agent> = new Map(h.roster.agents);
    if (replace) nextAgents.clear();
    const seenIds = new Set<string>();
    for (const agent of agents) {
      if (seenIds.has(agent.id)) {
        throw new ChannelPayloadError(`Duplicate agent id in import document: ${agent.id}`);
      }
      seenIds.add(agent.id);
      if (!replace && existingById.has(agent.id)) {
        throw new ChannelPayloadError(`Agent id already exists: ${agent.id}; pass replace to overwrite the roster`);
      }
      const conflict = [...nextAgents.values()].find((existing) =>
        existing.id !== agent.id
        && existing.state !== 'archived'
        && agent.state !== 'archived'
        && existing.displayName.toLowerCase() === agent.displayName.toLowerCase());
      if (conflict) throw new ChannelPayloadError(`Duplicate agent display name: ${agent.displayName}`);
      nextAgents.set(agent.id, agent);
    }
    h.roster.import([...nextAgents.values()], true);
    return { imported: agents.length };
  },

  [IPC_CHANNELS.agentTransition]: (host, payload) => {
    const p = fieldsOf(payload);
    const agentId = requireText(p, 'agentId');
    const to = requireString(p, 'to');
    return host.roster.transition(agentId, to as Agent['state']);
  },
};

import type {
  Agent,
  AgentState,
  NewAgentInput,
  Identifier,
} from '../../contracts/domain.ts';
import type { EventSink } from '../../contracts/events.ts';
import { newId, now } from '../util.ts';
import { CollectingEventSink } from '../events.ts';

export const LEGAL_TRANSITIONS: Record<AgentState, AgentState[]> = {
  idle: ['running', 'paused', 'archived'],
  running: ['awaiting-input', 'blocked', 'idle', 'paused', 'archived'],
  'awaiting-input': ['running', 'idle', 'paused', 'archived'],
  blocked: ['idle', 'paused', 'archived'],
  paused: ['idle', 'archived'],
  archived: [],
};

export class RosterError extends Error {}

export class AgentRoster {
  agents = new Map<Identifier, Agent>();
  sink: EventSink;

  constructor(sink: EventSink = new CollectingEventSink()) {
    this.sink = sink;
  }

  create(input: NewAgentInput): Agent {
    if (!input || typeof input !== 'object') throw new RosterError('Agent input is required');
    const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
    if (!displayName) throw new RosterError('Agent display name is required');
    for (const a of this.agents.values()) {
      if (!a.displayName || a.state === 'archived') continue;
      if (a.displayName.toLowerCase() === displayName.toLowerCase()) {
        throw new RosterError(`Duplicate agent display name: ${displayName}`);
      }
    }
    const ts = now();
    const agent: Agent = {
      id: newId('agent'),
      displayName,
      avatarRef: input.avatarRef ?? null,
      persona: typeof input.persona === 'string' ? input.persona : '',
      model: input.model,
      tools: input.tools ?? { allowed: [], denied: [] },
      skills: input.skills ?? [],
      memoryScope: input.memoryScope ?? 'default',
      budgetLimit: input.budgetLimit ?? null,
      state: 'idle',
      createdAt: ts,
      updatedAt: ts,
    };
    this.agents.set(agent.id, agent);
    this.sink.emit({ type: 'agent.created', at: ts, agentId: agent.id });
    return agent;
  }

  get(id: Identifier): Agent | undefined {
    return this.agents.get(id);
  }

  require(id: Identifier): Agent {
    const a = this.agents.get(id);
    if (!a) throw new RosterError(`Unknown agent: ${id}`);
    return a;
  }

  list(includeArchived = false): Agent[] {
    return [...this.agents.values()].filter((a) => includeArchived || a.state !== 'archived');
  }

  update(
    id: Identifier,
    patch: Partial<Pick<Agent, 'displayName' | 'persona' | 'model' | 'tools' | 'skills' | 'memoryScope' | 'budgetLimit' | 'avatarRef'>>,
  ): Agent {
    const agent = this.require(id);
    const cleanPatch = { ...patch };
    if (cleanPatch.displayName !== undefined) {
      const trimmed = cleanPatch.displayName.trim();
      if (!trimmed) throw new RosterError('Agent display name is required');
      cleanPatch.displayName = trimmed;
    }
    const next: Agent = { ...agent, ...cleanPatch, updatedAt: now() };
    if (cleanPatch.displayName !== undefined) {
      for (const a of this.agents.values()) {
        if (a.id !== id && a.state !== 'archived' && a.displayName.toLowerCase() === next.displayName.toLowerCase()) {
          throw new RosterError(`Duplicate agent display name: ${next.displayName}`);
        }
      }
    }
    this.agents.set(id, next);
    return next;
  }

  /** Creates a new idle agent with the same configuration and a unique name. */
  duplicate(id: Identifier): Agent {
    const source = this.require(id);
    const taken = new Set([...this.agents.values()]
      .filter((agent) => agent.state !== 'archived')
      .map((agent) => agent.displayName.toLowerCase()));
    const base = `${source.displayName} copy`;
    let displayName = base;
    for (let n = 2; taken.has(displayName.toLowerCase()); n += 1) displayName = `${base} ${n}`;
    return this.create({
      displayName,
      persona: source.persona,
      model: { ...source.model, parameters: { ...source.model.parameters } },
      ...(source.avatarRef !== null ? { avatarRef: source.avatarRef } : {}),
      tools: { allowed: [...source.tools.allowed], denied: [...source.tools.denied] },
      skills: [...source.skills],
      memoryScope: source.memoryScope,
      budgetLimit: source.budgetLimit,
    });
  }

  transition(id: Identifier, to: AgentState): Agent {
    const agent = this.require(id);
    if (!LEGAL_TRANSITIONS[agent.state].includes(to)) {
      throw new RosterError(`Illegal state transition ${agent.state} -> ${to}`);
    }
    const next: Agent = { ...agent, state: to, updatedAt: now() };
    this.agents.set(id, next);
    this.sink.emit({ type: 'agent.state-changed', at: next.updatedAt, agentId: id, from: agent.state, to });
    return next;
  }

  archive(id: Identifier): Agent {
    const agent = this.require(id);
    if (agent.state === 'archived') return agent;
    return this.transition(id, 'archived');
  }

  remove(id: Identifier): boolean {
    return this.agents.delete(id);
  }

  activeCount(): number {
    return [...this.agents.values()].filter((a) => a.state === 'running').length;
  }

  export(): Agent[] {
    return [...this.agents.values()];
  }

  import(agents: Agent[], replace = false): number {
    if (replace) this.agents.clear();
    for (const a of agents) this.agents.set(a.id, a);
    return agents.length;
  }
}

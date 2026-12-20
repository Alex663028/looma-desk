// Presentation observers for a running round: activity brackets, streamed answer
// text, status lines and the round-ended notification.
//
// Kept out of the engine so the engine's bookkeeping (timeline, ledger, budget)
// is not interleaved with callbacks that belong to the interface. Every observer
// is best-effort: a paid-for turn must not become an error because a status or
// notification callback threw.
import type { AgentStatusLine, AgentWorkState, Identifier } from '../../contracts/domain.ts';
import type { RoundEndedSummary } from './group-contract.ts';

export interface RoundReporterConfig {
  clock: () => number;
  onAgentActivity: (agentId: Identifier, active: boolean) => void;
  onAgentDelta: (agentId: Identifier, text: string) => void;
  onAgentStatus: (line: AgentStatusLine) => void;
  onRoundEnded: (summary: RoundEndedSummary) => void;
}

export class RoundReporter {
  private readonly config: RoundReporterConfig;
  /** answer text being produced right now, one entry per running group */
  private readonly live = new Map<Identifier, { agentId: Identifier; text: string }>();

  constructor(config: RoundReporterConfig) {
    this.config = config;
  }

  /**
   * Brackets one adapter call. The roster's `state` is configured by the person;
   * this is the truthful "working right now" signal.
   */
  activity(agentId: Identifier, active: boolean): void {
    try {
      this.config.onAgentActivity(agentId, active);
    } catch {
      // ignored by design
    }
  }

  /**
   * Appends a streamed fragment and publishes the whole answer so far.
   *
   * `text` is the whole answer so far, not the latest fragment, so a polling view
   * never has to reassemble a stream it may have missed between ticks.
   */
  delta(groupId: Identifier, agentId: Identifier, delta: string): void {
    if (!delta) return;
    const current = this.live.get(groupId);
    const text = (current && current.agentId === agentId ? current.text : '') + delta;
    this.live.set(groupId, { agentId, text });
    try {
      this.config.onAgentDelta(agentId, text);
    } catch {
      // ignored by design
    }
  }

  /**
   * The answer being streamed for a group, or null when nothing is in flight.
   *
   * Read by the host's local API so the interface can render a live bubble without
   * holding an event stream open across the renderer/host boundary.
   */
  liveFor(groupId: Identifier): { agentId: Identifier; text: string } | null {
    const current = this.live.get(groupId);
    return current ? { ...current } : null;
  }

  /** Drops the preview for a group; a retried or new turn starts empty. */
  clearLive(groupId: Identifier): void {
    this.live.delete(groupId);
  }

  /** Drops the preview only when it belongs to this agent. */
  releaseLive(groupId: Identifier, agentId: Identifier): void {
    if (this.live.get(groupId)?.agentId === agentId) this.live.delete(groupId);
  }

  /**
   * Publishes one status line for an agent's card.
   *
   * Bounded: a model reply can be long, and a card that shows 4 kB of text is not
   * a status.
   */
  status(
    agentId: Identifier,
    comment: string | null | undefined,
    state: AgentWorkState,
    taskId: Identifier | null,
  ): void {
    const text = (comment ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    try {
      this.config.onAgentStatus({
        agentId,
        comment: text || (state === 'in-progress' ? 'working' : 'idle'),
        state,
        taskId,
        at: this.config.clock(),
      });
    } catch {
      // ignored by design
    }
  }

  /** One summary per finished round, for the native notification. */
  roundEnded(summary: RoundEndedSummary): void {
    try {
      this.config.onRoundEnded(summary);
    } catch {
      // ignored by design
    }
  }
}

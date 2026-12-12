import type { EventSink } from '../contracts/events.ts';
import { CollectingEventSink } from '../core/events.ts';

export type RuntimePhase =
  | 'stopped'
  | 'starting'
  | 'probing'
  | 'ready'
  | 'degraded'
  | 'stopping'
  | 'failed';

export interface LifecycleConfig {
  probe: () => boolean | Promise<boolean>;
  maxProbeAttempts?: number;
  maxRestarts?: number;
  clock?: () => number;
  wait?: (ms: number) => Promise<void>;
  sink?: EventSink;
  label?: string;
}

export interface LifecycleState {
  phase: RuntimePhase;
  probes: number;
  restarts: number;
  startedAt: number | null;
  readyAt: number | null;
  lastError: string | null;
}

// Pure-TS runtime lifecycle state machine so it can be verified without Electron.
// It does not spawn a process. Wire it to a real child only when the optional agent
// runtime is actually packaged; an always-true probe is not readiness evidence.
// The bundled runtime is launched by the main process, never by the renderer.
export class ShellLifecycle {
  state: LifecycleState = {
    phase: 'stopped',
    probes: 0,
    restarts: 0,
    startedAt: null,
    readyAt: null,
    lastError: null,
  };
  probe: () => boolean | Promise<boolean>;
  maxProbeAttempts: number;
  maxRestarts: number;
  clock: () => number;
  wait: (ms: number) => Promise<void>;
  sink: EventSink;
  label: string;

  constructor(config: LifecycleConfig) {
    this.probe = config.probe;
    this.maxProbeAttempts = config.maxProbeAttempts ?? 30;
    this.maxRestarts = config.maxRestarts ?? 3;
    this.clock = config.clock ?? (() => Date.now());
    this.wait = config.wait ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.sink = config.sink ?? new CollectingEventSink();
    this.label = config.label ?? 'bundled-runtime';
  }

  async start(): Promise<RuntimePhase> {
    this.state = {
      phase: 'starting',
      probes: 0,
      restarts: this.state.restarts,
      startedAt: this.clock(),
      readyAt: null,
      lastError: null,
    };
    this.state.phase = 'probing';
    for (let i = 0; i < this.maxProbeAttempts; i += 1) {
      this.state.probes = i + 1;
      let ok = false;
      try {
        ok = await this.probe();
      } catch (e) {
        this.state.lastError = e instanceof Error ? e.message : String(e);
      }
      if (ok) {
        this.state.phase = 'ready';
        this.state.readyAt = this.clock();
        return this.state.phase;
      }
      await this.wait(Math.min(1000, 50 * (i + 1)));
    }
    this.state.phase = 'degraded';
    this.state.lastError = `runtime did not become ready after ${this.maxProbeAttempts} probes`;
    return this.state.phase;
  }

  // Bounded crash recovery. Returns false when the restart budget is exhausted.
  noteCrash(): boolean {
    if (this.state.restarts >= this.maxRestarts) {
      this.state.phase = 'failed';
      this.state.lastError = `restart budget exhausted (${this.maxRestarts})`;
      return false;
    }
    this.state.restarts += 1;
    return true;
  }

  async restart(): Promise<RuntimePhase> {
    if (!this.noteCrash()) return 'failed';
    await this.stop();
    return this.start();
  }

  async stop(): Promise<void> {
    this.state.phase = 'stopping';
    await this.wait(0);
    this.state.phase = 'stopped';
  }

  snapshot(): LifecycleState {
    return { ...this.state };
  }
}

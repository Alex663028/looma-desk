// Installed adapter plugins: admission, lifecycle and routing.
//
// The registry is the only place that decides whether a plugin may answer a turn. It
// owns three rules that are easy to get wrong elsewhere:
//
//   1. A plugin answers only when a *binding* names its agent and the plugin is
//      enabled. Disabling is therefore an immediate revocation: the next turn falls
//      back to whatever the agent would otherwise use, and in-flight children die.
//   2. A stored record is revalidated on the way back in. The database is not a
//      trust boundary — a hand-edited row must not be able to skip the manifest rules
//      that an install had to pass.
//   3. Removing a plugin removes its bindings. An agent left pointing at a plugin
//      that is gone would report "no adapter" instead of the honest fallback.
//   4. The executable is hash-pinned at install and verified before every spawn;
//      a changed binary is refused until remove + reinstall re-approves it.
import type { Identifier, PluginBinding, PluginRecord } from '../../contracts/domain.ts';
import { now } from '../util.ts';
import { pinCommand, storedCommandPin } from '../command-pin.ts';
import { parsePluginManifest, ManifestError } from './manifest.ts';
import { PluginAgentAdapter, PluginError, type PluginSpawn } from './plugin-adapter.ts';

// One error class for the whole plugin layer: the adapter's instance checks and the
// registry's refusals must both match what a caller catches.
export { PluginError } from './plugin-adapter.ts';

export interface PluginRegistryConfig {
  clock?: () => number;
  /** injectable process launcher, for tests */
  spawn?: PluginSpawn;
  /** extra environment handed to every plugin, for tests */
  env?: Record<string, string | undefined>;
}

export class PluginRegistry {
  private records = new Map<Identifier, PluginRecord>();
  private bindings = new Map<Identifier, PluginBinding>();
  /** one adapter per plugin: it tracks its own in-flight turns, per agent */
  private adapters = new Map<Identifier, PluginAgentAdapter>();
  private readonly clock: () => number;
  private readonly spawnImpl: PluginSpawn | undefined;
  private readonly env: Record<string, string | undefined>;

  constructor(config: PluginRegistryConfig = {}) {
    this.clock = config.clock ?? now;
    this.spawnImpl = config.spawn;
    this.env = config.env ?? {};
  }

  /**
   * Admits one manifest.
   *
   * A duplicate id is refused instead of replaced: "install" over an existing plugin
   * would silently change what every agent bound to that id is running, which is the
   * one moment a person most wants to be asked.
   */
  install(raw: unknown): PluginRecord {
    const manifest = parsePluginManifest(raw);
    if (this.records.has(manifest.pluginId)) {
      throw new PluginError('duplicate', `A plugin with the id "${manifest.pluginId}" is already installed`);
    }
    const ts = this.clock();
    const record: PluginRecord = {
      ...manifest,
      enabled: true,
      installedAt: ts,
      updatedAt: ts,
      commandPin: pinCommand(manifest.command),
      sandboxed: false,
    };
    this.records.set(record.pluginId, record);
    return { ...record };
  }

  get(pluginId: Identifier): PluginRecord | undefined {
    const record = this.records.get(pluginId);
    return record ? { ...record } : undefined;
  }

  list(): PluginRecord[] {
    return [...this.records.values()]
      .map((record) => ({ ...record }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.pluginId.localeCompare(b.pluginId));
  }

  /**
   * Turns a plugin on or off.
   *
   * Disabling is a revocation, so it is immediate: the cached adapter is dropped and
   * its running children are stopped. Leaving a disabled plugin's turn running would
   * make "revoke" mean "revoke after this answer".
   */
  setEnabled(pluginId: Identifier, enabled: boolean): PluginRecord {
    const record = this.records.get(pluginId);
    if (!record) throw new PluginError('unknown', 'Unknown plugin');
    if (!enabled) this.stop(pluginId);
    const next: PluginRecord = { ...record, enabled, updatedAt: this.clock() };
    this.records.set(pluginId, next);
    return { ...next };
  }

  /** Turns the OS sandbox on or off for one plugin. Takes effect on next spawn. */
  setSandboxed(pluginId: Identifier, sandboxed: boolean): PluginRecord {
    const record = this.records.get(pluginId);
    if (!record) throw new PluginError('unknown', 'Unknown plugin');
    const next: PluginRecord = { ...record, sandboxed, updatedAt: this.clock() };
    this.records.set(pluginId, next);
    return { ...next };
  }

  remove(pluginId: Identifier): { removed: boolean; unbound: number } {
    if (!this.records.has(pluginId)) return { removed: false, unbound: 0 };
    this.stop(pluginId);
    this.records.delete(pluginId);
    let unbound = 0;
    for (const [agentId, binding] of this.bindings) {
      if (binding.pluginId !== pluginId) continue;
      this.bindings.delete(agentId);
      unbound += 1;
    }
    return { removed: true, unbound };
  }

  /**
   * Points an agent at a plugin, or at nothing.
   *
   * A disabled plugin is refused rather than stored: a binding that does nothing looks
   * from the interface exactly like a binding that works, and the person would debug
   * the agent instead of the switch.
   */
  bind(agentId: Identifier, pluginId: Identifier | null): PluginBinding | null {
    if (pluginId === null) {
      this.bindings.delete(agentId);
      return null;
    }
    const record = this.records.get(pluginId);
    if (!record) throw new PluginError('unknown', 'Unknown plugin');
    if (!record.enabled) throw new PluginError('disabled', 'That plugin is disabled; enable it before binding an agent to it');
    const binding: PluginBinding = { agentId, pluginId, boundAt: this.clock() };
    this.bindings.set(agentId, binding);
    return { ...binding };
  }

  bindingFor(agentId: Identifier): PluginBinding | null {
    const binding = this.bindings.get(agentId);
    return binding ? { ...binding } : null;
  }

  bindingsFor(pluginId: Identifier): PluginBinding[] {
    return [...this.bindings.values()]
      .filter((binding) => binding.pluginId === pluginId)
      .map((binding) => ({ ...binding }));
  }

  /**
   * The adapter that should answer for this agent, or null to let routing continue.
   *
   * Null is the whole point: this method is called before every turn, so a disabled
   * plugin, a missing one and an unbind all have to fall through to the agent's other
   * route rather than throwing inside a round.
   */
  adapterFor(agentId: Identifier): PluginAgentAdapter | null {
    const binding = this.bindings.get(agentId);
    if (!binding) return null;
    const record = this.records.get(binding.pluginId);
    if (!record || !record.enabled) return null;
    const cached = this.adapters.get(record.pluginId);
    // A re-installed or updated record must not reuse an adapter built from the old
    // manifest, so identity is checked rather than assumed.
    if (cached && cached.record.updatedAt === record.updatedAt) return cached;
    if (cached) cached.killAll();
    const adapter = new PluginAgentAdapter({
      record,
      ...(this.spawnImpl ? { spawn: this.spawnImpl } : {}),
      env: this.env,
    });
    this.adapters.set(record.pluginId, adapter);
    return adapter;
  }

  exportRecords(): PluginRecord[] {
    return this.list();
  }

  exportBindings(): PluginBinding[] {
    return [...this.bindings.values()]
      .map((binding) => ({ ...binding }))
      .sort((a, b) => a.agentId.localeCompare(b.agentId));
  }

  /**
   * Rehydrates persisted state, revalidating every stored record.
   *
   * Anything the manifest rules would refuse today is dropped rather than loaded: a row
   * written by an older build (or edited by hand) must not be able to run a command
   * that a fresh install would reject. Bindings to a dropped plugin go with it.
   */
  restore(
    records: readonly unknown[],
    bindings: readonly unknown[],
    options: { agentExists?: (agentId: Identifier) => boolean } = {},
  ): { records: number; bindings: number } {
    this.close();
    this.records.clear();
    this.bindings.clear();
    let restoredRecords = 0;
    for (const row of records) {
      if (typeof row !== 'object' || row === null) continue;
      let manifest;
      try {
        manifest = parsePluginManifest(row);
      } catch (error) {
        if (error instanceof ManifestError) continue;
        throw error;
      }
      const candidate = row as Partial<PluginRecord>;
      // Absent `enabled` is treated as off: a row that does not say it was enabled
      // must not be the reason a process starts running after a restart.
      const enabled = candidate.enabled === true;
      const installedAt = typeof candidate.installedAt === 'number' ? candidate.installedAt : this.clock();
      const updatedAt = typeof candidate.updatedAt === 'number' ? candidate.updatedAt : installedAt;
      const commandPin = storedCommandPin(candidate.commandPin) ?? pinCommand(manifest.command);
      this.records.set(manifest.pluginId, {
        ...manifest, enabled, installedAt, updatedAt, commandPin,
        sandboxed: candidate.sandboxed === true,
      });
      restoredRecords += 1;
    }
    let restoredBindings = 0;
    for (const row of bindings) {
      if (typeof row !== 'object' || row === null) continue;
      const candidate = row as Partial<PluginBinding>;
      if (typeof candidate.agentId !== 'string' || !candidate.agentId) continue;
      if (typeof candidate.pluginId !== 'string' || !candidate.pluginId) continue;
      if (!this.records.has(candidate.pluginId)) continue;
      if (options.agentExists && !options.agentExists(candidate.agentId)) continue;
      this.bindings.set(candidate.agentId, {
        agentId: candidate.agentId,
        pluginId: candidate.pluginId,
        boundAt: typeof candidate.boundAt === 'number' ? candidate.boundAt : this.clock(),
      });
      restoredBindings += 1;
    }
    return { records: restoredRecords, bindings: restoredBindings };
  }

  /** Stops every running plugin turn; used on disable, remove and shutdown. */
  close(): void {
    for (const adapter of this.adapters.values()) adapter.killAll();
    this.adapters.clear();
  }

  private stop(pluginId: Identifier): void {
    const adapter = this.adapters.get(pluginId);
    if (!adapter) return;
    adapter.killAll();
    this.adapters.delete(pluginId);
  }
}

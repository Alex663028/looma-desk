// Installed MCP servers: admission, lifecycle and tool access.
//
// The registry owns three rules:
//
//   1. A server answers only while it is enabled. Disabling or removing aborts any
//      in-flight session, so "revoke" is immediate rather than "revoke after this call".
//   2. A stored record is revalidated on the way back in. The database is not a trust
//      boundary — a hand-edited row must not be able to run a command that an install
//      would have refused.
//   3. Installing over an existing id is refused rather than replaced: silently
//      swapping the executable behind a server id is the moment a person most wants
//      to be asked.
//   4. A freshly installed server starts disabled. Installing records the
//      declaration; enabling is the separate, explicit decision to run that
//      process, and granting its tools to an agent is a third one (host-tools).
//   5. The executable is hash-pinned at install. If the binary at that path
//      changes, sessions are refused until the person removes and reinstalls,
//      which is the moment they re-approve what will run.
import type { Identifier, McpCallResult, McpServerRecord, McpServerView, McpToolInfo } from '../../contracts/domain.ts';
import { now } from '../util.ts';
import { pinCommand, storedCommandPin, verifyCommandPin } from '../command-pin.ts';
import { parseMcpManifest, McpManifestError } from './manifest.ts';
import { callMcpTool, listMcpTools, McpError, type McpClientConfig, type McpFetch, type McpSpawn } from './client.ts';

export { McpError } from './client.ts';
export { McpManifestError } from './manifest.ts';

export interface McpRegistryConfig {
  clock?: () => number;
  /** injectable process launcher, for tests */
  spawn?: McpSpawn;
  /** injectable HTTP transport, for tests */
  fetch?: McpFetch;
  /** extra environment handed to every server, for tests */
  env?: Record<string, string | undefined>;
}

/**
 * The renderer-safe shape of a record: env names only, never values.
 *
 * Every channel that answers the interface goes through this, so a key declared
 * in a manifest cannot ride back into the renderer (where any script flaw would
 * read it) just because the pane wanted to show a count.
 */
export function mcpServerView(record: McpServerRecord): McpServerView {
  return {
    serverId: record.serverId,
    name: record.name,
    transport: record.transport,
    command: record.command,
    args: [...record.args],
    workdir: record.workdir,
    envKeys: Object.keys(record.env).sort(),
    url: record.url,
    headerKeys: Object.keys(record.headers).sort(),
    trustedReadOnlyTools: [...(record.trustedReadOnlyTools ?? [])],
    commandSha256: record.commandPin?.sha256 ?? null,
    sandboxed: record.sandboxed,
    timeoutMs: record.timeoutMs,
    enabled: record.enabled,
    installedAt: record.installedAt,
    updatedAt: record.updatedAt,
  };
}

function cloneRecord(record: McpServerRecord): McpServerRecord {
  return {
    ...record,
    args: [...record.args],
    env: { ...record.env },
    headers: { ...record.headers },
    trustedReadOnlyTools: [...(record.trustedReadOnlyTools ?? [])],
  };
}

export class McpRegistry {
  /**
   * Called when a server is installed, disabled or removed, so session-scoped
   * trust (destructive-call approvals) can be dropped with the old binary.
   */
  onServerInvalidated: ((serverId: Identifier) => void) | null = null;
  private records = new Map<Identifier, McpServerRecord>();
  private sessions = new Map<Identifier, Set<AbortController>>();
  /** Tool lists are stable per installed manifest; avoid spawning a process every turn. */
  private toolCache = new Map<Identifier, McpToolInfo[]>();
  private readonly clock: () => number;
  private readonly spawnImpl: McpSpawn | undefined;
  private readonly fetchImpl: McpFetch | undefined;
  private readonly env: Record<string, string | undefined>;

  constructor(config: McpRegistryConfig = {}) {
    this.clock = config.clock ?? now;
    this.spawnImpl = config.spawn;
    this.fetchImpl = config.fetch;
    this.env = config.env ?? {};
  }

  install(raw: unknown): McpServerRecord {
    const manifest = parseMcpManifest(raw);
    if (this.records.has(manifest.serverId)) {
      throw new McpError('duplicate', `An MCP server with the id "${manifest.serverId}" is already installed`);
    }
    if (manifest.transport === 'http' && typeof raw === 'object' && raw !== null
      && (raw as Record<string, unknown>)['sandboxed'] === true) {
      // The sandbox constrains a local process; a remote endpoint has none to
      // constrain, and pretending otherwise would overstate the isolation.
      throw new McpError('configuration', 'sandboxed does not apply to an http MCP server; there is no local process to sandbox');
    }
    const ts = this.clock();
    const record: McpServerRecord = {
      ...manifest,
      enabled: false,
      installedAt: ts,
      updatedAt: ts,
      commandPin: manifest.transport === 'http' ? null : pinCommand(manifest.command),
      sandboxed: false,
    };
    this.records.set(record.serverId, record);
    this.onServerInvalidated?.(record.serverId);
    return cloneRecord(record);
  }

  get(serverId: Identifier): McpServerRecord | undefined {
    const record = this.records.get(serverId);
    return record ? cloneRecord(record) : undefined;
  }

  /** Renderer-safe views of every installed server (env values withheld). */
  listViews(): McpServerView[] {
    return this.list().map(mcpServerView);
  }

  list(): McpServerRecord[] {
    return [...this.records.values()]
      .map(cloneRecord)
      .sort((a, b) => a.name.localeCompare(b.name) || a.serverId.localeCompare(b.serverId));
  }

  setEnabled(serverId: Identifier, enabled: boolean): McpServerRecord {
    const record = this.records.get(serverId);
    if (!record) throw new McpError('unknown', 'Unknown MCP server');
    if (!enabled) {
      this.stop(serverId);
      this.onServerInvalidated?.(serverId);
    }
    const next: McpServerRecord = { ...record, enabled, updatedAt: this.clock() };
    this.records.set(serverId, next);
    if (!enabled) this.toolCache.delete(serverId);
    return cloneRecord(next);
  }

  /** Turns the OS sandbox on or off for one server. Takes effect on next spawn. */
  setSandboxed(serverId: Identifier, sandboxed: boolean): McpServerRecord {
    const record = this.records.get(serverId);
    if (!record) throw new McpError('unknown', 'Unknown MCP server');
    if (sandboxed && record.transport === 'http') {
      throw new McpError('configuration', 'sandboxed does not apply to an http MCP server; there is no local process to sandbox');
    }
    const next: McpServerRecord = { ...record, sandboxed, updatedAt: this.clock() };
    this.records.set(serverId, next);
    this.toolCache.delete(serverId);
    return cloneRecord(next);
  }

  remove(serverId: Identifier): { removed: boolean } {
    if (!this.records.has(serverId)) return { removed: false };
    this.stop(serverId);
    this.records.delete(serverId);
    this.toolCache.delete(serverId);
    this.onServerInvalidated?.(serverId);
    return { removed: true };
  }

  /** Lists the tools of an enabled server by opening one short session. */
  async tools(serverId: Identifier, signal?: AbortSignal): Promise<McpToolInfo[]> {
    const record = this.requireEnabled(serverId);
    const list = await this.run(serverId, (config) => listMcpTools(record, config), signal);
    this.toolCache.set(serverId, list);
    return list;
  }

  /** Last `tools/list` answer for a server, or null when it was never read. */
  cachedTools(serverId: Identifier): McpToolInfo[] | null {
    return this.toolCache.get(serverId) ?? null;
  }

  /** Calls one tool on an enabled server by opening one short session. */
  async call(
    serverId: Identifier,
    tool: string,
    args: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<McpCallResult> {
    const record = this.requireEnabled(serverId);
    // When the tool list is already known, a name outside it is refused here
    // instead of spawning a session to be told the same thing.
    const cached = this.toolCache.get(serverId);
    if (cached && !cached.some((entry) => entry.name === tool)) {
      throw new McpError('unknown-tool', `unknown tool "${tool}" on MCP server "${serverId}"`);
    }
    return await this.run(serverId, (config) => callMcpTool(record, tool, args, config), signal);
  }

  exportRecords(): McpServerRecord[] {
    return this.list();
  }

  /**
   * Rehydrates persisted servers, revalidating every stored record.
   *
   * Anything the manifest rules would refuse today is dropped. Absent `enabled` is
   * treated as off: a row that does not say it was enabled must not be the reason a
   * process starts running after a restart.
   */
  restore(rows: readonly unknown[]): number {
    this.close();
    this.records.clear();
    this.toolCache.clear();
    let restored = 0;
    for (const row of rows) {
      if (typeof row !== 'object' || row === null) continue;
      let manifest;
      try {
        manifest = parseMcpManifest(row);
      } catch (error) {
        if (error instanceof McpManifestError) continue;
        throw error;
      }
      const candidate = row as Partial<McpServerRecord>;
      const enabled = candidate.enabled === true;
      const installedAt = typeof candidate.installedAt === 'number' ? candidate.installedAt : this.clock();
      const updatedAt = typeof candidate.updatedAt === 'number' ? candidate.updatedAt : installedAt;
      // A row from before pinning has no hash; pin what is there now rather than
      // refusing every pre-existing server on upgrade. From here on, changes refuse.
      const commandPin = manifest.transport === 'http'
        ? null
        : storedCommandPin(candidate.commandPin) ?? pinCommand(manifest.command);
      this.records.set(manifest.serverId, {
        ...manifest, enabled, installedAt, updatedAt, commandPin,
        sandboxed: manifest.transport !== 'http' && candidate.sandboxed === true,
      });
      restored += 1;
    }
    return restored;
  }

  /** Stops every in-flight session; used on disable, remove and shutdown. */
  close(): void {
    for (const set of [...this.sessions.values()]) {
      for (const controller of [...set]) controller.abort();
    }
    this.sessions.clear();
  }

  private stop(serverId: Identifier): void {
    const set = this.sessions.get(serverId);
    if (!set) return;
    for (const controller of [...set]) controller.abort();
    this.sessions.delete(serverId);
  }

  private requireEnabled(serverId: Identifier): McpServerRecord {
    const record = this.records.get(serverId);
    if (!record) throw new McpError('unknown', 'Unknown MCP server');
    if (!record.enabled) throw new McpError('disabled', 'That MCP server is disabled; enable it first');
    return cloneRecord(record);
  }

  private async run<T>(
    serverId: Identifier,
    fn: (config: McpClientConfig) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    // The caller's signal (a cancelled turn) and this registry's own stop
    // (disable/remove/shutdown) both have to reach the child process. They are
    // merged into the one controller the client listens to, so either source
    // kills the session instead of leaving a side effect running to timeout.
    if (signal?.aborted) throw new McpError('cancelled', 'the MCP session was stopped');
    const record = this.records.get(serverId);
    if (record && record.transport !== 'http') {
      const verdict = verifyCommandPin(record.command, record.commandPin);
      if (verdict === 'changed' || verdict === 'missing') {
        this.toolCache.delete(serverId);
        throw new McpError(
          'command-changed',
          verdict === 'missing'
            ? `The MCP server executable ${record.command} no longer exists`
            : `The MCP server executable ${record.command} changed since it was installed; `
              + 'remove and reinstall the server to approve the new binary',
        );
      }
    }
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const set = this.sessions.get(serverId) ?? new Set<AbortController>();
    set.add(controller);
    this.sessions.set(serverId, set);
    try {
      const config: McpClientConfig = {
        ...(this.spawnImpl ? { spawn: this.spawnImpl } : {}),
        ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
        env: this.env,
        signal: controller.signal,
      };
      return await fn(config);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      set.delete(controller);
      // Only drop the entry if it is still the set this run registered in: a disable
      // followed by a new call can replace the set while this run is unwinding, and
      // deleting by key would strand the new session's controller so a later disable
      // could no longer stop it.
      if (set.size === 0 && this.sessions.get(serverId) === set) this.sessions.delete(serverId);
    }
  }
}

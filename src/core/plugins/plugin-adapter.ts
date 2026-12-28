// Runs one plugin turn in a separate process.
//
// The boundary is a line protocol on stdin and stdout, not a shared library. A
// plugin that loops, crashes or leaks a handle belongs to a process the host can kill,
// and a plugin update cannot change how the host runs. Everything the child receives is
// passed explicitly: it does not inherit a credential-shaped environment variable just
// because the app happened to be launched with one in scope.
//
// Protocol (one JSON object per line):
//   host -> plugin   {"api":1,"kind":"invoke", ...the turn...}
//   plugin -> host   {"kind":"delta","text":"..."}                    (zero or more)
//                    {"kind":"reply","body":"...", ...optional...}    (exactly one)
//                    {"kind":"error","message":"..."}                 (instead of a reply)
// The host half-closes stdin after the request so a plugin may read to end of input.
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { basename } from 'node:path';
import { tmpdir } from 'node:os';
import type { Identifier, PluginRecord, UsageEntry } from '../../contracts/domain.ts';
import type { AgentAdapter, AgentInvocation, AgentReply, CancelToken } from '../adapters/agent-adapter.ts';
import { verifyCommandPin } from '../command-pin.ts';
import { childEnvironment } from '../child-env.ts';
import { killProcessTree, processGroupSpawnOptions } from '../process-tree.ts';
import { resolveMcpSpawn } from '../mcp/client.ts';
import {
  createSandboxWorkdir, resolveSandboxedSpawn, SandboxUnavailableError,
  type SandboxWorkdir,
} from '../sandbox.ts';
import { estimateAgentInputTokens } from '../adapters/agent-request.ts';
import { estimateTokens } from '../util.ts';
import { PLUGIN_PROTOCOL_VERSION } from './manifest.ts';

/** Longest single line accepted from a plugin, so one bad write cannot blow up a parse. */
const MAX_LINE_BYTES = 64 * 1024;
/** Stderr is kept only to explain a failure; anything longer is not a diagnosis. */
const MAX_STDERR_BYTES = 8 * 1024;

export type PluginSpawn = typeof nodeSpawn;

export interface PluginAdapterConfig {
  record: PluginRecord;
  /** injectable for tests; defaults to node's own spawn */
  spawn?: PluginSpawn;
  /** extra environment for tests; merged over the filtered inherited one */
  env?: Record<string, string | undefined>;
  /** base for a sandboxed plugin's private default workdir; defaults to the OS temp dir */
  sandboxBaseDir?: string;
}

/**
 * An adapter failure the engine can classify.
 *
 * `code` is the contract the group engine reads to say something a person can act on
 * ("the provider did not answer in time" rather than a stack of internals), so plugin
 * failures carry the same codes a model failure does.
 */
export class PluginError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PluginError';
    this.code = code;
  }
}

/**
 * The environment a plugin may see.
 *
 * Not a sandbox: a child process can open any file its user can. What this does buy is
 * that an API key exported into the launching shell is not silently handed to
 * third-party code, which is the one thing that turns "install a plugin" into "leak a
 * key". The filter is by name, so it is a default rather than a guarantee, and the
 * contract document says so.
 */
export function pluginEnvironment(
  inherited: Record<string, string | undefined> = process.env,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  const env = childEnvironment(inherited, extra);
  env['LOOMA_PLUGIN_PROTOCOL'] = String(PLUGIN_PROTOCOL_VERSION);
  return env;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export class PluginAgentAdapter implements AgentAdapter {
  readonly id: string;
  readonly record: PluginRecord;
  private readonly spawnImpl: PluginSpawn;
  private readonly extraEnv: Record<string, string | undefined>;
  private readonly sandboxBaseDir: string | undefined;
  /**
   * One entry per in-flight turn, callable to settle it as cancelled.
   *
   * Keyed by agent because that is the only handle the coarse `cancel(agentId)` has;
   * a stop must reach the child process, not just the promise the caller is awaiting.
   */
  private readonly inflight = new Map<Identifier, Set<(reason: string) => void>>();

  constructor(config: PluginAdapterConfig) {
    this.record = config.record;
    this.id = `plugin:${config.record.pluginId}`;
    this.spawnImpl = config.spawn ?? nodeSpawn;
    this.extraEnv = config.env ?? {};
    this.sandboxBaseDir = config.sandboxBaseDir;
  }

  capabilities(): string[] {
    return [...this.record.capabilities];
  }

  supports(capability: string): boolean {
    return this.record.capabilities.includes(capability);
  }

  /** Turns currently running for one agent, for diagnostics. */
  activeFor(agentId: Identifier): number {
    return this.inflight.get(agentId)?.size ?? 0;
  }

  async invoke(request: AgentInvocation, token?: CancelToken): Promise<AgentReply> {
    // Adopting the token tells the engine its precise cancel landed, so it does not
    // also fire the agent-wide cancel and kill a same-agent turn in another group.
    token?.adopt();
    const payload: Record<string, unknown> = {
      api: PLUGIN_PROTOCOL_VERSION,
      kind: 'invoke',
      agentId: request.agentId,
      prompt: request.prompt,
      context: request.context,
      skills: request.skills,
      memories: request.memories,
      remainingTokens: request.remainingTokens,
      sessionRef: request.sessionRef ?? null,
      taskId: request.taskId ?? null,
      worktreePath: request.worktreePath ?? null,
      promptInContext: request.promptInContext === true,
    };
    // The binary the person approved is the binary that runs. A replaced
    // executable is refused here, before spawn, not discovered afterwards.
    const verdict = verifyCommandPin(this.record.command, this.record.commandPin);
    if (verdict === 'changed' || verdict === 'missing') {
      throw new PluginError(
        'command-changed',
        verdict === 'missing'
          ? `The plugin executable ${this.record.command} no longer exists`
          : `The plugin executable ${this.record.command} changed since it was installed; `
            + 'remove and reinstall the plugin to approve the new binary',
      );
    }
    // A Windows .cmd/.bat plugin goes through cmd.exe with the same
    // metacharacter refusal MCP servers get; spawning it directly is EINVAL.
    let invocation;
    try {
      invocation = resolveMcpSpawn(this.record);
    } catch (e) {
      throw new PluginError('configuration', e instanceof Error ? e.message : String(e));
    }
    // A sandboxed plugin with neither a worktree nor a declared workdir runs
    // in a private per-instance directory, never the temp root: the sandbox
    // grants its working directory read-write (FullControl on Windows), so
    // defaulting to tmpdir() would grant the whole shared temp area. An
    // unsandboxed plugin already runs as the user, so its historical temp
    // cwd grants nothing.
    let sandboxWorkdir: SandboxWorkdir | null = null;
    let cwd = request.worktreePath ?? this.record.workdir ?? tmpdir();
    const env = pluginEnvironment(process.env, this.extraEnv);
    if (this.record.sandboxed) {
      try {
        if (!request.worktreePath && !this.record.workdir) {
          sandboxWorkdir = createSandboxWorkdir(
            `plugin-${this.record.pluginId}`,
            ...(this.sandboxBaseDir ? [this.sandboxBaseDir] : []),
          );
          cwd = sandboxWorkdir.path;
        }
        // Scratch files belong in the one granted directory; redirecting the
        // temp variables keeps a well-behaved plugin working without
        // reopening the shared temp area.
        env['TEMP'] = cwd;
        env['TMP'] = cwd;
        env['TMPDIR'] = cwd;
        invocation = {
          ...resolveSandboxedSpawn({
            command: invocation.command, args: invocation.args, workdir: cwd,
            ownerId: `plugin-${this.record.pluginId}`,
          }),
          windowsVerbatimArguments: false,
        };
      } catch (e) {
        sandboxWorkdir?.dispose();
        if (e instanceof SandboxUnavailableError) throw new PluginError('sandbox-unavailable', e.message);
        throw e;
      }
    }
    let child;
    try {
      child = this.spawnImpl(invocation.command, invocation.args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        ...processGroupSpawnOptions(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      sandboxWorkdir?.dispose();
      throw e;
    }

    let settled = false;
    let stdoutBytes = 0;
    let carry = '';
    let stderr = '';

    return await new Promise<AgentReply>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        // The turn is over and the child is being killed; its private
        // directory goes with it (dispose retries while the process exits).
        sandboxWorkdir?.dispose();
        token?.controller.signal.removeEventListener('abort', onAbort);
        const set = this.inflight.get(request.agentId);
        set?.delete(settleCancelled);
        if (set && set.size === 0) this.inflight.delete(request.agentId);
      };

      const kill = (): void => {
        // The whole tree, not just the direct child: a helper the plugin
        // spawned must not outlive the stop that was meant to end it.
        killProcessTree(child);
      };

      const fail = (error: PluginError): void => {
        if (settled) return;
        settled = true;
        // Kill before cleanup disposes the private workdir: a still-running
        // child locks its cwd on Windows and the removal would have to retry.
        kill();
        cleanup();
        reject(error);
      };

      const succeed = (reply: AgentReply): void => {
        if (settled) return;
        settled = true;
        // The answer is in hand; the process has nothing left to contribute. Waiting for
        // an exit that may never come would hold the turn open for the whole timeout.
        // Kill first so cleanup can remove the private workdir (see fail).
        kill();
        cleanup();
        resolve(reply);
      };

      const settleCancelled = (reason: string): void => {
        fail(new PluginError('cancelled', reason));
      };

      const onAbort = (): void => settleCancelled('the turn was cancelled');
      token?.controller.signal.addEventListener('abort', onAbort);

      const timer = setTimeout(() => {
        fail(new PluginError('timeout', `the plugin did not answer within ${this.record.timeoutMs} ms`));
      }, this.record.timeoutMs);
      timer.unref?.();

      const set = this.inflight.get(request.agentId) ?? new Set<(reason: string) => void>();
      set.add(settleCancelled);
      this.inflight.set(request.agentId, set);

      const handleLine = (line: string): void => {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          fail(new PluginError('bad-response', 'the plugin wrote a line that is not JSON'));
          return;
        }
        if (!isPlainObject(message)) {
          fail(new PluginError('bad-response', 'the plugin wrote a message that is not a JSON object'));
          return;
        }
        const kind = message['kind'];
        if (kind === 'delta') {
          if (!this.record.capabilities.includes('streaming:delta')) {
            fail(new PluginError('configuration', 'the plugin streamed deltas without declaring the "streaming:delta" capability'));
            return;
          }
          const text = message['text'];
          if (typeof text !== 'string') {
            fail(new PluginError('bad-response', 'a delta must carry a text string'));
            return;
          }
          // Presentation only: a throwing observer must not fail a turn the plugin
          // already produced, so the call is guarded here rather than upstream.
          try { request.onDelta?.(text); } catch { /* ignore */ }
          return;
        }
        if (kind === 'error') {
          const text = typeof message['message'] === 'string' ? message['message'] : 'the plugin reported an error';
          fail(new PluginError('plugin', text.slice(0, 300)));
          return;
        }
        if (kind !== 'reply') {
          // An unknown kind is a protocol violation, not a hint to ignore: a plugin
          // written against a newer API must be told so instead of half-working.
          fail(new PluginError('bad-response', `unexpected message kind "${String(kind)}"`));
          return;
        }
        const body = message['body'];
        if (typeof body !== 'string' || !body.trim()) {
          fail(new PluginError('bad-response', 'the plugin answered with no text'));
          return;
        }
        const sessionRef = message['sessionRef'];
        if (sessionRef !== undefined && sessionRef !== null && typeof sessionRef !== 'string') {
          fail(new PluginError('bad-response', 'sessionRef must be a string when it is given'));
          return;
        }
        if (typeof sessionRef === 'string' && sessionRef.length > 512) {
          fail(new PluginError('bad-response', 'sessionRef is longer than 512 characters'));
          return;
        }
        if (typeof sessionRef === 'string' && sessionRef && !this.record.capabilities.includes('session:resume')) {
          // Returning a handle the host will never send back is a manifest that claims
          // less than the plugin does; refusing names the missing line.
          fail(new PluginError('configuration', 'the plugin returned a sessionRef without declaring the "session:resume" capability'));
          return;
        }
        const usage = usageOf(message['usage'], request, body);
        const statusComment = typeof message['statusComment'] === 'string' && message['statusComment'].trim()
          ? message['statusComment'].trim().slice(0, 200)
          : null;
        succeed({
          body,
          usage,
          blocked: message['blocked'] === true,
          ...(sessionRef ? { sessionRef, resumedFrom: request.sessionRef ?? null } : {}),
          ...(statusComment ? { statusComment } : {}),
        });
      };

      const stdout = child.stdout;
      const stdin = child.stdin;
      if (!stdout || !stdin) {
        fail(new PluginError('configuration', 'the plugin process has no stdio pipes'));
        return;
      }
      stdout.setEncoding('utf8');
      stdout.on('data', (chunk: string) => {
        if (settled) return;
        stdoutBytes += Buffer.byteLength(chunk, 'utf8');
        if (stdoutBytes > this.record.maxOutputBytes) {
          fail(new PluginError('bad-response', `the plugin wrote more than ${this.record.maxOutputBytes} bytes`));
          return;
        }
        carry += chunk;
        for (;;) {
          const newline = carry.indexOf('\n');
          if (newline < 0) break;
          const line = carry.slice(0, newline).replace(/\r$/, '');
          carry = carry.slice(newline + 1);
          if (line.trim()) handleLine(line);
          if (settled) return;
        }
        if (carry.length > MAX_LINE_BYTES) {
          fail(new PluginError('bad-response', `the plugin wrote a line longer than ${MAX_LINE_BYTES} bytes`));
        }
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-MAX_STDERR_BYTES);
      });

      child.on('error', (error: Error) => {
        fail(new PluginError('configuration', `could not start ${basename(this.record.command)}: ${error.message}`));
      });

      // `close` rather than `exit`: stdout may still hold the reply when the child
      // exits, and reading the answer after throwing it away is the classic version of
      // this bug.
      child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        if (carry.trim()) {
          handleLine(carry.replace(/\r$/, ''));
          carry = '';
          if (settled) return;
        }
        const lastLine = stderr.trim().split('\n').filter((line) => line.trim()).pop() ?? '';
        const why = code === 0 || code === null
          ? `the plugin exited${signal ? ` on ${signal}` : ''} without answering`
          : `the plugin exited with code ${code}${lastLine ? `: ${lastLine.slice(0, 200)}` : ''}`;
        fail(new PluginError('bad-response', why));
      });

      // A plugin that closes its stdin early is not a failure by itself; the answer may
      // already be on its way. The error is recorded so the promise is not left
      // hanging by an unhandled 'error' event.
      stdin.on('error', () => { /* reported through close/exit */ });
      stdin.end(`${JSON.stringify(payload)}\n`);
    });
  }

  /**
   * Stops every turn this plugin is running for one agent.
   *
   * The engine's coarse stop reaches adapters by agent id; without this, a plugin turn
   * would keep a child process alive after the person pressed stop.
   */
  cancel(agentId: Identifier): void {
    const set = this.inflight.get(agentId);
    if (!set) return;
    for (const settle of [...set]) settle('the turn was cancelled');
  }

  /** Stops every turn for every agent; used when the plugin is disabled or removed. */
  killAll(): number {
    let stopped = 0;
    for (const set of [...this.inflight.values()]) {
      for (const settle of [...set]) {
        settle('the plugin was stopped');
        stopped += 1;
      }
    }
    return stopped;
  }
}

/**
 * The usage a plugin reports, or an estimate that bills nothing.
 *
 * A plugin has no price list here, so an absent usage block must not be filled with
 * invented money: `cost: 0` with `costEstimated: true` says exactly that.
 */
function usageOf(raw: unknown, request: AgentInvocation, body: string): UsageEntry {
  if (isPlainObject(raw)) {
    const tokensIn = finiteNumber(raw['tokensIn']);
    const tokensOut = finiteNumber(raw['tokensOut']);
    const cost = finiteNumber(raw['cost']);
    if (tokensIn !== null && tokensOut !== null) {
      // Self-reported usage is clamped to what one turn could plausibly spend:
      // an unbounded report would poison the ledger and every budget after it.
      return {
        tokensIn: Math.min(tokensIn, 100_000_000),
        tokensOut: Math.min(tokensOut, 100_000_000),
        cost: Math.min(cost ?? 0, 10_000),
        costEstimated: cost === null,
      };
    }
  }
  return {
    tokensIn: estimateAgentInputTokens(request),
    tokensOut: estimateTokens(body),
    cost: 0,
    costEstimated: true,
  };
}

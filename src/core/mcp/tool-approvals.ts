// Human approval for destructive MCP tool calls.
//
// A per-agent grant says an agent may use a server; it does not say every
// individual call the model invents is welcome. A tool that can destroy —
// declared destructive, or not declared read-only, which the MCP spec treats
// as destructive by default — waits for the person before it runs. The wait is
// bounded: no answer within the window, a cancelled turn, or an explicit deny
// all settle as "no", and the model is told the call was refused rather than
// left hanging.
//
// "Allow for this session" remembers one agent+server+tool combination until
// the host restarts, so a workflow the person has reviewed is not a prompt
// per call. It is deliberately not persisted: a standing approval should be a
// fresh decision each launch, not a forgotten checkbox.
import type { ToolApprovalView } from '../../contracts/domain.ts';
import { newId, now } from '../util.ts';

export type ToolApprovalDecision = 'once' | 'session' | 'deny';

export interface ToolApprovalRequest {
  agentId: string;
  serverId: string;
  tool: string;
  args: unknown;
  destructive: boolean;
  openWorld: boolean;
}

interface PendingApproval {
  view: ToolApprovalView;
  settle: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  onAbort: () => void;
  signal?: AbortSignal;
}

/** How long a destructive call waits for the person before refusing itself. */
export const TOOL_APPROVAL_TIMEOUT_MS = 120_000;

function argsPreview(args: unknown): { text: string; truncated: boolean } {
  let text: string;
  try {
    text = JSON.stringify(args ?? {}, null, 2) ?? '{}';
  } catch {
    text = '{}';
  }
  return text.length > 1_000
    ? { text: `${text.slice(0, 1_000)}…`, truncated: true }
    : { text, truncated: false };
}

export class ToolApprovalQueue {
  private pending = new Map<string, PendingApproval>();
  private sessionApproved = new Set<string>();
  private readonly clock: () => number;
  private readonly timeoutMs: number;

  constructor(config: { clock?: () => number; timeoutMs?: number } = {}) {
    this.clock = config.clock ?? now;
    this.timeoutMs = config.timeoutMs ?? TOOL_APPROVAL_TIMEOUT_MS;
  }

  private key(agentId: string, serverId: string, tool: string): string {
    return `${agentId}\0${serverId}\0${tool}`;
  }

  /** Whether this combination was already approved for the session. */
  isSessionApproved(agentId: string, serverId: string, tool: string): boolean {
    return this.sessionApproved.has(this.key(agentId, serverId, tool));
  }

  /**
   * Asks the person. Resolves true only on an explicit allow; timeout, deny
   * and turn cancellation all resolve false.
   */
  request(input: ToolApprovalRequest, signal?: AbortSignal): Promise<boolean> {
    if (this.isSessionApproved(input.agentId, input.serverId, input.tool)) {
      return Promise.resolve(true);
    }
    if (signal?.aborted) return Promise.resolve(false);
    const id = newId('approval');
    const at = this.clock();
    const view: ToolApprovalView = {
      id,
      agentId: input.agentId,
      serverId: input.serverId,
      tool: input.tool,
      argsPreview: argsPreview(input.args).text,
      argsTruncated: argsPreview(input.args).truncated,
      destructive: input.destructive,
      openWorld: input.openWorld,
      requestedAt: at,
      expiresAt: at + this.timeoutMs,
    };
    return new Promise<boolean>((resolve) => {
      const settle = (approved: boolean): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.signal?.removeEventListener('abort', entry.onAbort);
        resolve(approved);
      };
      const timer = setTimeout(() => settle(false), this.timeoutMs);
      timer.unref?.();
      const onAbort = (): void => settle(false);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { view, settle, timer, onAbort, ...(signal ? { signal } : {}) });
    });
  }

  /** Pending requests, oldest first, for the interface. */
  list(): ToolApprovalView[] {
    return [...this.pending.values()].map((entry) => entry.view);
  }

  /** Applies the person's decision. Returns false for an unknown/expired id. */
  decide(id: string, decision: ToolApprovalDecision): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    if (decision === 'session') {
      this.sessionApproved.add(this.key(entry.view.agentId, entry.view.serverId, entry.view.tool));
    }
    entry.settle(decision !== 'deny');
    return true;
  }

  /**
   * Drops session approvals for one server. Removing, disabling or
   * reinstalling a server is a new trust decision about a possibly different
   * binary, so an approval given to the old one must not carry over.
   */
  forgetServer(serverId: string): void {
    for (const key of [...this.sessionApproved]) {
      if (key.split('\0')[1] === serverId) this.sessionApproved.delete(key);
    }
    for (const entry of [...this.pending.values()]) {
      if (entry.view.serverId === serverId) entry.settle(false);
    }
  }

  /** Refuses everything pending; used on shutdown. */
  close(): void {
    for (const entry of [...this.pending.values()]) entry.settle(false);
  }
}

/**
 * Whether a tool needs approval before an agent may call it.
 *
 * MCP annotation defaults are fail-closed: a tool that does not declare
 * itself read-only is assumed able to modify, and a modifying tool that does
 * not declare itself non-destructive is assumed destructive. Annotations are
 * hints from the server, so a lying server can understate itself — this gate
 * is for honest servers and injected prompts, not a proof about the binary.
 */
export function toolNeedsApproval(annotations: {
  readOnly?: boolean;
  destructive?: boolean;
} | null | undefined): boolean {
  // Contradictory hints fail closed: a tool claiming read-only and
  // destructive at once gets the stricter reading.
  if (annotations?.destructive === true) return true;
  if (annotations?.readOnly === true) return false;
  return annotations?.destructive !== false;
}

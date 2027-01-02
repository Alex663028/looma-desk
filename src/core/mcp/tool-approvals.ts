// Human approval for destructive MCP tool calls.
//
// A per-agent grant says an agent may use a server; it does not say every
// individual call the model invents is welcome. A tool that can destroy —
// declared destructive, or not declared read-only, which the MCP spec treats
// as destructive by default — waits for the person before it runs. Annotations
// are the server's own declaration, so local policy does not take them at face
// value: a tool whose name says it writes (`delete_file`, `send_email`) waits
// too, even when it claims readOnlyHint, unless the person named it in the
// server's local trustedReadOnlyTools. The wait is bounded: no answer within
// the window, a cancelled turn, or an explicit deny all settle as "no", and
// the model is told the call was refused rather than left hanging.
//
// "Allow for this session" remembers one agent+server+tool+arguments
// combination (a SHA-256 fingerprint of the canonicalised arguments) for a
// bounded number of repeats until the host restarts. Approving one call must
// never become a blanket pass for the same tool with different arguments —
// a benign first call followed by a destructive retargeting is exactly the
// prompt-injection shape. It is deliberately not persisted: a standing
// approval should be a fresh decision each launch, not a forgotten checkbox.
import type { ToolApprovalView } from '../../contracts/domain.ts';
import { createHash } from 'node:crypto';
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
  args: unknown;
  settle: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  onAbort: () => void;
  signal?: AbortSignal;
}

/** How long a destructive call waits for the person before refusing itself. */
export const TOOL_APPROVAL_TIMEOUT_MS = 120_000;

const PREVIEW_LIMIT = 1_000;

/** Repeats one session approval covers before the person is asked again. */
export const SESSION_APPROVAL_MAX_USES = 10;
/** Pending prompts ceiling; beyond it new destructive calls refuse outright. */
export const MAX_PENDING_APPROVALS = 32;

/** Canonical JSON: object keys sorted at every depth, so key order is not identity. */
export function canonicalArgsJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalArgsJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalArgsJson(v)}`).join(',')}}`;
}

/** Fingerprint binding a session approval to the exact arguments reviewed. */
export function argsFingerprint(args: unknown): string {
  return createHash('sha256').update(canonicalArgsJson(args ?? {}), 'utf8').digest('hex');
}
/** Full arguments are carried for expansion, but not unboundedly. */
const FULL_LIMIT = 100_000;

function argsPreview(args: unknown): { text: string; truncated: boolean; full?: string } {
  let text: string;
  try {
    text = JSON.stringify(args ?? {}, null, 2) ?? '{}';
  } catch {
    text = '{}';
  }
  if (text.length <= PREVIEW_LIMIT) return { text, truncated: false };
  return {
    text: `${text.slice(0, PREVIEW_LIMIT)}…`,
    truncated: true,
    ...(text.length <= FULL_LIMIT ? { full: text } : {}),
  };
}

/**
 * Whether "approve for this session" may be offered at all. Builtin
 * shell_exec/file_write are never session-approved: one click must not
 * become arbitrary future commands/writes. Truncated arguments are not
 * either — the person has not seen the whole call they would be
 * blanket-approving.
 */
export function sessionApprovalAllowed(serverId: string, tool: string, argsTruncated: boolean): boolean {
  if (argsTruncated) return false;
  if (serverId === 'builtin' && (tool === 'shell_exec' || tool === 'file_write')) return false;
  return true;
}

export class ToolApprovalQueue {
  private pending = new Map<string, PendingApproval>();
  private sessionApproved = new Map<string, number>(); // key -> uses left
  private readonly clock: () => number;
  private readonly timeoutMs: number;

  constructor(config: { clock?: () => number; timeoutMs?: number } = {}) {
    this.clock = config.clock ?? now;
    this.timeoutMs = config.timeoutMs ?? TOOL_APPROVAL_TIMEOUT_MS;
  }

  private key(agentId: string, serverId: string, tool: string, args: unknown): string {
    return `${agentId}\0${serverId}\0${tool}\0${argsFingerprint(args)}`;
  }

  /** Whether this exact call was already approved for the session. */
  isSessionApproved(agentId: string, serverId: string, tool: string, args: unknown): boolean {
    return (this.sessionApproved.get(this.key(agentId, serverId, tool, args)) ?? 0) > 0;
  }

  /**
   * Asks the person. Resolves true only on an explicit allow; timeout, deny
   * and turn cancellation all resolve false.
   */
  request(input: ToolApprovalRequest, signal?: AbortSignal): Promise<boolean> {
    const sessionKey = this.key(input.agentId, input.serverId, input.tool, input.args);
    const usesLeft = this.sessionApproved.get(sessionKey) ?? 0;
    if (usesLeft > 0) {
      if (usesLeft === 1) this.sessionApproved.delete(sessionKey);
      else this.sessionApproved.set(sessionKey, usesLeft - 1);
      return Promise.resolve(true);
    }
    if (signal?.aborted) return Promise.resolve(false);
    // Approval-flood guard: an unbounded queue of prompts (each with a timer)
    // is itself the attack on the person's attention. Refuse, do not queue.
    if (this.pending.size >= MAX_PENDING_APPROVALS) return Promise.resolve(false);
    const id = newId('approval');
    const at = this.clock();
    const preview = argsPreview(input.args);
    const view: ToolApprovalView = {
      id,
      agentId: input.agentId,
      serverId: input.serverId,
      tool: input.tool,
      argsPreview: preview.text,
      argsTruncated: preview.truncated,
      ...(preview.full !== undefined ? { argsFull: preview.full } : {}),
      sessionAllowed: sessionApprovalAllowed(input.serverId, input.tool, preview.truncated),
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
      this.pending.set(id, { view, args: input.args, settle, timer, onAbort, ...(signal ? { signal } : {}) });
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
    if (decision === 'session' && entry.view.sessionAllowed) {
      this.sessionApproved.set(
        this.key(entry.view.agentId, entry.view.serverId, entry.view.tool, entry.args),
        SESSION_APPROVAL_MAX_USES,
      );
    }
    // A 'session' decision on a non-eligible call settles as approve-once:
    // the UI hides the button, and a stale/hostile client cannot widen it.
    entry.settle(decision !== 'deny');
    return true;
  }

  /**
   * Drops session approvals for one server. Removing, disabling or
   * reinstalling a server is a new trust decision about a possibly different
   * binary, so an approval given to the old one must not carry over.
   */
  forgetServer(serverId: string): void {
    for (const key of [...this.sessionApproved.keys()]) {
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
 * Name tokens that say a tool writes, matched on word boundaries only.
 *
 * The list is deliberately conservative and finite: it catches the common
 * write verbs (and their third-person forms) so a server cannot wave a
 * `delete_file` past the approval gate by declaring readOnlyHint, while
 * read-shaped names (`get_settings`, `address_lookup`, `files.read`,
 * `schedule.list`) contain none of these tokens and are not escalated. It is
 * a heuristic, not a proof — a write tool named `frobnicate` still relies on
 * its annotations, and a read tool named `get_post` is escalated until the
 * person trusts it locally. Local policy wins over the server's declaration
 * in both directions that matter: escalation by name, exemption only by the
 * person's own trustedReadOnlyTools.
 */
const WRITE_NAME_TOKENS = new Set([
  'write', 'writes', 'delete', 'deletes', 'remove', 'removes', 'update',
  'updates', 'create', 'creates', 'send', 'sends', 'execute', 'executes',
  'run', 'runs', 'upload', 'uploads', 'move', 'moves', 'rename', 'renames',
  'set', 'sets', 'patch', 'patches', 'post', 'posts', 'put', 'puts',
  'add', 'adds', 'insert', 'inserts', 'edit', 'edits', 'modify', 'modifies',
  'append', 'appends', 'drop', 'drops', 'truncate', 'clear', 'clears',
  'destroy', 'purge', 'overwrite', 'save', 'saves', 'upsert', 'replace',
  'replaces', 'transfer', 'transfers', 'pay', 'pays', 'purchase', 'deploy',
  'publish', 'push', 'pushes', 'grant', 'revoke', 'kill', 'restart',
  'shutdown', 'cancel', 'cancels',
]);

/**
 * Whether a tool name contains a write verb as a whole word.
 *
 * Boundaries are separators (`delete_file`, `files.write`, `send-email`),
 * camelCase humps (`deleteFile`, `sendEmail`, `HTTPPost`), and letter/digit
 * transitions; substrings inside a word never match (`settings` is not
 * `set`, `address` is not `add`, `created_at` is not `create`).
 */
export function toolNameLooksWrite(tool: string): boolean {
  const tokens = tool
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Za-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((token) => token.length > 0)
    .map((token) => token.toLowerCase());
  return tokens.some((token) => WRITE_NAME_TOKENS.has(token));
}

/**
 * Whether a tool needs approval before an agent may call it.
 *
 * MCP annotation defaults are fail-closed: a tool that does not declare
 * itself read-only is assumed able to modify, and a modifying tool that does
 * not declare itself non-destructive is assumed destructive. Annotations are
 * hints the server declares about itself, so they are not the whole policy:
 * a write-named tool needs approval even when it claims readOnly (or
 * non-destructive), because that claim is exactly what a lying or compromised
 * server would make. The one exemption is local: `trustedReadOnly` says the
 * person named this tool in the server's trustedReadOnlyTools. That waives
 * only the name escalation — a tool declaring itself destructive, or
 * declaring nothing, still waits.
 */
export function toolNeedsApproval(
  tool: string,
  annotations: {
    readOnly?: boolean;
    destructive?: boolean;
  } | null | undefined,
  trustedReadOnly = false,
): boolean {
  if (!trustedReadOnly && toolNameLooksWrite(tool)) return true;
  // Contradictory hints fail closed: a tool claiming read-only and
  // destructive at once gets the stricter reading.
  if (annotations?.destructive === true) return true;
  if (annotations?.readOnly === true) return false;
  return annotations?.destructive !== false;
}

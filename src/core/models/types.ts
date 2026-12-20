// Model integration types. A provider is an endpoint speaking a known wire
// protocol; a model binding names one model on one provider.
import type { Identifier } from '../../contracts/domain.ts';

// The binding shape is shared with the host and the renderer, so it lives in the
// contracts layer and is re-exported here where model code expects it.
import type { UsageEntry } from '../../contracts/domain.ts';
export type { AgentModelBinding, ModelTarget } from '../../contracts/domain.ts';

export type WireProtocol = 'openai-chat' | 'anthropic-messages';

export interface ProviderConfig {
  id: Identifier;
  label: string;
  protocol: WireProtocol;
  baseUrl: string;
  /** Secret reference, never the secret itself. Resolved in the host process only. */
  credentialRef: string | null;
  /** Extra headers a gateway may require. Values are secret refs or literals. */
  headers: Record<string, string>;
  /** Request timeout in milliseconds. */
  timeoutMs: number;
  /** True for providers that run on this machine (no network egress). */
  local: boolean;
  createdAt: number;
}

export interface ModelInfo {
  providerId: Identifier;
  model: string;
  label: string;
  /** Context window in tokens, when the provider documents it. */
  contextWindow: number | null;
  maxOutputTokens: number | null;
  /** Price per 1M input tokens in USD; null when unknown. */
  inputPricePerMTok: number | null;
  outputPricePerMTok: number | null;
}

/** One model-requested function call. `arguments` is the provider's JSON text. */
export interface ChatToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** Tool schema advertised to a model; `inputSchema` is JSON Schema. */
export interface ChatToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** assistant turn that asked for tools */
  toolCalls?: ChatToolCall[];
  /** tool-result turn identity */
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  stop?: string[];
  tools?: ChatToolDefinition[];
}

export interface ChatUsage {
  tokensIn: number;
  tokensOut: number;
  cost: number;
  /** true when cost was computed from a price table rather than reported by the provider */
  costEstimated: boolean;
}

export interface ChatResponse {
  text: string;
  usage: ChatUsage;
  finishReason: string | null;
  model: string;
  raw?: unknown;
  /** tool calls requested instead of (or alongside) a final text answer */
  toolCalls?: ChatToolCall[];
}

export class ModelError extends Error {
  /** stable, machine-readable code the UI can branch on */
  code: 'auth' | 'rate-limit' | 'timeout' | 'network' | 'bad-response' | 'no-credential' | 'configuration' | 'cancelled';
  retryable: boolean;
  /**
   * How long the provider itself said to wait, in milliseconds.
   *
   * Set only when the response carried a window a caller can honour (`Retry-After` and
   * friends). Null means "no time was stated", which is different from zero: a caller
   * that treats null as zero retries immediately, exactly as before, while a named
   * window is an instruction. Carried on the error rather than returned beside it so a
   * caller catching a 429 through any layer still sees the provider's own deadline.
   */
  retryAfterMs: number | null;
  /** Spend already incurred before this failure, so the caller can still charge it. */
  usage?: UsageEntry;
  constructor(code: ModelError['code'], message: string, retryable = false, retryAfterMs: number | null = null) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface CredentialStore {
  get(ref: string): string | null;
  set(ref: string, secret: string): void;
  remove(ref: string): void;
  list(): string[];
  /**
   * True when the store writes secrets somewhere that survives a restart.
   *
   * Declared on the interface rather than sniffed by `instanceof`, because the UI and
   * the log need one honest answer and a custom backend in a test may be neither
   * class. Absent means false: memory only.
   */
  persistent?: boolean;
}

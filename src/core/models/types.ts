// Model integration types. A provider is an endpoint speaking a known wire
// protocol; a model binding names one model on one provider.
import type { Identifier } from '../../contracts/domain.ts';

// The binding shape is shared with the host and the renderer, so it lives in the
// contracts layer and is re-exported here where model code expects it.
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

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  stop?: string[];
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
}

export class ModelError extends Error {
  /** stable, machine-readable code the UI can branch on */
  code: 'auth' | 'rate-limit' | 'timeout' | 'network' | 'bad-response' | 'no-credential' | 'configuration' | 'cancelled';
  retryable: boolean;
  constructor(code: ModelError['code'], message: string, retryable = false) {
    super(message);
    this.code = code;
    this.retryable = retryable;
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

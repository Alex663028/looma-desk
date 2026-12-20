// Unified error classification and HTTP error envelope.
//
// Both HTTP surfaces (local web-server and remote secure-gateway) answer failures
// with the same JSON shape: `{ error, code, ... }`, plus `retryAfterMs` or
// `auditId` when the failure has one. The catalog is the single place that records
// what kind of failure a code is, whether retrying can help, whether the caller can
// do anything about it, and whether it is a security event.
//
// Classifying an error also decides what may cross the network:
// - opt-in displayable mistakes (safeToDisplay) and the surface's own caller errors
//   get 400 bad-request with a bounded message;
// - expected request rejections (HostError, domain validation errors) get 400
//   bad-request with the generic text, never their own message;
// - persistence failures get 507 persistence-failed with the fixed safe message;
// - anything unrecognized is an internal failure: its detail goes to the log only
//   and the caller receives 500 internal-error with the generic text.
import { PersistenceError } from './persistence-error.ts';
import { HostError } from './host-error.ts';
import { BodyTooLargeError, displayableError } from './http-util.ts';
import { WorktreeError } from '../core/agents/worktree-manager.ts';
import { SkillRegistryError } from '../core/capabilities/skill-registry.ts';
import { GroupEngineError } from '../core/conversation/group-engine.ts';
import { SessionRefError } from '../core/conversation/session-refs.ts';
import { BudgetExceededError } from '../core/ledger/budget-ledger.ts';
import { CredentialError } from '../core/models/credentials.ts';
import { RateWindowError } from '../core/models/rate-windows.ts';
import { RegistryError } from '../core/models/registry.ts';
import { ModelError } from '../core/models/types.ts';
import { ManifestError } from '../core/plugins/manifest.ts';
import { PluginError } from '../core/plugins/plugin-adapter.ts';
import { DeviceRegistryError } from '../core/remote/device-registry.ts';
import { PairingError } from '../core/remote/pairing.ts';
import { RosterError } from '../core/roster/agent-roster.ts';
import { TriggerError } from '../core/triggers/trigger-store.ts';

/** Machine-readable error codes carried in the `code` field of every error body. */
export const ERROR_CODES = Object.freeze({
  BAD_REQUEST: 'bad-request',
  UNAUTHORIZED: 'unauthorized',
  FORBIDDEN: 'forbidden',
  PAIRING_REJECTED: 'pairing-rejected',
  CAPABILITY_NOT_GRANTED: 'capability-not-granted',
  NOT_FOUND: 'not-found',
  METHOD_NOT_ALLOWED: 'method-not-allowed',
  RATE_LIMITED: 'rate-limited',
  PAYLOAD_TOO_LARGE: 'payload-too-large',
  PERSISTENCE_FAILED: 'persistence-failed',
  UPSTREAM_FAILED: 'upstream-failed',
  SERVICE_UNAVAILABLE: 'service-unavailable',
  INTERNAL_ERROR: 'internal-error',
} as const);

export type ErrorCode = typeof ERROR_CODES[keyof typeof ERROR_CODES];

export type ErrorCategory =
  | 'validation'
  | 'authentication'
  | 'authorization'
  | 'rate-limit'
  | 'not-found'
  | 'persistence'
  | 'upstream'
  | 'unavailable'
  | 'internal';

export interface ErrorSpec {
  /** HTTP status the surfaces answer with for this code. */
  readonly status: number;
  readonly category: ErrorCategory;
  /** Retrying the same request later can succeed. */
  readonly retryable: boolean;
  /** The caller can change something to resolve it. */
  readonly userActionable: boolean;
  /** The failure is authentication/authorization or rate-limit relevant. */
  readonly security: boolean;
}

/** One catalog entry per code: status, category and the three caller-facing flags. */
export const ERROR_CATALOG: Readonly<Record<ErrorCode, ErrorSpec>> = Object.freeze({
  [ERROR_CODES.BAD_REQUEST]: Object.freeze({
    status: 400, category: 'validation', retryable: false, userActionable: true, security: false,
  }),
  [ERROR_CODES.UNAUTHORIZED]: Object.freeze({
    status: 401, category: 'authentication', retryable: false, userActionable: true, security: true,
  }),
  [ERROR_CODES.FORBIDDEN]: Object.freeze({
    status: 403, category: 'authorization', retryable: false, userActionable: false, security: true,
  }),
  [ERROR_CODES.PAIRING_REJECTED]: Object.freeze({
    status: 403, category: 'authentication', retryable: false, userActionable: true, security: true,
  }),
  [ERROR_CODES.CAPABILITY_NOT_GRANTED]: Object.freeze({
    status: 403, category: 'authorization', retryable: false, userActionable: true, security: true,
  }),
  [ERROR_CODES.NOT_FOUND]: Object.freeze({
    status: 404, category: 'not-found', retryable: false, userActionable: true, security: false,
  }),
  [ERROR_CODES.METHOD_NOT_ALLOWED]: Object.freeze({
    status: 405, category: 'validation', retryable: false, userActionable: true, security: false,
  }),
  [ERROR_CODES.RATE_LIMITED]: Object.freeze({
    status: 429, category: 'rate-limit', retryable: true, userActionable: true, security: true,
  }),
  [ERROR_CODES.PAYLOAD_TOO_LARGE]: Object.freeze({
    status: 413, category: 'validation', retryable: false, userActionable: true, security: false,
  }),
  [ERROR_CODES.PERSISTENCE_FAILED]: Object.freeze({
    status: 507, category: 'persistence', retryable: true, userActionable: true, security: false,
  }),
  [ERROR_CODES.UPSTREAM_FAILED]: Object.freeze({
    status: 502, category: 'upstream', retryable: true, userActionable: false, security: false,
  }),
  [ERROR_CODES.SERVICE_UNAVAILABLE]: Object.freeze({
    status: 503, category: 'unavailable', retryable: true, userActionable: true, security: false,
  }),
  [ERROR_CODES.INTERNAL_ERROR]: Object.freeze({
    status: 500, category: 'internal', retryable: false, userActionable: false, security: false,
  }),
});

const STATUS_CODES: Readonly<Record<number, ErrorCode>> = Object.freeze({
  400: ERROR_CODES.BAD_REQUEST,
  401: ERROR_CODES.UNAUTHORIZED,
  403: ERROR_CODES.FORBIDDEN,
  404: ERROR_CODES.NOT_FOUND,
  405: ERROR_CODES.METHOD_NOT_ALLOWED,
  413: ERROR_CODES.PAYLOAD_TOO_LARGE,
  429: ERROR_CODES.RATE_LIMITED,
  500: ERROR_CODES.INTERNAL_ERROR,
  502: ERROR_CODES.UPSTREAM_FAILED,
  503: ERROR_CODES.SERVICE_UNAVAILABLE,
  507: ERROR_CODES.PERSISTENCE_FAILED,
});

/** Code for an HTTP status already chosen by a helper (auth decisions, webhook checks). */
export function errorCodeForStatus(status: number): ErrorCode {
  return STATUS_CODES[status] ?? ERROR_CODES.INTERNAL_ERROR;
}

/** Error response envelope shared by the local API, webhooks and the secure gateway. */
export interface ErrorBody {
  error: string;
  code: ErrorCode;
  /** Optional safe supplemental text; never a raw exception message. */
  detail?: string;
  retryAfterMs?: number;
  auditId?: string;
  [key: string]: unknown;
}

/** Builds the envelope. `error` and `code` always win over anything in `extra`. */
export function errorBody(code: ErrorCode, message: string, extra: Record<string, unknown> = {}): ErrorBody {
  return { ...extra, error: message, code };
}

/** Longest caller-facing text produced from an exception message. */
const MAX_CALLER_MESSAGE = 400;

function boundedCallerMessage(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const message = error.message.trim();
  if (!message) return null;
  return message.length > MAX_CALLER_MESSAGE
    ? `${message.slice(0, MAX_CALLER_MESSAGE - 1)}…`
    : message;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Domain errors raised by validation in the host/core layers. They describe a
 * mistake in the request, but their text was never opted in to being displayed,
 * so they keep the generic bad-request message established by the HTTP surfaces.
 */
export function isKnownRequestError(error: unknown): boolean {
  return error instanceof HostError
    || error instanceof ModelError
    || error instanceof TriggerError
    || error instanceof RosterError
    || error instanceof RegistryError
    || error instanceof WorktreeError
    || error instanceof ManifestError
    || error instanceof PluginError
    || error instanceof GroupEngineError
    || error instanceof CredentialError
    || error instanceof SkillRegistryError
    || error instanceof SessionRefError
    || error instanceof RateWindowError
    || error instanceof PairingError
    || error instanceof DeviceRegistryError
    || error instanceof BudgetExceededError;
}

export interface ClassifyErrorOptions {
  /**
   * Caller mistakes whose own (bounded) message may be shown with 400 bad-request.
   * Only surface-level request parser errors belong here; never internal failures.
   */
  isCallerError?: (error: unknown) => boolean;
  /**
   * Expected request rejections whose own message must stay in the log. The caller
   * receives 400 bad-request with `genericMessage`.
   */
  isRequestError?: (error: unknown) => boolean;
  /** Fixed text used when a request or internal failure's message is withheld. */
  genericMessage?: string;
}

export interface ClassifiedError {
  code: ErrorCode;
  status: number;
  /** Text safe to return to the caller. */
  message: string;
  /** True when the error's own detail was withheld and belongs in the log only. */
  withheld: boolean;
  /** Original detail for the log; never return this to a caller. */
  logDetail: string;
}

/** Maps any thrown value to a catalog code, HTTP status and caller-safe message. */
export function classifyError(error: unknown, options: ClassifyErrorOptions = {}): ClassifiedError {
  const generic = options.genericMessage ?? 'request failed';
  if (error instanceof BodyTooLargeError) {
    return {
      code: ERROR_CODES.PAYLOAD_TOO_LARGE,
      status: ERROR_CATALOG[ERROR_CODES.PAYLOAD_TOO_LARGE].status,
      message: 'request body too large',
      withheld: false,
      logDetail: errorDetail(error),
    };
  }
  if (error instanceof PersistenceError) {
    return {
      code: ERROR_CODES.PERSISTENCE_FAILED,
      status: ERROR_CATALOG[ERROR_CODES.PERSISTENCE_FAILED].status,
      message: error.message,
      withheld: false,
      logDetail: `${error.channel}: ${error.detail}`,
    };
  }
  const displayable = displayableError(error);
  if (displayable !== null) {
    return {
      code: ERROR_CODES.BAD_REQUEST,
      status: ERROR_CATALOG[ERROR_CODES.BAD_REQUEST].status,
      message: displayable,
      withheld: false,
      logDetail: errorDetail(error),
    };
  }
  if (options.isCallerError?.(error)) {
    return {
      code: ERROR_CODES.BAD_REQUEST,
      status: ERROR_CATALOG[ERROR_CODES.BAD_REQUEST].status,
      message: boundedCallerMessage(error) ?? generic,
      withheld: false,
      logDetail: errorDetail(error),
    };
  }
  if (isKnownRequestError(error) || options.isRequestError?.(error)) {
    return {
      code: ERROR_CODES.BAD_REQUEST,
      status: ERROR_CATALOG[ERROR_CODES.BAD_REQUEST].status,
      message: generic,
      withheld: true,
      logDetail: errorDetail(error),
    };
  }
  return {
    code: ERROR_CODES.INTERNAL_ERROR,
    status: ERROR_CATALOG[ERROR_CODES.INTERNAL_ERROR].status,
    message: generic,
    withheld: true,
    logDetail: errorDetail(error),
  };
}

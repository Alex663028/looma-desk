// Reading a provider's own deadline out of a response.
//
// Every wire dialect names this differently and none of it was read before: a 429
// arrived as "rate-limit, retryable" with the provider's actual instruction thrown away
// with the response body's first 300 characters. This module turns the headers into one
// number, and returns null when the provider did not say — a distinction that matters,
// because "no window" must keep the old immediate-retry behaviour rather than inventing
// a delay.
//
// Supported, in the order a value is trusted:
//
//   retry-after-ms                 milliseconds (OpenAI-compatible proxies)
//   retry-after                    seconds, or an HTTP date
//   ratelimit-reset                delta seconds (IETF draft)
//   any *ratelimit*reset* header   a timestamp or a duration: `x-ratelimit-reset-requests:
//                                  6m0s`, `anthropic-ratelimit-tokens-reset: 2026-...Z`
//
// The last group is scanned rather than listed: providers keep adding names, and a
// missing name must not silently mean "no window". When several of them are present the
// latest end wins — the provider told us that at least one limit stays exhausted until
// then, and we cannot tell which limit we hit.
import type { RateWindowSource } from '../../contracts/domain.ts';

/**
 * The part of `Headers` this module needs.
 *
 * Structural so a test needs no fetch, and deliberately without an index signature:
 * `Headers` has none, and requiring one would make the real type unusable here.
 */
export interface HeaderSource {
  get(name: string): string | null;
}

export interface ParsedWindow {
  /** epoch ms after which the provider is willing to answer again */
  until: number;
  source: RateWindowSource;
  /** the header the number came from, for the log and the interface */
  header: string;
}

/** Headers checked when the source is not enumerable (a plain stub in a test). */
const KNOWN_RESET_HEADERS = [
  'ratelimit-reset',
  'x-ratelimit-reset-requests',
  'x-ratelimit-reset-tokens',
  'x-ratelimit-reset-credits',
  'anthropic-ratelimit-requests-reset',
  'anthropic-ratelimit-tokens-reset',
  'anthropic-ratelimit-input-tokens-reset',
  'anthropic-ratelimit-output-tokens-reset',
];

/**
 * A duration in the form providers actually send: `120`, `1.5s`, `6m0s`, `100ms`,
 * `2h30m`. Go-style compound durations are common (OpenAI's legacy headers use them),
 * so the parser walks the string rather than matching one unit.
 */
export function parseDurationMs(value: string): number | null {
  const text = value.trim().toLowerCase();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  const unitMs: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  let total = 0;
  let cursor = 0;
  // Anchored at the cursor rather than matched globally: "6m0sx" must be rejected, not
  // read as the prefix "6m0s". An unknown format becoming a number is how a window
  // silently becomes wrong instead of absent.
  while (cursor < text.length) {
    const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)/.exec(text.slice(cursor));
    if (!match) return null;
    total += Number(match[1]) * unitMs[match[2]!]!;
    cursor += match[0].length;
  }
  return total;
}

/**
 * A value that may be a duration, a delta in seconds, or an absolute timestamp.
 *
 * The magnitude decides for bare numbers: a unix value below 1e12 cannot be epoch
 * milliseconds, and one above 1e9 cannot be a plausible number of seconds to wait
 * (~31 years), so each threshold is unambiguous inside the range providers use.
 */
export function parseMomentMs(value: string, at: number): number | null {
  const text = value.trim();
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) {
    const n = Number(text);
    if (n >= 1e12) return n;
    if (n >= 1e9) return n * 1000;
    return at + n * 1000;
  }
  // A duration that carries units is a delta; anything else may be a date.
  const duration = parseDurationMs(text);
  if (duration !== null) return at + duration;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parses one header value that may hold several folded copies.
 *
 * `fetch` joins repeated headers of the same name into `"a, b"`. The whole value is tried
 * first, because an HTTP date contains its own comma; only when that fails is the value
 * split, and then only at commas that begin a weekday or a number, so the comma inside
 * "Wed, 21 Oct ..." is left where it is.
 */
function parseMomentCandidates(value: string, at: number): number[] {
  const whole = parseMomentMs(value, at);
  if (whole !== null) return [whole];
  const parts = value.split(/,\s*(?=(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),|\d)/);
  if (parts.length < 2) return [];
  const out: number[] = [];
  for (const part of parts) {
    const parsed = parseMomentMs(part, at);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

function enumerate(source: HeaderSource): [string, string][] {
  const iterable = source as unknown as Iterable<[string, string]>;
  if (typeof (iterable as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function') {
    const out: [string, string][] = [];
    for (const entry of iterable) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      out.push([String(entry[0]).toLowerCase(), String(entry[1])]);
    }
    if (out.length > 0) return out;
  }
  const out: [string, string][] = [];
  for (const name of KNOWN_RESET_HEADERS) {
    const value = source.get(name);
    if (typeof value === 'string') out.push([name, value]);
  }
  return out;
}

/**
 * The window a response states, or null when it states none.
 *
 * `at` is the moment the response arrived, used to turn a delta into an instant. A
 * window that ends at or before `at` is not a window: `Retry-After: 0` means "go now".
 */
export function parseRateLimitWindow(headers: HeaderSource, at: number): ParsedWindow | null {
  const ms = headers.get('retry-after-ms');
  if (typeof ms === 'string' && ms.trim()) {
    const value = Number(ms.trim());
    if (Number.isFinite(value) && at + value > at) {
      return { until: at + value, source: 'retry-after-ms', header: 'retry-after-ms' };
    }
  }

  const retryAfter = headers.get('retry-after');
  if (typeof retryAfter === 'string' && retryAfter.trim()) {
    const days = Number(retryAfter.trim());
    // A bare number from `Retry-After` is seconds, never milliseconds: the standard says
    // so, and reading it as milliseconds would shorten a 30-second wait to 30ms.
    const until = Number.isFinite(days) && /^\d+(\.\d+)?$/.test(retryAfter.trim())
      ? at + days * 1000
      : Date.parse(retryAfter.trim());
    if (Number.isFinite(until) && until > at) {
      return { until, source: 'retry-after', header: 'retry-after' };
    }
  }

  let best: ParsedWindow | null = null;
  for (const [name, value] of enumerate(headers)) {
    if (!name.includes('ratelimit') || !name.includes('reset')) continue;
    if (name === 'retry-after-ms' || name === 'retry-after') continue;
    for (const until of parseMomentCandidates(value, at)) {
      if (!Number.isFinite(until) || until <= at) continue;
      const candidate: ParsedWindow = {
        until,
        source: name === 'ratelimit-reset' ? 'ratelimit-reset' : 'ratelimit-reset-header',
        header: name,
      };
      if (!best || candidate.until > best.until) best = candidate;
    }
  }
  return best;
}

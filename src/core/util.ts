import { randomBytes } from 'node:crypto';
import type { Identifier, UsageEntry } from '../contracts/domain.ts';

/**
 * A fresh identifier: `<prefix>-<time>-<random>`.
 *
 * The suffix comes from a cryptographic source, not a counter. A counter plus the
 * clock is trivially predictable — an attacker who observes one id can enumerate the
 * next ones — and that turns identifiers used as capability locators (webhook paths,
 * pairing records, audit rows) into a directory of valid targets. 96 bits of entropy
 * keeps collisions impossible while the readable prefix and time stay useful in logs.
 */
export function newId(prefix: string): Identifier {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(12).toString('base64url')}`;
}

export function now(): number {
  return Date.now();
}

export function fnv1a(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

// CJK script ranges: Extension A, the unified ideographs and compatibility ideographs.
// Chinese is the product's default language, so these ranges are not an afterthought.
const CJK_CLASS = '\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff';
const CJK_PART = new RegExp(`([${CJK_CLASS}]+)`);
const CJK_CHAR = new RegExp(`[${CJK_CLASS}]`, 'g');

/**
 * Rough token count for budgeting, not for billing.
 *
 * Mixed text used to be priced at four characters per token. That is close for
 * English and wrong for Chinese, where a character is roughly a token: a Chinese
 * prompt was undercounted by 2.5–4x, so a cost cap and a context budget were both
 * calibrated too loosely. CJK characters now count as one each and the remaining
 * text keeps the four-characters-per-token rule.
 */
export function estimateTokens(text: string): number {
  const cjk = (text.match(CJK_CHAR) ?? []).length;
  const rest = Math.max(0, text.length - cjk);
  return Math.max(1, cjk + Math.ceil(rest / 4));
}

/**
 * Index terms for memory retrieval.
 *
 * Latin text splits on word boundaries. Chinese has no spaces, and splitting it on
 * punctuation alone produced one token per sentence — so "苹果" could never match
 * "我喜欢吃红苹果". Adjacent character pairs (bigrams) are the cheap standard fix:
 * they keep phrases searchable without a dictionary, and avoid the false positives
 * that single-character terms would create. A one-character run stays a unigram so
 * a single-character query still resolves.
 */
export function tokenize(text: string): string[] {
  const tokens = new Set<string>();
  for (const part of text.toLowerCase().split(CJK_PART)) {
    if (!part) continue;
    if (CJK_PART.test(part)) {
      if (part.length === 1) {
        tokens.add(part);
        continue;
      }
      for (let i = 0; i + 1 < part.length; i += 1) tokens.add(part.slice(i, i + 2));
      continue;
    }
    for (const word of part.split(/[^a-z0-9]+/i)) {
      if (word.length > 1) tokens.add(word);
    }
  }
  return [...tokens];
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function emptyUsage(): UsageEntry {
  return { tokensIn: 0, tokensOut: 0, cost: 0, costEstimated: false };
}

export function addUsage(a: UsageEntry, b: UsageEntry): UsageEntry {
  const known = a.costEstimated === true || b.costEstimated === true;
  return {
    tokensIn: a.tokensIn + b.tokensIn,
    tokensOut: a.tokensOut + b.tokensOut,
    cost: a.cost + b.cost,
    costEstimated: known,
  };
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

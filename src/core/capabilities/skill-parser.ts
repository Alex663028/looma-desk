import type { SkillFrontmatter } from '../../contracts/domain.ts';
import { createHash } from 'node:crypto';

export class SkillDocumentError extends Error {
  reason: string;
  /**
   * Marks this error as safe to show to the caller as-is.
   *
   * The host's HTTP surfaces hide internal error text behind a fixed "request
   * failed" message; a malformed skill document is a caller mistake whose message
   * is composed only of fixed phrases, so it is opted in explicitly instead of
   * loosening the default for every other error.
   */
  readonly safeToDisplay = true;
  constructor(reason: string) {
    super(`Invalid skill document: ${reason}`);
    this.reason = reason;
  }
}

export interface ParsedSkill {
  frontmatter: SkillFrontmatter;
  body: string;
  contentHash: string;
}

const REQUIRED = ['name', 'description', 'version'] as const;
const KNOWN_SCOPES = ['global', 'agent', 'group'] as const;

function parseScalar(raw: string): string | string[] {
  const v = raw.trim();
  if (v.startsWith('[') && v.endsWith(']')) {
    return v.slice(1, -1).split(',').map((s) => unquote(s.trim())).filter(Boolean);
  }
  if (v.includes(',')) return v.split(',').map((s) => unquote(s.trim())).filter(Boolean);
  return unquote(v);
}

function unquote(v: string): string {
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  return v;
}

function asString(v: string | string[] | undefined, field: string): string {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new SkillDocumentError(`field "${field}" must be a non-empty string`);
  }
  return v.trim();
}

function asArray(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

// Minimal, dependency-free frontmatter parser for the project's own skill format.
export function parseSkillDocument(raw: string): ParsedSkill {
  if (typeof raw !== 'string') throw new SkillDocumentError('document must be a string');
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimStart();
  if (!text.startsWith('---\n')) {
    throw new SkillDocumentError('document must start with a "---" frontmatter delimiter');
  }
  const end = text.indexOf('\n---', 4);
  if (end < 0) throw new SkillDocumentError('frontmatter closing "---" delimiter is missing');

  const header = text.slice(4, end);
  const body = text.slice(end + 4).replace(/^\n/, '').trim();
  if (!body) throw new SkillDocumentError('body must not be empty');

  const fields: Record<string, string | string[]> = {};
  for (const line of header.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon < 0) throw new SkillDocumentError(`frontmatter line is not "key: value": ${trimmed}`);
    const key = trimmed.slice(0, colon).trim().toLowerCase();
    fields[key] = parseScalar(trimmed.slice(colon + 1));
  }

  for (const key of REQUIRED) {
    if (fields[key] === undefined) throw new SkillDocumentError(`required field "${key}" is missing`);
  }

  const scopeRaw = asString(fields['scope'] ?? 'global', 'scope');
  if (!KNOWN_SCOPES.includes(scopeRaw as (typeof KNOWN_SCOPES)[number])) {
    throw new SkillDocumentError(`field "scope" must be one of ${KNOWN_SCOPES.join(', ')}`);
  }

  const version = asString(fields['version'], 'version');
  if (!/^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/.test(version)) {
    throw new SkillDocumentError(`field "version" must look like semver, got "${version}"`);
  }

  const frontmatter: SkillFrontmatter = {
    name: asString(fields['name'], 'name'),
    description: asString(fields['description'], 'description'),
    version,
    triggers: asArray(fields['triggers']),
    inputs: asArray(fields['inputs']),
    scope: scopeRaw as SkillFrontmatter['scope'],
    license: asString(fields['license'] ?? 'UNSPECIFIED', 'license'),
  };

  return {
    frontmatter,
    body,
    // A full cryptographic digest keeps version history useful for integrity, not
    // just a 32-bit collision-prone change detector. Existing 8-char rows remain
    // readable; the next content change replaces them with the stronger value.
    contentHash: createHash('sha256').update(text, 'utf8').digest('hex'),
  };
}

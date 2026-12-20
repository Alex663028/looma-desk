// Field-level payload checks shared by the domain handlers.
//
// `validateChannelPayload` in channel-policy.ts proves the payload is a plain JSON
// object; field types are each handler's job. A missing or mistyped field used to
// reach a domain constructor that calls `.trim()` and surface as a 500 internal
// error. These helpers turn that into a displayable 400 that names the field.
import { ChannelPayloadError } from '../channel-policy.ts';

/** Narrows an already envelope-checked payload to a field record. */
export function fieldsOf(payload: unknown): Record<string, unknown> {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {};
}

function invalid(field: string, expected: string): ChannelPayloadError {
  return new ChannelPayloadError(`"${field}" must be ${expected}`);
}

/** A non-empty string field. */
export function requireText(fields: Record<string, unknown>, field: string): string {
  const value = fields[field];
  if (typeof value !== 'string' || !value.trim()) throw invalid(field, 'a non-empty string');
  return value;
}

/** A string field; the empty string is allowed. */
export function requireString(fields: Record<string, unknown>, field: string): string {
  const value = fields[field];
  if (typeof value !== 'string') throw invalid(field, 'a string');
  return value;
}

export function optionalString(fields: Record<string, unknown>, field: string): string | undefined {
  const value = fields[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw invalid(field, 'a string');
  return value;
}

export function optionalNullableString(
  fields: Record<string, unknown>,
  field: string,
): string | null | undefined {
  const value = fields[field];
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string') throw invalid(field, 'a string or null');
  return value;
}

export function optionalBoolean(fields: Record<string, unknown>, field: string): boolean | undefined {
  const value = fields[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw invalid(field, 'true or false');
  return value;
}

export function optionalNumber(fields: Record<string, unknown>, field: string): number | undefined {
  const value = fields[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(field, 'a finite number');
  return value;
}

export function optionalNullableNumber(
  fields: Record<string, unknown>,
  field: string,
): number | null | undefined {
  const value = fields[field];
  if (value === undefined || value === null) return value;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(field, 'a finite number or null');
  return value;
}

export function optionalObject(
  fields: Record<string, unknown>,
  field: string,
): Record<string, unknown> | undefined {
  const value = fields[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(field, 'an object');
  return value as Record<string, unknown>;
}

export function stringArray(fields: Record<string, unknown>, field: string): string[] {
  const value = fields[field];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw invalid(field, 'a list of strings');
  }
  return value as string[];
}

export function optionalStringArray(fields: Record<string, unknown>, field: string): string[] | undefined {
  const value = fields[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw invalid(field, 'a list of strings');
  }
  return value as string[];
}

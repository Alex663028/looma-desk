// Adapter plugin manifests.
//
// A plugin is a separate process, and a manifest is the sentence that says which
// process and what it may do. Everything validated here is a promise the app then
// keeps in front of the person who installed it: the executable it will run, the
// capabilities it claims, and the limits it is held to.
//
// The style is refusing-heavy on purpose. An unknown capability, a bare command or an
// out-of-range timeout is rejected by name instead of being dropped or clamped: a
// plugin loaded with fewer powers than it advertises fails later, in a way nobody can
// attribute to the manifest that was wrong.
import { isUnsafeWorkdir } from '../sandbox.ts';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { PluginManifestFields } from '../../contracts/domain.ts';

/**
 * The host API version this build speaks.
 *
 * A plugin that names a different one is refused rather than tried: a newer plugin
 * may reasonably expect a message kind this build never sends, and "it sort of
 * worked" is worse than a sentence naming both numbers.
 */
export const PLUGIN_PROTOCOL_VERSION = 1;

/** The closed set of capabilities a plugin may declare. */
export const PLUGIN_CAPABILITIES = ['chat', 'streaming:delta', 'session:resume'] as const;
export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

/** Numeric ranges, named so a message can quote the limit that was broken. */
export const PLUGIN_LIMITS = {
  minTimeoutMs: 1_000,
  maxTimeoutMs: 120_000,
  defaultTimeoutMs: 60_000,
  minOutputBytes: 4 * 1024,
  maxOutputBytes: 8 * 1024 * 1024,
  defaultOutputBytes: 1024 * 1024,
  maxArgs: 32,
  maxArgLength: 1_024,
  maxIdLength: 64,
  maxNameLength: 80,
  maxVersionLength: 32,
} as const;

export class ManifestError extends Error {}

/** Lower-case segments joined by a dot or a dash; used in file names and channels. */
const ID_PATTERN = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

const CAPABILITY_SET: ReadonlySet<string> = new Set(PLUGIN_CAPABILITIES);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A string with no C0 control characters; a NUL would truncate an argv entry. */
function hasControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32) return true;
  }
  return false;
}

/**
 * Parses one manifest, or refuses it with every problem at once.
 *
 * Reporting all problems together matters for a hand-written JSON document: fixing
 * them one refusal at a time is how a manifest gets abandoned half-way.
 */
/** `statSync` in a try/catch: a path that vanished between checks is simply "not a directory". */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function parsePluginManifest(raw: unknown): PluginManifestFields {
  const problems: string[] = [];
  if (!isPlainObject(raw)) throw new ManifestError('A plugin manifest must be a JSON object');

  // A manifest a person writes names this `id`; a record read back from the database
  // spells the same field `pluginId`. Accepting both here keeps the revalidation in
  // PluginRegistry.restore from needing its own copy of the rules - and a copy is how
  // the two would drift until a stored row was accepted that an install would refuse.
  const id = raw['id'] ?? raw['pluginId'];
  let pluginId = '';
  if (typeof id !== 'string' || !id.trim()) {
    problems.push('id is required');
  } else if (id.length > PLUGIN_LIMITS.maxIdLength) {
    problems.push(`id is longer than ${PLUGIN_LIMITS.maxIdLength} characters`);
  } else if (!ID_PATTERN.test(id)) {
    problems.push('id must be lower-case words joined by dots or dashes, starting with a letter');
  } else {
    pluginId = id;
  }

  const name = typeof raw['name'] === 'string' ? raw['name'].trim() : '';
  if (!name) problems.push('name is required');
  else if (name.length > PLUGIN_LIMITS.maxNameLength) problems.push(`name is longer than ${PLUGIN_LIMITS.maxNameLength} characters`);

  const version = typeof raw['version'] === 'string' ? raw['version'].trim() : '';
  if (!version) problems.push('version is required');
  else if (version.length > PLUGIN_LIMITS.maxVersionLength || !VERSION_PATTERN.test(version)) {
    problems.push('version must look like 1.2.3');
  }

  const api = raw['api'];
  if (typeof api !== 'number' || !Number.isInteger(api)) {
    problems.push(`api is required and must be a whole number; this build speaks API ${PLUGIN_PROTOCOL_VERSION}`);
  } else if (api !== PLUGIN_PROTOCOL_VERSION) {
    problems.push(`this plugin speaks API ${api}; this build speaks API ${PLUGIN_PROTOCOL_VERSION}`);
  }

  const command = typeof raw['command'] === 'string' ? raw['command'].trim() : '';
  if (!command) {
    problems.push('command is required');
  } else if (hasControlCharacters(command)) {
    problems.push('command contains a control character');
  } else if (!isAbsolute(command)) {
    // A bare name is resolved against whatever PATH happens to hold at launch, so the
    // same manifest can run a different program tomorrow. Naming that here is cheaper
    // than debugging it later.
    problems.push('command must be an absolute path; a bare name would depend on PATH order');
  } else if (!existsSync(command)) {
    problems.push(`command does not exist: ${command}`);
  }

  const argsRaw = raw['args'];
  const args: string[] = [];
  if (argsRaw !== undefined) {
    if (!Array.isArray(argsRaw)) {
      problems.push('args must be an array of strings');
    } else if (argsRaw.length > PLUGIN_LIMITS.maxArgs) {
      problems.push(`args may hold at most ${PLUGIN_LIMITS.maxArgs} entries`);
    } else {
      for (const [index, arg] of argsRaw.entries()) {
        if (typeof arg !== 'string') {
          problems.push(`args[${index}] is not a string`);
          continue;
        }
        if (arg.length > PLUGIN_LIMITS.maxArgLength) {
          problems.push(`args[${index}] is longer than ${PLUGIN_LIMITS.maxArgLength} characters`);
          continue;
        }
        if (hasControlCharacters(arg)) {
          problems.push(`args[${index}] contains a control character`);
          continue;
        }
        args.push(arg);
      }
    }
  }

  const workdirRaw = raw['workdir'];
  let workdir: string | null = null;
  if (workdirRaw !== undefined && workdirRaw !== null) {
    if (typeof workdirRaw !== 'string' || !workdirRaw.trim()) {
      problems.push('workdir must be an absolute path when it is given');
    } else if (!isAbsolute(workdirRaw)) {
      problems.push('workdir must be an absolute path');
    } else if (!isDirectory(workdirRaw)) {
      problems.push(`workdir is not a directory: ${workdirRaw}`);
    } else if (isUnsafeWorkdir(workdirRaw)) {
      // A workdir at or above home would be bound back into the sandbox
      // read-write, silently cancelling the isolation the toggle promises.
      problems.push('workdir must not be the home or temp directory, an ancestor of either, or a filesystem root');
    } else {
      workdir = workdirRaw;
    }
  }

  const capabilitiesRaw = raw['capabilities'];
  const capabilities: string[] = [];
  if (capabilitiesRaw === undefined) {
    problems.push('capabilities is required and must include "chat"');
  } else if (!Array.isArray(capabilitiesRaw)) {
    problems.push('capabilities must be an array of strings');
  } else {
    for (const capability of capabilitiesRaw) {
      if (typeof capability !== 'string') {
        problems.push('capabilities must be an array of strings');
        break;
      }
      if (!CAPABILITY_SET.has(capability)) {
        problems.push(`unknown capability "${capability}"; this build supports ${PLUGIN_CAPABILITIES.join(', ')}`);
        continue;
      }
      if (!capabilities.includes(capability)) capabilities.push(capability);
    }
    if (!capabilities.includes('chat')) {
      problems.push('capabilities must include "chat"; an adapter that cannot answer a turn has nothing to do here');
    }
  }

  const timeoutMs = integerIn(raw['timeoutMs'], PLUGIN_LIMITS.minTimeoutMs, PLUGIN_LIMITS.maxTimeoutMs);
  if (raw['timeoutMs'] !== undefined && timeoutMs === null) {
    problems.push(`timeoutMs must be a whole number of milliseconds between ${PLUGIN_LIMITS.minTimeoutMs} and ${PLUGIN_LIMITS.maxTimeoutMs}`);
  }

  const maxOutputBytes = integerIn(raw['maxOutputBytes'], PLUGIN_LIMITS.minOutputBytes, PLUGIN_LIMITS.maxOutputBytes);
  if (raw['maxOutputBytes'] !== undefined && maxOutputBytes === null) {
    problems.push(`maxOutputBytes must be a whole number of bytes between ${PLUGIN_LIMITS.minOutputBytes} and ${PLUGIN_LIMITS.maxOutputBytes}`);
  }

  if (problems.length > 0) throw new ManifestError(problems.join('; '));

  return {
    pluginId,
    name,
    version,
    api: PLUGIN_PROTOCOL_VERSION,
    command,
    args,
    workdir,
    capabilities,
    timeoutMs: timeoutMs ?? PLUGIN_LIMITS.defaultTimeoutMs,
    maxOutputBytes: maxOutputBytes ?? PLUGIN_LIMITS.defaultOutputBytes,
  };
}

function integerIn(value: unknown, min: number, max: number): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < min || value > max) return null;
  return value;
}

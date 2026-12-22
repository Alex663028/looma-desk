// MCP server declarations.
//
// A server is a separate process speaking JSON-RPC over stdio, and this manifest is
// the sentence that says which process, what it may see, and how long one request
// may take. The style is refusing-heavy on purpose: a bare command, a malformed
// environment entry or an out-of-range timeout is rejected by name instead of being
// silently dropped, because a server that starts with less than it advertised fails
// later in a way nobody can attribute to the declaration that was wrong.
import { existsSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { McpServerManifestFields } from '../../contracts/domain.ts';
import { isLaunchHijackingName } from '../child-env.ts';
import { isUnsafeWorkdir } from '../sandbox.ts';

export const MCP_LIMITS = {
  minTimeoutMs: 1_000,
  maxTimeoutMs: 120_000,
  defaultTimeoutMs: 30_000,
  maxArgs: 32,
  maxArgLength: 1_024,
  maxIdLength: 64,
  maxNameLength: 80,
  maxEnvEntries: 32,
  maxEnvKeyLength: 128,
  maxEnvValueLength: 4_096,
} as const;

export class McpManifestError extends Error {
  readonly safeToDisplay = true;
  constructor(message: string) {
    super(message);
    this.name = 'McpManifestError';
  }
}

const ID_PATTERN = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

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

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function integerIn(value: unknown, min: number, max: number): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < min || value > max) return null;
  return value;
}

/**
 * Parses one MCP server declaration, or refuses it with every problem at once.
 *
 * Report-all matters for a hand-written JSON document: fixing problems one refusal at
 * a time is how a configuration gets abandoned half-way. Both `id` (what a person
 * writes) and `serverId` (what a stored record carries) are accepted so revalidation
 * on restore uses the same rules as an install.
 */
export function parseMcpManifest(raw: unknown): McpServerManifestFields {
  const problems: string[] = [];
  if (!isPlainObject(raw)) throw new McpManifestError('An MCP server configuration must be a JSON object');

  const idRaw = raw['id'] ?? raw['serverId'];
  let serverId = '';
  if (typeof idRaw !== 'string' || !idRaw.trim()) {
    problems.push('id is required');
  } else if (idRaw.length > MCP_LIMITS.maxIdLength) {
    problems.push(`id is longer than ${MCP_LIMITS.maxIdLength} characters`);
  } else if (!ID_PATTERN.test(idRaw)) {
    problems.push('id must be lower-case words joined by dots or dashes, starting with a letter');
  } else {
    serverId = idRaw;
  }

  let name = serverId;
  if (raw['name'] !== undefined) {
    if (typeof raw['name'] !== 'string' || !raw['name'].trim()) {
      problems.push('name must be a non-empty string when it is given');
    } else {
      name = raw['name'].trim();
      if (name.length > MCP_LIMITS.maxNameLength) {
        problems.push(`name is longer than ${MCP_LIMITS.maxNameLength} characters`);
      }
    }
  }

  const command = typeof raw['command'] === 'string' ? raw['command'].trim() : '';
  if (!command) {
    problems.push('command is required');
  } else if (hasControlCharacters(command)) {
    problems.push('command contains a control character');
  } else if (!isAbsolute(command)) {
    problems.push('command must be an absolute path; a bare name would depend on PATH order');
  } else if (!existsSync(command)) {
    problems.push(`command does not exist: ${command}`);
  }

  const argsRaw = raw['args'];
  const args: string[] = [];
  if (argsRaw !== undefined) {
    if (!Array.isArray(argsRaw)) {
      problems.push('args must be an array of strings');
    } else if (argsRaw.length > MCP_LIMITS.maxArgs) {
      problems.push(`args may hold at most ${MCP_LIMITS.maxArgs} entries`);
    } else {
      for (const [index, arg] of argsRaw.entries()) {
        if (typeof arg !== 'string') {
          problems.push(`args[${index}] is not a string`);
          continue;
        }
        if (arg.length > MCP_LIMITS.maxArgLength) {
          problems.push(`args[${index}] is longer than ${MCP_LIMITS.maxArgLength} characters`);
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
      problems.push('workdir must not be the home directory, an ancestor of it, or a filesystem root');
    } else {
      workdir = workdirRaw;
    }
  }

  const envRaw = raw['env'];
  const env: Record<string, string> = {};
  if (envRaw !== undefined) {
    if (!isPlainObject(envRaw)) {
      problems.push('env must be an object of string values');
    } else {
      const entries = Object.entries(envRaw);
      if (entries.length > MCP_LIMITS.maxEnvEntries) {
        problems.push(`env may hold at most ${MCP_LIMITS.maxEnvEntries} entries`);
      } else {
        for (const [key, value] of entries) {
          if (!ENV_KEY_PATTERN.test(key) || key.length > MCP_LIMITS.maxEnvKeyLength) {
            problems.push(`env key "${key.slice(0, 40)}" is not a valid variable name`);
          } else if (isLaunchHijackingName(key)) {
            // PATH/COMSPEC/NODE_OPTIONS and friends change which code runs, not
            // what it sees; a manifest may not repoint its own approved command.
            problems.push(`env.${key} may not be set by a manifest; it changes how the command is launched`);
            continue;
          }
          if (typeof value !== 'string') {
            problems.push(`env.${key} must be a string`);
            continue;
          }
          if (value.length > MCP_LIMITS.maxEnvValueLength) {
            problems.push(`env.${key} is longer than ${MCP_LIMITS.maxEnvValueLength} characters`);
            continue;
          }
          if (value.includes('\0')) {
            problems.push(`env.${key} contains a NUL character`);
            continue;
          }
          env[key] = value;
        }
      }
    }
  }

  const timeoutMs = integerIn(raw['timeoutMs'], MCP_LIMITS.minTimeoutMs, MCP_LIMITS.maxTimeoutMs);
  if (raw['timeoutMs'] !== undefined && timeoutMs === null) {
    problems.push(`timeoutMs must be a whole number of milliseconds between ${MCP_LIMITS.minTimeoutMs} and ${MCP_LIMITS.maxTimeoutMs}`);
  }

  if (problems.length > 0) throw new McpManifestError(problems.join('; '));

  return {
    serverId,
    name,
    command,
    args,
    workdir,
    env,
    timeoutMs: timeoutMs ?? MCP_LIMITS.defaultTimeoutMs,
  };
}

// MCP server declarations.
//
// A server is either a separate process speaking JSON-RPC over stdio or a remote
// endpoint speaking Streamable HTTP, and this manifest is the sentence that says
// which one, what it may see, and how long one request may take. The two transports
// are exclusive: a declaration naming both is refused rather than half-honoured. The style is refusing-heavy on purpose: a bare command, a malformed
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
  maxUrlLength: 2_048,
  maxHeaderEntries: 16,
  maxHeaderNameLength: 128,
  maxHeaderValueLength: 4_096,
  maxTrustedReadOnlyTools: 64,
  maxToolNameLength: 128,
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
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** Headers the client itself owns; a manifest may not spoof the protocol framing. */
const RESERVED_HEADERS = new Set([
  'accept', 'content-type', 'content-length', 'host', 'mcp-session-id',
  'mcp-protocol-version', 'connection', 'transfer-encoding',
]);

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

  // Transport: absent reads as stdio so records stored before HTTP existed keep
  // working. A url without an explicit transport is taken as the declaration of
  // intent it plainly is; naming both transports' fields is a conflict either way.
  const transportRaw = raw['transport'];
  const urlRaw = typeof raw['url'] === 'string' ? raw['url'].trim() : '';
  let transport: 'stdio' | 'http' = 'stdio';
  if (transportRaw !== undefined) {
    if (transportRaw === 'stdio' || transportRaw === 'http') {
      transport = transportRaw;
    } else {
      problems.push('transport must be "stdio" or "http"');
    }
  } else if (urlRaw) {
    transport = 'http';
  }
  const isHttp = transport === 'http';

  const command = typeof raw['command'] === 'string' ? raw['command'].trim() : '';
  if (isHttp) {
    if (command) {
      problems.push('command must not be given for an http server; a declaration names one transport');
    }
  } else if (!command) {
    problems.push('command is required');
  } else if (hasControlCharacters(command)) {
    problems.push('command contains a control character');
  } else if (!isAbsolute(command)) {
    problems.push('command must be an absolute path; a bare name would depend on PATH order');
  } else if (!existsSync(command)) {
    problems.push(`command does not exist: ${command}`);
  }

  let url: string | null = null;
  if (isHttp) {
    if (!urlRaw) {
      problems.push('url is required for an http server');
    } else if (urlRaw.length > MCP_LIMITS.maxUrlLength) {
      problems.push(`url is longer than ${MCP_LIMITS.maxUrlLength} characters`);
    } else if (hasControlCharacters(urlRaw)) {
      problems.push('url contains a control character');
    } else {
      let parsed: URL | null = null;
      try {
        parsed = new URL(urlRaw);
      } catch {
        problems.push('url is not a valid URL');
      }
      if (parsed) {
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          problems.push('url must use http or https');
        } else if (parsed.username || parsed.password) {
          // Credentials belong in headers, where they are sealed and withheld from
          // the renderer; a userinfo URL would leak them into every view and log.
          problems.push('url must not carry credentials; put them in headers instead');
        } else if (!parsed.hostname) {
          problems.push('url must name a host');
        } else {
          url = parsed.toString();
        }
      }
    }
  } else if (urlRaw) {
    problems.push('url must not be given for a stdio server; a declaration names one transport');
  }

  const argsRaw = raw['args'];
  const args: string[] = [];
  if (isHttp && argsRaw !== undefined && !(Array.isArray(argsRaw) && argsRaw.length === 0)) {
    problems.push('args must not be given for an http server; there is no local process to pass them to');
  } else if (argsRaw !== undefined) {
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
  if (isHttp && workdirRaw !== undefined && workdirRaw !== null) {
    problems.push('workdir must not be given for an http server; there is no local process to run in it');
  } else if (workdirRaw !== undefined && workdirRaw !== null) {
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

  const envRaw = raw['env'];
  const env: Record<string, string> = {};
  if (isHttp && envRaw !== undefined && !(isPlainObject(envRaw) && Object.keys(envRaw).length === 0)) {
    problems.push('env must not be given for an http server; use headers for credentials');
  } else if (envRaw !== undefined) {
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

  const headersRaw = raw['headers'];
  const headers: Record<string, string> = {};
  if (!isHttp && headersRaw !== undefined && !(isPlainObject(headersRaw) && Object.keys(headersRaw).length === 0)) {
    problems.push('headers must not be given for a stdio server; there is no request to attach them to');
  } else if (headersRaw !== undefined) {
    if (!isPlainObject(headersRaw)) {
      problems.push('headers must be an object of string values');
    } else {
      const entries = Object.entries(headersRaw);
      if (entries.length > MCP_LIMITS.maxHeaderEntries) {
        problems.push(`headers may hold at most ${MCP_LIMITS.maxHeaderEntries} entries`);
      } else {
        for (const [key, value] of entries) {
          if (!HEADER_NAME_PATTERN.test(key) || key.length > MCP_LIMITS.maxHeaderNameLength) {
            problems.push(`header name "${key.slice(0, 40)}" is not a valid header name`);
            continue;
          }
          if (RESERVED_HEADERS.has(key.toLowerCase())) {
            problems.push(`headers.${key} is set by the client and may not be declared`);
            continue;
          }
          if (typeof value !== 'string') {
            problems.push(`headers.${key} must be a string`);
            continue;
          }
          if (value.length > MCP_LIMITS.maxHeaderValueLength) {
            problems.push(`headers.${key} is longer than ${MCP_LIMITS.maxHeaderValueLength} characters`);
            continue;
          }
          if (hasControlCharacters(value)) {
            // A CR/LF in a value is header injection against the remote endpoint.
            problems.push(`headers.${key} contains a control character`);
            continue;
          }
          headers[key] = value;
        }
      }
    }
  }

  // Local trust, declared by the person installing the server — never by the
  // server itself. Naming a tool here waives only the write-named-tool
  // approval escalation (tool-approvals); a tool that declares itself
  // destructive, or declares nothing, still waits for the person.
  const trustedRaw = raw['trustedReadOnlyTools'];
  const trustedReadOnlyTools: string[] = [];
  if (trustedRaw !== undefined) {
    if (!Array.isArray(trustedRaw)) {
      problems.push('trustedReadOnlyTools must be an array of tool names');
    } else if (trustedRaw.length > MCP_LIMITS.maxTrustedReadOnlyTools) {
      problems.push(`trustedReadOnlyTools may hold at most ${MCP_LIMITS.maxTrustedReadOnlyTools} entries`);
    } else {
      for (const [index, entry] of trustedRaw.entries()) {
        if (typeof entry !== 'string' || !entry.trim()) {
          problems.push(`trustedReadOnlyTools[${index}] is not a tool name`);
          continue;
        }
        const toolName = entry.trim();
        if (toolName.length > MCP_LIMITS.maxToolNameLength) {
          problems.push(`trustedReadOnlyTools[${index}] is longer than ${MCP_LIMITS.maxToolNameLength} characters`);
          continue;
        }
        if (hasControlCharacters(toolName)) {
          problems.push(`trustedReadOnlyTools[${index}] contains a control character`);
          continue;
        }
        if (!trustedReadOnlyTools.includes(toolName)) trustedReadOnlyTools.push(toolName);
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
    transport,
    command: isHttp ? '' : command,
    args,
    workdir,
    env,
    url,
    headers,
    trustedReadOnlyTools,
    timeoutMs: timeoutMs ?? MCP_LIMITS.defaultTimeoutMs,
  };
}

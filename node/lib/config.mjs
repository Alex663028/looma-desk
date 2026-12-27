// looma-node configuration: one JSON file, validated strictly at startup.
//
// The daemon refuses to start on a malformed config rather than guessing,
// because every field here is a security boundary: the listen address, the
// bearer token, which tool groups exist, the files root, the schedule
// command whitelist and the Home Assistant credential.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

export const DEFAULT_PORT = 8765;
export const TOOL_GROUPS = ['system', 'files', 'schedule', 'ha'];

export class NodeConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NodeConfigError';
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControl(value) {
  for (const char of value) if ((char.codePointAt(0) ?? 0) < 32) return true;
  return false;
}

/** A fresh config with a random token; only the system group is enabled. */
export function defaultConfig() {
  return {
    listen: { host: '127.0.0.1', port: DEFAULT_PORT },
    token: randomBytes(32).toString('base64url'),
    dataDir: './looma-node-data',
    ipAllowlist: [],
    tools: { system: true, files: false, schedule: false, ha: false },
    files: { root: './shared', maxReadBytes: 262144, maxWriteBytes: 262144 },
    schedule: { commands: {}, maxJobs: 32 },
    ha: { baseUrl: '', token: '' },
    audit: { maxBytes: 1048576 },
  };
}

/**
 * Writes a default config to `path` (mode 0600, never overwriting) and
 * returns it. The caller prints the token exactly once.
 */
export function initConfig(path) {
  if (existsSync(path)) {
    throw new NodeConfigError(`config already exists: ${path} (refusing to overwrite; delete it first to re-init)`);
  }
  const config = defaultConfig();
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return config;
}

function positiveInt(value, fallback, min, max, label, problems) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${label} must be a whole number between ${min} and ${max}`);
    return fallback;
  }
  return value;
}

/**
 * Validates a parsed config object and resolves relative paths against the
 * config file's directory. Throws NodeConfigError listing every problem.
 */
export function validateConfig(raw, configDir) {
  const problems = [];
  if (!isPlainObject(raw)) throw new NodeConfigError('config must be a JSON object');
  const base = defaultConfig();

  const listen = isPlainObject(raw.listen) ? raw.listen : {};
  const host = typeof listen.host === 'string' && listen.host.trim() ? listen.host.trim() : '127.0.0.1';
  if (hasControl(host) || host.length > 255) problems.push('listen.host is not a valid host');
  // Port 0 asks the OS for an ephemeral port; tests use it, operators should not.
  const port = positiveInt(listen.port, DEFAULT_PORT, 0, 65535, 'listen.port', problems);

  const token = typeof raw.token === 'string' ? raw.token : '';
  if (token.length < 24) problems.push('token must be at least 24 characters (run --init to generate one)');
  if (hasControl(token)) problems.push('token contains a control character');

  const dataDirRaw = typeof raw.dataDir === 'string' && raw.dataDir.trim() ? raw.dataDir : base.dataDir;
  const dataDir = isAbsolute(dataDirRaw) ? dataDirRaw : resolve(configDir, dataDirRaw);

  const ipAllowlist = [];
  if (raw.ipAllowlist !== undefined) {
    if (!Array.isArray(raw.ipAllowlist)) problems.push('ipAllowlist must be an array of IP addresses');
    else {
      for (const entry of raw.ipAllowlist) {
        if (typeof entry !== 'string' || !/^[0-9a-fA-F.:]+$/.test(entry)) {
          problems.push(`ipAllowlist entry is not an IP address: ${String(entry).slice(0, 40)}`);
        } else ipAllowlist.push(entry);
      }
    }
  }

  const toolsRaw = isPlainObject(raw.tools) ? raw.tools : {};
  const tools = {};
  for (const group of TOOL_GROUPS) tools[group] = toolsRaw[group] === true;
  for (const key of Object.keys(toolsRaw)) {
    if (!TOOL_GROUPS.includes(key)) problems.push(`tools.${key} is not a known tool group (${TOOL_GROUPS.join(', ')})`);
  }

  const filesRaw = isPlainObject(raw.files) ? raw.files : {};
  const filesRootRaw = typeof filesRaw.root === 'string' && filesRaw.root.trim() ? filesRaw.root : base.files.root;
  const files = {
    root: isAbsolute(filesRootRaw) ? filesRootRaw : resolve(configDir, filesRootRaw),
    maxReadBytes: positiveInt(filesRaw.maxReadBytes, base.files.maxReadBytes, 1024, 16777216, 'files.maxReadBytes', problems),
    maxWriteBytes: positiveInt(filesRaw.maxWriteBytes, base.files.maxWriteBytes, 1024, 16777216, 'files.maxWriteBytes', problems),
  };
  if (tools.files && !existsSync(files.root)) {
    problems.push(`files.root does not exist: ${files.root} (create it or disable the files group)`);
  }

  const scheduleRaw = isPlainObject(raw.schedule) ? raw.schedule : {};
  const commands = {};
  if (scheduleRaw.commands !== undefined) {
    if (!isPlainObject(scheduleRaw.commands)) problems.push('schedule.commands must be an object');
    else {
      for (const [name, spec] of Object.entries(scheduleRaw.commands)) {
        if (!/^[a-z][a-z0-9_-]*$/.test(name)) {
          problems.push(`schedule.commands key "${name.slice(0, 40)}" must be lower-case letters, digits, dashes or underscores`);
          continue;
        }
        if (!isPlainObject(spec) || typeof spec.command !== 'string' || !isAbsolute(spec.command)) {
          problems.push(`schedule.commands.${name}.command must be an absolute path`);
          continue;
        }
        if (!existsSync(spec.command)) {
          problems.push(`schedule.commands.${name}.command does not exist: ${spec.command}`);
          continue;
        }
        const fixedArgs = [];
        if (spec.fixedArgs !== undefined) {
          if (!Array.isArray(spec.fixedArgs) || spec.fixedArgs.some((a) => typeof a !== 'string' || hasControl(a))) {
            problems.push(`schedule.commands.${name}.fixedArgs must be an array of strings without control characters`);
            continue;
          }
          fixedArgs.push(...spec.fixedArgs);
        }
        commands[name] = { command: spec.command, fixedArgs, allowExtraArgs: spec.allowExtraArgs === true };
      }
    }
  }
  const schedule = {
    commands,
    maxJobs: positiveInt(scheduleRaw.maxJobs, base.schedule.maxJobs, 1, 256, 'schedule.maxJobs', problems),
  };
  if (tools.schedule && Object.keys(commands).length === 0) {
    problems.push('tools.schedule is on but schedule.commands is empty; whitelist at least one command');
  }

  const haRaw = isPlainObject(raw.ha) ? raw.ha : {};
  const ha = {
    baseUrl: typeof haRaw.baseUrl === 'string' ? haRaw.baseUrl.replace(/\/+$/, '') : '',
    token: typeof haRaw.token === 'string' ? haRaw.token : '',
  };
  if (tools.ha) {
    let urlOk = false;
    try {
      const url = new URL(ha.baseUrl);
      urlOk = url.protocol === 'http:' || url.protocol === 'https:';
    } catch { urlOk = false; }
    if (!urlOk) problems.push('tools.ha is on but ha.baseUrl is not an http(s) URL');
    if (!ha.token) problems.push('tools.ha is on but ha.token is empty (create a long-lived access token in Home Assistant)');
  }

  const auditRaw = isPlainObject(raw.audit) ? raw.audit : {};
  const audit = { maxBytes: positiveInt(auditRaw.maxBytes, base.audit.maxBytes, 16384, 67108864, 'audit.maxBytes', problems) };

  if (problems.length > 0) throw new NodeConfigError(problems.join('; '));
  return { listen: { host, port }, token, dataDir, ipAllowlist, tools, files, schedule, ha, audit };
}

/** Loads and validates the config at `path`. */
export function loadConfig(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new NodeConfigError(`cannot read config ${path}: ${error.message} (run with --init to create one)`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new NodeConfigError(`config ${path} is not valid JSON`);
  }
  return validateConfig(parsed, dirname(resolve(path)));
}

// The four looma-node tool groups: system, files, schedule, ha.
//
// Each tool declares MCP annotations honestly: read-only tools say so, and
// anything that changes state (file write, schedule add/remove, HA service
// call) is marked destructive so looma's approval gate prompts a human
// before it runs. The node enforces its own boundaries regardless of what
// the client approved: files stay under one root, schedule only runs
// whitelisted commands without a shell, and the HA token never leaves
// this process.
import { spawn } from 'node:child_process';
import {
  closeSync, constants, existsSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, statSync, statfsSync,
  writeFileSync, writeSync,
} from 'node:fs';
import { cpus, freemem, hostname, loadavg, platform, arch, release, totalmem, uptime } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { cronMatches, parseCron } from './cron.mjs';

export class ToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolError';
  }
}

function textResult(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text }], isError: false };
}

function requireString(args, key) {
  const value = args?.[key];
  if (typeof value !== 'string' || !value) throw new ToolError(`${key} is required and must be a non-empty string`);
  return value;
}

// --- system ---------------------------------------------------------------

function diskStatus(path) {
  try {
    const stats = statfsSync(path);
    const total = stats.blocks * stats.bsize;
    const free = stats.bavail * stats.bsize;
    return { path, totalBytes: total, freeBytes: free, usedPercent: total ? Math.round(((total - free) / total) * 1000) / 10 : null };
  } catch {
    return null;
  }
}

function systemStatus(config) {
  const cpuList = cpus();
  return textResult({
    hostname: hostname(),
    platform: platform(),
    arch: arch(),
    kernel: release(),
    nodeVersion: process.version,
    uptimeSeconds: Math.round(uptime()),
    loadAverage: loadavg().map((value) => Math.round(value * 100) / 100),
    cpu: { cores: cpuList.length, model: cpuList[0]?.model ?? 'unknown' },
    memory: { totalBytes: totalmem(), freeBytes: freemem() },
    disk: diskStatus(config.dataDir),
    toolGroups: Object.entries(config.tools).filter(([, on]) => on).map(([group]) => group),
  });
}

// --- files ----------------------------------------------------------------

function filesRoot(config) {
  return realpathSync(config.files.root);
}

/**
 * Resolves a caller-supplied relative path inside the files root, refusing
 * `..` traversal and every symlink below the root.
 *
 * The walk is component by component with `lstat`, never `existsSync` /
 * `realpath` on the whole path: both follow links, so a *dangling* symlink
 * (its target does not exist yet) reads as "does not exist" and the old
 * parent-directory check waved it through — `files.write` then created the
 * link's target outside the root. `lstat` sees the link itself whether or
 * not its target exists, so any symlink component, intermediate or final,
 * dangling or live, pointing inside or outside, is refused. The root itself
 * may be reached through a symlink (it is `realpath`-resolved once, in
 * `filesRoot`); nothing below it may be one.
 *
 * A final component that does not exist is allowed (that is how `files.write`
 * creates a file); a missing intermediate component is not.
 */
function resolveInsideRoot(config, requested) {
  if (typeof requested !== 'string' || !requested) throw new ToolError('path is required');
  if (requested.includes('\0')) throw new ToolError('path contains a NUL character');
  const root = filesRoot(config);
  const candidate = resolve(root, requested);
  if (candidate !== root && !candidate.startsWith(root + sep)) {
    throw new ToolError('path escapes the files root');
  }
  if (candidate === root) return root;
  const components = relative(root, candidate).split(sep).filter((part) => part && part !== '.');
  let current = root;
  for (let index = 0; index < components.length; index += 1) {
    current = join(current, components[index]);
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      if (error?.code === 'ENOENT' && index === components.length - 1) {
        // The leaf does not exist yet; every component above it was checked.
        return candidate;
      }
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        throw new ToolError('parent directory does not exist');
      }
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw new ToolError('path escapes the files root through a symlink');
    }
    if (index < components.length - 1 && !stats.isDirectory()) {
      throw new ToolError('parent directory does not exist');
    }
  }
  // Defence in depth: with no symlink component the real path is the
  // candidate, but if the filesystem disagrees (bind mount, junction the
  // lstat walk did not see as a link) the root boundary still decides.
  const real = realpathSync(candidate);
  if (real !== root && !real.startsWith(root + sep)) {
    throw new ToolError('path escapes the files root through a symlink');
  }
  return candidate;
}

function filesList(config, args) {
  const target = resolveInsideRoot(config, typeof args?.path === 'string' && args.path ? args.path : '.');
  const stats = statSync(target);
  if (!stats.isDirectory()) throw new ToolError('path is not a directory');
  const entries = readdirSync(target, { withFileTypes: true }).slice(0, 500).map((entry) => {
    let size = null;
    try {
      if (entry.isFile()) size = statSync(join(target, entry.name)).size;
    } catch { size = null; }
    return { name: entry.name, kind: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'file', size };
  });
  return textResult({ path: args?.path ?? '.', entries });
}

function filesRead(config, args) {
  const target = resolveInsideRoot(config, requireString(args, 'path'));
  const stats = statSync(target);
  if (!stats.isFile()) throw new ToolError('path is not a file');
  if (stats.size > config.files.maxReadBytes) {
    throw new ToolError(`file is ${stats.size} bytes, over the ${config.files.maxReadBytes} byte read limit`);
  }
  return textResult(readFileSync(target, 'utf8'));
}

function filesWrite(config, args) {
  const requested = requireString(args, 'path');
  const content = args?.content;
  if (typeof content !== 'string') throw new ToolError('content is required and must be a string');
  if (Buffer.byteLength(content, 'utf8') > config.files.maxWriteBytes) {
    throw new ToolError(`content is over the ${config.files.maxWriteBytes} byte write limit`);
  }
  const target = resolveInsideRoot(config, requested);
  // `resolveInsideRoot` refused every symlink component, dangling ones
  // included. `O_NOFOLLOW` (where the platform has it) closes the remaining
  // race: a link swapped in between the check and the open makes the open
  // fail instead of writing through it. Windows has no `O_NOFOLLOW`; there
  // the lstat walk above is the guard.
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC
    | (constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(target, flags, 0o666);
  } catch (error) {
    if (error?.code === 'ELOOP') throw new ToolError('refusing to write through a symlink');
    throw error;
  }
  try {
    writeSync(fd, content, null, 'utf8');
  } finally {
    closeSync(fd);
  }
  return textResult({ path: requested, bytesWritten: Buffer.byteLength(content, 'utf8') });
}

// --- schedule -------------------------------------------------------------

const JOBS_FILE = 'schedule-jobs.json';
const JOB_TIMEOUT_MS = 60000;
const JOB_OUTPUT_CAP = 8192;

export class Scheduler {
  constructor(config, audit) {
    this.config = config;
    this.audit = audit;
    this.jobsPath = join(config.dataDir, JOBS_FILE);
    this.jobs = [];
    this.timer = null;
    this.lastMinuteKey = '';
    mkdirSync(config.dataDir, { recursive: true });
    if (existsSync(this.jobsPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.jobsPath, 'utf8'));
        if (Array.isArray(parsed)) {
          this.jobs = parsed.filter((job) => job && typeof job.id === 'string' && config.schedule.commands[job.command]);
        }
      } catch { this.jobs = []; }
    }
  }

  persist() {
    writeFileSync(this.jobsPath, `${JSON.stringify(this.jobs, null, 2)}\n`, { mode: 0o600 });
  }

  list() {
    return this.jobs.map(({ parsed, ...job }) => job);
  }

  add(args) {
    if (this.jobs.length >= this.config.schedule.maxJobs) {
      throw new ToolError(`schedule already holds the maximum of ${this.config.schedule.maxJobs} jobs`);
    }
    const name = requireString(args, 'name');
    if (name.length > 80) throw new ToolError('name is longer than 80 characters');
    const cron = requireString(args, 'cron');
    const parsed = parseCron(cron);
    const commandName = requireString(args, 'command');
    const spec = this.config.schedule.commands[commandName];
    if (!spec) {
      const allowed = Object.keys(this.config.schedule.commands).join(', ') || '(none)';
      throw new ToolError(`command "${commandName}" is not whitelisted; allowed: ${allowed}`);
    }
    const extraArgs = args?.args ?? [];
    if (!Array.isArray(extraArgs) || extraArgs.some((a) => typeof a !== 'string')) {
      throw new ToolError('args must be an array of strings');
    }
    if (extraArgs.length > 16) throw new ToolError('args may hold at most 16 entries');
    for (const arg of extraArgs) {
      if (arg.length > 512) throw new ToolError('an argument is longer than 512 characters');
      for (const char of arg) if ((char.codePointAt(0) ?? 0) < 32) throw new ToolError('an argument contains a control character');
    }
    if (extraArgs.length > 0 && !spec.allowExtraArgs) {
      throw new ToolError(`command "${commandName}" does not accept extra arguments`);
    }
    const job = {
      id: `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      cron,
      command: commandName,
      args: extraArgs,
      createdAt: new Date().toISOString(),
      lastRunAt: null,
      lastExitCode: null,
      lastOutput: '',
    };
    this.jobs.push({ ...job, parsed });
    this.persist();
    return job;
  }

  remove(args) {
    const id = requireString(args, 'id');
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((job) => job.id !== id);
    if (this.jobs.length === before) throw new ToolError(`no schedule job with id ${id}`);
    this.persist();
    return { removed: id };
  }

  runJob(job) {
    const spec = this.config.schedule.commands[job.command];
    if (!spec) return;
    const child = spawn(spec.command, [...spec.fixedArgs, ...job.args], {
      shell: false,
      windowsHide: true,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', LANG: process.env.LANG ?? 'C.UTF-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const collect = (chunk) => { output = (output + chunk).slice(-JOB_OUTPUT_CAP); };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => child.kill('SIGKILL'), JOB_TIMEOUT_MS);
    timer.unref?.();
    child.on('error', (error) => {
      clearTimeout(timer);
      job.lastRunAt = new Date().toISOString();
      job.lastExitCode = null;
      job.lastOutput = `could not start: ${error.message}`;
      this.persist();
      this.audit.record({ event: 'schedule-run', job: job.id, command: job.command, result: 'start-failed' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      job.lastRunAt = new Date().toISOString();
      job.lastExitCode = code;
      job.lastOutput = output;
      this.persist();
      this.audit.record({ event: 'schedule-run', job: job.id, command: job.command, result: `exit-${code}` });
    });
  }

  tick(now = new Date()) {
    const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    if (minuteKey === this.lastMinuteKey) return;
    this.lastMinuteKey = minuteKey;
    for (const job of this.jobs) {
      if (!job.parsed) {
        try { job.parsed = parseCron(job.cron); } catch { continue; }
      }
      if (cronMatches(job.parsed, now)) this.runJob(job);
    }
  }

  start() {
    this.timer = setInterval(() => this.tick(), 20000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

// --- Home Assistant ---------------------------------------------------------

const HA_TIMEOUT_MS = 10000;
const HA_RESPONSE_CAP = 1048576;

async function haFetch(config, path, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HA_TIMEOUT_MS);
  try {
    const response = await fetch(`${config.ha.baseUrl}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${config.ha.token}`, 'content-type': 'application/json' },
      signal: controller.signal,
    });
    const body = await response.text();
    if (Buffer.byteLength(body, 'utf8') > HA_RESPONSE_CAP) throw new ToolError('Home Assistant response is too large');
    if (!response.ok) throw new ToolError(`Home Assistant answered HTTP ${response.status}`);
    try {
      return JSON.parse(body);
    } catch {
      throw new ToolError('Home Assistant returned a non-JSON response');
    }
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError(`could not reach Home Assistant: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function haStates(config, args) {
  const domain = typeof args?.domain === 'string' ? args.domain : '';
  if (domain && !/^[a-z][a-z0-9_]*$/.test(domain)) throw new ToolError('domain must be a Home Assistant domain name');
  const states = await haFetch(config, '/api/states');
  if (!Array.isArray(states)) throw new ToolError('Home Assistant returned an unexpected states payload');
  const filtered = states
    .filter((state) => state && typeof state.entity_id === 'string')
    .filter((state) => !domain || state.entity_id.startsWith(`${domain}.`))
    .slice(0, 200)
    .map((state) => ({
      entity_id: state.entity_id,
      state: state.state,
      friendly_name: state.attributes?.friendly_name ?? null,
      last_changed: state.last_changed ?? null,
    }));
  return textResult({ count: filtered.length, states: filtered });
}

async function haCallService(config, args) {
  const domain = requireString(args, 'domain');
  const service = requireString(args, 'service');
  if (!/^[a-z][a-z0-9_]*$/.test(domain) || !/^[a-z][a-z0-9_]*$/.test(service)) {
    throw new ToolError('domain and service must be Home Assistant names (lower-case, digits, underscores)');
  }
  const data = args?.data ?? {};
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new ToolError('data must be an object when given');
  }
  const result = await haFetch(config, `/api/services/${domain}/${service}`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
  return textResult({ domain, service, changed: Array.isArray(result) ? result.length : 0 });
}

// --- registry ---------------------------------------------------------------

const READ_ONLY = { readOnlyHint: true, destructiveHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true };

/** Builds the enabled tool list with handlers bound to this config. */
export function buildTools(config, scheduler) {
  const tools = [];
  if (config.tools.system) {
    tools.push({
      name: 'system.status',
      description: 'Report hostname, OS, uptime, load, CPU, memory and disk of this node.',
      inputSchema: { type: 'object', properties: {} },
      annotations: READ_ONLY,
      run: () => systemStatus(config),
    });
  }
  if (config.tools.files) {
    tools.push(
      {
        name: 'files.list',
        description: 'List entries inside the configured files root (relative path, default root).',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        annotations: READ_ONLY,
        run: (args) => filesList(config, args),
      },
      {
        name: 'files.read',
        description: 'Read a UTF-8 file inside the configured files root.',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        annotations: READ_ONLY,
        run: (args) => filesRead(config, args),
      },
      {
        name: 'files.write',
        description: 'Write a UTF-8 file inside the configured files root, replacing any existing file.',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' } },
          required: ['path', 'content'],
        },
        annotations: DESTRUCTIVE,
        run: (args) => filesWrite(config, args),
      },
    );
  }
  if (config.tools.schedule) {
    tools.push(
      {
        name: 'schedule.list',
        description: 'List scheduled jobs on this node with their last run result.',
        inputSchema: { type: 'object', properties: {} },
        annotations: READ_ONLY,
        run: () => textResult({ jobs: scheduler.list() }),
      },
      {
        name: 'schedule.add',
        description: 'Add a cron-scheduled job. Only whitelisted command names may run, without a shell.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            cron: { type: 'string', description: 'Five fields: minute hour day-of-month month weekday' },
            command: { type: 'string', description: 'A whitelisted command name from the node config' },
            args: { type: 'array', items: { type: 'string' } },
          },
          required: ['name', 'cron', 'command'],
        },
        annotations: DESTRUCTIVE,
        run: (args) => textResult(scheduler.add(args)),
      },
      {
        name: 'schedule.remove',
        description: 'Remove a scheduled job by id.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        annotations: DESTRUCTIVE,
        run: (args) => textResult(scheduler.remove(args)),
      },
    );
  }
  if (config.tools.ha) {
    tools.push(
      {
        name: 'ha.states',
        description: 'List Home Assistant entity states, optionally filtered by domain.',
        inputSchema: { type: 'object', properties: { domain: { type: 'string' } } },
        annotations: READ_ONLY,
        run: (args) => haStates(config, args),
      },
      {
        name: 'ha.call_service',
        description: 'Call a Home Assistant service (for example light.turn_on) with optional data.',
        inputSchema: {
          type: 'object',
          properties: { domain: { type: 'string' }, service: { type: 'string' }, data: { type: 'object' } },
          required: ['domain', 'service'],
        },
        annotations: DESTRUCTIVE,
        run: (args) => haCallService(config, args),
      },
    );
  }
  return tools;
}

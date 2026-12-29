#!/usr/bin/env node
// Golden end-to-end journey.
//
// One small canonical script that walks the product's core path over the real
// loopback HTTP API with a real host and SQLite database:
//   1. first run configuration: empty state, health probe, auth boundary
//   2. configure a team: two agents and a group
//   3. one group round: both agents answer through the offline mock
//   4. one artifact: a backup export written to disk and verifiable as JSON
//
// It needs no built UI bundle, no network and no credentials. Exit code 0 prints
// "GOLDEN PASS"; any failed check prints "GOLDEN FAIL".
//
// Usage:
//   node scripts/golden-journey.mjs [--report <file>] [--keep] [--help]

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppHost } from '../src/host/app-host.ts';
import { WebServer } from '../src/host/web-server.ts';
import { generateLocalToken } from '../src/host/local-auth.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BACKUP_SCHEMA = 'looma-desk/backup@1';
const MINIMAL_HTML = '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">'
  + '<title>Looma Desk</title></head><body><div id="root"></div></body></html>\n';

/** Parses command-line arguments for the journey. */
export function parseArgs(argv = []) {
  const options = { report: undefined, keep: false, help: false };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i]);
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--keep') { options.keep = true; continue; }
    if (arg === '--report') {
      const next = i + 1 < list.length ? String(list[i + 1]) : undefined;
      if (next === undefined) throw new Error('--report needs a path');
      options.report = next;
      i += 1;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function printHelp() {
  console.log([
    'Usage: node scripts/golden-journey.mjs [options]',
    '  --report <path>   write a JSON report',
    '  --keep            keep the temporary work directory',
    '  --help            show this message',
  ].join('\n'));
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Runs the golden journey in-process and returns a structured report. */
export async function runGoldenJourney(options = {}) {
  const log = typeof options.log === 'function' ? options.log : (line) => console.log(line);
  const startedAt = Date.now();
  const workDir = mkdtempSync(join(tmpdir(), 'looma-golden-'));
  const staticDir = join(workDir, 'static');
  const dbPath = join(workDir, 'state.sqlite');
  const checks = [];
  const summary = {
    agents: 0,
    groups: 0,
    agentReplies: 0,
    messages: 0,
    tokensIn: 0,
    tokensOut: 0,
    backupSchema: null,
    backupPath: null,
  };
  const check = (id, name, ok, detail = '') => {
    checks.push({ id, name, ok: Boolean(ok), detail: String(detail) });
  };

  let host = null;
  let server = null;
  let stage = 'setup';
  try {
    mkdirSync(staticDir, { recursive: true });
    writeFileSync(join(staticDir, 'index.html'), MINIMAL_HTML, 'utf8');
    host = new AppHost({ dbPath, appVersion: 'golden-journey' });
    host.restore();
    const localToken = generateLocalToken();
    server = new WebServer(host, { staticDir, port: 0, localToken });
    const address = await server.start();
    const base = `http://127.0.0.1:${address.port}`;

    const invoke = async (channel, payload) => {
      const res = await fetch(`${base}/api/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-looma-local-token': localToken },
        body: JSON.stringify({ channel, payload }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(`${channel}: ${body && body.error ? body.error : `HTTP ${res.status}`}`);
      return body ? body.result : undefined;
    };

    // 1. First run configuration: a fresh install answers health, reports empty
    //    catalogues, exposes app metadata and refuses unauthenticated calls.
    stage = 'first-run';
    const healthRes = await fetch(`${base}/api/health`);
    const health = await healthRes.json().catch(() => null);
    check('health', 'health endpoint answers ok', healthRes.ok && Boolean(health && health.ok === true),
      `HTTP ${healthRes.status}`);

    const initialAgents = await invoke(IPC_CHANNELS.agentList, undefined);
    const initialGroups = await invoke(IPC_CHANNELS.groupList, undefined);
    // First run seeds exactly one default agent (Hermes, unbound); no groups.
    check('empty-catalogues', 'first run starts with the seeded Hermes and no groups',
      Array.isArray(initialAgents) && initialAgents.length === 1
        && initialAgents[0].displayName === 'Hermes'
        && Array.isArray(initialGroups) && initialGroups.length === 0,
      `agents=${Array.isArray(initialAgents) ? initialAgents.length : '?'} `
        + `groups=${Array.isArray(initialGroups) ? initialGroups.length : '?'}`);

    const info = await invoke(IPC_CHANNELS.appInfo, undefined);
    check('app-info', 'app metadata is served', Boolean(info) && info.version === 'golden-journey'
      && info.localOnly === true, `name=${info && info.name} version=${info && info.version}`);

    const denied = await fetch(`${base}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: IPC_CHANNELS.agentList, payload: undefined }),
    });
    check('auth-boundary', 'invoke without the local token is refused', denied.status === 401,
      `HTTP ${denied.status}`);

    // 2. Configure a team: create two agents and one group containing both.
    stage = 'configure';
    const first = await invoke(IPC_CHANNELS.agentCreate, {
      displayName: 'Quill', persona: 'Draft concise next-step plans.',
    });
    const second = await invoke(IPC_CHANNELS.agentCreate, {
      displayName: 'Ember', persona: 'Review plans for gaps.',
    });
    const createdAgents = await invoke(IPC_CHANNELS.agentList, undefined);
    summary.agents = Array.isArray(createdAgents) ? createdAgents.length : 0;
    check('agents-created', 'seeded Hermes plus two created agents exist', summary.agents === 3
      && Array.isArray(createdAgents)
      && createdAgents.some((a) => a.id === first.id && a.displayName === 'Quill')
      && createdAgents.some((a) => a.id === second.id && a.displayName === 'Ember'),
      `count=${summary.agents}`);

    const group = await invoke(IPC_CHANNELS.groupCreate, {
      title: 'Golden room', agentIds: [first.id, second.id],
    });
    const groups = await invoke(IPC_CHANNELS.groupList, undefined);
    summary.groups = Array.isArray(groups) ? groups.length : 0;
    check('group-created', 'the group lists both agents',
      Array.isArray(groups) && groups.some((g) => g.id === group.id && g.title === 'Golden room'
        && Array.isArray(g.members)
        && g.members.some((m) => m && m.agentId === first.id)
        && g.members.some((m) => m && m.agentId === second.id)),
      `count=${summary.groups} id=${group && group.id}`);

    // 3. One group round: both agents answer through the offline mock, usage is
    //    recorded and the timeline keeps the human prompt plus every reply.
    stage = 'group-round';
    const round = await invoke(IPC_CHANNELS.groupRunRound, {
      groupId: group.id, eventId: 'golden-round-1', body: 'Outline the next step.',
    });
    const roundMessages = Array.isArray(round && round.messages) ? round.messages : [];
    const agentMessages = roundMessages.filter((m) => m && m.author && m.author.kind === 'agent');
    summary.agentReplies = agentMessages.length;
    check('round-completed', 'the group round completes with one reply per agent',
      Boolean(round) && round.reason === 'completed' && agentMessages.length === 2
        && agentMessages.every((m) => isNonEmptyString(m.body) && m.body.includes('离线模拟回复')),
      `reason=${round && round.reason} replies=${agentMessages.length}`);

    const usage = await invoke(IPC_CHANNELS.usageSummary, undefined);
    summary.tokensIn = usage && usage.total && typeof usage.total.tokensIn === 'number' ? usage.total.tokensIn : 0;
    summary.tokensOut = usage && usage.total && typeof usage.total.tokensOut === 'number' ? usage.total.tokensOut : 0;
    check('usage-recorded', 'the round records token usage in the ledger',
      summary.tokensIn > 0 && summary.tokensOut > 0, `in=${summary.tokensIn} out=${summary.tokensOut}`);

    const history = await invoke(IPC_CHANNELS.groupHistory, { groupId: group.id });
    const historyList = Array.isArray(history) ? history : [];
    summary.messages = historyList.length;
    check('history-stored', 'the timeline keeps the prompt and both replies',
      historyList.length >= 3
        && historyList.some((m) => m && m.author && m.author.kind === 'human' && m.body === 'Outline the next step.')
        && historyList.some((m) => m && m.author && m.author.kind === 'agent'),
      `messages=${historyList.length}`);

    // 4. One artifact: exporting a backup writes a verifiable JSON archive that
    //    reflects the journey and documents redactions.
    stage = 'artifact';
    const backup = await invoke(IPC_CHANNELS.backupExport, { confirm: true });
    let archive = null;
    try { archive = backup && typeof backup.document === 'string' ? JSON.parse(backup.document) : null; } catch { archive = null; }
    const onDisk = backup && typeof backup.path === 'string' && existsSync(backup.path)
      ? readFileSync(backup.path, 'utf8') : null;
    summary.backupPath = backup && typeof backup.path === 'string' ? backup.path : null;
    summary.backupSchema = archive ? archive.schema : null;
    check('backup-written', 'the backup export writes the archive to disk',
      Boolean(backup) && backup.ok === true && onDisk !== null && onDisk === backup.document,
      backup ? `path=${backup.path}` : 'no backup result');

    const archiveCounts = archive && archive.counts ? archive.counts : {};
    const archiveAgents = archive && archive.data && Array.isArray(archive.data.agents) ? archive.data.agents : [];
    const archiveGroups = archive && archive.data && Array.isArray(archive.data.groups) ? archive.data.groups : [];
    const archiveMessages = archive && archive.data && archive.data.messages ? archive.data.messages : {};
    check('backup-content', 'the backup archive reflects the configured team, round and redactions',
      Boolean(archive) && archive.schema === BACKUP_SCHEMA
        && archiveCounts.agents === 3 && archiveCounts.groups === 1
        && archiveCounts.messages === historyList.length
        && archiveAgents.some((a) => a.id === first.id && a.displayName === 'Quill')
        && archiveAgents.some((a) => a.id === second.id && a.displayName === 'Ember')
        && archiveGroups.some((g) => g.id === group.id && g.title === 'Golden room')
        && Object.values(archiveMessages).some((list) => Array.isArray(list) && list.length >= 3)
        && Array.isArray(archive.redactions) && archive.redactions.some((line) => /API keys/.test(String(line))),
      `schema=${archive && archive.schema} counts=${JSON.stringify(archiveCounts)}`);
  } catch (e) {
    check(`error-${stage}`, `journey step "${stage}" did not throw`, false, e instanceof Error ? e.message : String(e));
  } finally {
    try { await server?.stop(); } catch { /* cleanup continues */ }
    try { host?.close(); } catch { /* cleanup continues */ }
    if (options.keep) log(`[golden] kept work directory ${workDir}`);
    else {
      try { rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
    }
  }

  const failed = checks.filter((c) => !c.ok);
  return {
    ok: checks.length > 0 && failed.length === 0,
    durationMs: Date.now() - startedAt,
    checks,
    failures: failed.map((c) => `${c.id}: ${c.name}${c.detail ? ` (${c.detail})` : ''}`),
    summary,
  };
}

/** CLI entry point; returns the process exit code. */
export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (e) {
    console.error(`[golden] ${e instanceof Error ? e.message : String(e)}`);
    console.log('GOLDEN FAIL');
    return 2;
  }
  if (options.help) { printHelp(); return 0; }
  const result = await runGoldenJourney({ keep: options.keep, log: (line) => console.log(line) });
  console.log('[golden] canonical journey: first run -> configuration -> group round -> artifact');
  for (const item of result.checks) {
    console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.id}: ${item.name}${item.detail ? ` (${item.detail})` : ''}`);
  }
  console.log(`[golden] agents=${result.summary.agents} groups=${result.summary.groups} `
    + `replies=${result.summary.agentReplies} messages=${result.summary.messages} `
    + `tokensIn=${result.summary.tokensIn} schema=${result.summary.backupSchema} (${result.durationMs}ms)`);
  if (options.report) {
    try {
      writeFileSync(resolve(options.report), `${JSON.stringify({
        ok: result.ok,
        durationMs: result.durationMs,
        checks: result.checks,
        failures: result.failures,
        summary: result.summary,
      }, null, 2)}\n`, 'utf8');
      console.log(`[golden] report written to ${resolve(options.report)}`);
    } catch (e) {
      console.log(`[golden] could not write report: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  console.log(result.ok ? 'GOLDEN PASS' : 'GOLDEN FAIL');
  return result.ok ? 0 : 1;
}

const invokedDirectly = (() => {
  if (!process.argv[1]) return false;
  try {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().then((code) => { process.exitCode = code; }).catch((e) => {
    console.error(`[golden] ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    console.log('GOLDEN FAIL');
    process.exitCode = 1;
  });
}

export { ROOT };

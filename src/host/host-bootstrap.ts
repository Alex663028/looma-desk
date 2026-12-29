// Startup helpers for AppHost: toolchain discovery, credential store selection
// and loading the user-maintained agent catalog.
import { dirname } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import type { AgentInstaller } from '../core/agents/agent-installer.ts';
import { nodeInstallCandidates } from '../core/agents/binary-locator.ts';
import {
  MemoryCredentialStore, credentialsFileStore, plaintextCodec, type SecretsCodec,
} from '../core/models/credentials.ts';
import type { CredentialStore } from '../core/models/types.ts';
import { t } from '../core/i18n.ts';
import { hasNodeInDir, readRememberedToolchainDirs } from './toolchain.ts';
import { readCredentialsFile, writeCredentialsFile } from './credential-file.ts';
import type { HostConfig } from './host-config.ts';
import type { AgentRoster } from '../core/roster/agent-roster.ts';
import type { LocalDatabase } from '../core/storage/database.ts';

/**
 * Reads the directories the person asked us to search for node/npm.
 *
 * A portable Node install is not on PATH, so without this the app would report
 * "npm missing" forever no matter how many times the person installed Node.
 * The list is remembered beside the database so it survives a restart.
 */
export function loadToolchainDirs(config: Pick<HostConfig, 'toolchainDirs'>, dbPath: string): string[] {
  const fromConfig = (config.toolchainDirs ?? [])
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0);
  const remembered = fromConfig.length > 0
    ? [...new Set(fromConfig)]
    : readRememberedToolchainDirs(dirname(dbPath));

  // Auto-detect first, so a portable Node on a drive root works with no setup.
  const detected = nodeInstallCandidates(process.platform, process.env)
    .filter((dir) => !remembered.includes(dir) && hasNodeInDir(dir));
  return [...remembered, ...detected];
}

/**
 * Chooses where secrets live.
 *
 * Default stays memory-only: persisting a secret is a decision the caller makes by
 * passing `credentialsPath`, not something that starts happening because a database
 * directory was available. With a path but no codec the file is plaintext, which
 * the log says plainly so it is a visible choice, not a silent default.
 */
export function buildCredentialsStore(
  config: Pick<HostConfig, 'credentialsPath' | 'secretsCodec'>,
  log: (step: string, detail?: string) => void,
): CredentialStore {
  if (!config.credentialsPath) return new MemoryCredentialStore();

  const file = config.credentialsPath;
  const codec: SecretsCodec = config.secretsCodec ?? plaintextCodec;
  const store = credentialsFileStore(
    () => readCredentialsFile(file, log),
    (data) => writeCredentialsFile(file, data),
    codec,
  );
  log('credentials', `persistent store at ${file}${config.secretsCodec ? ' (sealed)' : ' (plaintext)'}`);
  return store;
}

/**
 * Reads the user catalog. A missing file is normal; a malformed one is reported
 * and the built-in entries are used unchanged, because a broken catalog must never
 * stop the application from starting.
 */
export function loadCatalog(agentInstaller: AgentInstaller, document?: string, path?: string): string[] {
  let text = document;
  if (text === undefined && path && existsSync(path)) {
    try {
      text = readFileSync(path, 'utf8');
    } catch (e) {
      return [t('catalog.err.readFailed', { message: e instanceof Error ? e.message : String(e) })];
    }
  }
  if (text === undefined) return [];
  try {
    return agentInstaller.mergeUserCatalog(JSON.parse(text));
  } catch (e) {
    return [t('catalog.err.invalidJson', { message: e instanceof Error ? e.message : String(e) })];
  }
}

/** host_settings row recording that the first-launch seed decision was made. */
export const SEEDED_DEFAULT_AGENT_KEY = 'seeded-default-agent';

/**
 * First launch gets one ready-made agent, Hermes, so a fresh install opens
 * onto someone to talk to instead of an empty roster. It is seeded exactly
 * once: the marker row is written on the first restore whether or not an
 * agent was created, so deleting Hermes (or every agent) never resurrects
 * it, and an existing roster upgrading to this version is left alone.
 *
 * The seeded agent is deliberately unbound — no model binding exists until
 * the person adds one, so it answers as the offline mock and its persona
 * says so. Nothing here installs the Hermes CLI; that stays a manual,
 * documented step in the Agent Store (see catalog.ts).
 *
 * Returns true when an agent was created, so the caller can persist it.
 */
export function seedDefaultAgent(db: LocalDatabase, roster: AgentRoster, clock: () => number): boolean {
  if (db.get('host_settings', SEEDED_DEFAULT_AGENT_KEY) !== null) return false;
  let seededId: string | null = null;
  if (roster.list(true).length === 0) {
    const agent = roster.create({
      displayName: 'Hermes',
      persona: t('seed.hermes.persona'),
      // Same unbound shape the agent-create handler uses; a real model is a
      // separate binding the person makes in Settings.
      model: { provider: 'local', model: 'bundled-runtime', parameters: {} },
    });
    seededId = agent.id;
    // Written directly, like the marker: a full save() here would rewrite
    // every table during restore and prune rows restore deliberately left
    // on disk until the next save.
    db.put('agents', agent.id, agent, { kind: 'agent' });
  }
  db.put('host_settings', SEEDED_DEFAULT_AGENT_KEY, { decidedAt: clock(), seededAgentId: seededId });
  return seededId !== null;
}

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

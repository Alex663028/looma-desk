// Writing a backup archive to the data folder.
//
// The archive itself is assembled by the pure `buildBackup`; this module owns the
// filesystem side (unique name, write-then-rename, failure reporting) so AppHost
// only has to gather its live state.
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  buildBackup, backupFilename, isEmptyBackup, uniqueBackupName, type BackupInput,
} from './backup.ts';

export interface BackupExportResult {
  ok: boolean;
  reason: string | null;
  document: string | null;
  filename: string;
  path: string | null;
  counts: Record<string, number>;
  redactions: string[];
}

export interface HostBackupInput {
  appName: string;
  appVersion: string;
  at: number;
  dbPath: string;
  snapshot: Pick<
    BackupInput,
    'agents' | 'groups' | 'messages' | 'skills' | 'memories' | 'injections'
    | 'audits' | 'devices' | 'usage' | 'ledgerHardStops'
  >;
  providers: BackupInput['providers'];
  models: BackupInput['models'];
  bindings: BackupInput['bindings'];
  log: (step: string, detail?: string) => void;
}

/**
 * Builds a plain-JSON archive of all local state and, when there is a data folder,
 * writes it there.
 *
 * Never includes a secret: see backup.ts, which removes provider headers, in-URL
 * credentials and the credential file by construction. The document is returned to
 * the caller as well, so a browser-only run can still download it and a person can
 * see what was written without opening the folder.
 */
export function exportHostBackup(input: HostBackupInput): BackupExportResult {
  const archive = buildBackup({
    appName: input.appName,
    appVersion: input.appVersion,
    at: input.at,
    ...input.snapshot,
    providers: input.providers,
    models: input.models,
    bindings: input.bindings,
  });
  const filename = backupFilename(input.at);

  if (isEmptyBackup(archive)) {
    return {
      ok: false,
      reason: 'empty',
      document: null,
      filename,
      path: null,
      counts: archive.counts,
      redactions: archive.redactions,
    };
  }

  const document = JSON.stringify(archive, null, 2);
  // `:memory:` is a test or a throwaway run: there is nowhere to put a file, so the
  // caller gets the text and decides. That is not a failure.
  if (input.dbPath === ':memory:') {
    return { ok: true, reason: null, document, filename, path: null, counts: archive.counts, redactions: archive.redactions };
  }

  try {
    const dir = join(dirname(input.dbPath), 'backups');
    mkdirSync(dir, { recursive: true });
    // Two exports inside the same second must both survive: `-2`, `-3` rather than
    // replacing a file the person already believes is their backup.
    const name = uniqueBackupName(filename, (candidate) => existsSync(join(dir, candidate)));
    const path = join(dir, name);
    // Written to a temporary name first and renamed, so an interrupted export can
    // never leave a truncated file that looks like a complete backup.
    const temp = `${path}.part`;
    writeFileSync(temp, document, 'utf8');
    renameSync(temp, path);
    input.log('backup written', path);
    // Report the name actually written, not the first choice, so a download offered
    // after this call does not carry a name that belongs to an earlier file.
    return { ok: true, reason: null, document, filename: name, path, counts: archive.counts, redactions: archive.redactions };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    input.log('backup failed', message);
    // The archive itself is still valid; hand it back so the caller can offer a
    // download instead of losing the work because one directory was read-only.
    return { ok: true, reason: `write-failed: ${message}`, document, filename, path: null, counts: archive.counts, redactions: archive.redactions };
  }
}

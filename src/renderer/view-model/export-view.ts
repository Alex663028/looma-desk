// What the interface says after a backup.
//
// Kept as a pure function so the wording is tested rather than typed by hand at the
// call site, and so "it worked" and "it did not" can never be confused: the old
// button said "nothing to export" whatever happened.

import { t } from './i18n.ts';

export interface ExportView {
  ok: boolean;
  /** machine reason: 'empty', 'write-failed: …', or a thrown message */
  reason: string | null;
  filename: string;
  path: string | null;
  document: string | null;
  counts: Record<string, number>;
  redactions: string[];
}

/** Row counts as one short line, e.g. "3 agents · 2 conversations · 14 messages". */
export function describeCounts(counts: Record<string, number>): string {
  const order: [string, string][] = [
    ['agents', 'count.agents'],
    ['groups', 'count.groups'],
    ['messages', 'count.messages'],
    ['memories', 'count.memories'],
    ['skills', 'count.skills'],
    ['providers', 'count.providers'],
  ];
  const parts = order
    .filter(([key]) => (counts[key] ?? 0) > 0)
    .map(([key, label]) => t(label, { n: counts[key] ?? 0 }));
  return parts.join(' · ');
}

/**
 * The sentence shown for an outcome.
 *
 * Three outcomes need different words: written to a folder, produced but with nowhere
 * to write it (browser-only), and nothing worth writing. Collapsing the last two into
 * "exported" would tell the person they have a file they do not have.
 */
export function describeExport(view: ExportView): string {
  if (!view.ok) {
    if (view.reason === 'empty') return t('settings.exportEmpty');
    return t('settings.exportFailed', { reason: view.reason ?? t('common.none') });
  }
  if (view.path) {
    return t('settings.exportSaved', { path: view.path, counts: describeCounts(view.counts) });
  }
  if (view.reason?.startsWith('write-failed')) {
    return t('settings.exportDownloadOnly', {
      reason: view.reason.replace(/^write-failed:\s*/, ''),
      counts: describeCounts(view.counts),
    });
  }
  return t('settings.exportReady', { counts: describeCounts(view.counts) });
}

/**
 * A downloadable Blob URL for the archive.
 *
 * Used only when the host could not write a file, so the work is not lost. The caller
 * revokes the URL after the click.
 */
export function archiveUrl(document: string): string {
  return URL.createObjectURL(new Blob([document], { type: 'application/json' }));
}

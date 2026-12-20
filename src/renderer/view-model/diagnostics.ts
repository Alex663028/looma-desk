// A diagnostic report is shared outside the app, so it is built from an allow-list
// of facts rather than by serialising AppState. Pairing codes, provider URLs, API keys,
// local tokens and host paths are deliberately not part of the input.
import { getLocale, t } from './i18n.ts';

export interface DiagnosticsInput {
  ready: boolean;
  locale: string;
  platform: string;
  counts: {
    agents: number;
    groups: number;
    messages: number;
    memories: number;
    skills: number;
    providers: number;
    models: number;
    devices: number;
    auditRecords: number;
  };
  remoteEnabled: boolean;
  credentialStorage: 'persistent' | 'session' | 'unknown';
  errors: {
    last: string | null;
    remote: string | null;
    catalog: string | null;
    runtime: string | null;
    toolchain: string | null;
  };
}

/** Removes common credential and host-path shapes from free-form error text. */
export function redactDiagnosticText(text: string): string {
  return text
    // Never copy a private key, even if a host error embedded one.
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[redacted private key]')
    // Redact a bearer credential before assignment-style values. Otherwise an
    // "Authorization: Bearer ..." line would lose only the word "Bearer" and
    // leave the actual token behind.
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    // URL user-info, paths, query values and fragments can all carry secrets.
    // Preserve only scheme/host/port so a connection error remains useful. Keep
    // sentence punctuation outside the URL instead of silently deleting it. This
    // runs before assignment redaction so an inserted [redacted] marker is never
    // mistaken for trailing URL punctuation.
    .replace(/\bhttps?:\/\/[^\s<>"']+/gi, (raw) => {
      const suffix = raw.match(/[)\]},.!?;:]+$/)?.[0] ?? '';
      const candidate = suffix ? raw.slice(0, -suffix.length) : raw;
      try {
        const url = new URL(candidate);
        return `${url.origin}/[redacted path]${suffix}`;
      } catch {
        return `[redacted url]${suffix}`;
      }
    })
    .replace(/\bfile:\/\/[^\s<>"']+/gi, (raw) => {
      const suffix = raw.match(/[)\]},.!?;:]+$/)?.[0] ?? '';
      return `file://[redacted path]${suffix}`;
    })
    // Assignment-style secrets in host errors or pasted log lines. The optional
    // Bearer prefix keeps the whole credential inside the replaced value.
    .replace(new RegExp(
      '((?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|session[-_ ]?token|local[-_ ]?token'
      + '|token|secret|password|pairing[-_ ]?code|authorization)\\s*["\']?\\s*[:=]\\s*["\']?)'
      + '((?:Bearer\\s+)?[^\\s"\',;]+)',
      'gi',
    ), '$1[redacted]')
    // Common host paths. Quoted paths have an unambiguous end; unquoted paths
    // may contain spaces, so redact through the end of the line rather than
    // exposing a tail such as "Program Files\\...". Redaction is deliberately
    // conservative because this text is intended to be shared for diagnosis.
    .replace(/"([A-Za-z]:[\\/][^"\r\n]+)"/g, '"[redacted path]"')
    .replace(/'([A-Za-z]:[\\/][^'\r\n]+)'/g, "'[redacted path]'")
    .replace(/\\\\[^\\\s]+\\[^\\\s]+(?:\\[^\r\n"'<>;,)\]}]*)?/g, '[redacted path]')
    .replace(/\b[A-Za-z]:[\\/][^\r\n"'<>]*/g, '[redacted path]')
    .replace(new RegExp(
      '(^|[\\s("\'=])\\/(?:home|Users|users|root|private|var|tmp|opt|mnt|media|srv|etc|usr'
      + '|workspace|workspaces)(?:\\/[^\\r\\n"\'<>;,)\\]}]*)?',
      'gi',
    ), (_match, prefix: string) => `${prefix}[redacted path]`)
    .replace(/(^|[\s("'=])~\/(?:[^\r\n"'<>;,)\]}]*)/g, (_match, prefix: string) => `${prefix}[redacted path]`);
}

export function buildDiagnostics(input: DiagnosticsInput, now = new Date()): string {
  const errors = Object.fromEntries(
    Object.entries(input.errors)
      .filter(([, value]) => typeof value === 'string' && value.length > 0)
      .map(([key, value]) => [key, redactDiagnosticText(value as string)]),
  );
  return JSON.stringify({
    kind: 'looma-desk-diagnostics',
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    app: {
      ready: input.ready,
      locale: input.locale,
      platform: input.platform,
    },
    counts: input.counts,
    remote: {
      enabled: input.remoteEnabled,
      credentialStorage: input.credentialStorage,
    },
    errors,
    note: t('settings.diagnosticsNote'),
  }, null, 2);
}

/** Clipboard failures propagate so the caller can report them instead of claiming success. */
export async function copyDiagnostics(
  input: DiagnosticsInput,
  clipboard: Pick<Clipboard, 'writeText'>,
): Promise<void> {
  await clipboard.writeText(buildDiagnostics(input));
}

/** The active locale is included explicitly so a report remains interpretable later. */
export function diagnosticsLocale(): string {
  return getLocale();
}

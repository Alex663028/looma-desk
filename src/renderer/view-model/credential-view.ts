// What the interface may say about where a secret lives.
//
// The host is the only thing that knows, and it reports through `credential.status`.
// Until that answer arrives the honest state is "unknown", not "memory only": the old
// hardcoded badge claimed every key was memory-only even once the desktop shell had
// started sealing them in the OS keystore, which is a false statement about where a
// secret is kept — exactly the kind of claim a person would later act on.
import { t } from './i18n.ts';

export type CredentialStorage = 'persistent' | 'session' | 'unknown';

export interface CredentialStatusView {
  storage: CredentialStorage;
  /** Short badge text, e.g. "重启后有效" / "仅内存" / "未知". */
  badge: string;
  /** The sentence under the badge, explaining what that means. */
  detail: string;
  /** True only when the host confirmed the key outlives this process. */
  persistent: boolean;
}

/**
 * Reads a `credential.status` answer into display state.
 *
 * `status === null` means the read failed or has not run. That is deliberately not
 * collapsed into "session": an unreachable host tells us nothing about the store, and
 * guessing would put a wrong statement in front of the person.
 */
export function describeCredentialStorage(
  status: { persistent: boolean } | null,
): CredentialStatusView {
  if (!status) {
    return {
      storage: 'unknown',
      badge: t('settings.apiKeysUnknown'),
      detail: t('settings.apiKeysDetailUnknown'),
      persistent: false,
    };
  }
  if (status.persistent) {
    return {
      storage: 'persistent',
      badge: t('settings.apiKeysPersistent'),
      detail: t('settings.apiKeysDetailPersistent'),
      persistent: true,
    };
  }
  return {
    storage: 'session',
    badge: t('settings.apiKeysSession'),
    detail: t('settings.apiKeysDetailSession'),
    persistent: false,
  };
}

/** The per-key badge shown on a provider row, for the same reason as above. */
export function describeKeyStorage(status: { persistent: boolean } | null): string {
  if (!status) return t('models.keyStorageUnknown');
  return status.persistent ? t('models.keyStoragePersistent') : t('models.keyStorageSession');
}

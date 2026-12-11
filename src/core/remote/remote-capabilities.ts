import { REMOTE_CAPABILITIES, type RemoteCapability } from '../../contracts/domain.ts';

const KNOWN_CAPABILITIES = new Set<string>(REMOTE_CAPABILITIES);

/**
 * Normalizes capabilities received from an authenticated proof response.
 *
 * Older hosts omit the field, and newer hosts may add capabilities this client
 * does not understand yet. Both cases are safe to ignore: unknown values must
 * never become UI permissions.
 */
export function parseRemoteCapabilities(value: unknown): RemoteCapability[] {
  if (!Array.isArray(value)) return [];
  const capabilities = value.filter(
    (item): item is RemoteCapability => typeof item === 'string' && KNOWN_CAPABILITIES.has(item),
  );
  return [...new Set(capabilities)];
}

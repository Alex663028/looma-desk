import type { Identifier, RemoteCapability } from '../../contracts/domain.ts';
import type { DeviceRegistry } from './device-registry.ts';

export interface PermissionDecision {
  allowed: boolean;
  reason: string;
}

interface SessionGrant {
  capability: RemoteCapability;
  expiresAt: number;
}

/** A grant that can be handed out by the desktop action, and its ceiling. */
export const MAX_GRANT_TTL_MS = 60 * 60_000;

// Default-deny. Only the read-only baseline is implicitly granted on pairing.
// `input.control` must be granted per session and always expires.
export class PermissionGate {
  registry: DeviceRegistry;
  grants = new Map<Identifier, SessionGrant[]>();
  clock: () => number;

  constructor(registry: DeviceRegistry, clock: () => number = () => Date.now()) {
    this.registry = registry;
    this.clock = clock;
  }

  grant(deviceId: Identifier, capability: RemoteCapability, ttlMs: number): PermissionDecision {
    if (!this.registry.isTrusted(deviceId)) return { allowed: false, reason: 'device is not trusted' };
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return { allowed: false, reason: 'grant lifetime must be positive' };
    }
    // An unbounded grant is a permanent capability change dressed as a session
    // grant. Clamp the ceiling; a caller asking for a short life gets exactly that.
    const ttl = Math.min(Math.floor(ttlMs), MAX_GRANT_TTL_MS);
    const list = this.grants.get(deviceId) ?? [];
    const next = list.filter((g) => g.capability !== capability);
    next.push({ capability, expiresAt: this.clock() + ttl });
    this.grants.set(deviceId, next);
    return { allowed: true, reason: 'granted' };
  }

  revoke(deviceId: Identifier, capability?: RemoteCapability): number {
    const list = this.grants.get(deviceId) ?? [];
    if (!capability) {
      this.grants.delete(deviceId);
      return list.length;
    }
    const kept = list.filter((g) => g.capability !== capability);
    this.grants.set(deviceId, kept);
    return list.length - kept.length;
  }

  revokeAll(): number {
    const count = [...this.grants.values()].reduce((n, list) => n + list.length, 0);
    this.grants.clear();
    return count;
  }

  private activeGrant(deviceId: Identifier, capability: RemoteCapability): SessionGrant | null {
    const ts = this.clock();
    const list = this.grants.get(deviceId) ?? [];
    const live = list.filter((g) => g.expiresAt > ts);
    if (live.length !== list.length) this.grants.set(deviceId, live);
    return live.find((g) => g.capability === capability) ?? null;
  }

  check(deviceId: Identifier, capability: RemoteCapability): PermissionDecision {
    const device = this.registry.get(deviceId);
    if (!device || device.revoked) return { allowed: false, reason: 'unknown or revoked device' };
    if (device.grants.includes(capability)) return { allowed: true, reason: 'baseline grant' };
    const session = this.activeGrant(deviceId, capability);
    if (session) return { allowed: true, reason: 'session grant' };
    if (capability === 'input.control') {
      return { allowed: false, reason: 'input control requires an explicit, time-limited session grant' };
    }
    return { allowed: false, reason: 'capability not granted' };
  }

  activeGrants(deviceId: Identifier): { capability: RemoteCapability; expiresAt: number }[] {
    const ts = this.clock();
    return (this.grants.get(deviceId) ?? []).filter((g) => g.expiresAt > ts);
  }

  /**
   * Counts live grants once across the whole gate, optionally limited to the given
   * device ids. Expired rows are pruned during the same pass.
   */
  activeGrantCount(deviceIds?: ReadonlySet<Identifier>): number {
    const ts = this.clock();
    let total = 0;
    for (const [deviceId, list] of this.grants) {
      const live = list.filter((g) => g.expiresAt > ts);
      if (live.length !== list.length) {
        if (live.length === 0) this.grants.delete(deviceId);
        else this.grants.set(deviceId, live);
      }
      if (!deviceIds || deviceIds.has(deviceId)) total += live.length;
    }
    return total;
  }
}

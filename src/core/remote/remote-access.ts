import type { Identifier, RemoteCapability, AuditRecord, TrustedDevice } from '../../contracts/domain.ts';
import type { EventSink } from '../../contracts/events.ts';
import { CollectingEventSink } from '../events.ts';
import { PairingService, type PairingChallenge } from './pairing.ts';
import { DeviceRegistry } from './device-registry.ts';
import { PermissionGate, type PermissionDecision } from './permission-gate.ts';
import { AuditLog } from './audit-log.ts';

export interface RemoteStatus {
  enabled: boolean;
  pairedDevices: number;
  activeGrants: number;
}

export interface PairResult {
  ok: boolean;
  reason: string;
  deviceId?: Identifier;
}

export interface AuthorizedAction {
  decision: PermissionDecision;
  audit: AuditRecord;
}

export interface RemoteAccessConfig {
  clock?: () => number;
  sink?: EventSink;
  pairingTtlMs?: number;
  sessionTtlMs?: number;
  codeFactory?: () => string;
}

// Composition root for F5. Contains no network listener in M1: it proves the
// pairing / trust / permission / audit invariants before any socket is opened.
export class RemoteAccess {
  enabled = false;
  pairing: PairingService;
  devices: DeviceRegistry;
  permissions: PermissionGate;
  audit: AuditLog;
  sink: EventSink;
  clock: () => number;
  sessionTtlMs: number;

  constructor(config: RemoteAccessConfig = {}) {
    this.clock = config.clock ?? (() => Date.now());
    this.sink = config.sink ?? new CollectingEventSink();
    this.pairing = new PairingService({
      clock: this.clock,
      ttlMs: config.pairingTtlMs,
      codeFactory: config.codeFactory,
    });
    this.devices = new DeviceRegistry(this.sink, this.clock);
    this.permissions = new PermissionGate(this.devices, this.clock);
    this.audit = new AuditLog(this.clock);
    this.sessionTtlMs = config.sessionTtlMs ?? 15 * 60 * 1000;
  }

  // Explicit desktop action. Nothing listens until this is called.
  enable(): void {
    this.enabled = true;
  }

  disable(): number {
    const revoked = this.devices.revokeAll();
    const n = this.permissions.revokeAll();
    this.pairing.cancel();
    this.enabled = false;
    return revoked + n;
  }

  startPairing(): PairingChallenge | null {
    if (!this.enabled) return null;
    return this.pairing.start();
  }

  completePairing(code: string, label: string, publicKey: string): PairResult {
    if (!this.enabled) return { ok: false, reason: 'remote access is disabled' };
    // A pairing that stores a placeholder instead of the device key creates a
    // trusted record that can never complete a handshake, while burning the code.
    // The key is the identity the handshake proves; refuse anything that is not one.
    const key = publicKey.trim();
    if (!isPlausiblePublicKey(key)) {
      return { ok: false, reason: 'device public key is required' };
    }
    const check = this.pairing.verify(code);
    if (!check.ok || !check.challenge) return { ok: false, reason: check.reason };
    const device = this.devices.pair(label, key);
    this.pairing.consume(check.challenge);
    this.audit.append({
      deviceId: device.id,
      capability: 'device.pair',
      target: 'pairing',
      outcome: 'allowed',
      detail: `paired device "${device.label}"`,
    });
    return { ok: true, reason: 'paired', deviceId: device.id };
  }

  grant(deviceId: Identifier, capability: RemoteCapability, ttlMs = this.sessionTtlMs): PermissionDecision {
    return this.permissions.grant(deviceId, capability, ttlMs);
  }

  /** Baseline device grants plus live session grants, without duplicates. */
  effectiveCapabilities(deviceId: Identifier): RemoteCapability[] {
    const device = this.devices.get(deviceId);
    const baseline = device?.grants ?? [];
    return [...new Set([
      ...baseline,
      ...this.permissions.activeGrants(deviceId).map((grant) => grant.capability),
    ])];
  }

  revokeDevice(deviceId: Identifier): boolean {
    const ok = this.devices.revoke(deviceId);
    if (ok) {
      this.permissions.revoke(deviceId);
      this.audit.append({
        deviceId,
        capability: 'device.revoke',
        target: 'device',
        outcome: 'allowed',
        detail: 'device revoked; all sessions invalidated',
      });
    }
    return ok;
  }

  // Every remote request goes through this single choke point.
  authorize(deviceId: Identifier, capability: RemoteCapability, target: string): AuthorizedAction {
    const decision = this.enabled
      ? this.permissions.check(deviceId, capability)
      : { allowed: false, reason: 'remote access is disabled' };
    if (!decision.allowed) {
      this.sink.emit({ type: 'remote.denied', at: this.clock(), deviceId, capability });
    } else {
      this.devices.touch(deviceId);
    }
    const audit = this.audit.append({
      deviceId,
      capability,
      target,
      outcome: decision.allowed ? 'allowed' : 'denied',
      detail: decision.reason,
    });
    return { decision, audit };
  }

  status(): RemoteStatus {
    let activeGrants = 0;
    for (const d of this.devices.list()) activeGrants += this.permissions.activeGrants(d.id).length;
    return {
      enabled: this.enabled,
      pairedDevices: this.devices.list().length,
      activeGrants,
    };
  }

  trustedDevices(): TrustedDevice[] {
    return this.devices.list();
  }

  auditRecords(): AuditRecord[] {
    return this.audit.export();
  }
}

/**
 * A device public key is base64url-encoded Ed25519 SPKI, which is 44 characters for
 * the DER prefix or 60+ for a full envelope depending on the implementation. This
 * accepts anything long enough to be a real key and refuses the placeholder shape
 * (`key-…`) the old local pairing path wrote.
 */
export function isPlausiblePublicKey(value: string): boolean {
  if (value.length < 32 || value.length > 200) return false;
  if (!/^[A-Za-z0-9+/=_-]+$/.test(value)) return false;
  return !value.startsWith('key-');
}

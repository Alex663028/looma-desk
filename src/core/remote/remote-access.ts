import type { Identifier, RemoteCapability, AuditRecord, TrustedDevice } from '../../contracts/domain.ts';
import type { EventSink } from '../../contracts/events.ts';
import { CollectingEventSink } from '../events.ts';
import { PairingService, type PairingChallenge } from './pairing.ts';
import { DeviceRegistry } from './device-registry.ts';
import { PermissionGate, type PermissionDecision } from './permission-gate.ts';
import { AuditLog, type AuditLogOptions } from './audit-log.ts';
import { DeviceRegistryError } from './device-registry.ts';
import { isEd25519PublicKey } from './device-identity.ts';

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
  /** Retention and rotation hook for the audit log. */
  auditOptions?: AuditLogOptions;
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
    this.audit = new AuditLog(this.clock, config.auditOptions);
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
    const key = typeof publicKey === 'string' ? publicKey.trim() : '';
    if (!isPlausiblePublicKey(key)) {
      return { ok: false, reason: 'device public key must be a canonical Ed25519 SPKI key' };
    }
    const check = this.pairing.verify(code);
    if (!check.ok || !check.challenge) return { ok: false, reason: check.reason };
    let device;
    try {
      device = this.devices.pair(label, key);
    } catch (e) {
      if (e instanceof DeviceRegistryError) return { ok: false, reason: e.message };
      throw e;
    }
    this.pairing.consume(check.challenge);
    this.audit.append({
      deviceId: device.id,
      capability: 'device.pair',
      target: 'pairing',
      outcome: 'allowed',
      // The label is attacker-influenced text from the pairing payload. Quote it as a
      // JSON string so quotes, backslashes and control characters cannot forge an
      // audit row or break out of the quoted field in an export/log viewer.
      detail: `paired device ${JSON.stringify(device.label)}`,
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
    const devices = this.devices.list();
    const liveIds = new Set(devices.map((d) => d.id));
    // One pass over devices and grants instead of asking the permission gate once
    // per device; the gate also drops expired grants it encounters while counting.
    const activeGrants = this.permissions.activeGrantCount(liveIds);
    return {
      enabled: this.enabled,
      pairedDevices: devices.length,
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
 * Backwards-compatible name for the strict wire-format check. The historical
 * "plausible" check accepted placeholders and non-Ed25519 keys; identity boundaries
 * now require the exact canonical base64url Ed25519 SPKI representation.
 */
export function isPlausiblePublicKey(value: string): boolean {
  return isEd25519PublicKey(value);
}

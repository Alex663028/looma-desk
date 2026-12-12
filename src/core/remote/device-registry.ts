import type { Identifier, RemoteCapability, TrustedDevice } from '../../contracts/domain.ts';
import { REMOTE_CAPABILITIES } from '../../contracts/domain.ts';
import type { EventSink } from '../../contracts/events.ts';
import { CollectingEventSink } from '../events.ts';
import { newId } from '../util.ts';
import { isEd25519PublicKey } from './device-identity.ts';

export const DEFAULT_GRANTS: RemoteCapability[] = [
  'roster.read',
  'group.read',
  'artifact.read',
];

export class DeviceRegistryError extends Error {}

const MAX_LABEL = 128;
const MAX_ID = 256;
const CAPABILITIES = new Set<string>(REMOTE_CAPABILITIES);

export class DeviceRegistry {
  devices = new Map<Identifier, TrustedDevice>();
  sink: EventSink;
  clock: () => number;

  constructor(sink: EventSink = new CollectingEventSink(), clock: () => number = () => Date.now()) {
    this.sink = sink;
    this.clock = clock;
  }

  pair(label: string, publicKey: string, grants: RemoteCapability[] = DEFAULT_GRANTS): TrustedDevice {
    const cleanLabel = typeof label === 'string' ? label.trim() : '';
    if (!cleanLabel) throw new DeviceRegistryError('Device label is required');
    if (cleanLabel.length > MAX_LABEL) throw new DeviceRegistryError(`Device label must be at most ${MAX_LABEL} characters`);
    if (!isEd25519PublicKey(publicKey)) {
      throw new DeviceRegistryError('Device public key must be a canonical Ed25519 SPKI key');
    }
    if (!Array.isArray(grants) || grants.some((g) => !CAPABILITIES.has(g))) {
      throw new DeviceRegistryError('Device grants contain an unknown capability');
    }
    // A key must identify exactly one live device. Otherwise revoking one row
    // would leave another row with the same private key trusted.
    if ([...this.devices.values()].some((d) => d.publicKey === publicKey && !d.revoked)) {
      throw new DeviceRegistryError('Device public key is already paired');
    }
    // Re-pairing a revoked key gets a new device id, so sessions issued for the
    // revoked record cannot become valid again when the person re-pairs it.
    for (const [id, d] of this.devices) {
      if (d.publicKey === publicKey && d.revoked) this.devices.delete(id);
    }
    const ts = this.clock();
    const device: TrustedDevice = {
      id: newId('dev'),
      label: cleanLabel,
      publicKey,
      pairedAt: ts,
      lastSeenAt: ts,
      revoked: false,
      grants: [...grants],
    };
    this.devices.set(device.id, device);
    this.sink.emit({ type: 'remote.paired', at: ts, deviceId: device.id });
    return device;
  }

  get(id: Identifier): TrustedDevice | undefined {
    return this.devices.get(id);
  }

  /** Looks a device up by its public key — the only identity a handshake can prove. */
  findByPublicKey(publicKey: string): TrustedDevice | null {
    let revoked: TrustedDevice | null = null;
    for (const device of this.devices.values()) {
      if (device.publicKey !== publicKey) continue;
      if (!device.revoked) return device;
      revoked ??= device;
    }
    return revoked;
  }

  isTrusted(id: Identifier): boolean {
    const d = this.devices.get(id);
    return !!d && !d.revoked;
  }

  /** True only when a non-revoked device owns this public key. */
  isTrustedKey(publicKey: string): boolean {
    const d = this.findByPublicKey(publicKey);
    return !!d && !d.revoked;
  }

  list(includeRevoked = false): TrustedDevice[] {
    return [...this.devices.values()].filter((d) => includeRevoked || !d.revoked);
  }

  touch(id: Identifier): void {
    const d = this.devices.get(id);
    if (d) this.devices.set(id, { ...d, lastSeenAt: this.clock() });
  }

  revoke(id: Identifier): boolean {
    const d = this.devices.get(id);
    if (!d) return false;
    let revoked = false;
    // Also closes legacy duplicate-key rows that may have been written by an older
    // release. Revocation is by identity, not by whichever row was clicked.
    for (const [candidateId, candidate] of this.devices) {
      if (candidate.publicKey !== d.publicKey || candidate.revoked) continue;
      this.devices.set(candidateId, { ...candidate, revoked: true });
      this.sink.emit({ type: 'remote.revoked', at: this.clock(), deviceId: candidateId });
      revoked = true;
    }
    return revoked;
  }

  revokeAll(): number {
    let n = 0;
    for (const id of [...this.devices.keys()]) if (this.revoke(id)) n += 1;
    return n;
  }

  export(): TrustedDevice[] {
    return [...this.devices.values()];
  }

  /**
   * Restores persisted rows defensively. Invalid rows are dropped rather than
   * crashing desktop startup, and duplicate ids/keys are collapsed to one live
   * record so a restored database cannot recreate the revocation ambiguity.
   * Returns the number of rows discarded or collapsed.
   */
  restore(devices: unknown): number {
    this.devices.clear();
    if (!Array.isArray(devices)) return 1;
    let discarded = 0;
    const valid: TrustedDevice[] = [];
    for (const value of devices) {
      const d = validateDevice(value);
      if (!d) { discarded += 1; continue; }
      const sameId = valid.findIndex((existing) => existing.id === d.id);
      if (sameId >= 0) {
        valid[sameId] = preferDevice(valid[sameId]!, d);
        discarded += 1;
        continue;
      }
      valid.push(d);
    }
    const byKey = new Map<string, TrustedDevice>();
    for (const d of valid) {
      const previous = byKey.get(d.publicKey);
      if (previous) discarded += 1;
      byKey.set(d.publicKey, preferDevice(previous ?? d, d));
    }
    for (const d of byKey.values()) this.devices.set(d.id, d);
    return discarded;
  }
}

function validTimestamp(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function validateDevice(value: unknown): TrustedDevice | null {
  if (!value || typeof value !== 'object') return null;
  const d = value as Partial<TrustedDevice>;
  if (typeof d.id !== 'string' || d.id.length === 0 || d.id.length > MAX_ID) return null;
  if (typeof d.label !== 'string' || !d.label.trim() || d.label.length > MAX_LABEL) return null;
  if (!isEd25519PublicKey(d.publicKey!)) return null;
  if (!validTimestamp(d.pairedAt) || !validTimestamp(d.lastSeenAt) || typeof d.revoked !== 'boolean') return null;
  if (!Array.isArray(d.grants) || d.grants.some((g) => !CAPABILITIES.has(g))) return null;
  return {
    id: d.id,
    label: d.label,
    publicKey: d.publicKey!,
    pairedAt: d.pairedAt,
    lastSeenAt: d.lastSeenAt,
    revoked: d.revoked,
    grants: [...d.grants],
  };
}

function preferDevice(a: TrustedDevice, b: TrustedDevice): TrustedDevice {
  if (a.revoked !== b.revoked) return a.revoked ? b : a;
  return b.pairedAt >= a.pairedAt ? b : a;
}

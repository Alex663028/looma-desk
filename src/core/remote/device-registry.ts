import type { Identifier, RemoteCapability, TrustedDevice } from '../../contracts/domain.ts';
import type { EventSink } from '../../contracts/events.ts';
import { CollectingEventSink } from '../events.ts';
import { newId } from '../util.ts';

export const DEFAULT_GRANTS: RemoteCapability[] = [
  'roster.read',
  'group.read',
  'artifact.read',
];

export class DeviceRegistryError extends Error {}

export class DeviceRegistry {
  devices = new Map<Identifier, TrustedDevice>();
  sink: EventSink;
  clock: () => number;

  constructor(sink: EventSink = new CollectingEventSink(), clock: () => number = () => Date.now()) {
    this.sink = sink;
    this.clock = clock;
  }

  pair(label: string, publicKey: string, grants: RemoteCapability[] = DEFAULT_GRANTS): TrustedDevice {
    const cleanLabel = label.trim();
    if (!cleanLabel) throw new DeviceRegistryError('Device label is required');
    if (!publicKey.trim()) throw new DeviceRegistryError('Device public key is required');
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
    for (const device of this.devices.values()) {
      if (device.publicKey === publicKey) return device;
    }
    return null;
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
    this.devices.set(id, { ...d, revoked: true });
    this.sink.emit({ type: 'remote.revoked', at: this.clock(), deviceId: id });
    return true;
  }

  revokeAll(): number {
    let n = 0;
    for (const id of this.devices.keys()) if (this.revoke(id)) n += 1;
    return n;
  }

  export(): TrustedDevice[] {
    return [...this.devices.values()];
  }

  restore(devices: TrustedDevice[]): void {
    this.devices.clear();
    for (const d of devices) this.devices.set(d.id, d);
  }
}

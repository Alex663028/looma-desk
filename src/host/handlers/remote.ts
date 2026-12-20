// Remote access: status, pairing, revocation, audit, and the gateway lifecycle.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { RemoteCapability } from '../../contracts/domain.ts';
import { MAX_GRANT_TTL_MS } from '../../core/remote/permission-gate.ts';
import { HostError, type AppHost } from '../app-host.ts';
import { fieldsOf, optionalString, requireString, requireText } from './fields.ts';
import type { HandlerTable } from './registry.ts';

/**
 * Capabilities the desktop is allowed to hand out.
 *
 * Deliberately short: sending messages is the one thing a read-only phone is told
 * to ask for. Anything else (budget approval, input control) stays unreachable
 * until a separate, deliberate surface exists for it.
 */
const GRANTABLE: ReadonlySet<RemoteCapability> = new Set<RemoteCapability>(['group.send']);

export const remoteHandlers: HandlerTable = {
  [IPC_CHANNELS.remoteStatus]: (host) => {
    const h = host as AppHost;
    return { enabled: h.remote.enabled, devices: h.remote.status().pairedDevices };
  },

  [IPC_CHANNELS.remoteDevices]: (host) => {
    const h = host as AppHost;
    return {
      devices: h.remote.trustedDevices().map((d) => ({
        id: d.id,
        label: d.label,
        publicKey: d.publicKey,
        pairedAt: d.pairedAt,
        lastSeenAt: d.lastSeenAt,
        revoked: d.revoked,
        grants: [...d.grants],
      })),
    };
  },

  [IPC_CHANNELS.remotePair]: (host, payload) => {
    const h = host as AppHost;
    const p = fieldsOf(payload);
    const code = requireString(p, 'code');
    const label = requireString(p, 'label');
    const publicKey = optionalString(p, 'publicKey') ?? '';
    const r = h.completePairing(code, label, publicKey);
    return { deviceId: r.deviceId ?? '', reason: r.reason };
  },

  [IPC_CHANNELS.remoteRevoke]: (host, payload) => {
    const h = host as AppHost;
    const deviceId = requireText(fieldsOf(payload), 'deviceId');
    return { revoked: h.remote.revokeDevice(deviceId) };
  },

  [IPC_CHANNELS.remoteAudit]: (host) => (host as AppHost).remote.auditRecords(),

  [IPC_CHANNELS.remoteGrant]: (host, payload) => {
    const h = host as AppHost;
    const p = fieldsOf(payload);
    const deviceId = optionalString(p, 'deviceId');
    const capability = String(p['capability'] ?? '') as RemoteCapability;
    if (!deviceId) return { granted: false, reason: 'deviceId is required', expiresAt: null };
    if (!GRANTABLE.has(capability)) {
      // Fixed text: a caller learns which capabilities exist, not what the gate thinks.
      return { granted: false, reason: 'that capability cannot be granted here', expiresAt: null };
    }
    const raw = Number(p['ttlMs'] ?? 15 * 60_000);
    if (!Number.isFinite(raw) || raw <= 0) {
      return { granted: false, reason: 'grant lifetime must be positive', expiresAt: null };
    }
    const ttl = Math.min(Math.floor(raw), MAX_GRANT_TTL_MS);
    const decision = h.remote.grant(deviceId, capability, ttl);
    if (!decision.allowed) return { granted: false, reason: decision.reason, expiresAt: null };
    const expiry = h.remote.permissions.activeGrants(deviceId)
      .find((g) => g.capability === capability)?.expiresAt ?? null;
    return { granted: true, reason: 'granted', expiresAt: expiry };
  },

  [IPC_CHANNELS.remoteStart]: async (host) => {
    const h = host as AppHost;
    if (!h.remoteController) {
      return { ok: false, reason: 'remote access is not available in this mode; run with --remote' };
    }
    const info = await h.remoteController.start();
    return { ok: true, ...info };
  },

  [IPC_CHANNELS.remotePairingQr]: async (host) => {
    const h = host as AppHost;
    if (!h.remoteController) return { svg: null, code: null };
    return h.remoteController.pairingQr();
  },

  [IPC_CHANNELS.remoteStop]: async (host) => {
    const h = host as AppHost;
    if (h.remoteController) await h.remoteController.stop();
    return { ok: true };
  },
};

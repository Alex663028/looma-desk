// Remote access: status, pairing, revocation, audit, and the gateway lifecycle.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { Identifier } from '../../contracts/domain.ts';
import type { AppHost } from '../app-host.ts';
import type { HandlerTable } from './registry.ts';

export const remoteHandlers: HandlerTable = {
  [IPC_CHANNELS.remoteStatus]: (host) => {
    const h = host as AppHost;
    return { enabled: h.remote.enabled, devices: h.remote.status().pairedDevices };
  },

  [IPC_CHANNELS.remotePair]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { code: string; label: string };
    const r = h.completePairing(p.code, p.label);
    return { deviceId: r.deviceId ?? '', reason: r.reason };
  },

  [IPC_CHANNELS.remoteRevoke]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { deviceId: Identifier };
    return { revoked: h.remote.revokeDevice(p.deviceId) };
  },

  [IPC_CHANNELS.remoteAudit]: (host) => (host as AppHost).remote.auditRecords(),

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

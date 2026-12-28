// Remote gateway, pairing, device, audit and grant actions.
import type { AppStore } from '../app-store.ts';
import type { AuditRecord, Identifier, TrustedDevice } from '../../../contracts/domain.ts';
import { IPC_CHANNELS } from '../../../contracts/ipc.ts';
import { t } from '../../view-model/i18n.ts';
import { failureDetail, type ActionResult } from '../../view-model/action-feedback.ts';
import { remoteFailure } from './helpers.ts';

export interface RemoteActions {
  startRemote(): Promise<void>;
  showPairing(): Promise<void>;
  loadAudit(): Promise<ActionResult>;
  loadDevices(): Promise<ActionResult>;
  /**
   * Lets a paired phone send messages for a bounded time.
   *
   * This is the action the read-only phone is told to ask for. It was previously
   * unreachable: the permission gate had a grant method, but no channel, no handler
   * and no button called it, so "ask on the computer" pointed at nothing.
   */
  grantSend(deviceId: Identifier, ttlMs?: number): Promise<void>;
  revokeDevice(deviceId: Identifier): Promise<ActionResult>;
}

export const remoteActions = {
  async startRemote(this: AppStore): Promise<void> {
    this.set({ remoteError: null });
    try {
      const r = await this.invoke(IPC_CHANNELS.remoteStart, { confirm: true }) as { ok: boolean; reason?: string };
      if (!r.ok) {
        this.set({ remoteError: r.reason ?? t('remote.startFailed') });
        return;
      }
      await this.refresh();
      await this.showPairing();
    } catch (e) {
      this.set({ remoteError: e instanceof Error ? e.message : String(e) });
    }
  },

  async showPairing(this: AppStore): Promise<void> {
    try {
      const qr = await this.invoke(IPC_CHANNELS.remotePairingQr, { confirm: true }) as
        { svg: string | null; code: string | null; url?: string; fingerprint?: string };
      this.set({ pairing: qr });
    } catch (e) {
      this.set({ remoteError: e instanceof Error ? e.message : String(e) });
    }
  },

  async loadAudit(this: AppStore): Promise<ActionResult> {
    try {
      const audit = (await this.invoke(IPC_CHANNELS.remoteAudit, undefined)) as AuditRecord[];
      this.set({ audit, remoteError: null });
      return { ok: true, detail: '' };
    } catch (e) {
      return remoteFailure(this, e);
    }
  },

  async loadDevices(this: AppStore): Promise<ActionResult> {
    try {
      const r = (await this.invoke(IPC_CHANNELS.remoteDevices, undefined)) as { devices?: TrustedDevice[] };
      this.set({ devices: r.devices ?? [], remoteError: null });
      return { ok: true, detail: '' };
    } catch (e) {
      return remoteFailure(this, e);
    }
  },

  async grantSend(this: AppStore, deviceId: Identifier, ttlMs = 15 * 60_000): Promise<void> {
    // Clear the previous outcome first: a failed grant or follow-up read must not
    // leave an older success toast presented as the result of this action.
    this.set({ notice: null, remoteError: null });
    try {
      const r = await this.invoke(IPC_CHANNELS.remoteGrant, {
        deviceId, capability: 'group.send', ttlMs, confirm: true,
      }) as { granted: boolean; reason: string };
      if (!r.granted) {
        this.set({ remoteError: r.reason });
        return;
      }
      const devices = await this.loadDevices();
      if (!devices.ok) return;
      const audit = await this.loadAudit();
      if (!audit.ok) return;
      this.set({ notice: t('remote.granted'), remoteError: null });
    } catch (e) {
      this.set({ remoteError: e instanceof Error ? e.message : String(e) });
    }
  },

  async revokeDevice(this: AppStore, deviceId: Identifier): Promise<ActionResult> {
    this.set({ remoteError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.remoteRevoke, { deviceId }) as { revoked?: boolean };
      const failure = failureDetail(result);
      if (failure) {
        this.set({ remoteError: failure });
        return { ok: false, detail: failure };
      }
      await this.refresh();
      const audit = await this.loadAudit();
      if (!audit.ok) return audit;
      this.set({ notice: t('remote.revokedNotice') });
      return { ok: true, detail: '' };
    } catch (e) {
      return remoteFailure(this, e);
    }
  },
} satisfies RemoteActions;

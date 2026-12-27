// In-client update channels. Local-only: absent from the remote capability
// table, so only the person at this computer can drive them. Downloading and
// installing each demand an explicit `{ confirm: true }` — a stray or replayed
// request without it changes nothing.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { AppHost } from '../app-host.ts';
import { ChannelPayloadError } from '../channel-policy.ts';
import { fieldsOf, optionalBoolean } from './fields.ts';
import type { HandlerTable } from './registry.ts';

function requireConfirm(payload: unknown, action: string): void {
  if (fieldsOf(payload)['confirm'] !== true) {
    throw new ChannelPayloadError(`update ${action} requires explicit confirmation`);
  }
}

export const updateHandlers: HandlerTable = {
  [IPC_CHANNELS.updateStatus]: (host) => (host as AppHost).updateService.status(),

  [IPC_CHANNELS.updateCheck]: (host, payload) => {
    const manual = optionalBoolean(fieldsOf(payload), 'manual') === true;
    return (host as AppHost).updateService.check(manual);
  },

  [IPC_CHANNELS.updateDownload]: (host, payload) => {
    requireConfirm(payload, 'download');
    return (host as AppHost).updateService.download();
  },

  [IPC_CHANNELS.updateInstall]: (host, payload) => {
    requireConfirm(payload, 'install');
    return (host as AppHost).updateService.install();
  },

  [IPC_CHANNELS.updateSetAutoCheck]: (host, payload) => {
    const enabled = optionalBoolean(fieldsOf(payload), 'enabled');
    if (enabled === undefined) throw new ChannelPayloadError('"enabled" must be true or false');
    return (host as AppHost).updateService.setAutoCheck(enabled);
  },
};

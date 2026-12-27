// The app menu's window actions. Local-only: the channel is absent from the remote
// capability table (secure-gateway.ts), so only the person at this computer can
// reload, close or quit the window. Quitting demands an explicit `{ confirm: true }`,
// the same guard the update channels use, so a stray or replayed request cannot end
// the session.
import { DESKTOP_WINDOW_ACTIONS, IPC_CHANNELS, type DesktopWindowAction, type DesktopWindowReply } from '../../contracts/ipc.ts';
import type { AppHost } from '../app-host.ts';
import { ChannelPayloadError } from '../channel-policy.ts';
import { fieldsOf, requireText } from './fields.ts';
import type { HandlerTable } from './registry.ts';

const ACTIONS: ReadonlySet<string> = new Set<string>(DESKTOP_WINDOW_ACTIONS);

export const desktopHandlers: HandlerTable = {
  [IPC_CHANNELS.desktopWindow]: (host, payload) => {
    const h = host as AppHost;
    const p = fieldsOf(payload);
    const action = requireText(p, 'action');
    // The union is refused by name, never narrowed on trust: an unknown string must
    // not reach the shell, which switches on it.
    if (!ACTIONS.has(action)) {
      throw new ChannelPayloadError(`"action" must be one of: ${DESKTOP_WINDOW_ACTIONS.join(', ')}`);
    }
    if (action === 'quit' && p['confirm'] !== true) {
      throw new ChannelPayloadError('quitting requires explicit confirmation');
    }
    const reply = (ok: boolean, reason: string): DesktopWindowReply => ({ ok, reason });
    if (!h.desktopController) return reply(false, 'window control is not available in this mode');
    try {
      h.desktopController.perform(action as DesktopWindowAction);
      return reply(true, 'done');
    } catch (e) {
      // The detail goes to the shell's log, not the caller: it can name a window or an
      // Electron message, and this answer is readable by any local client.
      h.log('desktop window action failed', `${action}: ${e instanceof Error ? e.message : String(e)}`);
      return reply(false, 'the desktop window could not perform the action');
    }
  },
};

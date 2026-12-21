// Desktop integrations that sit beside the window: OS keystore sealing,
// LAN address discovery and finished-round notifications.
import { Notification, safeStorage, type BrowserWindow } from 'electron';
import { networkInterfaces } from 'node:os';
import type { RoundEndedSummary } from '../core/conversation/group-engine.ts';
import type { SecretsCodec } from '../core/models/credentials.ts';
import { shouldNotify, formatRoundNotice } from '../core/notifications/policy.ts';

/**
 * Seals credentials with the OS keystore (DPAPI on Windows, Keychain on macOS).
 *
 * This is the one backend that is actually stronger than a key file, because the
 * key is held by the platform for this user and this app rather than sitting next
 * to the ciphertext. It is offered through the same `SecretsCodec` shape the
 * headless run uses, so the store does not know which is in play.
 *
 * `isEncryptionAvailable()` is checked per call, not once: a Linux session without a
 * keyring reports false after the app is ready, and sealing there would throw. When
 * it is false the codec reports that it cannot seal, and the store keeps the key in
 * memory for the session instead of writing a blob nothing can open — the credential
 * card then says "this session only", which is true.
 */
export function osKeyCodec(): SecretsCodec {
  return {
    available: () => safeStorage.isEncryptionAvailable(),
    seal(plain: string): string | null {
      // Null, never an empty string: an empty sealed value reads back as "no
      // credential" on the next launch and would silently drop the key.
      if (!safeStorage.isEncryptionAvailable()) return null;
      return `os.${safeStorage.encryptString(plain).toString('base64url')}`;
    },
    open(sealed: string): string | null {
      if (!sealed.startsWith('os.')) return null;
      if (!safeStorage.isEncryptionAvailable()) return null;
      try {
        return safeStorage.decryptString(Buffer.from(sealed.slice(3), 'base64url'));
      } catch {
        // A profile moved to another machine cannot decrypt: re-entry, not a crash.
        return null;
      }
    },
  };
}

export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

export interface RoundNotificationDeps {
  /** Smoke runs are unattended evidence collection, not a person waiting. */
  hiddenWindow: boolean;
  getWindow: () => BrowserWindow | null;
  /** Recreates the window when a click arrives after it was destroyed. */
  ensureWindow: () => BrowserWindow | null;
}

/**
 * Announces a finished round when the window cannot already show it.
 *
 * The policy is pure and tested; this function only supplies the live facts the
 * policy can't know (OS support, focus, visibility) and the click behaviour.
 */
export function notifyRound(summary: RoundEndedSummary, deps: RoundNotificationDeps): void {
  const win = deps.getWindow();
  const payload = {
    groupTitle: summary.groupTitle,
    reason: summary.reason,
    detail: summary.detail,
    lastReply: summary.lastReply,
  };
  const state = {
    enabled: process.env['LOOMA_NOTIFY'] !== '0' && process.env['LOOMA_SMOKE'] !== '1' && !deps.hiddenWindow,
    supported: Notification.isSupported(),
    windowVisible: win !== null && win.isVisible() && !win.isMinimized(),
    windowFocused: win !== null && win.isFocused(),
  };
  if (!shouldNotify(state, payload)) return;

  const notice = formatRoundNotice(payload);
  const notification = new Notification({ title: notice.title, body: notice.body });
  notification.on('click', () => {
    const current = deps.getWindow();
    if (!current || current.isDestroyed()) {
      deps.ensureWindow();
      return;
    }
    if (current.isMinimized()) current.restore();
    current.show();
    current.focus();
  });
  notification.show();
}
